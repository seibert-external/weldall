import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { McpBoundaryError, canonicalScopes, mcpServerConfigSchema } from "@weldall/sdk/mcp";
import { ConnectorError, ProviderTokenError } from "../../errors";
import type { ConnectorProvider, ProviderGrant, RegisteredClient } from "../../provider";
import {
  beginMcpAuthorization,
  createMcpOAuthFetch,
  exchangeMcpTokens,
  oauthTokenSchema,
  registerMcpClient,
  type McpOAuthServer,
  type McpTokenSet,
} from "./oauth";

const secretsSchema = z.strictObject({
  clientSecret: z.string().min(1).max(4096).optional(),
});
const scopesSchema = z.array(z.string().max(200)).max(40).transform(canonicalScopes);
const selectionSchema = z.strictObject({ scopes: scopesSchema });
const credentialsSchema = z.strictObject({
  kind: z.literal("oauth"),
  accessToken: oauthTokenSchema,
  refreshToken: oauthTokenSchema.optional(),
  expiresAt: z.number().finite().optional(),
  clientId: z.string().min(1).max(2048),
  issuer: z.string().url(),
  grantedScopes: scopesSchema,
});
const grantSchema = z.strictObject({
  kind: z.literal("oauth"),
  resource: z.string().url(),
  issuer: z.string().url(),
  scopes: scopesSchema,
});
type Credentials = z.infer<typeof credentialsSchema>;

const parseConfig = (value: unknown) => mcpServerConfigSchema.parse(value);
const server = (config: unknown): McpOAuthServer => ({
  provider: "mcp",
  resource: parseConfig(config).url,
  authorizationServer: parseConfig(config).authorizationServer,
  fetchFn: createMcpOAuthFetch(),
});
const identity = (config: unknown) => {
  const { url, clientId, authorizationServer } = parseConfig(config);
  return `${url}\n${clientId ?? ""}\n${authorizationServer ?? ""}`;
};
/** Token endpoint authentication: the admin-entered secret, or what registration returned. A
 * secret saved without a client ID is never used. */
const clientAuth = (config: unknown, secrets: unknown, registration?: RegisteredClient) =>
  parseConfig(config).clientId
    ? { clientSecret: secretsSchema.parse(secrets).clientSecret }
    : {
        clientSecret: registration?.clientSecret,
        tokenEndpointAuthMethod: registration?.tokenEndpointAuthMethod,
      };
/** The admin-approved scopes are the whole selection; owners cannot widen or narrow them. */
function validateSelection(config: unknown, value: unknown) {
  const selection = selectionSchema.parse(value);
  if (!isDeepStrictEqual(selection.scopes, parseConfig(config).scopes))
    throw new ConnectorError("invalid_selection", "Select only offered MCP permissions.");
  return selection;
}
const grantFor = (config: unknown, credentials: Credentials) =>
  grantSchema.parse({
    kind: "oauth",
    resource: parseConfig(config).url,
    issuer: credentials.issuer,
    scopes: credentials.grantedScopes,
  });
function toCredentials(token: McpTokenSet) {
  const parsed = credentialsSchema.safeParse({
    kind: "oauth",
    accessToken: token.accessToken,
    ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
    ...(token.expiresIn ? { expiresAt: Date.now() + token.expiresIn * 1000 } : {}),
    clientId: token.clientId,
    issuer: token.issuer,
    grantedScopes: token.grantedScopes,
  });
  return parsed.success ? parsed.data : undefined;
}

/** Any remote MCP server (Streamable HTTP) with OAuth per the MCP authorization spec. Weldall
 * cannot see which upstream account a user signs in with, so the connection identity is the
 * authorization server, and Weldall stores no upstream profile data.
 */
