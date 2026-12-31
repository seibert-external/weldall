import { isDeepStrictEqual } from "node:util";
import { db, type MachineClientKey, type Prisma } from "@weldall/db";
import {
  PRIVATE_KEY_JWT_ASSERTION_TYPE,
  WeldallAuthError,
  consumeReplay,
  isSha256JwkThumbprint,
  verifyStrictDpop,
  type ReplayStore,
} from "@weldall/sdk";
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK, type JWTPayload } from "jose";
import { WELDALL_TOKEN_ENDPOINT } from "./constants";

export const safeId = /^[A-Za-z0-9._:-]{1,128}$/;

/** What the caller's audit entry learns about the machine once its assertion is verified. */
export interface MachineAuthContext {
  actorId: string;
  actorType: string;
  clientId: string | null;
  kid: string | null;
}

export interface MachineAssertionProfile {
  typ: string;
  audience: string;
  /**
   * The key that must sign the DPoP proof: the machine's own, or the one that the assertion names
   * in `cnf`. A machine's own token always stays bound to the machine's key.
   */
  proofKey: "machine" | "assertion";
}

export const MACHINE_TOKEN_PROFILE: MachineAssertionProfile = {
  typ: "JWT",
  audience: WELDALL_TOKEN_ENDPOINT,
  proofKey: "machine",
};

export interface AuthenticatedMachine {
  id: string;
  clientId: string;
  key: MachineClientKey;
  claims: JWTPayload;
  /** Thumbprint of the key that signed the DPoP proof. */
  proofJkt: string;
}

export interface LockedMachine {
  clientId: string;
  keyId: string;
  federationSubject: string | null;
  thumbprint: string;
  publicJwk: Prisma.JsonValue;
}

export function requiredParameter(form: FormData, name: string): string {
  const value = form.get(name);
  if (typeof value !== "string" || !value)
    throw new WeldallAuthError("invalid_request", `missing ${name}`);
  return value;
}

export function machineCredentials(form: FormData): { clientId: string; assertion: string } {
  const clientId = requiredParameter(form, "client_id");
  if (!safeId.test(clientId) || clientId === "weldall-cli")
    throw new WeldallAuthError("invalid_client");
  if (requiredParameter(form, "client_assertion_type") !== PRIVATE_KEY_JWT_ASSERTION_TYPE)
    throw new WeldallAuthError("invalid_client");
  return { clientId, assertion: requiredParameter(form, "client_assertion") };
}

