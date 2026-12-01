import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { ProviderTokenError, RejectedProviderCredentials } from "../../errors";
import { readBoundedBody } from "../../core/transport";
import { canonicalizeScopes } from "./setup";

export const credentialsSchema = z
  .object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number(),
    grantedScopes: z.array(z.string()),
  })
  .strict();
type Credentials = z.infer<typeof credentialsSchema>;
interface MicrosoftClient {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

const authority = (tenantId: string) => `https://login.microsoftonline.com/${tenantId}`;
const graphPrefix = "https://graph.microsoft.com/";
const signInScopes = ["openid", "profile", "offline_access"];
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive().max(86400),
  token_type: z.string(),
  scope: z.string().optional(),
  id_token: z.string().optional(),
});
/** Exchanges an authorization code or refresh token through the tenant's token endpoint. */
async function exchangeMicrosoftToken({
  client,
  parameters,
}: {
  client: MicrosoftClient;
  parameters: Record<string, string>;
}) {
  const signal = AbortSignal.timeout(10_000);
  const response = await fetch(`${authority(client.tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    body: new URLSearchParams({
      ...parameters,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    }),
    redirect: "error",
    signal,
  });
  const value = JSON.parse(
    Buffer.from(await readBoundedBody({ response, maximum: 64_000, signal })).toString("utf8"),
  ) as unknown;
  if (!response.ok)
    throw new ProviderTokenError({
      authorizationLost: z
        .object({ error: z.enum(["invalid_grant", "interaction_required", "consent_required"]) })
        .safeParse(value).success,
      retryable:
        // Entra client secrets expire; invalid_client does not invalidate refresh tokens.
        z
          .object({ error: z.enum(["temporarily_unavailable", "server_error", "invalid_client"]) })
          .safeParse(value).success || response.status === 429,
    });
  const parsed = tokenSchema.safeParse(value);
  if (!parsed.success || parsed.data.token_type.toLowerCase() !== "bearer")
    throw new ProviderTokenError({ authorizationLost: false });
  return parsed.data;
}
/** Builds the Microsoft consent URL used by the owner-facing connection setup flow. */
export function buildMicrosoftAuthorizationUrl({
  tenantId,
  clientId,
  redirectUri,
  state,
  nonce,
  challenge,
  selected,
}: {
  tenantId: string;
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  challenge: string;
  selected: string[];
}) {
  const url = new URL(`${authority(tenantId)}/oauth2/v2.0/authorize`);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    response_mode: "query",
    scope: selected.join(" "),
    // prompt=consent would ask users for consent even where an administrator already granted it.
    prompt: "select_account",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}
/** Entra may prefix Graph permissions and omit sign-in scopes; unexpected permissions stay and fail the grant check. */
function parseGrantedScopes(scope: string) {
  return canonicalizeScopes([
    ...signInScopes,
    ...scope
      .split(" ")
      .map((value) => (value.startsWith(graphPrefix) ? value.slice(graphPrefix.length) : value))
      .filter((value) => value && value !== "email"),
  ]);
}
/** Converts Microsoft's token response into Weldall's encrypted credential payload. */
function buildMicrosoftCredentials({
  value,
  refreshToken,
  priorScopes = [],
}: {
  value: z.infer<typeof tokenSchema>;
  refreshToken: string;
  priorScopes?: string[];
}): Credentials {
  return {
    accessToken: value.access_token,
    refreshToken,
    expiresAt: Date.now() + value.expires_in * 1000,
    grantedScopes: value.scope === undefined ? priorScopes : parseGrantedScopes(value.scope),
  };
}
/** Completes Microsoft OAuth and verifies the selected account before Weldall stores credentials. */
export async function completeMicrosoftAuthorization({
  client,
  input,
}: {
  client: MicrosoftClient;
  input: {
    code: string;
    redirectUri: string;
    nonce: string;
    verifier: string;
  };
}) {
  const value = await exchangeMicrosoftToken({
    client,
    parameters: {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.verifier,
    },
  });
  try {
    if (!value.refresh_token || !value.id_token)
      throw new ProviderTokenError({ authorizationLost: true });
    const { payload } = await jwtVerify(
      value.id_token,
      createRemoteJWKSet(new URL(`${authority(client.tenantId)}/discovery/v2.0/keys`)),
      {
        algorithms: ["RS256"],
        audience: client.clientId,
        issuer: `${authority(client.tenantId)}/v2.0`,
        // No maxTokenAge: Entra documents iat as the authentication time, which SSO may predate.
        requiredClaims: ["iss", "aud", "exp", "iat", "nonce", "tid", "oid"],
        clockTolerance: 5,
      },
    );
    if (
      payload.nonce !== input.nonce ||
      payload.tid !== client.tenantId ||
      typeof payload.oid !== "string" ||
      !payload.oid ||
      // Display only: preferred_username is mutable and never identifies the account.
      typeof payload.preferred_username !== "string" ||
      payload.preferred_username.length > 320
    )
      throw new ProviderTokenError({ authorizationLost: true });
    return {
      accountId: payload.oid,
      accountName: payload.preferred_username,
      credentials: buildMicrosoftCredentials({ value, refreshToken: value.refresh_token }),
    };
  } catch {
    throw new RejectedProviderCredentials({ reason: "identity_unverified", credentials: {} });
  }
}
/** Refreshes one connection's Microsoft credentials without expanding its persisted consent boundary. */
export async function refreshMicrosoftCredentials({
  client,
  previous,
}: {
  client: MicrosoftClient;
  previous: Credentials;
}) {
  const value = await exchangeMicrosoftToken({
    client,
    parameters: {
      grant_type: "refresh_token",
      refresh_token: previous.refreshToken,
      scope: previous.grantedScopes.join(" "),
    },
  });
  return buildMicrosoftCredentials({
    value,
    refreshToken: value.refresh_token ?? previous.refreshToken,
    priorScopes: previous.grantedScopes,
  });
}
