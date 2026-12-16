import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import { z } from "zod";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { assertMcpJson } from "@weldall/sdk/mcp";
import { ConnectorError } from "../../errors";
import {
  beginMcpAuthorization,
  createMcpOAuthFetch,
  exchangeMcpTokens,
  oauthTokenSchema as token,
  registerMcpClient,
  type McpOAuthServer,
} from "../mcp/oauth";
import { ATLASSIAN_MCP as target } from "./config";

export const credentialsSchema = z.strictObject({
  kind: z.literal("oauth"),
  accessToken: token,
  refreshToken: token,
  expiresAt: z.number().finite(),
  clientId: z.string().min(1).max(2048),
  grantedScopes: z.array(z.string()).max(40),
});
export const grantSchema = z.strictObject({
  kind: z.literal("oauth"),
  resource: z.literal(target.resource),
  accountId: z.string().min(1).max(500),
  cloudId: z.string().uuid(),
  scopes: z.array(z.string()).max(40),
});

/** Exact provider-owned endpoints. No caller-supplied discovery/registration or token URL. */
export function createAtlassianOAuthFetch(): FetchLike {
  return createMcpOAuthFetch((url, method) => {
    const expected = [target.resourceMetadata, target.metadata].some(
      (endpoint) => endpoint === url.href,
    )
      ? "GET"
      : [target.token, target.registration].some((endpoint) => endpoint === url.href)
        ? "POST"
        : null;
    if (method !== expected)
      throw new ConnectorError("provider_unavailable", "Unsupported OAuth endpoint.", 502);
  });
}

/** The Atlassian preset of the generic MCP OAuth flow: every discovered value is pinned. */
const atlassian = (fetchFn: FetchLike): McpOAuthServer => ({
  provider: "atlassian-mcp",
  resource: target.resource,
  fetchFn,
  verify: ({ resourceMetadata: resource, metadata, scopes }) =>
    resource?.resource === target.resource &&
    resource.authorization_servers?.length === 1 &&
    resource.authorization_servers[0] === target.issuer &&
    scopes.every((s) => resource.scopes_supported?.includes(s)) &&
    metadata.issuer === target.issuer &&
    metadata.authorization_endpoint === target.authorization &&
    metadata.token_endpoint === target.token &&
    metadata.registration_endpoint === target.registration &&
    Boolean(metadata.token_endpoint_auth_methods_supported?.includes("none")),
});

export async function registerAtlassianMcpClient(
  callbackUrl: string,
  fetchFn = createAtlassianOAuthFetch(),
) {
  const { clientId, clientSecret } = await registerMcpClient(atlassian(fetchFn), {
    callbackUrl,
    clientName: "Weldall Atlassian MCP",
  });
  // The preset is pinned to a public client (see `registrationBinding`).
  if (clientSecret)
    throw new ConnectorError(
      "registration_failed",
      "Atlassian registered a client with a secret instead of a public client.",
      503,
    );
  return { clientId };
}
export const registrationBinding = (callbackUrl: string) =>
  createHash("sha256")
    .update(`${target.issuer}\n${target.resource}\n${callbackUrl}\nnone`)
    .digest("hex");

export async function beginAtlassianMcpAuthorization(
  input: { clientId: string; callbackUrl: string; scopes: string[] },
  fetchFn = createAtlassianOAuthFetch(),
) {
  return beginMcpAuthorization(atlassian(fetchFn), {
    client: { clientId: input.clientId },
    callbackUrl: input.callbackUrl,
    scopes: input.scopes,
  });
}

/** Claims are read only from tokens obtained directly from the pinned TLS token endpoint (or
 * its authenticated envelope). Never use this decoder to accept a caller-provided bearer token.
 * The system-account subject is not assumed to be the human Weldall identity.
 */
export function grantFromCredentials(value: unknown) {
  const credentials = credentialsSchema.parse(value);
  const claims = decodeJwt(credentials.accessToken);
  assertMcpJson(claims, 65536);
  const accountId = z.string().min(1).max(500).parse(claims.sub);
  const sites = new Set<string>();
  const scan = (value: unknown): void => {
    if (typeof value === "string") {
      const match = /^ari:cloud:[a-z0-9-]+::site\/([0-9a-f-]{36})$/i.exec(value);
      if (match) sites.add(z.string().uuid().parse(match[1]));
    } else if (value && typeof value === "object") Object.values(value).forEach(scan);
  };
  scan(claims);
  if (sites.size !== 1)
    throw new ConnectorError("grant_mismatch", "Atlassian MCP must grant exactly one site.");
  return grantSchema.parse({
    kind: "oauth",
    resource: target.resource,
    accountId,
    cloudId: [...sites][0],
    scopes: credentials.grantedScopes,
  });
}

export async function exchangeAtlassianMcpTokens(
  input: {
    scopes: string[];
    callbackUrl?: string;
    code?: string;
    attempt?: unknown;
    previous?: unknown;
  },
  fetchFn = createAtlassianOAuthFetch(),
) {
  const previous =
    input.previous === undefined ? undefined : credentialsSchema.parse(input.previous);
  return exchangeMcpTokens(atlassian(fetchFn), {
    scopes: input.scopes,
    ...(input.callbackUrl === undefined ? {} : { callbackUrl: input.callbackUrl }),
    ...(input.code === undefined ? {} : { code: input.code }),
    attempt: input.attempt,
    ...(previous ? { previous } : {}),
    toCredentials: (value) => {
      if (value.expiresIn === undefined || value.expiresIn > 86400) return undefined;
      const parsed = credentialsSchema.safeParse({
        kind: "oauth",
        accessToken: value.accessToken,
        refreshToken: value.refreshToken,
        expiresAt: Date.now() + value.expiresIn * 1000,
        clientId: value.clientId,
        grantedScopes: value.grantedScopes,
      });
      return parsed.success ? parsed.data : undefined;
    },
    toGrant: (credentials, setPhase) => {
      const grant = grantFromCredentials(credentials);
      if (previous) {
        setPhase("identity_continuity");
        const old = grantFromCredentials(previous);
        if (grant.accountId !== old.accountId || grant.cloudId !== old.cloudId) throw new Error();
      }
      return grant;
    },
  });
}
