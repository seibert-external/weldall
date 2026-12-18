import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { z } from "zod";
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
import { logger } from "../observability/logger";
import { effectiveScopesRequiringSystemScopeFor } from "../policy/resources";
import { WELDALL_CLIENT_ID, WELDALL_ISSUER } from "../oauth/constants";

export type ProviderType = ConnectorConfig["type"];

const clientDownloadsSchema = z
  .array(
    z.strictObject({
      os: z.enum(["mac", "windows", "linux"]),
      arch: z.string().min(1).max(32).optional(),
      label: z.string().min(1).max(80).optional(),
      url: z.string().refine((url) => httpsHref(url) !== null, "must be an https URL"),
    }),
  )
  .min(1)
  .max(10);
export type ClientDownload = z.infer<typeof clientDownloadsSchema>[number];

/** `WELDALL_CLIENT_DOWNLOADS`: per-platform links; an invalid value falls back to the single URL. */
export function parseClientDownloads(value: string | undefined): ClientDownload[] | undefined {
  if (!value) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    json = undefined;
  }
  const parsed = clientDownloadsSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  logger.warn("Ignoring invalid WELDALL_CLIENT_DOWNLOADS", {
    issues: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
  });
  return undefined;
}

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
    /** Admin-only: a Google client shared through a relay, which admins trust in Google Workspace. */
    googleTrustClientId?: string;
  }[];
  /** Providers an administrator has not configured; setup happens in Connectors. */
  missingProviders: { type: ProviderType }[];
  /** Admin-only: the redirect URL an own OAuth app per provider needs before Connectors. */
  redirectUrls: { type: OwnAppType; url: string }[];
  /** Without `weldall:login` the desktop app refuses the person, so onboarding cannot finish. */
  canUseApp: boolean;
  clientSignedIn: boolean;
  downloadUrl?: string;
  /** Per-platform downloads; when present they replace `downloadUrl` on `/start`. */
  downloads?: ClientDownload[];
  done: boolean;
};

/** Providers whose own OAuth app an administrator can register; MCP servers need none here. */
type OwnAppType = Exclude<ProviderType, "atlassian-mcp" | "mcp">;
const ownAppTypes: OwnAppType[] = ["microsoft", "atlassian", "google"];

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
    connectors = configured.map(({ id, config }) => ({
      key: config.key,
      name: config.name,
      type: config.type,
      enabled: config.enabled,
      usable: usableKeys.has(config.key),
      inUse: ready.some((connection) => connection.connectorId === id),
      connectedByMe: connectedKeys.has(config.key),
      ...(config.type === "atlassian-mcp" && { allowlistOrigin }),
      ...(config.type === "google" &&
        config.provider.redirectUri && { googleTrustClientId: config.provider.clientId }),
    }));
  }

  const present = new Set<ProviderType>(connectors.map((connector) => connector.type));
  if (atlassianTypes.some((type) => present.has(type))) {
    for (const type of atlassianTypes) present.add(type);
  }
  const missingProviders = isAdmin
    ? offeredProviders.filter((type) => !present.has(type)).map((type) => ({ type }))
    : [];

  const downloadUrl = httpsHref(process.env.WELDALL_CLIENT_DOWNLOAD_URL);
  const downloads = parseClientDownloads(process.env.WELDALL_CLIENT_DOWNLOADS);
  return {
    isAdmin,
    connectors,
    missingProviders,
    redirectUrls: isAdmin
      ? ownAppTypes.map((type) => ({ type, url: connectorCallbackUrl(type) }))
      : [],
    canUseApp: Boolean(scopeKeys),
    clientSignedIn,
    ...(downloadUrl && { downloadUrl }),
    ...(downloads && { downloads }),
    done: clientSignedIn && usableForMe.some((c) => c.connectedByMe),
  };
}
