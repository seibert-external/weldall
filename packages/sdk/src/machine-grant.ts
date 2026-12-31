import { SignJWT, importJWK, type JWK, type JWTPayload } from "jose";
import { createDpopProof } from "./dpop.js";
import type { DpopKeyPair } from "./types.js";

// What the grants of machines share. Not part of the package's interface.

export const PRIVATE_KEY_JWT_ASSERTION_TYPE =
  "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

export const identifierPattern = /^[A-Za-z0-9._:-]{1,128}$/;
export const digestPattern = /^[a-f0-9]{64}$/;
const scopePattern = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
const clientPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const kidPattern = /^[A-Za-z0-9._:-]{1,128}$/;

export function assertInput(condition: boolean, message: string): asserts condition {
  if (!condition) throw new TypeError(message);
}

export function uniqueTokens(values: readonly string[], label: string): string[] {
  if (
    !Array.isArray(values) ||
    values.some((value) => typeof value !== "string" || !scopePattern.test(value)) ||
    new Set(values).size !== values.length
  )
    throw new TypeError(`${label} must contain unique valid OAuth tokens`);
  return [...values];
}

export function absoluteUrl(value: string, label: string, originOnly: boolean): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${label} must be an absolute URL`);
  }
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))
    throw new TypeError(`${label} must use HTTPS`);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (originOnly && url.pathname !== "/")
  )
    throw new TypeError(`${label} must be an origin without credentials, path, query, or fragment`);
  return url;
}

export type MachineCredentials = {
  issuer: string;
  clientId: string;
  kid: string;
  key: DpopKeyPair;
  tokenEndpoint?: string;
  fetch?: typeof globalThis.fetch;
};

export function grantAddresses(input: Pick<MachineCredentials, "issuer" | "tokenEndpoint">) {
  const issuer = absoluteUrl(input.issuer, "issuer", true).origin;
  const tokenEndpoint = absoluteUrl(
    input.tokenEndpoint ?? `${issuer}/api/auth/oauth2/token`,
    "tokenEndpoint",
    false,
  ).toString();
  return { issuer, tokenEndpoint };
}

/** Signs a statement of the machine itself, the issuer of all of them, with its registered key. */
export async function signAsMachine(
  claims: JWTPayload & { aud: string; iat: number; exp: number; jti: string },
  input: { clientId: string; kid: string; privateJwk: JWK; typ: string; subject?: string },
): Promise<string> {
  if (!clientPattern.test(input.clientId)) throw new TypeError("invalid machine client ID");
  if (!kidPattern.test(input.kid)) throw new TypeError("invalid machine key ID");
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "ES256", typ: input.typ, kid: input.kid })
    .setIssuer(input.clientId)
    .setSubject(input.subject ?? input.clientId)
    .sign(await importJWK(input.privateJwk, "ES256"));
}

/** Presents the machine's assertion for a grant; `proofKey` signs the DPoP proof. */
export async function postAssertionGrant(input: {
  tokenEndpoint: string;
  clientId: string;
  assertion: string;
  proofKey: DpopKeyPair;
  fetch: typeof globalThis.fetch | undefined;
  parameters: Record<string, string>;
}): Promise<{ response: Response; body: Record<string, unknown> | null }> {
  const proof = await createDpopProof({
    ...input.proofKey,
    method: "POST",
    url: input.tokenEndpoint,
  });
  const response = await (input.fetch ?? globalThis.fetch)(input.tokenEndpoint, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/x-www-form-urlencoded", dpop: proof },
    body: new URLSearchParams({
      ...input.parameters,
      client_id: input.clientId,
      client_assertion_type: PRIVATE_KEY_JWT_ASSERTION_TYPE,
      client_assertion: input.assertion,
    }),
  });
  return {
    response,
    body: (await response.json().catch(() => null)) as Record<string, unknown> | null,
  };
}

/** The code with which Weldall itself refused a request, and the seconds to wait if it named them. */
export function refusalOf({ headers }: Response): { code?: string; retryAfter?: number } {
  const code = headers.get("x-weldall-error") ?? "";
  const retryAfter = headers.get("retry-after") ?? "";
  return {
    ...(/^[a-z_]{1,64}$/.test(code) && { code }),
    ...(/^\d{1,6}$/.test(retryAfter) && { retryAfter: Number(retryAfter) }),
  };
}
