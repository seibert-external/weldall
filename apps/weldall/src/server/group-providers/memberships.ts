import type { Prisma } from "@weldall/db";
import { cacheProviderAvatar } from "../avatars";
import { errorForLog, logger } from "../observability/logger";
import { normalizePolicyEmail } from "../policy/email";
import { adapterForStoredProvider } from "./registry";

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

export type ProviderMembership = { ok: true; groupIds: string[] | null } | { ok: false };

/**
 * The person's group IDs at one provider (null when the provider does not know the email), or
 * `ok: false` after a logged failure. Callers decide what an unavailable provider means.
 */
export async function providerMembershipFor(
  provider: StoredGroupProvider,
  normalizedEmail: string,
): Promise<ProviderMembership> {
  const started = performance.now();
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

function providerGroupsFor(
  provider: StoredGroupProvider,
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
  provider: StoredGroupProvider,
  normalizedEmail: string,
): Promise<string[] | null> {
  const started = performance.now();
  const adapter = adapterForStoredProvider(provider);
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

function providerFailureCategory(error: unknown): string {
  if (error && typeof error === "object" && "category" in error) {
    const category = Reflect.get(error, "category");
    return typeof category === "string" ? category : "provider_error";
  }
  return error instanceof Error && error.message.startsWith("invalid_")
    ? error.message
    : "provider_error";
}
