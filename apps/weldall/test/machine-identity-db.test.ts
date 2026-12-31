import { randomUUID } from "node:crypto";
import { createDpopProof, generateEs256KeyPair, type DpopKeyPair } from "@weldall/sdk";
import { SignJWT, importJWK } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WELDALL_ISSUER, WELDALL_TOKEN_ENDPOINT } from "../src/server/oauth/constants.js";

process.env.POSTGRES_URL ??= "postgresql://postgres@localhost:5433/postgres";

const clientId = `agent-runner-${randomUUID()}`;
const kid = "current";
let machineKey: DpopKeyPair;
let runKey: DpopKeyPair;

const profile = {
  typ: "client-authentication+jwt",
  audience: WELDALL_ISSUER,
  proofKey: "assertion",
} as const;

beforeAll(async () => {
  machineKey = await generateEs256KeyPair();
  runKey = await generateEs256KeyPair();
  const { db } = await import("@weldall/db");
  await db.machineClient.create({
    data: {
      clientId,
      name: "Agent runner",
      createdBy: "test",
      updatedBy: "test",
      keys: {
        create: {
          kid,
          thumbprint: machineKey.jkt,
          publicJwk: machineKey.publicJwk as object,
          createdBy: "test",
        },
      },
    },
  });
});

afterAll(async () => {
  const { db } = await import("@weldall/db");
  await db.machineClient.deleteMany({ where: { clientId } });
  await db.$disconnect();
});

async function authenticate(input: {
  claims?: Record<string, unknown>;
  proofBy: DpopKeyPair;
  typ?: string;
  audience?: string;
  machineToken?: boolean;
}) {
  const { authenticateMachine, MACHINE_TOKEN_PROFILE } =
    await import("../src/server/oauth/machine-identity.js");
  const { postgresReplayStore } = await import("../src/server/oauth/replay.js");
  const used = input.machineToken ? MACHINE_TOKEN_PROFILE : profile;
  const now = Math.floor(Date.now() / 1_000);
  const assertion = await new SignJWT(input.claims ?? {})
    .setProtectedHeader({ alg: "ES256", typ: input.typ ?? used.typ, kid })
    .setIssuer(clientId)
    .setSubject(clientId)
    .setAudience(input.audience ?? used.audience)
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .setJti(randomUUID())
    .sign(await importJWK(machineKey.privateJwk, "ES256"));
  return authenticateMachine({
    request: new Request(WELDALL_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        dpop: await createDpopProof({
          ...input.proofBy,
          method: "POST",
          url: WELDALL_TOKEN_ENDPOINT,
        }),
      },
    }),
    clientId,
    assertion,
    context: { actorId: "anonymous", actorType: "anonymous", clientId: null, kid: null },
    replay: postgresReplayStore,
    profile: used,
  });
}

describe("machine assertions that name the key of the proof", () => {
  it("accepts a proof made with the named key and returns the verified claims", async () => {
    const claims = { cnf: { jkt: runKey.jkt }, extra: "signed" };
    await expect(authenticate({ claims, proofBy: runKey })).resolves.toMatchObject({
      clientId,
      proofJkt: runKey.jkt,
      claims,
    });
  });

  it("refuses a proof made with any other key, also the machine's own", async () => {
    const claims = { cnf: { jkt: runKey.jkt } };
    const other = await generateEs256KeyPair();
    for (const proofBy of [machineKey, other])
      await expect(authenticate({ claims, proofBy })).rejects.toMatchObject({
        code: "invalid_dpop_proof",
      });
  });

  it("refuses an assertion that does not name a key other than the machine's own", async () => {
    for (const cnf of [undefined, null, {}, { jkt: 7 }, { jkt: "short" }, { jkt: machineKey.jkt }])
      await expect(authenticate({ claims: { cnf }, proofBy: machineKey })).rejects.toMatchObject({
        code: "invalid_request",
      });
  });

  it("keeps a machine's own token bound to the machine's key", async () => {
    const claims = { cnf: { jkt: runKey.jkt } };
    await expect(
      authenticate({ claims, proofBy: runKey, machineToken: true }),
    ).rejects.toMatchObject({ code: "invalid_dpop_proof" });
    await expect(
      authenticate({ claims, proofBy: machineKey, machineToken: true }),
    ).resolves.toMatchObject({ proofJkt: machineKey.jkt });
  });

  it("refuses the other profile's type and audience", async () => {
    const claims = { cnf: { jkt: runKey.jkt } };
    for (const wrong of [
      { typ: "JWT" },
      { audience: WELDALL_TOKEN_ENDPOINT },
      { typ: "client-authentication+jwt", machineToken: true },
      { audience: WELDALL_ISSUER, machineToken: true },
    ])
      await expect(authenticate({ claims, proofBy: runKey, ...wrong })).rejects.toMatchObject({
        code: "invalid_client",
      });
  });
});
