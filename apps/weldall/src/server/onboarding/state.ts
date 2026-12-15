import { db } from "@weldall/db";
import { isAdminEmail } from "../admin/service";
import { listManagedConnectorConfiguration } from "../connectors/configuration";
import { connectorCallbackUrl } from "../connectors/core/connections";
import { httpsHref } from "../apps/href";
import type { ConnectorConfig } from "../connectors/contracts";
import { WELDALL_CLIENT_ID, WELDALL_ISSUER } from "../oauth/constants";

export type ProviderType = ConnectorConfig["type"];

export type OnboardingState = {
  isAdmin: boolean;
  connectors: {
    key: string;
    name: string;
    type: ProviderType;
    enabled: boolean;
    inUse?: boolean;
    connectedByMe: boolean;
    adminConsentUrl?: string;
    allowlistOrigin?: string;
  }[];
  missingProviders: { type: ProviderType; callbackUrl: string }[];
  clientSignedIn: boolean;
  downloadUrl?: string;
  done: boolean;
};

/** Offered to an administrator in this order; either Atlassian type satisfies the first. */
const offeredProviders: ProviderType[] = ["atlassian-mcp", "microsoft", "google"];
const atlassianTypes: ProviderType[] = ["atlassian-mcp", "atlassian"];

/** Derives the open onboarding steps from instance state, without storing progress. */
export async function onboardingState(user: {
  id: string;
  email: string;
}): Promise<OnboardingState> {
  const [isAdmin, { connectors: configured }, clientSignedIn] = await Promise.all([
    isAdminEmail(user.email),
    listManagedConnectorConfiguration(),
    db.oauthRefreshToken
      .count({ where: { userId: user.id, clientId: WELDALL_CLIENT_ID, revoked: null } })
      .then((count) => count > 0),
  ]);
  const ready = await db.connection.findMany({
    where: {
      connectorId: { in: configured.map((connector) => connector.id) },
      enabled: true,
      credentialId: { not: null },
      status: "READY",
    },
    select: { connectorId: true, ownerId: true },
  });

  const connectors = configured.map(({ id, config }) => {
    const connections = ready.filter((connection) => connection.connectorId === id);
    const connectedByMe = connections.some((connection) => connection.ownerId === user.id);
    const base = { key: config.key, name: config.name, type: config.type, enabled: config.enabled };
    if (!isAdmin) return { ...base, connectedByMe };
    return {
      ...base,
      inUse: connections.length > 0,
      connectedByMe,
      ...(config.type === "microsoft" && {
        adminConsentUrl: `https://login.microsoftonline.com/${config.provider.tenantId}/adminconsent?client_id=${config.provider.clientId}`,
      }),
      ...(config.type === "atlassian-mcp" && { allowlistOrigin: `${WELDALL_ISSUER}/**` }),
    };
  });

  const present = new Set<ProviderType>(connectors.map((connector) => connector.type));
  if (atlassianTypes.some((type) => present.has(type))) {
    for (const type of atlassianTypes) present.add(type);
  }
  const missingProviders = isAdmin
    ? offeredProviders
        .filter((type) => !present.has(type))
        .map((type) => ({ type, callbackUrl: connectorCallbackUrl(type) }))
    : [];

  const downloadUrl = httpsHref(process.env.WELDALL_CLIENT_DOWNLOAD_URL);
  const enabled = connectors.filter((connector) => connector.enabled);
  return {
    isAdmin,
    connectors,
    missingProviders,
    clientSignedIn,
    ...(downloadUrl && { downloadUrl }),
    done: clientSignedIn && enabled.length > 0 && enabled.every((c) => c.connectedByMe),
  };
}