export const mcpServerProvider: ConnectorProvider = {
  type: "mcp",
  ownService: true,
  registration: {
    binding: ({ callbackUrl, config }) =>
      createHash("sha256")
        .update(`${identity(config)}\n${callbackUrl}`)
        .digest("hex"),
    register: async ({ callbackUrl, config }) => {
      const { clientId } = parseConfig(config);
      if (clientId) return { clientId };
      return registerMcpClient(server(config), { callbackUrl, clientName: "Weldall" });
    },
  },
  parseConfiguration: parseConfig,
  parseSecrets: (value) => secretsSchema.parse(value),
  getConfigurationIdentity: identity,
  describeSetup({ config, previousSelection }) {
    const { scopes } = parseConfig(config);
    return {
      scopes: scopes.map((id) => ({
        id,
        label: id,
        description: "Set by your administrator.",
        group: "MCP server",
        required: true,
      })),
      defaultScopes: scopes,
      // The setup page submits this selection back unchanged.
      ...(previousSelection === undefined ? {} : { selection: { scopes } }),
    };
  },
  describeConnection({ selection, grant }) {
    const approved = grantSchema.parse(grant);
    return {
      selectedScopes: selectionSchema.parse(selection).scopes,
      grantedScopes: approved.scopes,
      scopeLabels: Object.fromEntries(approved.scopes.map((s) => [s, s])),
      details: [
        { label: "MCP server", value: approved.resource },
        { label: "Authorization server", value: approved.issuer },
      ],
      usage: {
        instructions: ["Use this connection with weldall mcp commands, not REST requests."],
        examples: [],
      },
    };
  },
  buildInitialSelection: ({ config }) => ({ scopes: parseConfig(config).scopes }),
  validateSetupInput: ({ config, value }) => validateSelection(config, value),
  async beginAuthorization({ config, secrets, selection, callbackUrl, registration }) {
    if (!registration)
      throw new ConnectorError("registration_required", "MCP client is unavailable.", 503);
    return beginMcpAuthorization(server(config), {
      client: { clientId: registration.clientId, ...clientAuth(config, secrets, registration) },
      callbackUrl,
      scopes: validateSelection(config, selection).scopes,
    });
  },
  async completeAuthorization({
    config,
    secrets,
    selection,
    callback,
    callbackUrl,
    attempt,
    registration,
  }) {
    const result = await exchangeMcpTokens(server(config), {
      scopes: validateSelection(config, selection).scopes,
      ...clientAuth(config, secrets, registration),
      code: callback.get("code") ?? "",
      callbackUrl,
      attempt,
      toCredentials,
      toGrant: (credentials) => grantFor(config, credentials),
    });
    return {
      credentials: result.credentials,
      grant: result.grant as ProviderGrant<typeof result.grant>,
      accountId: result.grant.issuer,
      accountName: new URL(result.grant.resource).hostname,
    };
  },
  parseCredentials: (value) => credentialsSchema.parse(value),
  parseGrant: (value) => grantSchema.parse(value) as ProviderGrant<z.infer<typeof grantSchema>>,
  needsRefresh: (value) => {
    const { expiresAt } = credentialsSchema.parse(value);
    return expiresAt !== undefined && expiresAt <= Date.now() + 60_000;
  },
  async refreshCredentials({ config, selection, secrets, credentials, registration }) {
    const previous = credentialsSchema.parse(credentials);
    // Without a refresh token the user has to sign in again once the access token expires.
    if (!previous.refreshToken) throw new ProviderTokenError({ authorizationLost: true });
    const result = await exchangeMcpTokens(server(config), {
      scopes: validateSelection(config, selection).scopes,
      ...clientAuth(config, secrets, registration),
      previous: { ...previous, refreshToken: previous.refreshToken },
      toCredentials,
      toGrant: (next) => grantFor(config, next),
    });
    return { ...result, grant: result.grant as ProviderGrant<typeof result.grant> };
  },
  async ensureGrantCurrent({ config, selection, credentials, previousGrant }) {
    validateSelection(config, selection);
    const current = grantFor(config, credentialsSchema.parse(credentials));
    if (!isDeepStrictEqual(current, grantSchema.parse(previousGrant)))
      throw new ConnectorError("grant_mismatch", "MCP grant no longer matches the connection.");
    return current as ProviderGrant<typeof current>;
  },
  async disconnectGrant() {
    return { status: "unsupported" };
  },
  resolveUpstreamUrl() {
    throw new ConnectorError("invalid_target", "Use MCP operations for this connection.");
  },
  buildUpstreamRequest() {
    throw new ConnectorError("invalid_target", "Use MCP operations for this connection.");
  },
  mcp: {
    getEndpoint: (config) => new URL(parseConfig(config).url),
    validateEndpoint({ endpoint, config }) {
      if (endpoint.href !== parseConfig(config).url)
        throw new ConnectorError("invalid_target", "MCP endpoint does not match the connector.");
    },
    buildAuthenticatedRequest({ credentials, method, headers, body, signal }) {
      const output = new Headers(headers);
      output.set("authorization", `Bearer ${credentialsSchema.parse(credentials).accessToken}`);
      return {
        method,
        headers: output,
        ...(body === undefined ? {} : { body }),
        signal,
        redirect: "error",
      };
    },
    assertSafeResult(value, credentials) {
      const { accessToken, refreshToken } = credentialsSchema.parse(credentials);
      const output = JSON.stringify(value);
      if (
        [accessToken, refreshToken].some(
          (secret) => secret && output.includes(JSON.stringify(secret).slice(1, -1)),
        )
      )
        throw new McpBoundaryError("upstream_protocol_error");
    },
  },
};
