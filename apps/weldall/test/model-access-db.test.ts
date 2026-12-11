import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, Prisma } from "@weldall/db";
import type { ModelAccess } from "@weldall/sdk";
import { updateDefaultClientPolicy } from "../src/server/client-policies/service.js";
import { logger } from "../src/server/observability/logger.js";
import { modelAccessProblem } from "../src/server/policy/model-access.js";
import { effectivePolicyFor } from "../src/server/policy/resources.js";

const runId = randomUUID().replaceAll("-", "");
const scope = `ma${runId}:key`;
const origin = `https://llm-${runId}.example.com`;
const route = `${origin}/launcher/v1/weldall/key`;
const actorId = `model-access-${runId}`;
const actor = { id: actorId, email: `${actorId}@example.com`, requestId: actorId };
const email = `model-access-user-${runId}@example.com`;
const access = (credential: unknown) =>
  ({ endpoint: `${origin}/v1`, api: "openai", credential }) as ModelAccess;
let previousPolicy: Prisma.JsonValue = null;
let legacyScopeCreated = false;

async function createResource(
  key: string,
  scopeKeys: string[],
  prefix = "/launcher",
  enabled = true,
) {
  const scopes = await db.scope.findMany({ where: { key: { in: scopeKeys } } });
  return db.downstreamResource.create({
    data: {
      key,
      name: key,
      resourceIdentifier: `${origin}/${key}`,
      authorizationServer: origin,
      downstreamClientId: key,
      enabled,
      createdBy: actorId,
      updatedBy: actorId,
      scopes: { create: scopes.map(({ id }) => ({ scopeId: id })) },
      requestPrefixes: { create: { urlPrefix: `${origin}${prefix}`, createdBy: actorId } },
    },
  });
}

const setDefaultPolicy = (policy: Prisma.InputJsonValue | typeof Prisma.DbNull) =>
  db.cliSettings.update({ where: { id: "default" }, data: { policy } });

beforeAll(async () => {
  previousPolicy = (await db.cliSettings.findUniqueOrThrow({ where: { id: "default" } })).policy;
  await db.scope.create({
    data: { key: scope, description: scope, createdBy: actorId, updatedBy: actorId },
  });
  if (!(await db.scope.findUnique({ where: { key: "llm-proxy:key" } }))) {
    await db.scope.create({
      data: { key: "llm-proxy:key", description: "test", createdBy: actorId, updatedBy: actorId },
    });
    legacyScopeCreated = true;
  }
  await createResource(`ma-${runId}`, [scope, "llm-proxy:key"]);
});

afterAll(async () => {
  await setDefaultPolicy((previousPolicy ?? Prisma.DbNull) as Prisma.InputJsonValue);
  await db.downstreamResource.deleteMany({ where: { createdBy: actorId } });
  await db.scope.deleteMany({ where: { key: scope } });
  if (legacyScopeCreated) await db.scope.deleteMany({ where: { key: "llm-proxy:key" } });
  await db.auditEvent.deleteMany({ where: { actorId } });
});

describe("model access key routes", () => {
  it("accepts a route that a resource supporting the scope accepts", async () => {
    expect(await modelAccessProblem(db, access({ route, scope }))).toBeNull();
    expect(await modelAccessProblem(db, access("user"))).toBeNull();
    expect(await modelAccessProblem(db, { app: origin })).toBeNull();
  });

  it("refuses unknown and system scopes and routes no resource accepts", async () => {
    expect(await modelAccessProblem(db, access({ route, scope: `x${runId}:key` }))).toMatch(
      /does not exist/,
    );
    expect(await modelAccessProblem(db, access({ route, scope: "weldall:login" }))).toMatch(
      /system scope/,
    );
    expect(await modelAccessProblem(db, access({ route: `${origin}/other/key`, scope }))).toMatch(
      /No enabled resource/,
    );
  });

  it("refuses a route whose only resource is disabled", async () => {
    const disabledScope = `ma${runId}:disabled`;
    await db.scope.create({
      data: { key: disabledScope, description: "x", createdBy: actorId, updatedBy: actorId },
    });
    const resource = await createResource(
      `ma-${runId}-off`,
      [disabledScope],
      "/launcher/v1",
      false,
    );
    try {
      expect(await modelAccessProblem(db, access({ route, scope: disabledScope }))).toMatch(
        /No enabled resource/,
      );
    } finally {
      await db.downstreamResource.delete({ where: { id: resource.id } });
      await db.scope.delete({ where: { key: disabledScope } });
    }
  });

  it("validates the key route when an admin saves the default policy", async () => {
    const { version } = await db.cliSettings.findUniqueOrThrow({ where: { id: "default" } });
    await expect(
      updateDefaultClientPolicy(
        {
          policy: { version: 1, modelAccess: access({ route, scope: "weldall:login" }) },
          expectedVersion: version,
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: "INVALID_CLI_SETTINGS" });
    const saved = await updateDefaultClientPolicy(
      { policy: { version: 1, modelAccess: access({ route, scope }) }, expectedVersion: version },
      actor,
    );
    expect(saved.policy?.modelAccess).toEqual(access({ route, scope }));
  });

  it("serves model access and the derived model key, and drops it once the resource is gone", async () => {
    const legacy = access({ route, scope: "llm-proxy:key" });
    await setDefaultPolicy({ version: 1, shell: false, modelAccess: legacy } as never);
    expect((await effectivePolicyFor(email)).policy).toEqual({
      version: 1,
      shell: false,
      modelAccess: legacy,
      modelKey: { url: route, hosts: [new URL(origin).hostname] },
    });

    const warn = vi.spyOn(logger, "warn");
    await db.downstreamResource.deleteMany({ where: { key: `ma-${runId}` } });
    try {
      expect((await effectivePolicyFor(email)).policy).toEqual({ version: 1, shell: false });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: "client_policy.model_access_unavailable" }),
      );
    } finally {
      warn.mockRestore();
      await createResource(`ma-${runId}`, [scope, "llm-proxy:key"]);
    }
  });

  it("serves a stored model key as the model access it stands for", async () => {
    const modelKey = { url: route, hosts: [new URL(origin).hostname] };
    await setDefaultPolicy({ version: 1, modelKey });
    expect((await effectivePolicyFor(email)).policy).toEqual({
      version: 1,
      modelAccess: access({ route, scope: "llm-proxy:key" }),
      modelKey,
    });
  });
});
