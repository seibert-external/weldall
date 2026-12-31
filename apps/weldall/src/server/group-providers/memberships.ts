import type { Prisma } from "@weldall/db";
import { cacheProviderAvatar } from "../avatars";
import { errorForLog, logger } from "../observability/logger";
import { normalizePolicyEmail } from "../policy/email";
import { adapterForStoredProvider } from "./registry";
import type { GroupProviderUserSummary } from "./types";

/** The provider columns a live directory lookup needs, credential included. */
export const storedProviderSelect = {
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
} satisfies Prisma.GroupProviderSelect;

export type StoredGroupProvider = Prisma.GroupProviderGetPayload<{
  select: typeof storedProviderSelect;
}>;

/** Why an account is inactive at a provider: somebody disabled it, or it is only a guest there. */
export type InactiveAccount = "disabled" | "guest";

export type ProviderMembership =
  { ok: true; groupIds: string[] | null; inactive?: InactiveAccount } | { ok: false };

/**
 * The provider reports the account as inactive: disabled, or for Entra ID a guest or invited
 * account. Its message is the same log category as an identity mismatch.
 */
export class InactiveDirectoryAccountError extends Error {
  constructor(
    category: "invalid_summary_identity" | "invalid_detail_identity",
    readonly inactive: InactiveAccount,
  ) {
    super(category);
    this.name = "InactiveDirectoryAccountError";
  }
}

/**
 * The person's group IDs at one provider (null when the provider does not know the email), or
 * `ok: false` after a logged failure. Callers decide what an unavailable provider means.
 *
 * With `inactiveAccountHasNoGroups`, an inactive account counts as a member of no group and
 * `inactive` says why; that answer is kept for the membership cache time. Scope evaluation for a
 * person who is present leaves it off: there an inactive account stays an unavailable provider.
 */
export async function providerMembershipFor(
  provider: StoredGroupProvider,
  normalizedEmail: string,
  options: { inactiveAccountHasNoGroups?: boolean } = {},
): Promise<ProviderMembership> {
  const key = membershipCacheKey(provider, normalizedEmail);
  const started = performance.now();
  const known = options.inactiveAccountHasNoGroups ? inactiveAccounts.get(key) : undefined;
  if (known && known.expiresAt > started) {
    return { ok: true, groupIds: null, inactive: known.inactive };
  }
  try {
    return { ok: true, groupIds: await providerGroupsFor(provider, normalizedEmail) };
  } catch (error) {
    logProviderLookupFailure(
      "group_provider.authorization_lookup.failed",
      "Group provider authorization lookup failed",
      provider,
      started,
      error,
    );
    if (options.inactiveAccountHasNoGroups && error instanceof InactiveDirectoryAccountError) {
      rememberInactiveAccount(key, error.inactive);
      return { ok: true, groupIds: null, inactive: error.inactive };
    }
    return { ok: false };
  }
}

/** Logs a failed provider call without credentials: provider identity, category and duration. */
export function logProviderLookupFailure(
  event: string,
  message: string,
  provider: Pick<StoredGroupProvider, "id" | "key">,
  started: number,
  error: unknown,
): void {
  logger.warn(
    {
      event,
      providerId: provider.id,
      providerKey: provider.key,
      category: providerFailureCategory(error),
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      error: errorForLog(error),
    },
    message,
  );
}

// A directory lookup takes up to a second, so a person's groups are kept for 30 s per provider
// configuration. Removing someone from a group takes effect within that time.
const MEMBERSHIP_CACHE_MS = 30_000;
const membershipCache = new Map<
  string,
  { expiresAt: number; groupIds: Promise<string[] | null> }
>();
// Inactive accounts as group checks see them, kept apart so scope evaluation still asks again.
const inactiveAccounts = new Map<string, { expiresAt: number; inactive: InactiveAccount }>();

function membershipCacheKey(provider: StoredGroupProvider, normalizedEmail: string): string {
  return `${provider.id}:${provider.version}:${normalizedEmail}`;
}

function rememberInactiveAccount(key: string, inactive: InactiveAccount): void {
  const now = performance.now();
  for (const [entryKey, entry] of inactiveAccounts) {
    if (entry.expiresAt <= now) inactiveAccounts.delete(entryKey);
  }
  inactiveAccounts.set(key, { expiresAt: now + MEMBERSHIP_CACHE_MS, inactive });
}

function providerGroupsFor(
  provider: StoredGroupProvider,
  normalizedEmail: string,
): Promise<string[] | null> {
  const key = membershipCacheKey(provider, normalizedEmail);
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
  provider: StoredGroupProvider,
  normalizedEmail: string,
): Promise<string[] | null> {
  const started = performance.now();
  const adapter = adapterForStoredProvider(provider);
  const summary = await adapter.findUserByEmail(normalizedEmail);
  let groupIds: string[] | null = null;
  if (summary) {
    if (normalizePolicyEmail(summary.email) !== normalizedEmail) {
      throw new Error("invalid_summary_identity");
    }
    if (!summary.active)
      throw new InactiveDirectoryAccountError("invalid_summary_identity", inactivityOf(summary));
    const detail = await adapter.getUser(summary.id);
    if (detail.id !== summary.id || normalizePolicyEmail(detail.email) !== normalizedEmail) {
      throw new Error("invalid_detail_identity");
    }
    if (!detail.active)
      throw new InactiveDirectoryAccountError("invalid_detail_identity", inactivityOf(detail));
    // The provider's user record is the only avatar source and is already in hand here.
    // The cache write is best-effort and uses its own connection, so it cannot fail the check.
    await cacheProviderAvatar(normalizedEmail, detail.avatarUrl ?? summary.avatarUrl);
    groupIds = [...new Set(detail.groupIds)].sort();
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

const inactivityOf = ({ external }: GroupProviderUserSummary): InactiveAccount =>
  external ? "guest" : "disabled";

function providerFailureCategory(error: unknown): string {
  if (error && typeof error === "object" && "category" in error) {
    const category = Reflect.get(error, "category");
    return typeof category === "string" ? category : "provider_error";
  }
  return error instanceof Error && error.message.startsWith("invalid_")
    ? error.message
    : "provider_error";
}
