import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthServerInfo,
  registerClient,
  startAuthorization,
  exchangeAuthorization,
  refreshAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  InvalidGrantError,
  InvalidClientError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { canonicalScopes } from "@weldall/sdk/mcp";
import { createPinnedFetch } from "../../core/secure-fetch";
import { logger } from "../../../observability/logger";
import { ConnectorError, ProviderTokenError, RejectedProviderCredentials } from "../../errors";
import type { RegisteredClient } from "../../provider";

/** Remote MCP authorization (MCP spec: RFC 9728 resource metadata, RFC 8414 server metadata,
 * PKCE S256, RFC 8707 resource indicators, optional RFC 7591 registration). Every request goes
 * through the pinned public-IPv4 fetch. Presets such as Atlassian pin the discovered endpoints.
 */
export interface McpOAuthServer {
  /** Provider type, used only as a log label. */
  provider: string;
  resource: string;
  fetchFn: FetchLike;
  /** Fixed issuer for an admin-entered client; without it the MCP server's metadata names one. */
  authorizationServer?: string | undefined;
  /** Issuer that registered a client with a secret; no other one may receive that secret. */
  registeredIssuer?: string | undefined;
  verify?(input: {
    resourceMetadata: OAuthProtectedResourceMetadata | undefined;
    metadata: AuthorizationServerMetadata;
    scopes: string[];
  }): boolean;
}
export const oauthTokenSchema = z
  .string()
  .min(1)
  .max(32768)
  .regex(/^[\x21-\x7e]+$/);
const mcpAttemptSchema = z.strictObject({
  clientId: z.string().min(1).max(2048),
  codeVerifier: z.string().min(43).max(128),
  callbackUrl: z.string().url(),
  issuer: z.string().url().optional(),
});
/** Token fields every provider receives before it builds its own stored credential shape. */
export interface McpTokenSet {
  accessToken: string;
  refreshToken: string | undefined;
  expiresIn: number | undefined;
  clientId: string;
  issuer: string;
  grantedScopes: string[];
}

/** Metadata, token and registration requests: any public HTTPS host, bounded, no redirects. */
export function createMcpOAuthFetch(
  validateUrl: (url: URL, method: string) => void = () => {},
): FetchLike {
  return createPinnedFetch({
    maximumBytes: 128 * 1024,
    signal: AbortSignal.timeout(20_000),
    validateUrl,
  });
}

async function discoverMcpAuthorizationServer(server: McpOAuthServer, scopes: string[]) {
  const info = server.authorizationServer
    ? {
        authorizationServerUrl: server.authorizationServer,
        authorizationServerMetadata: await discoverAuthorizationServerMetadata(
          server.authorizationServer,
          { fetchFn: server.fetchFn },
        ),
        resourceMetadata: undefined,
      }
    : await discoverOAuthServerInfo(server.resource, { fetchFn: server.fetchFn });
  const metadata = info.authorizationServerMetadata;
  const resourceMetadata = info.resourceMetadata;
  if (
    !metadata ||
    // RFC 8414: the issuer must be the server the metadata came from, or the issuer pin means nothing.
    new URL(metadata.issuer).href !== new URL(info.authorizationServerUrl).href ||
    (server.registeredIssuer && server.registeredIssuer !== metadata.issuer) ||
    new URL(metadata.authorization_endpoint).protocol !== "https:" ||
    !metadata.code_challenge_methods_supported?.includes("S256") ||
    (resourceMetadata &&
      !checkResourceAllowed({
        requestedResource: server.resource,
        configuredResource: resourceMetadata.resource,
      })) ||
    (server.verify && !server.verify({ resourceMetadata, metadata, scopes }))
  )
    throw new ConnectorError(
      "provider_unavailable",
      "MCP OAuth metadata is missing or does not match the server.",
      502,
    );
  return {
    issuer: metadata.issuer,
    metadata,
    // Verbatim: some authorization servers compare it as a string, and URL would append a slash.
    resource: resourceMetadata?.resource ?? server.resource,
  };
}

/** Without a method, the SDK picks one the token endpoint supports. */
const clientInformation = (client: RegisteredClient): OAuthClientInformationMixed => ({
  client_id: client.clientId,
  client_secret: client.clientSecret,
  token_endpoint_auth_method: client.clientSecret ? client.tokenEndpointAuthMethod : "none",
  redirect_uris: [],
});

