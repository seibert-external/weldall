import { db, Prisma, SUBJECT_SCOPES_CHECK_SCOPE_KEY } from "@weldall/db";
import { modelAccessFromModelKey, type ResourceRegistryEntry } from "@weldall/sdk";
import { z } from "zod";
import { cacheProviderAvatar } from "../avatars";
import { lockConfigurationChanges } from "../domain/configuration";
import { decryptProviderToken } from "../group-providers/credentials";
import { adapterConfigFor, createGroupProviderAdapter } from "../group-providers/registry";
import { errorForLog, logger } from "../observability/logger";
import { modelAccessProblem } from "./model-access";
import { scopeKeySchema, type ScopeKey } from "./scope-key";
import { isProtectedSystemScope } from "./system-scopes";
import {
  clientPolicySchema,
  defaultClientPolicySchema,
  mergeClientPolicies,
  type DefaultClientPolicy,
  type MergedClientPolicy,
} from "./client-policy";

const sortedUnique = <T extends string>(values: T[]): T[] => [...new Set(values)].sort();
const emailSchema = z.string().trim().toLowerCase().email().max(320);

interface ResolvedProviderMembership {
  providerId: string;
  providerVersion: number;
  groupIds: string[];
}

export type EffectiveScopeAssignment =
  | { type: "email"; id: string; email: string }
  | {
      type: "group";
      id: string;
      providerId: string;
      providerKey: string;
      providerName: string;
      groupId: string;
    };

export interface EffectiveScopeGrant {
  key: ScopeKey;
  assignments: EffectiveScopeAssignment[];
}

export interface EffectiveScopeAccess {
  effectiveScopes: EffectiveScopeGrant[];
  unavailableGroupProviders: { id: string; key: string; name: string }[];
}

interface ProviderMembershipResolution {
  memberships: ResolvedProviderMembership[];
  resolvedGroupProviders: { id: string; version: number }[];
  unavailableGroupProviders: EffectiveScopeAccess["unavailableGroupProviders"];
}

