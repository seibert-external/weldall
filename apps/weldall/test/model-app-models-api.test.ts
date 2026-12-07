import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  db,
  ensureSystemScopes,
  MODEL_APP_MODELS_READ_SCOPE_KEY,
  Prisma,
  SUBJECT_SCOPES_CHECK_SCOPE_KEY,
} from "@weldall/db";
import {
  createDpopProof,
  generateEs256KeyPair,
  requestMachineToken,
  type DpopKeyPair,
} from "@weldall/sdk";
import { WELDALL_ISSUER, WELDALL_RESOURCE } from "../src/server/oauth/constants.js";

vi.mock("../src/server/auth/auth.js", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

const runId = randomUUID();
const short = runId.replaceAll("-", "");
const actorId = `model-app-models-test-${runId}`;
const clientId = `model-app-models-client-${runId}`;
const bareClientId = `model-app-models-bare-${runId}`;
const subject = `model-app-models-user-${runId}`;
const loneSubject = `model-app-models-lone-${runId}`;
const unverifiedSubject = `model-app-models-unverified-${runId}`;
const email = `model-app-models-${runId}@example.com`;
const loneEmail = `model-app-models-lone-${runId}@example.com`;
const unverifiedEmail = `model-app-models-unverified-${runId}@example.com`;
const endpoint = `${WELDALL_ISSUER}/api/authorization/v1/model-app-models`;
const providerKey = `mamodels-${short}`;
const brokenProviderKey = `mamodels-${short}-broken`;
const scopeKey = `mamodels-${short}:read`;
let machineKey: DpopKeyPair;
let bareKey: DpopKeyPair;
let machineId: string;
let bareMachineId: string;
let previousPolicy: unknown;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

beforeAll(async () => {
  Object.assign(process.env, {
    BETTER_AUTH_SECRET: "test-better-auth-secret-at-least-32-characters",
    WELDALL_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 13).toString("base64"),
  });
  const issuerKey = await generateEs256KeyPair();
  machineKey = await generateEs256KeyPair();
  bareKey = await generateEs256KeyPair();
  Object.assign(process.env, {
    WELDALL_SIGNING_PRIVATE_JWK: JSON.stringify(issuerKey.privateJwk),
    WELDALL_SIGNING_PUBLIC_JWK: JSON.stringify(issuerKey.publicJwk),
    WELDALL_SIGNING_KID: `model-app-models-signing-${runId}`,
  });
  await ensureSystemScopes(db, actorId);
  const readScope = await db.scope.findUniqueOrThrow({
    where: { key: MODEL_APP_MODELS_READ_SCOPE_KEY },
  });
  const otherScope = await db.scope.findUniqueOrThrow({
    where: { key: SUBJECT_SCOPES_CHECK_SCOPE_KEY },
  });
  const settings = await db.cliSettings.findUniqueOrThrow({ where: { id: "default" } });
  previousPolicy = settings.policy;

  await db.user.createMany({
    data: [
      { id: subject, name: "Models User", email, emailVerified: true },
      { id: loneSubject, name: "Lone User", email: loneEmail, emailVerified: true },
      { id: unverifiedSubject, name: "Unverified", email: unverifiedEmail, emailVerified: false },
    ],
  });

  const { createMachineClient } = await import("../src/server/machines/service.js");
  const machine = await createMachineClient(
    {
      clientId,
      name: "Model app models reader",
      key: { kid: "current", publicJwk: machineKey.publicJwk },
      access: { resourceIds: [], scopeIds: [readScope.id] },
    },
    { id: actorId, requestId: `create-machine-${runId}` },
  );
  machineId = machine.id;
  const bare = await createMachineClient(
    {
      clientId: bareClientId,
      name: "Machine without the scope",
      key: { kid: "current", publicJwk: bareKey.publicJwk },
      access: { resourceIds: [], scopeIds: [otherScope.id] },
    },
    { id: actorId, requestId: `create-bare-${runId}` },
  );
  bareMachineId = bare.id;

  const { mutateGroupAssignment, mutateScope } =
    await import("../src/server/domain/primitive-mutations.js");
  const { createGroupProvider } = await import("../src/server/group-providers/service.js");
  const admin = { id: actorId, email: `actor-${runId}@example.com`, requestId: `p-${runId}` };
  const mutator = {
    type: "machine",
    id: actorId,
    requestId: admin.requestId,
    source: "weldall_up",
  } as const;
  await db.$transaction((tx) =>
    mutateScope({
      tx,
      input: { action: "create", key: scopeKey, description: scopeKey },
      actor: mutator,
    }),
  );
  await createGroupProvider(
    {
      key: providerKey,
      name: "Model app models provider",
      adapterType: "management-api-v1",
      baseUrl: `https://groups-${runId}.example.com`,
      token: "token",
      enabled: true,
    },
    admin,
  );
  const assign = (group: string, models: string[]) =>
    db.$transaction((tx) =>
      mutateGroupAssignment(
        tx,
        {
          action: "create",
          providerKey,
          groupId: group,
          scopeKeys: [scopeKey],
          policy: { version: 1, modelApp: { models } } as never,
        },
        mutator,
      ),
    );
  await assign("finance", ["p/alpha", "p/beta"]);
  await assign("dev", ["p/beta", "p/gamma"]);

  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith(`https://broken-${runId}.example.com`)) throw new Error("connect failed");
    if (url.includes("/api/management/users/?mail=")) {
      const mail = new URL(url).searchParams.get("mail") ?? "";
      return json(mail === email ? [{ username: "alice", email: mail, is_active: true }] : []);
    }
    if (url.endsWith("/api/management/users/alice/"))
      return json({ username: "alice", email, is_active: true, groups: ["finance", "dev"] });
    return new Response(null, { status: 404 });
  });
  await setDefaultPolicy(null);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.cliSettings.update({
    where: { id: "default" },
    data: { policy: (previousPolicy ?? Prisma.DbNull) as Prisma.InputJsonValue },
  });
  await db.groupScopeAssignment.deleteMany({
    where: { provider: { key: { startsWith: providerKey } } },
  });
  await db.groupProvider.deleteMany({ where: { key: { startsWith: providerKey } } });
  await db.machineClient.deleteMany({ where: { id: { in: [machineId, bareMachineId] } } });
  await db.user.deleteMany({ where: { id: { in: [subject, loneSubject, unverifiedSubject] } } });
  await db.scope.deleteMany({ where: { key: scopeKey } });
  await db.auditEvent.deleteMany({
    where: { OR: [{ actorId }, { actorId: clientId }, { clientId }, { clientId: bareClientId }] },
  });
});