/** Asks for a public client. RFC 7591 lets the server substitute another token endpoint
 * authentication; a returned client secret is kept only for `client_secret_post` or
 * `client_secret_basic`, and the token endpoint then uses that method. */
export async function registerMcpClient(
  server: McpOAuthServer,
  input: { callbackUrl: string; clientName: string },
): Promise<RegisteredClient> {
  const { issuer, metadata } = await discoverMcpAuthorizationServer(server, []).catch((error) => {
    throw error instanceof ConnectorError
      ? error
      : new ConnectorError("provider_unavailable", "Could not read the MCP OAuth metadata.", 502);
  });
  if (!metadata.registration_endpoint)
    throw new ConnectorError(
      "registration_failed",
      "This MCP server does not offer client registration. An administrator must enter an OAuth client ID.",
      503,
    );
  try {
    const value = await registerClient(issuer, {
      metadata,
      fetchFn: server.fetchFn,
      clientMetadata: {
        client_name: input.clientName,
        redirect_uris: [input.callbackUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    });
    const method = value.token_endpoint_auth_method;
    if (method !== "none" && method !== "client_secret_post" && method !== "client_secret_basic")
      throw new ConnectorError(
        "registration_failed",
        "The MCP server registered a client that signs in to its token endpoint in a way Weldall does not support (only none, client_secret_post and client_secret_basic). An administrator must enter an OAuth client ID.",
        503,
      );
    const clientSecret = value.client_secret;
    if (
      (method !== "none" && (!clientSecret || clientSecret.length > 4096)) ||
      !value.client_id ||
      value.client_id.length > 2048 ||
      value.redirect_uris.length !== 1 ||
      value.redirect_uris[0] !== input.callbackUrl
    )
      throw new Error();
    // A secret issued alongside `none` is unused and never retained.
    return method === "none"
      ? { clientId: value.client_id }
      : { clientId: value.client_id, clientSecret, tokenEndpointAuthMethod: method, issuer };
  } catch (error) {
    if (error instanceof ConnectorError) throw error;
    throw new ConnectorError(
      "registration_failed",
      "MCP client registration failed. An administrator must review its state before retrying.",
      503,
    );
  }
}

export async function beginMcpAuthorization(
  server: McpOAuthServer,
  input: { clientId: string; callbackUrl: string; scopes: string[] },
) {
  try {
    const { issuer, metadata, resource } = await discoverMcpAuthorizationServer(
      server,
      input.scopes,
    );
    const state = randomBytes(32).toString("base64url");
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
      metadata,
      clientInformation: { client_id: input.clientId },
      redirectUrl: input.callbackUrl,
      ...(input.scopes.length ? { scope: input.scopes.join(" ") } : {}),
      state,
      resource,
    });
    return {
      state,
      url: authorizationUrl.href,
      attempt: mcpAttemptSchema.parse({
        clientId: input.clientId,
        codeVerifier,
        callbackUrl: input.callbackUrl,
        issuer,
      }),
    };
  } catch (error) {
    // Says what is wrong with an authorization server the administrator entered.
    if (error instanceof ConnectorError) throw error;
    throw new ConnectorError("provider_unavailable", "Could not start MCP authorization.", 502);
  }
}

/** Exchanges a code or refresh token. `toCredentials` builds the provider's stored shape;
 * `toGrant` checks identity and may advance the logged phase. Never logs thrown objects.
 */