/** private_key_jwt plus DPoP, each usable once. Reads no more than the machine and its key. */
export async function authenticateMachine({
  request,
  clientId,
  assertion,
  context,
  replay,
  profile,
}: {
  request: Request;
  clientId: string;
  assertion: string;
  context: MachineAuthContext;
  replay: ReplayStore;
  profile: MachineAssertionProfile;
}): Promise<AuthenticatedMachine> {
  let kid: string;
  try {
    const header = decodeProtectedHeader(assertion);
    if (
      header.alg !== "ES256" ||
      header.typ !== profile.typ ||
      header.crit ||
      typeof header.kid !== "string" ||
      !safeId.test(header.kid)
    )
      throw new Error("header");
    kid = header.kid;
  } catch {
    throw new WeldallAuthError("invalid_client");
  }

  // Consume replay markers before opening the issuance transaction.
  // This preserves them across later policy denials, audit failures, and rollbacks.
  const authenticatedClient = await db.machineClient.findUnique({
    where: { clientId },
    include: { keys: { where: { kid } } },
  });
  const authenticatedKey = authenticatedClient?.keys[0];
  if (
    !authenticatedClient ||
    !authenticatedClient.enabled ||
    authenticatedClient.deactivatedAt ||
    !authenticatedKey
  )
    throw new WeldallAuthError("invalid_client");

  let claims: JWTPayload;
  try {
    ({ payload: claims } = await jwtVerify(
      assertion,
      await importJWK(authenticatedKey.publicJwk as JWK, "ES256"),
      {
        algorithms: ["ES256"],
        issuer: clientId,
        subject: clientId,
        audience: profile.audience,
        requiredClaims: ["iss", "sub", "aud", "iat", "exp", "jti"],
        maxTokenAge: "60s",
        clockTolerance: 5,
      },
    ));
  } catch {
    throw new WeldallAuthError("invalid_client");
  }
  if (
    claims.aud !== profile.audience ||
    !Number.isInteger(claims.iat) ||
    !Number.isInteger(claims.exp) ||
    (claims.exp as number) <= (claims.iat as number) ||
    (claims.exp as number) - (claims.iat as number) > 60 ||
    typeof claims.jti !== "string" ||
    !claims.jti ||
    claims.jti.length > 128 ||
    authenticatedKey.revokedAt !== null
  )
    throw new WeldallAuthError("invalid_client");

  context.actorId = authenticatedClient.clientId;
  context.actorType = "machine";
  context.clientId = authenticatedClient.clientId;
  context.kid = authenticatedKey.kid;

  const expectedJkt =
    profile.proofKey === "machine"
      ? authenticatedKey.thumbprint
      : namedKey(claims, authenticatedKey.thumbprint);
  const proof = request.headers.get("dpop");
  if (!proof || proof.includes(",")) throw new WeldallAuthError("invalid_dpop_proof");
  const { jkt } = await verifyStrictDpop(proof, {
    method: "POST",
    url: WELDALL_TOKEN_ENDPOINT,
    replay,
    expectedJkt,
  });
  await consumeReplay(
    replay,
    "machine-assertion",
    `${authenticatedClient.clientId}:${claims.jti}`,
    new Date(((claims.exp as number) + 6) * 1_000),
    { code: "invalid_client", message: "client assertion was already used" },
  );
  return {
    id: authenticatedClient.id,
    clientId: authenticatedClient.clientId,
    key: authenticatedKey,
    claims,
    proofJkt: jkt,
  };
}

/** The key that the assertion names in `cnf`. It must not be the machine's own. */
function namedKey(claims: JWTPayload, machineJkt: string): string {
  const jkt = (claims.cnf as { jkt?: unknown } | null | undefined)?.jkt;
  if (!isSha256JwkThumbprint(jkt) || jkt === machineJkt)
    throw new WeldallAuthError("invalid_request", "the assertion must name a key of its own");
  return jkt;
}

/** The machine and its key as stored now, held until the transaction ends. */
export async function lockMachineIdentity(
  tx: Prisma.TransactionClient,
  machine: AuthenticatedMachine,
): Promise<LockedMachine> {
  // These row locks establish a total order with client, key, access-policy, and resource
  // lifecycle writes. If a lifecycle change commits first, the state below is read after it;
  // if issuance locks first, that token commits before the lifecycle change can commit.
  const lockedIdentity = await tx.$queryRaw<LockedMachine[]>`
    SELECT c."id" AS "clientId", c."federationSubject", k."id" AS "keyId", k."thumbprint", k."publicJwk"
    FROM "MachineClient" c
    JOIN "MachineClientKey" k ON k."machineClientId" = c."id"
    WHERE c."clientId" = ${machine.clientId} AND k."kid" = ${machine.key.kid}
    AND c."enabled" AND c."deactivatedAt" IS NULL AND k."revokedAt" IS NULL
    FOR SHARE OF c, k
  `;
  if (lockedIdentity.length !== 1) throw new WeldallAuthError("invalid_client");
  const locked = lockedIdentity[0]!;

  if (
    locked.clientId !== machine.id ||
    locked.keyId !== machine.key.id ||
    locked.thumbprint !== machine.key.thumbprint ||
    !isDeepStrictEqual(locked.publicJwk, machine.key.publicJwk)
  )
    throw new WeldallAuthError("invalid_client");
  return locked;
}