function setDefaultPolicy(policy: unknown) {
  return db.cliSettings.update({
    where: { id: "default" },
    data: { policy: (policy ?? Prisma.DbNull) as Prisma.InputJsonValue },
  });
}

async function facadeFetch(input: string | URL | Request, init?: RequestInit) {
  const request = input instanceof Request ? input : new Request(input, init);
  const { tokenFacade } = await import("../src/server/oauth/facade.js");
  return tokenFacade(request);
}

async function machineToken(
  id = clientId,
  key = machineKey,
  scope: string = MODEL_APP_MODELS_READ_SCOPE_KEY,
): Promise<string> {
  return (
    await requestMachineToken({
      issuer: WELDALL_ISSUER,
      clientId: id,
      resource: WELDALL_RESOURCE,
      scopes: [scope],
      kid: "current",
      key,
      fetch: facadeFetch,
    })
  ).accessToken;
}

async function read(token: string, body: unknown, proofKey = machineKey): Promise<Response> {
  const proof = await createDpopProof({
    ...proofKey,
    method: "POST",
    url: endpoint,
    accessToken: token,
  });
  const { modelAppModels } = await import("../src/server/oauth/model-app-models-api.js");
  return modelAppModels(
    new Request(endpoint, {
      method: "POST",
      headers: {
        authorization: `DPoP ${token}`,
        dpop: proof,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("machine model app models", () => {
  beforeEach(() => setDefaultPolicy(null));

  it("adds the person's groups' models to the default's", async () => {
    await setDefaultPolicy({
      version: 1,
      modelApp: { url: "https://models.example.com", models: ["p/delta", "p/beta"] },
    });
    const response = await read(await machineToken(), { subject });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.models).toEqual(["p/delta", "p/beta", "p/gamma", "p/alpha"]);
    expect(body.evaluatedAt).toEqual(expect.any(String));
  });

  it("returns null when the default lists no models, whatever the groups list", async () => {
    await setDefaultPolicy({ version: 1, modelApp: { url: "https://models.example.com" } });
    const response = await read(await machineToken(), { subject });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ models: null });
  });

  it("returns the default's models when no group lists any", async () => {
    await setDefaultPolicy({
      version: 1,
      modelApp: { url: "https://models.example.com", models: ["p/delta"] },
    });
    const response = await read(await machineToken(), { subject: loneSubject });
    await expect(response.json()).resolves.toMatchObject({ models: ["p/delta"] });
  });

  it("returns null when no policy lists models", async () => {
    const response = await read(await machineToken(), { subject: loneSubject });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.models).toBeNull();
    expect(body.evaluatedAt).toEqual(expect.any(String));
  });

  it("answers 404 for an unknown or unverified person", async () => {
    for (const unknown of [`unknown-${runId}`, unverifiedSubject, email]) {
      const response = await read(await machineToken(), { subject: unknown });
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({ error: "not_found" });
    }
  });

  it("refuses a machine without the scope", async () => {
    const token = await machineToken(bareClientId, bareKey, SUBJECT_SCOPES_CHECK_SCOPE_KEY);
    const response = await read(token, { subject }, bareKey);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: "insufficient_scope" });
  });

  it("answers 401 when the key is revoked after the token was issued", async () => {
    const token = await machineToken();
    const where = { machineClientId_kid: { machineClientId: machineId, kid: "current" } };
    await db.machineClientKey.update({
      where,
      data: { revokedAt: new Date(), revokedBy: actorId },
    });
    try {
      const response = await read(token, { subject });
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({ error: "invalid_token" });
    } finally {
      await db.machineClientKey.update({ where, data: { revokedAt: null, revokedBy: null } });
    }
  });

  it("rejects a body with extra fields", async () => {
    const response = await read(await machineToken(), { subject, scopes: [] });
    expect(response.status).toBe(400);
  });

  it("answers 503 when a group provider is unavailable", async () => {
    const { createGroupProvider } = await import("../src/server/group-providers/service.js");
    await createGroupProvider(
      {
        key: brokenProviderKey,
        name: "Broken provider",
        adapterType: "management-api-v1",
        baseUrl: `https://broken-${runId}.example.com`,
        token: "token",
        enabled: true,
      },
      { id: actorId, email: `actor-${runId}@example.com`, requestId: `b-${runId}` },
    );
    const { mutateGroupAssignment } = await import("../src/server/domain/primitive-mutations.js");
    await db.$transaction((tx) =>
      mutateGroupAssignment(
        tx,
        {
          action: "create",
          providerKey: brokenProviderKey,
          groupId: "anything",
          scopeKeys: [scopeKey],
          policy: { version: 1, approvalMode: "auto" } as never,
        },
        { type: "machine", id: actorId, requestId: `b-${runId}`, source: "weldall_up" },
      ),
    );
    const response = await read(await machineToken(), { subject });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    const body = await response.json();
    expect(body).toMatchObject({ error: "temporarily_unavailable" });
    expect(body.models).toBeUndefined();
  });
});