export async function exchangeMcpTokens<Credentials extends { grantedScopes: string[] }, Grant>(
  server: McpOAuthServer,
  input: {
    scopes: string[];
    clientSecret?: string | undefined;
    tokenEndpointAuthMethod?: RegisteredClient["tokenEndpointAuthMethod"];
    callbackUrl?: string;
    code?: string;
    attempt?: unknown;
    previous?: {
      clientId: string;
      refreshToken: string;
      grantedScopes: string[];
      issuer?: string | undefined;
    };
    toCredentials(token: McpTokenSet): Credentials | undefined;
    toGrant(credentials: Credentials, setPhase: (phase: string) => void): Grant;
  },
) {
  const { previous } = input;
  const operation = previous ? "refresh" : "authorization";
  let phase = "discovery";
  let unexpectedScopeCount = 0;
  try {
    const { issuer, metadata, resource } = await discoverMcpAuthorizationServer(
      server,
      input.scopes,
    );
    phase = "attempt_validation";
    const attempt = previous ? undefined : mcpAttemptSchema.parse(input.attempt);
    if (attempt && attempt.callbackUrl !== input.callbackUrl) throw new Error();
    // Tokens and client secrets only go to the authorization server the user consented at.
    if ((previous?.issuer ?? attempt?.issuer ?? issuer) !== issuer) throw new Error();
    const client = clientInformation({
      clientId: previous?.clientId ?? attempt!.clientId,
      clientSecret: input.clientSecret,
      tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
    });
    phase = "token_request";
    const value = previous
      ? await refreshAuthorization(issuer, {
          metadata,
          clientInformation: client,
          refreshToken: previous.refreshToken,
          resource,
          fetchFn: server.fetchFn,
        })
      : await exchangeAuthorization(issuer, {
          metadata,
          clientInformation: client,
          authorizationCode: z.string().min(1).max(8192).parse(input.code),
          codeVerifier: attempt!.codeVerifier,
          redirectUri: input.callbackUrl!,
          resource,
          fetchFn: server.fetchFn,
        });
    phase = "token_response_validation";
    const parsed = z
      .object({
        access_token: oauthTokenSchema,
        refresh_token: oauthTokenSchema.optional(),
        token_type: z.string().refine((s) => s.toLowerCase() === "bearer"),
        expires_in: z.number().int().positive().max(31_536_000).optional(),
        scope: z.string().max(8192).optional(),
      })
      .safeParse(value);
    const credentials = parsed.success
      ? input.toCredentials({
          accessToken: parsed.data.access_token,
          refreshToken: parsed.data.refresh_token,
          expiresIn: parsed.data.expires_in,
          clientId: client.client_id,
          issuer,
          // An omitted refresh scope retains the previous grant, not all originally requested scopes.
          grantedScopes: canonicalScopes(
            parsed.data.scope === undefined
              ? (previous?.grantedScopes ?? input.scopes)
              : parsed.data.scope
                  .split(" ")
                  // GitHub separates granted scopes with commas, which may also be part of a scope.
                  .flatMap((scope) => (input.scopes.includes(scope) ? scope : scope.split(",")))
                  .filter(Boolean),
          ),
        })
      : undefined;
    if (credentials === undefined) throw new RejectedProviderCredentials({ credentials: value });
    const { grantedScopes } = credentials;
    try {
      phase = "scope_validation";
      // Without configured scopes the server chooses them; with them, nothing beyond is accepted.
      unexpectedScopeCount = input.scopes.length
        ? grantedScopes.filter((scope) => !input.scopes.includes(scope)).length
        : 0;
      if (unexpectedScopeCount) throw new Error();
      phase = "identity_validation";
      const grant = input.toGrant(credentials, (next) => {
        phase = next;
      });
      const missingScopes = canonicalScopes(
        input.scopes.filter((scope) => !grantedScopes.includes(scope)),
      );
      if (missingScopes.length)
        logger.warn(
          {
            event: "connector.oauth.scopes_reduced",
            provider: server.provider,
            operation,
            missingScopes,
            grantedScopeCount: grantedScopes.length,
          },
          "MCP server granted fewer scopes than requested; accepting the reduced grant",
        );
      return { credentials, grant };
    } catch {
      throw new RejectedProviderCredentials({ credentials });
    }
  } catch (error) {
    logger.error(
      {
        event: "connector.oauth.failed",
        provider: server.provider,
        operation,
        phase,
        failureReason:
          error instanceof RejectedProviderCredentials
            ? "credentials_rejected"
            : error instanceof InvalidGrantError
              ? "invalid_grant"
              : error instanceof InvalidClientError
                ? "invalid_client"
                : "provider_error",
        ...(phase === "scope_validation" ? { unexpectedScopeCount } : {}),
      },
      "MCP token exchange failed",
    );
    if (error instanceof RejectedProviderCredentials) throw error;
    throw new ProviderTokenError({
      authorizationLost: error instanceof InvalidGrantError || error instanceof InvalidClientError,
    });
  }
}
