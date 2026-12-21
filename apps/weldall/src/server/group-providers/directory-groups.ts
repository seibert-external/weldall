import { db } from "@weldall/db";
import {
  logProviderLookupFailure,
  providerMembershipFor,
  storedProviderSelect,
  type StoredGroupProvider,
} from "./memberships";
import { adapterForStoredProvider, canonicalGroupId } from "./registry";
import type { GroupProviderGroup } from "./types";

/** A directory group, named by the provider's key (as in IaC) and the provider's group ID. */
export interface DirectoryGroupRef {
  providerKey: string;
  groupId: string;
}

export interface DirectoryGroup extends DirectoryGroupRef {
  name: string;
  description?: string;
}

export type DirectoryGroupQuery =
  | { kind: "search"; query: string; providerKey?: string; limit: number }
  | { kind: "resolve"; groups: DirectoryGroupRef[] };

export interface DirectoryGroupResult {
  groups: DirectoryGroup[];
  unavailableProviders: { providerKey: string }[];
}

export type DirectoryGroupErrorCode = "UNKNOWN_PROVIDER" | "UNAVAILABLE";

export class DirectoryGroupError extends Error {
  constructor(readonly code: DirectoryGroupErrorCode) {
    super(code);
    this.name = "DirectoryGroupError";
  }
}

/**
 * Searches, lists (empty query) or resolves groups of the enabled providers, one provider after
 * another in key order. A failing provider is reported and the others still answer; when every
 * queried provider fails, nothing can be answered.
 */
export async function findDirectoryGroups(
  query: DirectoryGroupQuery,
): Promise<DirectoryGroupResult> {
  const requestedKeys =
    query.kind === "resolve"
      ? query.groups.map(({ providerKey }) => providerKey)
      : query.providerKey === undefined
        ? undefined
        : [query.providerKey];
  const providers = await enabledProviders(requestedKeys);
  const groups: DirectoryGroup[] = [];
  const unavailableProviders: DirectoryGroupResult["unavailableProviders"] = [];
  // Sequential provider calls are the same conservative concurrency bound as membership lookups.
  for (const provider of providers) {
    const started = performance.now();
    try {
      const adapter = adapterForStoredProvider(provider);
      const found =
        query.kind === "search"
          ? (await adapter.searchGroups(query.query, query.limit)).slice(0, query.limit)
          : await adapter.getGroups(
              query.groups
                .filter(({ providerKey }) => providerKey === provider.key)
                .map(({ groupId }) => groupId),
            );
      groups.push(...found.map((group) => directoryGroup(provider.key, group)));
    } catch (error) {
      unavailableProviders.push({ providerKey: provider.key });
      logProviderLookupFailure(
        "group_provider.group_lookup.failed",
        "Group provider group lookup failed",
        provider,
        started,
        error,
      );
    }
  }
  if (providers.length > 0 && unavailableProviders.length === providers.length) {
    throw new DirectoryGroupError("UNAVAILABLE");
  }
  return { groups, unavailableProviders };
}

/**
 * Splits the groups into those the person with this email is a member of and the rest, from the
 * same cached directory lookup that scope evaluation uses. An email the provider does not know,
 * or an account the provider reports as inactive, is a member of none of its groups. Any provider
 * that cannot be asked fails the whole check, so an outage is never reported as "not a member".
 * Group IDs are compared, and returned, in the provider's canonical form.
 */
export async function checkDirectoryGroupMemberships(
  normalizedEmail: string,
  groups: DirectoryGroupRef[],
): Promise<{ member: DirectoryGroupRef[]; notMember: DirectoryGroupRef[] }> {
  const providers = await enabledProviders(groups.map(({ providerKey }) => providerKey));
  const memberships = new Map<string, ReadonlySet<string>>();
  for (const provider of providers) {
    const membership = await providerMembershipFor(provider, normalizedEmail, {
      inactiveAccountHasNoGroups: true,
    });
    if (!membership.ok) throw new DirectoryGroupError("UNAVAILABLE");
    memberships.set(provider.key, new Set(membership.groupIds));
  }
  const adapterTypes = new Map(providers.map(({ key, adapterType }) => [key, adapterType]));
  const canonical = new Map<string, DirectoryGroupRef>();
  for (const { providerKey, groupId } of groups) {
    const id = canonicalGroupId(adapterTypes.get(providerKey) ?? "", groupId);
    canonical.set(`${providerKey}\u0000${id}`, { providerKey, groupId: id });
  }
  const sorted = [...canonical.values()].sort(compareGroupRefs);
  const isMember = ({ providerKey, groupId }: DirectoryGroupRef) =>
    memberships.get(providerKey)?.has(groupId) === true;
  return {
    member: sorted.filter(isMember),
    notMember: sorted.filter((group) => !isMember(group)),
  };
}

/** Enabled providers in key order; every requested key must name one. */
async function enabledProviders(requestedKeys?: string[]): Promise<StoredGroupProvider[]> {
  const keys = requestedKeys && [...new Set(requestedKeys)];
  const providers = await db.groupProvider.findMany({
    where: { enabled: true, ...(keys ? { key: { in: keys } } : {}) },
    select: storedProviderSelect,
  });
  if (keys && providers.length !== keys.length) {
    throw new DirectoryGroupError("UNKNOWN_PROVIDER");
  }
  // Code-unit order, as in the responses, independent of the database collation.
  return providers.sort((left, right) => compareText(left.key, right.key));
}

function directoryGroup(providerKey: string, group: GroupProviderGroup): DirectoryGroup {
  return {
    providerKey,
    groupId: group.id,
    name: group.name,
    ...(group.description ? { description: group.description } : {}),
  };
}

function compareGroupRefs(left: DirectoryGroupRef, right: DirectoryGroupRef): number {
  return (
    compareText(left.providerKey, right.providerKey) || compareText(left.groupId, right.groupId)
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
