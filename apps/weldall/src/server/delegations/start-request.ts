import { db } from "@weldall/db";
import { DELEGATION_REQUEST_TYP } from "@weldall/sdk";
import { mcpConnectorKeySchema } from "@weldall/sdk/mcp";
import { compactVerify, decodeJwt, decodeProtectedHeader, importJWK, type JWK } from "jose";
import { z } from "zod";
import { HIDDEN_TEXT } from "../connectors/core/lease-calls";
import { ConnectorError } from "../connectors/errors";
import { WELDALL_ISSUER } from "../oauth/constants";
import { safeId } from "../oauth/machine-identity";
import { MAX_DELEGATION_DAYS } from "./contracts";

/** What a link carries through common proxies. It is reached long before the counts below. */
const MAX_LENGTH = 6_000;
const MAX_LIFETIME_SECONDS = 15 * 60;
const CLOCK_TOLERANCE_SECONDS = 5;

const isUnique = (values: readonly unknown[]) => new Set(values).size === values.length;

// Fields that Weldall does not know are refused where the person decides about them: the page could
// not show what they ask for.
const requestSchema = z
  .object({
    aud: z.literal(WELDALL_ISSUER),
    sub: z.string().min(1).max(191),
    iat: z.number().int(),
    exp: z.number().int(),
    jti: z.string().min(1).max(128),
    agent: z.strictObject({
      id: z.string().regex(safeId),
      title: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .refine((text) => !HIDDEN_TEXT.test(text)),
      definition_hash: z.string().regex(/^[a-f0-9]{64}$/),
    }),
    rights: z
      .array(
        z.strictObject({
          resource: z.string().min(1).max(2_000),
          scopes: z.array(z.string().min(1).max(160)).min(1).max(100).refine(isUnique),
        }),
      )
      .max(50)
      .refine((rights) => isUnique(rights.map(({ resource }) => resource)))
      .default([]),
    connectors: z.array(mcpConnectorKeySchema).max(50).refine(isUnique).default([]),
    days: z.number().int().min(1).max(MAX_DELEGATION_DAYS),
  })
  .refine(({ rights, connectors }) => rights.length + connectors.length > 0);
export type StartRequest = z.output<typeof requestSchema>;

/** One answer for every defect: the person can only ask the service for another link. */
const invalidLink = () =>
  new ConnectorError(
    "invalid_request",
    "This link is not valid. Ask the service that runs the agent for a new one.",
  );

/**
 * Verifies the request in a link that an agent service gave to a person. An expired one is still
 * returned, because the person may open the link again to see what they decided.
 */
export async function verifyStartRequest(
  jwt: string,
): Promise<{ machine: { id: string; clientId: string }; claims: StartRequest; expired: boolean }> {
  if (jwt.length > MAX_LENGTH) throw invalidLink();
  let clientId: string;
  let kid: string;
  try {
    const header = decodeProtectedHeader(jwt);
    const { iss } = decodeJwt(jwt);
    if (
      header.alg !== "ES256" ||
      header.typ !== DELEGATION_REQUEST_TYP ||
      header.crit ||
      typeof header.kid !== "string" ||
      typeof iss !== "string"
    )
      throw invalidLink();
    [clientId, kid] = [iss, header.kid];
  } catch {
    throw invalidLink();
  }

  const key = await db.machineClientKey.findFirst({
    where: {
      kid,
      revokedAt: null,
      client: { clientId, enabled: true, deactivatedAt: null },
    },
    select: { publicJwk: true, client: { select: { id: true, clientId: true } } },
  });
  if (!key) throw invalidLink();

  let claims: StartRequest;
  try {
    const { payload } = await compactVerify(jwt, await importJWK(key.publicJwk as JWK, "ES256"), {
      algorithms: ["ES256"],
    });
    claims = requestSchema.parse(JSON.parse(new TextDecoder().decode(payload)));
  } catch {
    throw invalidLink();
  }
  const now = Math.floor(Date.now() / 1_000);
  if (
    claims.iat > now + CLOCK_TOLERANCE_SECONDS ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > MAX_LIFETIME_SECONDS
  )
    throw invalidLink();
  return { machine: key.client, claims, expired: claims.exp <= now };
}