export async function effectiveScopeAccessFor(email: string): Promise<EffectiveScopeAccess> {
  const normalizedEmail = normalizePolicyEmail(email);
  const resolution = await resolveProviderMemberships(normalizedEmail);
  const effectiveScopes = await db.$transaction(
    (tx) => loadEffectiveScopeGrants(tx, normalizedEmail, resolution.memberships),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return {
    effectiveScopes,
    unavailableGroupProviders: resolution.unavailableGroupProviders,
  };
}

export interface EffectiveClientPolicy {
  /** `instructions` holds only the group instructions; the organization appendix is separate. */
  policy: MergedClientPolicy;
  updatedAt: Date | null;
  unavailableGroupProviders: EffectiveScopeAccess["unavailableGroupProviders"];
}

export async function effectivePolicyFor(email: string): Promise<EffectiveClientPolicy> {
  const normalizedEmail = normalizePolicyEmail(email);
  const resolution = await resolveProviderMemberships(normalizedEmail);
  const filters = groupAssignmentFilters(resolution.memberships);
  const [settings, assignments] = await db.$transaction(
    (tx) =>
      Promise.all([
        tx.cliSettings.findUnique({
          where: { id: "default" },
          select: { policy: true, updatedAt: true },
        }),
        filters.length
          ? tx.groupScopeAssignment.findMany({
              where: { OR: filters, policy: { not: Prisma.DbNull } },
              orderBy: [{ provider: { key: "asc" } }, { groupId: "asc" }],
              select: { id: true, policy: true, updatedAt: true },
            })
          : Promise.resolve([]),
      ]),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  // An invalid stored value is skipped and logged, never served. `updatedAt` is the latest
  // change among the values that contributed.
  const contributedAt: Date[] = [];
  let defaultPolicy: DefaultClientPolicy | null = null;
  if (settings?.policy != null) {
    const parsed = defaultClientPolicySchema.safeParse(settings.policy);
    if (parsed.success) {
      defaultPolicy = await withServableModelAccess(parsed.data);
      contributedAt.push(settings.updatedAt);
    } else logger.warn({ event: "client_policy.invalid_stored", setting: "cli" });
  }
  const groupPolicies = assignments.flatMap((assignment) => {
    const parsed = clientPolicySchema.safeParse(assignment.policy);
    if (!parsed.success) {
      logger.warn({ event: "client_policy.invalid_stored", assignmentId: assignment.id });
      return [];
    }
    contributedAt.push(assignment.updatedAt);
    return [parsed.data];
  });
  return {
    policy: mergeClientPolicies(defaultPolicy, groupPolicies),
    updatedAt: contributedAt.length
      ? new Date(Math.max(...contributedAt.map((date) => date.getTime())))
      : null,
    unavailableGroupProviders: resolution.unavailableGroupProviders,
  };
}

/**
 * The default policy with the model access clients may use: a stored `modelKey` is read as the
 * `modelAccess` it stands for, and a `modelAccess` whose key route no longer works (its resource
 * was deleted, say) is left out, so the rest of the policy still applies. A stored `modelKey` is
 * served as before either way: clients that read it never depended on a resource check.
 */
async function withServableModelAccess(policy: DefaultClientPolicy): Promise<DefaultClientPolicy> {
  const access =
    policy.modelAccess ?? (policy.modelKey && modelAccessFromModelKey(policy.modelKey));
  if (!access) return policy;
  const problem = await modelAccessProblem(db, access);
  if (problem) {
    logger.warn({ event: "client_policy.model_access_unavailable", problem });
    const { modelAccess: _dropped, ...rest } = policy;
    return rest;
  }
  return { ...policy, modelAccess: access };
}

export async function effectiveScopesFor(email: string): Promise<ScopeKey[]> {
  const normalizedEmail = normalizePolicyEmail(email);
  const { memberships } = await resolveProviderMemberships(normalizedEmail);
  return db.$transaction((tx) => loadEffectiveScopes(tx, normalizedEmail, memberships), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

/** Loads one live effective-scope snapshot and requires a protected system scope within it. */
export async function effectiveScopesRequiringSystemScopeFor({
  email,
  requiredSystemScope,
}: {
  email: string;
  requiredSystemScope: string;
}): Promise<ScopeKey[] | null> {
  const readScopes = await prepareEffectiveScopesRequiringSystemScopeFor({
    email,
    requiredSystemScope,
  });
  return db.$transaction(readScopes, {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

/** Resolve remote memberships before opening a transaction; read current grants on its connection. */
export async function prepareEffectiveScopesRequiringSystemScopeFor({
  email,
  requiredSystemScope,
}: {
  email: string;
  requiredSystemScope: string;
}) {
  const normalizedEmail = normalizePolicyEmail(email);
  const { memberships } = await resolveProviderMemberships(normalizedEmail);
  return async (tx: Prisma.TransactionClient): Promise<ScopeKey[] | null> => {
    const [scope, effectiveScopes] = await Promise.all([
      tx.scope.findUnique({
        where: { key: requiredSystemScope },
        select: { key: true, isSystem: true },
      }),
      loadEffectiveScopes(tx, normalizedEmail, memberships),
    ]);
    return isProtectedSystemScope(scope, requiredSystemScope) &&
      effectiveScopes.includes(scopeKeySchema.parse(requiredSystemScope))
      ? effectiveScopes
      : null;
  };
}

export async function hasEffectiveSystemScopeFor(
  email: string,
  scopeKey: string,
  transaction?: Prisma.TransactionClient,
): Promise<boolean> {
  const normalizedEmail = normalizePolicyEmail(email);
  const { memberships } = await resolveProviderMemberships(normalizedEmail, transaction);
  const check = async (tx: Prisma.TransactionClient) => {
    const [scope, effectiveScopes] = await Promise.all([
      tx.scope.findUnique({
        where: { key: scopeKey },
        select: { key: true, isSystem: true },
      }),
      loadEffectiveScopes(tx, normalizedEmail, memberships),
    ]);
    return (
      isProtectedSystemScope(scope, scopeKey) &&
      effectiveScopes.some((effectiveScope) => effectiveScope === scopeKey)
    );
  };
  return transaction
    ? check(transaction)
    : db.$transaction(check, {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });
}

export async function assignedScopesFor(email: string): Promise<ScopeKey[]> {
  return effectiveScopesFor(email);
}

export type SubjectScopeCheckErrorCode = "FORBIDDEN" | "NOT_FOUND" | "TEMPORARILY_UNAVAILABLE";

export class SubjectScopeCheckError extends Error {
  constructor(readonly code: SubjectScopeCheckErrorCode) {
    super(code);
    this.name = "SubjectScopeCheckError";
  }
}

export async function checkSubjectScopesForMachine(
  input: {
    clientId: string;
    keyId: string;
    keyThumbprint: string;
    scopes: string[];
  } & ({ subject: string; email?: never } | { email: string; subject?: never }),
): Promise<{
  granted: ScopeKey[];
  missing: ScopeKey[];
}> {
  const requestedScopes = sortedUnique(input.scopes.map((scope) => scopeKeySchema.parse(scope)));
  const machine = await db.machineClient.findUnique({
    where: { clientId: input.clientId },
    include: {
      allowedResources: {
        where: { resource: { enabled: true } },
        include: {
          resource: {
            include: {
              scopes: {
                where: { scope: { key: { in: requestedScopes } } },
                select: { scope: { select: { key: true } } },
              },
            },
          },
        },
      },
    },
  });
  const queryableScopes = new Set(
    machine?.allowedResources.flatMap(({ resource }) =>
      resource.scopes.map(({ scope }) => scope.key),
    ) ?? [],
  );
  if (
    !machine?.enabled ||
    machine.deactivatedAt ||
    requestedScopes.some((scope) => !queryableScopes.has(scope))
  ) {
    throw new SubjectScopeCheckError("FORBIDDEN");
  }

  const user =
    input.email === undefined
      ? await db.user.findUnique({
          where: { id: input.subject },
          select: { id: true, email: true, emailVerified: true },
        })
      : await db.user.findUnique({
          where: { email: normalizePolicyEmail(input.email) },
          select: { id: true, email: true, emailVerified: true },
        });
  if (!user?.emailVerified) throw new SubjectScopeCheckError("NOT_FOUND");
  const subjectId = user.id;

  const normalizedEmail = normalizePolicyEmail(user.email);
  const resolution = await resolveProviderMemberships(normalizedEmail);
  return db.$transaction(async (tx) => {
    await lockConfigurationChanges(tx);
    const currentUsers = await tx.$queryRaw<Array<{ email: string; emailVerified: boolean }>>`
      SELECT "email", "emailVerified"
      FROM "User"
      WHERE "id" = ${subjectId}
      FOR SHARE
    `;
    const currentUser = currentUsers[0];
    const currentEmail = emailSchema.safeParse(currentUser?.email);
    if (
      currentUsers.length !== 1 ||
      !currentUser?.emailVerified ||
      !currentEmail.success ||
      currentEmail.data !== normalizedEmail
    ) {
      throw new SubjectScopeCheckError("NOT_FOUND");
    }
    const [effectiveGrants, authorizedMachine] = await Promise.all([
      loadEffectiveScopeGrants(tx, normalizedEmail, resolution.memberships),
      tx.machineClient.findFirst({
        where: {
          clientId: input.clientId,
          enabled: true,
          deactivatedAt: null,
          keys: {
            some: {
              kid: input.keyId,
              thumbprint: input.keyThumbprint,
              revokedAt: null,
            },
          },
          allowedScopes: { some: { scope: { key: SUBJECT_SCOPES_CHECK_SCOPE_KEY } } },
        },
        select: {
          allowedResources: {
            where: { resource: { enabled: true } },
            select: {
              resource: {
                select: {
                  scopes: {
                    where: { scope: { key: { in: requestedScopes } } },
                    select: { scope: { select: { key: true } } },
                  },
                },
              },
            },
          },
        },
      }),
    ]);
    const stillQueryable = new Set(
      authorizedMachine?.allowedResources.flatMap(({ resource }) =>
        resource.scopes.map(({ scope }) => scope.key),
      ) ?? [],
    );
    if (!authorizedMachine || requestedScopes.some((scope) => !stillQueryable.has(scope))) {
      throw new SubjectScopeCheckError("FORBIDDEN");
    }
    const effective = new Set(effectiveGrants.map(({ key }) => key));
    const granted = requestedScopes.filter((scope) => effective.has(scope));
    const missing = requestedScopes.filter((scope) => !effective.has(scope));
    if (missing.length) {
      const resolvedProviderVersions = resolution.resolvedGroupProviders.map(({ id, version }) => ({
        id,
        version,
      }));
      const uncertainGrant = await tx.groupScopeGrant.findFirst({
        where: {
          scope: { key: { in: missing } },
          assignment: {
            provider: {
              enabled: true,
              ...(resolvedProviderVersions.length ? { NOT: { OR: resolvedProviderVersions } } : {}),
            },
          },
        },
        select: { id: true },
      });
      if (uncertainGrant) throw new SubjectScopeCheckError("TEMPORARILY_UNAVAILABLE");
    }
    return { granted, missing };
  });
}

export async function resourceRegistryFor(email: string): Promise<ResourceRegistryEntry[]> {
  const normalizedEmail = normalizePolicyEmail(email);
  const { memberships } = await resolveProviderMemberships(normalizedEmail);
  return db.$transaction(
    async (tx) => {
      const [resources, assignedScopes] = await Promise.all([
        tx.downstreamResource.findMany({
          where: { enabled: true },
          orderBy: [{ name: "asc" }, { key: "asc" }],
          include: {
            requestPrefixes: { orderBy: { urlPrefix: "asc" } },
            scopes: { include: { scope: { select: { key: true } } } },
          },
        }),
        loadEffectiveScopes(tx, normalizedEmail, memberships),
      ]);
      const granted = new Set<string>(assignedScopes);
      return resources.map((resource) => {
        const supportedScopes = sortedUnique(
          resource.scopes.map(({ scope }) => scopeKeySchema.parse(scope.key)),
        );
        return {
          key: resource.key,
          name: resource.name,
          resourceIdentifier: resource.resourceIdentifier,
          authorizationServer: resource.authorizationServer,
          downstreamClientId: resource.downstreamClientId,
          requestPrefixes: resource.requestPrefixes.map((prefix) => prefix.urlPrefix),
          supportedScopes,
          grantedScopes: supportedScopes.filter((scope) => granted.has(scope)),
        };
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

export interface ExchangePolicy {
  resourceIdentifier: string;
  authorizationServer: string;
  downstreamClientId: string;
  supportedScopes: string[];
  grantedScopes: string[];
}

interface ExchangePolicyInput {
  email: string;
  resourceIdentifier: string;
  authorizationServer: string;
}

export async function exchangePolicyFor(
  input: ExchangePolicyInput,
): Promise<ExchangePolicy | null> {
  return (await loadExchangePolicy(input, { kind: "resource" })).policy;
}

export type SystemScopeRequiredExchange =
  { authorized: false } | { authorized: true; policy: ExchangePolicy | null };

export async function exchangePolicyRequiringSystemScopeFor(
  input: ExchangePolicyInput & { requiredSystemScope: string },
): Promise<SystemScopeRequiredExchange> {
  const result = await loadExchangePolicy(input, {
    kind: "required-system-scope",
    scopeKey: input.requiredSystemScope,
  });
  return result.authorized ? { authorized: true, policy: result.policy } : { authorized: false };
}

type ExchangePolicyRequirement =
  { kind: "resource" } | { kind: "required-system-scope"; scopeKey: string };

type LoadedExchangePolicy =
  | { kind: "resource"; policy: ExchangePolicy | null }
  | { kind: "required-system-scope"; authorized: boolean; policy: ExchangePolicy | null };

async function loadExchangePolicy(
  input: ExchangePolicyInput,
  requirement: { kind: "resource" },
): Promise<Extract<LoadedExchangePolicy, { kind: "resource" }>>;
async function loadExchangePolicy(
  input: ExchangePolicyInput,
  requirement: { kind: "required-system-scope"; scopeKey: string },
): Promise<Extract<LoadedExchangePolicy, { kind: "required-system-scope" }>>;
async function loadExchangePolicy(
  input: ExchangePolicyInput,
  requirement: ExchangePolicyRequirement,
): Promise<LoadedExchangePolicy> {
  const normalizedEmail = normalizePolicyEmail(input.email);
  // Remote membership resolution happens first. Current grants, provider versions, system-scope
  // metadata, and resource support are then read together so changes committed during the HTTP
  // calls win without resolving a provider twice for one exchange.
  const { memberships } = await resolveProviderMemberships(normalizedEmail);
  return db.$transaction(
    async (tx) => {
      const [resource, effectiveScopes, requiredScope] = await Promise.all([
        tx.downstreamResource.findFirst({
          where: {
            enabled: true,
            resourceIdentifier: input.resourceIdentifier,
            authorizationServer: input.authorizationServer,
          },
          include: { scopes: { include: { scope: { select: { key: true } } } } },
        }),
        loadEffectiveScopes(tx, normalizedEmail, memberships),
        requirement.kind === "required-system-scope"
          ? tx.scope.findUnique({
              where: { key: requirement.scopeKey },
              select: { key: true, isSystem: true },
            })
          : Promise.resolve(null),
      ]);
      const effective = new Set<string>(effectiveScopes);
      const policy = resource ? exchangePolicy(resource, effective) : null;
      if (requirement.kind === "resource") return { kind: requirement.kind, policy };
      return {
        kind: requirement.kind,
        authorized:
          isProtectedSystemScope(requiredScope, requirement.scopeKey) &&
          effective.has(requirement.scopeKey),
        policy,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

function exchangePolicy(
  resource: {
    resourceIdentifier: string;
    authorizationServer: string;
    downstreamClientId: string;
    scopes: { scope: { key: string } }[];
  },
  effectiveScopes: ReadonlySet<string>,
): ExchangePolicy {
  const supportedScopes = sortedUnique(
    resource.scopes.map(({ scope }) => scopeKeySchema.parse(scope.key)),
  );
  return {
    resourceIdentifier: resource.resourceIdentifier,
    authorizationServer: resource.authorizationServer,
    downstreamClientId: resource.downstreamClientId,
    supportedScopes,
    grantedScopes: supportedScopes.filter((scope) => effectiveScopes.has(scope)),
  };
}

async function resolveProviderMemberships(
  normalizedEmail: string,
  transaction: Prisma.TransactionClient = db,
): Promise<ProviderMembershipResolution> {
  const providers = await transaction.groupProvider.findMany({
    where: { enabled: true, assignments: { some: {} } },
    orderBy: { key: "asc" },
    select: {
      id: true,
      key: true,
      name: true,
      adapterType: true,
      baseUrl: true,
      tenantId: true,
      clientId: true,
      encryptedToken: true,
      encryptionKeyVersion: true,
      version: true,
    },
  });
  const memberships: ResolvedProviderMembership[] = [];
  const resolvedGroupProviders: ProviderMembershipResolution["resolvedGroupProviders"] = [];
  const unavailableGroupProviders: EffectiveScopeAccess["unavailableGroupProviders"] = [];

  // Sequential provider resolution is an intentionally conservative concurrency bound.
  for (const provider of providers) {
    const started = performance.now();
    try {
      const groupIds = await providerGroupsFor(provider, normalizedEmail);
      if (groupIds) {
        memberships.push({ providerId: provider.id, providerVersion: provider.version, groupIds });
      }
      resolvedGroupProviders.push({ id: provider.id, version: provider.version });
    } catch (error) {
      unavailableGroupProviders.push({ id: provider.id, key: provider.key, name: provider.name });
      logger.warn(
        {
          event: "group_provider.authorization_lookup.failed",
          providerId: provider.id,
          providerKey: provider.key,
          category: providerFailureCategory(error),
          durationMs: Math.max(0, Math.round(performance.now() - started)),
          error: errorForLog(error),
        },
        "Group provider authorization lookup failed",
      );
    }
  }

  return { memberships, resolvedGroupProviders, unavailableGroupProviders };
}

type MembershipProvider = Parameters<typeof adapterConfigFor>[0] &
  Parameters<typeof decryptProviderToken>[0] & { key: string; version: number };

// A directory lookup takes up to a second, so a person's groups are kept for 30 s per provider
// configuration. Removing someone from a group takes effect within that time.
const MEMBERSHIP_CACHE_MS = 30_000;
const membershipCache = new Map<
  string,
  { expiresAt: number; groupIds: Promise<string[] | null> }
>();

function providerGroupsFor(
  provider: MembershipProvider,
  normalizedEmail: string,
): Promise<string[] | null> {
  const key = `${provider.id}:${provider.version}:${normalizedEmail}`;
  const now = performance.now();
  const cached = membershipCache.get(key);
  if (cached && cached.expiresAt > now) return cached.groupIds;
  for (const [entryKey, entry] of membershipCache) {
    if (entry.expiresAt <= now) membershipCache.delete(entryKey);
  }
  // Parallel requests share one lookup; a failed lookup is not kept.
  const groupIds = lookUpProviderGroups(provider, normalizedEmail);
  const entry = { expiresAt: now + MEMBERSHIP_CACHE_MS, groupIds };
  membershipCache.set(key, entry);
  groupIds.catch(() => {
    if (membershipCache.get(key) === entry) membershipCache.delete(key);
  });
  return groupIds;
}

/** The person's group IDs at the provider, or null when the provider does not know the email. */
async function lookUpProviderGroups(
  provider: MembershipProvider,
  normalizedEmail: string,
): Promise<string[] | null> {
  const started = performance.now();
  const adapter = createGroupProviderAdapter(
    adapterConfigFor(provider, decryptProviderToken(provider)),
  );
  const summary = await adapter.findUserByEmail(normalizedEmail);
  let groupIds: string[] | null = null;
  if (summary) {
    if (!summary.active || normalizePolicyEmail(summary.email) !== normalizedEmail) {
      throw new Error("invalid_summary_identity");
    }
    const detail = await adapter.getUser(summary.id);
    if (
      !detail.active ||
      detail.id !== summary.id ||
      normalizePolicyEmail(detail.email) !== normalizedEmail
    ) {
      throw new Error("invalid_detail_identity");
    }
    // The provider's user record is the only avatar source and is already in hand here.
    // The cache write is best-effort and uses its own connection, so it cannot fail the check.
    await cacheProviderAvatar(normalizedEmail, detail.avatarUrl ?? summary.avatarUrl);
    groupIds = sortedUnique(detail.groupIds);
  }
  logger.info(
    {
      event: "group_provider.authorization_lookup.completed",
      providerId: provider.id,
      providerKey: provider.key,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
    },
    "Group provider authorization lookup completed",
  );
  return groupIds;
}

async function loadEffectiveScopeGrants(
  tx: Prisma.TransactionClient,
  normalizedEmail: string,
  memberships: ResolvedProviderMembership[],
): Promise<EffectiveScopeGrant[]> {
  const assignmentFilters = groupAssignmentFilters(memberships);
  const [directGrants, groupGrants] = await Promise.all([
    tx.emailScopeGrant.findMany({
      where: { assignment: { normalizedEmail } },
      select: {
        assignment: { select: { id: true, normalizedEmail: true } },
        scope: { select: { key: true } },
      },
    }),
    assignmentFilters.length
      ? tx.groupScopeGrant.findMany({
          where: { assignment: { is: { OR: assignmentFilters } } },
          select: {
            assignment: {
              select: {
                id: true,
                groupId: true,
                provider: { select: { id: true, key: true, name: true } },
              },
            },
            scope: { select: { key: true } },
          },
        })
      : Promise.resolve([]),
  ]);
  const byScope = new Map<ScopeKey, Map<string, EffectiveScopeAssignment>>();
  const add = (scopeKey: string, assignment: EffectiveScopeAssignment) => {
    const key = scopeKeySchema.parse(scopeKey);
    const assignments = byScope.get(key) ?? new Map<string, EffectiveScopeAssignment>();
    assignments.set(`${assignment.type}:${assignment.id}`, assignment);
    byScope.set(key, assignments);
  };
  for (const grant of directGrants) {
    add(grant.scope.key, {
      type: "email",
      id: grant.assignment.id,
      email: grant.assignment.normalizedEmail,
    });
  }
  for (const grant of groupGrants) {
    add(grant.scope.key, {
      type: "group",
      id: grant.assignment.id,
      providerId: grant.assignment.provider.id,
      providerKey: grant.assignment.provider.key,
      providerName: grant.assignment.provider.name,
      groupId: grant.assignment.groupId,
    });
  }
  return [...byScope.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, assignments]) => ({
      key,
      assignments: [...assignments.values()].sort(compareEffectiveAssignments),
    }));
}

function compareEffectiveAssignments(
  left: EffectiveScopeAssignment,
  right: EffectiveScopeAssignment,
): number {
  const leftKey =
    left.type === "email"
      ? `0:${left.email}:${left.id}`
      : `1:${left.providerKey}:${left.groupId}:${left.id}`;
  const rightKey =
    right.type === "email"
      ? `0:${right.email}:${right.id}`
      : `1:${right.providerKey}:${right.groupId}:${right.id}`;
  return leftKey.localeCompare(rightKey);
}

function groupAssignmentFilters(
  memberships: ResolvedProviderMembership[],
): Prisma.GroupScopeAssignmentWhereInput[] {
  return memberships
    .filter(({ groupIds }) => groupIds.length > 0)
    .map(({ providerId, providerVersion, groupIds }) => ({
      providerId,
      groupId: { in: groupIds },
      provider: { enabled: true, version: providerVersion },
    }));
}

async function loadEffectiveScopes(
  tx: Prisma.TransactionClient,
  normalizedEmail: string,
  memberships: ResolvedProviderMembership[],
): Promise<ScopeKey[]> {
  const assignmentFilters = groupAssignmentFilters(memberships);
  const [directGrants, groupGrants] = await Promise.all([
    tx.emailScopeGrant.findMany({
      where: { assignment: { normalizedEmail } },
      select: { scope: { select: { key: true } } },
    }),
    assignmentFilters.length
      ? tx.groupScopeGrant.findMany({
          where: { assignment: { is: { OR: assignmentFilters } } },
          select: { scope: { select: { key: true } } },
        })
      : Promise.resolve([]),
  ]);
  return sortedUnique(
    [...directGrants, ...groupGrants].map(({ scope }) => scopeKeySchema.parse(scope.key)),
  );
}

export function normalizePolicyEmail(email: string): string {
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) throw new TypeError("Enter a valid email address.");
  return parsed.data;
}

function providerFailureCategory(error: unknown): string {
  if (error && typeof error === "object" && "category" in error) {
    const category = Reflect.get(error, "category");
    return typeof category === "string" ? category : "provider_error";
  }
  return error instanceof Error && error.message.startsWith("invalid_")
    ? error.message
    : "provider_error";
}
