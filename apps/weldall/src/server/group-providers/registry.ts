import { decryptProviderToken } from "./credentials";
import { canonicalEntraGroupId, EntraIdAdapter } from "./entra-id";
import { ManagementApiV1Adapter } from "./management-api-v1";
import type {
  GroupProviderAdapter,
  GroupProviderAdapterConfig,
  GroupProviderAdapterType,
} from "./types";

export const GROUP_PROVIDER_ADAPTER_TYPES = [
  "management-api-v1",
  "entra-id",
] as const satisfies readonly GroupProviderAdapterType[];

/**
 * Extension contract: add a stable adapter type to GROUP_PROVIDER_ADAPTER_TYPES and an
 * exhaustive factory branch here. Adapter implementations must return only generic DTOs;
 * assignment and policy code must never import an adapter implementation directly.
 */
export function createGroupProviderAdapter(
  config: GroupProviderAdapterConfig,
): GroupProviderAdapter {
  switch (config.adapterType) {
    case "management-api-v1":
      return new ManagementApiV1Adapter(config);
    case "entra-id":
      return new EntraIdAdapter({
        tenantId: config.tenantId,
        clientId: config.clientId,
        clientSecret: config.token,
      });
  }
}

export function adapterConfigFor(
  provider: {
    adapterType: string;
    baseUrl: string;
    tenantId: string | null;
    clientId: string | null;
  },
  token: string,
): GroupProviderAdapterConfig {
  if (provider.adapterType === "management-api-v1")
    return { adapterType: "management-api-v1", baseUrl: provider.baseUrl, token };
  if (provider.adapterType === "entra-id" && provider.tenantId && provider.clientId)
    return {
      adapterType: "entra-id",
      tenantId: provider.tenantId,
      clientId: provider.clientId,
      token,
    };
  throw new Error("unsupported_adapter");
}

/** The adapter for a stored provider row, with its credential decrypted. */
export function adapterForStoredProvider(
  provider: Parameters<typeof adapterConfigFor>[0] & Parameters<typeof decryptProviderToken>[0],
): GroupProviderAdapter {
  return createGroupProviderAdapter(adapterConfigFor(provider, decryptProviderToken(provider)));
}

/**
 * The group ID in the form the adapter reports memberships in, for exact comparison: Entra ID
 * object IDs in lowercase. Other adapters' IDs are opaque and stay exact.
 */
export function canonicalGroupId(adapterType: string, groupId: string): string {
  return adapterType === "entra-id" ? canonicalEntraGroupId(groupId) : groupId;
}
