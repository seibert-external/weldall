import { randomUUID } from "node:crypto";
import type { JWK } from "jose";
import { WeldallAuthError } from "./errors.js";
import {
  absoluteUrl,
  grantAddresses,
  postAssertionGrant,
  signAsMachine,
  uniqueTokens,
  type MachineCredentials,
} from "./machine-grant.js";

export { PRIVATE_KEY_JWT_ASSERTION_TYPE } from "./machine-grant.js";
export const MACHINE_TOKEN_TYP = "weldall-machine+jwt";
export const MACHINE_TOKEN_LIFETIME_SECONDS = 300;
export const WORKLOAD_FEDERATION_GRANT = "urn:weldall:grant-type:workload-federation";
export const WORKLOAD_FEDERATION_FEATURE = "workload-federation-v1";
export const FEDERATION_SUBJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,126}$/;

export function isWorkloadAudience(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 2000 &&
    !/[^\x21-\x7e]/.test(value)
  );
}

export async function createMachineClientAssertion(input: {
  clientId: string;
  tokenEndpoint: string;
  kid: string;
  privateJwk: JWK;
  now?: number;
  jti?: string;
}): Promise<string> {
  const tokenEndpoint = absoluteUrl(input.tokenEndpoint, "tokenEndpoint", false).toString();
  const now = input.now ?? Math.floor(Date.now() / 1_000);
  return signAsMachine(
    { aud: tokenEndpoint, iat: now, exp: now + 60, jti: input.jti ?? randomUUID() },
    { ...input, typ: "JWT" },
  );
}

async function postMachineGrant(input: MachineCredentials, parameters: Record<string, string>) {
  const { tokenEndpoint } = grantAddresses(input);
  const { response, body } = await postAssertionGrant({
    tokenEndpoint,
    clientId: input.clientId,
    assertion: await createMachineClientAssertion({
      clientId: input.clientId,
      tokenEndpoint,
      kid: input.kid,
      privateJwk: input.key.privateJwk,
    }),
    proofKey: input.key,
    fetch: input.fetch,
    parameters,
  });
  if (!response.ok)
    throw new WeldallAuthError(
      typeof body?.error === "string" ? body.error : "server_error",
      "machine token request rejected",
      response.status,
    );
  return body;
}

export async function requestWorkloadIdentityToken(
  input: MachineCredentials & { audience: string },
): Promise<{ idToken: string; expiresIn: number }> {
  if (!isWorkloadAudience(input.audience)) throw new TypeError("invalid workload audience");
  const body = await postMachineGrant(input, {
    grant_type: WORKLOAD_FEDERATION_GRANT,
    audience: input.audience,
  });
  if (
    typeof body?.id_token !== "string" ||
    !body.id_token ||
    body.expires_in !== MACHINE_TOKEN_LIFETIME_SECONDS
  )
    throw new WeldallAuthError("server_error", "invalid workload identity token response", 500);
  return { idToken: body.id_token, expiresIn: body.expires_in };
}

export async function requestMachineToken(
  input: MachineCredentials & {
    resource: string;
    scopes: readonly string[];
  },
): Promise<{
  accessToken: string;
  tokenType: "DPoP";
  expiresIn: number;
  scope: string;
}> {
  const scopes = uniqueTokens(input.scopes, "scopes");
  if (!scopes.length) throw new TypeError("at least one scope is required");
  const resource = absoluteUrl(input.resource, "resource", false).toString();
  const body = await postMachineGrant(input, {
    grant_type: "client_credentials",
    resource,
    scope: scopes.join(" "),
  });
  if (
    typeof body?.access_token !== "string" ||
    body.token_type !== "DPoP" ||
    body.expires_in !== MACHINE_TOKEN_LIFETIME_SECONDS ||
    typeof body.scope !== "string"
  )
    throw new WeldallAuthError("server_error", "invalid machine token response", 500);
  return {
    accessToken: body.access_token,
    tokenType: "DPoP",
    expiresIn: body.expires_in,
    scope: body.scope,
  };
}
