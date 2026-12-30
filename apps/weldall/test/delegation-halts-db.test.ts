import { randomUUID } from "node:crypto";
import { db, IAC_SCOPE_KEY } from "@weldall/db";
import { createDelegationRequest } from "@weldall/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE_KEY } from "../src/server/admin/service";
import { listHalts, type HaltTarget } from "../src/server/delegations/halts";
import { decideDelegation, openDelegation } from "../src/server/delegations/lifecycle";
import { parseDesiredState } from "../src/server/iac/contracts";
import { applyIac, planIac } from "../src/server/iac/service";
import { WELDALL_ISSUER } from "../src/server/oauth/constants";
import type { TrpcContext } from "../src/server/trpc/context";
import { appRouter } from "../src/server/trpc/router";
import {
  createDelegationWorld,
  requestGrant,
  type DelegationWorld,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world";
import type { TestMachine } from "./machine-api-client";

vi.mock("../src/server/auth/auth", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

let world: DelegationWorld;
let service: TestMachine;
let other: TestMachine;
let goals: TestResource;
let wiki: TestResource;
let alice: TestPerson;
let admin: TestPerson;
let read: string;
let list: string;
let search: string;
let delegationId: string;

beforeAll(async () => {
  world = await createDelegationWorld("deleg-halt");
  [read, list, search] = ["read", "list", "search"].map(world.scope) as [string, string, string];
  service = await world.agentService("agent-runner");
  other = await world.agentService("other-runner");
  const agentServices = [service.clientId, other.clientId];
  goals = await world.resource("goals", { scopes: ["read", "list"], agentServices });
  wiki = await world.resource("wiki", { scopes: ["search"], agentServices });
  alice = await world.person("alice", [read, list, search]);
  admin = await world.person("root", [], [ADMIN_SCOPE_KEY]);
});

beforeEach(async () => {
  await db.agentHalt.deleteMany({ where: { createdBy: admin.id } });
  await db.agentDelegation.deleteMany({
    where: { machineClientId: { in: [service.id, other.id] } },
  });
  delegationId = await world.delegation({
    owner: alice,
    service,
    rights: [
      { resource: goals, scopes: [read, list] },
      { resource: wiki, scopes: [search] },
    ],
  });
});

afterAll(async () => {
  await db.agentHalt.deleteMany({ where: { createdBy: admin.id } });
  await world.remove();
});

const caller = (person: TestPerson | null = admin) =>
  appRouter.createCaller({
    request: new Request(`${WELDALL_ISSUER}/api/trpc`),
    requestId: randomUUID(),
    session: person && ({ user: { id: person.id, email: person.email } } as TrpcContext["session"]),
  }).admin.delegations;
const issue = async (resource: TestResource, scopes: string[], id = delegationId) => {
  const { status, reason } = await requestGrant({
    service,
    delegationId: id,
    resource: resource.identifier,
    scopes,
  });
  return reason ?? status;
};
const targets = (): Record<HaltTarget["target"], HaltTarget> => ({
  service: { target: "service", service: service.clientId },
  resource: { target: "resource", resource: goals.key },
  right: { target: "right", resource: goals.key, scope: read },
});
const own = async () => (await listHalts()).filter(({ createdBy }) => createdBy === admin.email);
const events = async () =>
  (
    await db.auditEvent.findMany({
      where: { actorId: admin.id, eventType: { startsWith: "agent_halt." } },
      orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    })
  ).map(({ eventType, subjectId, metadata }) => ({ eventType, subjectId, metadata }));
async function startRequest(rights = [{ resource: goals.identifier, scopes: [read] }]) {
  const { request } = await createDelegationRequest({
    issuer: WELDALL_ISSUER,
    clientId: service.clientId,
    kid: "current",
    privateJwk: service.key.privateJwk,
    subject: alice.id,
    agent: { id: randomUUID(), title: "Private title", definitionHash: "a".repeat(64) },
    rights,
    days: 30,
  });
  return request;
}
const asAlice = () => ({
  type: "user" as const,
  id: alice.id,
  email: alice.email,
  requestId: randomUUID(),
});

describe("halts", () => {
  it.each<[HaltTarget["target"], (string | number)[]]>([
    ["service", ["service_stopped", "service_stopped", "service_stopped"]],
    ["resource", ["service_stopped", "service_stopped", 200]],
    ["right", ["service_stopped", 200, 200]],
  ])("stops each of the three targets and nothing else: %s", async (target, expected) => {
    const tokens = async () => [
      await issue(goals, [read]),
      await issue(goals, [list]),
      await issue(wiki, [search]),
    ];
    const { id: waiting } = await openDelegation(asAlice(), await startRequest());
    expect(await tokens()).toEqual([200, 200, 200]);

    await caller().halt(targets()[target]);
    expect(await tokens()).toEqual(expected);
    // Nobody allows anything new meanwhile, and nothing ends.
    await expect(openDelegation(asAlice(), await startRequest())).rejects.toMatchObject({
      delegationReason: "service_stopped",
    });
    await expect(decideDelegation(asAlice(), waiting, true)).rejects.toMatchObject({
      delegationReason: "service_stopped",
    });
    await expect(
      db.agentDelegation.findUniqueOrThrow({ where: { id: delegationId } }),
    ).resolves.toMatchObject({ status: "ACTIVE" });

    const [halt] = await own();
    await caller().lift({ id: halt!.id });
    expect(await tokens()).toEqual([200, 200, 200]);
    await expect(decideDelegation(asAlice(), waiting, true)).resolves.toMatchObject({
      status: "ACTIVE",
    });
  });

  it("stops only the service it names", async () => {
    await caller().halt(targets().service);
    const id = await world.delegation({
      owner: alice,
      service: other,
      rights: [{ resource: goals, scopes: [read] }],
    });
    const answer = await requestGrant({
      service: other,
      delegationId: id,
      resource: goals.identifier,
      scopes: [read],
    });
    expect(answer.status).toBe(200);
  });

  it("shows what is halted, by whom and since when", async () => {
    const before = Date.now();
    for (const target of Object.values(targets())) await caller().halt(target);
    const halts = (await caller().halts()).filter(({ createdBy }) => createdBy === admin.email);
    const shown = {
      id: expect.any(String),
      createdAt: expect.any(String),
      createdBy: admin.email,
    };
    // The newest first.
    expect(halts).toEqual([
      {
        ...shown,
        target: "right",
        service: null,
        resource: { key: goals.key, name: "Service goals" },
        scope: read,
      },
      {
        ...shown,
        target: "resource",
        service: null,
        resource: { key: goals.key, name: "Service goals" },
        scope: null,
      },
      {
        ...shown,
        target: "service",
        service: { clientId: service.clientId, name: `Test machine ${service.clientId}` },
        resource: null,
        scope: null,
      },
    ]);
    expect(new Date(halts[0]!.createdAt).getTime()).toBeGreaterThanOrEqual(before - 1_000);
  });

  it("records setting and lifting once, however often they are asked for", async () => {
    await db.auditEvent.deleteMany({ where: { actorId: admin.id } });
    await Promise.all(Array.from({ length: 5 }, () => caller().halt(targets().right)));
    await caller().halt(targets().right);
    const halts = await own();
    expect(halts).toHaveLength(1);
    const { id } = halts[0]!;
    await Promise.all(Array.from({ length: 5 }, () => caller().lift({ id })));
    await caller().lift({ id });
    expect(await own()).toEqual([]);
    const metadata = { target: "right", resource: goals.identifier, scope: read };
    expect(await events()).toEqual([
      { eventType: "agent_halt.set", subjectId: id, metadata },
      { eventType: "agent_halt.lifted", subjectId: id, metadata },
    ]);

    await db.auditEvent.deleteMany({ where: { actorId: admin.id } });
    await caller().halt(targets().service);
    await caller().halt(targets().resource);
    expect((await events()).map((event) => event.metadata)).toEqual([
      { target: "service", machineClientId: service.clientId },
      { target: "resource", resource: goals.identifier },
    ]);
  });

  it("refuses targets that do not exist", async () => {
    const targets: HaltTarget[] = [
      { target: "service", service: "nobody" },
      { target: "resource", resource: "nothing" },
      { target: "right", resource: goals.key, scope: "nothing:read" },
      { target: "right", resource: "nothing", scope: read },
    ];
    for (const target of targets)
      await expect(caller().halt(target)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // A right needs both of its parts.
    await expect(
      caller().halt({ target: "right", resource: goals.key } as HaltTarget),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await own()).toEqual([]);
  });

  it("is for administrators only", async () => {
    await caller().halt(targets().service);
    const [{ id }] = (await own()) as [{ id: string }];
    for (const [person, code] of [
      [null, "UNAUTHORIZED"],
      [alice, "FORBIDDEN"],
    ] as const) {
      await expect(caller(person).halts()).rejects.toMatchObject({ code });
      await expect(caller(person).halt(targets().resource)).rejects.toMatchObject({ code });
      await expect(caller(person).lift({ id })).rejects.toMatchObject({ code });
    }
    expect(await own()).toHaveLength(1);
  });

  it("sets a halt while an issuance holds its locks", async () => {
    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "MachineClient" WHERE "id" = ${service.id} FOR SHARE`;
        await tx.$queryRaw`SELECT 1 FROM "DownstreamResource" WHERE "id" = ${goals.id} FOR SHARE`;
        await tx.$queryRaw`
          SELECT 1 FROM "AgentDelegation" WHERE "id" = ${delegationId} FOR NO KEY UPDATE`;
        // Waiting for one of these locks would never end, because they are held until this is done.
        for (const target of Object.values(targets())) await caller().halt(target);
        expect(await own()).toHaveLength(3);
      },
      { timeout: 10_000 },
    );
  });
});

describe("halts and the manifest", () => {
  it("keeps every halt when `weldall up` saves the resource again", async () => {
    const runner = await world.agentService("iac-runner", [IAC_SCOPE_KEY]);
    const key = `${world.prefix}-managed`;
    const identifier = `https://${key}.example.com/api`;
    const workspace = { id: randomUUID(), name: key, issuer: WELDALL_ISSUER };
    const apply = async (name: string) => {
      const manifest = parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace,
        resources: {
          managed: {
            key,
            name,
            resourceIdentifier: identifier,
            authorizationServer: new URL(identifier).origin,
            downstreamClientId: `weldall-cli-at-${key}`,
            enabled: true,
            requestPrefixes: [identifier],
            scopes: [read],
            delegation: {
              maxDays: 90,
              agentServices: [service.clientId],
              scopes: { [read]: { mode: "read", says: "Read goals and activities" } },
            },
          },
        },
      });
      const plan = await planIac(manifest);
      expect(plan.blockers).toEqual([]);
      expect(plan.actions.filter(({ action }) => action !== "noop")).toHaveLength(1);
      await applyIac(
        {
          manifest,
          plannedRevision: plan.revision,
          configDigest: plan.configDigest,
          planDigest: plan.digest,
          operationId: randomUUID(),
          authorityConfirmation: plan.digest,
        },
        {
          clientId: runner.clientId,
          keyId: "current",
          keyThumbprint: runner.key.jkt,
          requestId: `${world.prefix}-apply`,
        },
      );
      return db.downstreamResource.findUniqueOrThrow({ where: { key } });
    };
    try {
      const { id } = await apply("Goals");
      const managed: TestResource = {
        id,
        key,
        identifier,
        authorizationServer: new URL(identifier).origin,
        downstreamClientId: `weldall-cli-at-${key}`,
        scopes: { [read]: goals.scopes[read]! },
      };
      const delegation = await world.delegation({
        owner: alice,
        service,
        rights: [{ resource: managed, scopes: [read] }],
      });
      expect(await issue(managed, [read], delegation)).toBe(200);
      await caller().halt({ target: "right", resource: key, scope: read });
      await caller().halt({ target: "resource", resource: key });
      const halts = await own();

      await expect(apply("Goals and activities")).resolves.toMatchObject({
        id,
        name: "Goals and activities",
        delegationMaxDays: 90,
      });
      expect((await own()).map((halt) => halt.id)).toEqual(halts.map((halt) => halt.id));
      for (const halt of halts) {
        expect(await issue(managed, [read], delegation)).toBe("service_stopped");
        await caller().lift({ id: halt.id });
      }
      expect(await issue(managed, [read], delegation)).toBe(200);
    } finally {
      const where = { workspace: { id: workspace.id } };
      await db.iacOperation.deleteMany({ where });
      await db.iacObjectBinding.deleteMany({ where });
      await db.iacWorkspace.deleteMany({ where: { id: workspace.id } });
    }
  });
});
