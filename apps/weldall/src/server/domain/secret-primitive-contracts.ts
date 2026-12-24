import { z } from "zod";
import { mcpConnectorKeySchema } from "@weldall/sdk/mcp";
import { providerConfigSchema } from "../auth/oidc-config";
import { scopeKeySchema } from "../policy/scope-key";

export const SECRET_PRIMITIVES_FEATURE = "iac-ui-secrets-v1";
export const secretSections = ["sharedConnections", "groupProviders", "loginProviders"] as const;
export const publicLoginConfigSchema = providerConfigSchema.omit({ clientSecret: true });
export const loginProviderConfigSchema = publicLoginConfigSchema
  .extend({
    id: z.uuid(),
    enabled: z.boolean(),
  })
  // Only when on: a default would change the manifest digest that older CLIs compute themselves.
  .transform(({ requireLoginPermission, ...config }) => ({
    ...config,
    ...(requireLoginPermission ? { requireLoginPermission: true as const } : {}),
  }));
const groupProviderIdentity = {
  key: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,119}$/),
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean(),
};
/** A Microsoft Entra object ID (tenant, application, user or group), normalized to lowercase. */
export const entraObjectIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "Use a GUID");
export const groupProviderConfigSchema = z.discriminatedUnion("adapterType", [
  z.strictObject({
    ...groupProviderIdentity,
    adapterType: z.literal("management-api-v1"),
    baseUrl: z.url().refine((value) => {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && value === url.origin;
    }, "Use a canonical HTTPS origin"),
  }),
  z.strictObject({
    ...groupProviderIdentity,
    adapterType: z.literal("entra-id"),
    tenantId: entraObjectIdSchema,
    clientId: entraObjectIdSchema,
  }),
]);
export type GroupProviderConfig = z.output<typeof groupProviderConfigSchema>;
/** Entra ID providers always call Microsoft Graph; the column records that real destination. */
const ENTRA_ID_GRAPH_ORIGIN = "https://graph.microsoft.com";

export function groupProviderColumns(
  config: GroupProviderConfig,
): GroupProviderConfig & { baseUrl: string; tenantId: string | null; clientId: string | null } {
  switch (config.adapterType) {
    case "management-api-v1":
      return { ...config, tenantId: null, clientId: null };
    case "entra-id":
      return { ...config, baseUrl: ENTRA_ID_GRAPH_ORIGIN };
  }
}

/** Where the stored credential is sent. Changing it requires a replacement credential. */
export function groupProviderDestination(row: {
  baseUrl: string;
  tenantId?: string | null;
  clientId?: string | null;
}): string {
  return [row.baseUrl, row.tenantId ?? "", row.clientId ?? ""].join(" ");
}
export const sharedSelectionSchema = z.strictObject({
  kind: z.literal("service-account-api-key"),
  cloudIds: z
    .array(z.uuid())
    .max(100)
    .transform((ids) => [...new Set(ids)].sort()),
});
export const sharedConnectionConfigSchema = z.strictObject({
  key: mcpConnectorKeySchema,
  connectorKey: mcpConnectorKeySchema,
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean(),
  useScopes: z
    .array(scopeKeySchema)
    .min(1)
    .max(100)
    .transform((keys) => [...new Set(keys)].sort()),
  credentialManagerEmail: z.string().trim().toLowerCase().email().max(320),
  serviceAccountLabel: z.string().trim().min(1).max(200),
  provider: sharedSelectionSchema,
});

export function publicGroupProvider(row: {
  key: string;
  name: string;
  adapterType: string;
  baseUrl: string;
  tenantId: string | null;
  clientId: string | null;
  enabled: boolean;
}): GroupProviderConfig {
  const { key, name, adapterType, baseUrl, tenantId, clientId, enabled } = row;
  return groupProviderConfigSchema.parse(
    adapterType === "entra-id"
      ? { key, name, adapterType, tenantId, clientId, enabled }
      : { key, name, adapterType, baseUrl, enabled },
  );
}
export function publicLoginProvider(row: {
  id: string;
  name: string;
  buttonLabel: string;
  buttonColor: string;
  sortOrder: number;
  issuer: string;
  discoveryUrl: string | null;
  clientId: string;
  tokenEndpointAuthMethod: string;
  scopes: string[];
  allowedEmailDomains: string[];
  requireLoginPermission: boolean;
  enabled: boolean;
}) {
  const {
    id,
    name,
    buttonLabel,
    buttonColor,
    sortOrder,
    issuer,
    discoveryUrl,
    clientId,
    tokenEndpointAuthMethod,
    scopes,
    allowedEmailDomains,
    requireLoginPermission,
    enabled,
  } = row;
  return loginProviderConfigSchema.parse({
    id,
    name,
    buttonLabel,
    buttonColor,
    sortOrder,
    issuer,
    ...(discoveryUrl ? { discoveryUrl } : {}),
    clientId,
    tokenEndpointAuthMethod,
    scopes,
    allowedEmailDomains,
    requireLoginPermission,
    enabled,
  });
}
export function publicSharedConnection(row: {
  key: string | null;
  name: string;
  enabled: boolean;
  accountName: string;
  providerSelection: unknown;
  connector: { key: string };
  owner: { email: string };
  useScopes: { scope: { key: string } }[];
}) {
  return sharedConnectionConfigSchema.parse({
    key: row.key,
    name: row.name,
    enabled: row.enabled,
    connectorKey: row.connector.key,
    credentialManagerEmail: row.owner.email,
    serviceAccountLabel: row.accountName,
    provider: row.providerSelection,
    useScopes: row.useScopes.map(({ scope }) => scope.key),
  });
}

export function sameLoginAuthority(
  a: z.output<typeof loginProviderConfigSchema>,
  b: z.output<typeof loginProviderConfigSchema>,
) {
  return (
    a.issuer === b.issuer &&
    a.discoveryUrl === b.discoveryUrl &&
    a.clientId === b.clientId &&
    a.tokenEndpointAuthMethod === b.tokenEndpointAuthMethod &&
    JSON.stringify(a.scopes) === JSON.stringify(b.scopes) &&
    JSON.stringify(a.allowedEmailDomains) === JSON.stringify(b.allowedEmailDomains) &&
    a.requireLoginPermission === b.requireLoginPermission
  );
}
