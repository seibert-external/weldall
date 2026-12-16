import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { isAdminEmail } from "../admin/service";
import { listManagedConnectorConfiguration } from "../connectors/configuration";
import {
  connectorCallbackUrl,
  listAccessibleConnections,
  listConnectors,
  readyConnectionWhere,
} from "../connectors/core/connections";
import { httpsHref } from "../apps/href";
import type { ConnectorConfig } from "../connectors/contracts";
import { effectiveScopesRequiringSystemScopeFor } from "../policy/resources";
import { WELDALL_CLIENT_ID, WELDALL_ISSUER } from "../oauth/constants";

export type ProviderType = ConnectorConfig["type"];

export type OnboardingState = {
  isAdmin: boolean;
  connectors: {
    key: string;
    name: string;
    type: ProviderType;
    enabled: boolean;
    /** Connectors the person may use; admins also see ones they may not or that are disabled. */
    usable: boolean;
    inUse?: boolean;
    connectedByMe: boolean;
    allowlistOrigin?: string;
    /**
     * For an admin who replaces a pre-configured app with their own. Atlassian MCP gets the
     * classic Atlassian one, for organizations that do not allow Rovo, until that exists.
     */
    callbackUrl?: string;
  }[];
  /** Setup happens in Connectors; Microsoft and Google apps need the callback URL first. */
  missingProviders: { type: ProviderType; callbackUrl?: string }[];
  /** Without `weldall:login` the desktop app refuses the person, so onboarding cannot finish. */
  canUseApp: boolean;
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
  const [isAdmin, clientSignedIn, scopeKeys] = await Promise.all([
    isAdminEmail(user.email),
    db.oauthRefreshToken
      .count({ where: { userId: user.id, clientId: WELDALL_CLIENT_ID, revoked: null } })
      .then((count) => count > 0),
    effectiveScopesRequiringSystemScopeFor({
      email: user.email,
      requiredSystemScope: "weldall:login",
    }),
  ]);

  // What the person may use, with the same rules the connector routes apply: required scopes,
  // enabled connectors and connections, and shared connections they may use.
  const actor = { type: "user" as const, id: user.id, email: user.email, requestId: randomUUID() };
  const usable = scopeKeys ? await listConnectors({ ...actor, scopeKeys }) : [];
  const connections = scopeKeys ? await listAccessibleConnections({ ...actor, scopeKeys }) : [];
  const connectedKeys = new Set(
    connections.filter((c) => c.readiness === "READY").map((c) => c.connectorKey),
  );
  const allowlistOrigin = `${WELDALL_ISSUER}/**`;
  const usableKeys = new Set(usable.map((connector) => connector.key));
  const usableForMe = usable.map(({ key, name, type }) => ({
    key,
    name,
    type: type as ProviderType,
    enabled: true,
    usable: true,
    connectedByMe: connectedKeys.has(key),
  }));

  let connectors: OnboardingState["connectors"] = usableForMe;
  if (isAdmin) {
    const { connectors: configured } = await listManagedConnectorConfiguration();
    const ready = await db.connection.findMany({
      where: { ...readyConnectionWhere, connectorId: { in: configured.map(({ id }) => id) } },
      select: { connectorId: true },
      distinct: ["connectorId"],
    });
    const hasClassicAtlassian = configured.some(({ config }) => config.type === "atlassian");
    connectors = configured.map(({ id, config }) => ({
      key: config.key,
      name: config.name,
      type: config.type,
      enabled: config.enabled,
      usable: usableKeys.has(config.key),
      inUse: ready.some((connection) => connection.connectorId === id),
      connectedByMe: connectedKeys.has(config.key),
      ...(config.type === "atlassian-mcp"
        ? {
            allowlistOrigin,
            ...(!hasClassicAtlassian && { callbackUrl: connectorCallbackUrl("atlassian") }),
          }
        : { callbackUrl: connectorCallbackUrl(config.type) }),
    }));
  }

  const present = new Set<ProviderType>(connectors.map((connector) => connector.type));
  if (atlassianTypes.some((type) => present.has(type))) {
    for (const type of atlassianTypes) present.add(type);
  }
  const missingProviders = isAdmin
    ? offeredProviders
        .filter((type) => !present.has(type))
        .map((type) =>
          type === "atlassian-mcp" ? { type } : { type, callbackUrl: connectorCallbackUrl(type) },
        )
    : [];

  const downloadUrl = httpsHref(process.env.WELDALL_CLIENT_DOWNLOAD_URL);
  return {
    isAdmin,
    connectors,
    missingProviders,
    canUseApp: Boolean(scopeKeys),
    clientSignedIn,
    ...(downloadUrl && { downloadUrl }),
    done: clientSignedIn && usableForMe.some((c) => c.connectedByMe),
  };
}
