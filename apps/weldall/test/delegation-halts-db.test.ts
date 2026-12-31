import { randomUUID } from "node:crypto";
import { db, DELEGATIONS_SCOPE_KEY, IAC_SCOPE_KEY } from "@weldall/db";
import { createDelegationRequest, generateEs256KeyPair } from "@weldall/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE_KEY } from "../src/server/admin/service";
import { listHalts, type HaltTarget } from "../src/server/delegations/halts";
import {
  decideDelegation,
  listDelegationsForOwner,
  openDelegation,
} from "../src/server/delegations/lifecycle";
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
const targets = () =>
  ({
    service: { target: "service", service: service.clientId },
    resource: { target: "resource", resource: goals.key },
    right: { target: "right", resource: goals.key, scope: read },
  }) satisfies Partial<Record<HaltTarget["target"], HaltTarget>>;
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
  signedInAt: new Date(),
  requestId: randomUUID(),
});

describe("halts", () => {
  it.each<[keyof ReturnType<typeof targets>, (string | number)[]]>([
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

  it("halts a connector", async () => {
    const google = await world.connector("google", { agentServices: [service.clientId] });
    const connection = await world.connection({ owner: alice, connector: google });
    const id = await world.delegation({
      owner: alice,
      service,
      rights: [{ resource: goals, scopes: [read] }],
      connections: [connection],
    });
    const only = await world.delegation({ owner: alice, service, connections: [connection] });
    const halted = async () => {
      const views = await listDelegationsForOwner(alice.id);
      return [id, only].map((each) => views.find((view) => view.id === each)!.halted);
    };
    expect(await halted()).toEqual([null, null]);
    const target = { target: "connector", connector: google.key } as const;
    await caller().halt(target);
    await caller().halt(target);
    expect(await own()).toMatchObject([
      {
        target: "connector",
        connector: { key: google.key, name: "Connector google" },
        service: null,
        resource: null,
        scope: null,
      },
    ]);
    expect(await halted()).toEqual(["part", "all"]);
    // Tokens for connected services go on.
    expect(await issue(goals, [read], id)).toBe(200);
    expect((await events()).at(-1)).toMatchObject({
      eventType: "agent_halt.set",
      metadata: { target: "connector", connector: google.key },
    });
    await expect(
      caller().halt({ target: "connector", connector: "nothing" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await caller().lift({ id: (await own())[0]!.id });
    expect(await halted()).toEqual([null, null]);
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
        connector: null,
        resource: { key: goals.key, name: "Service goals" },
        scope: read,
      },
      {
        ...shown,
        target: "resource",
        service: null,
        connector: null,
        resource: { key: goals.key, name: "Service goals" },
        scope: null,
      },
      {
        ...shown,
        target: "service",
        service: { clientId: service.clientId, name: `Test machine ${service.clientId}` },
        connector: null,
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
  let runner: TestMachine;
  beforeAll(async () => {
    runner = await world.agentService("iac-runner", [IAC_SCOPE_KEY]);
  });

  /** One scope, one resource and one agent service of a manifest; each part can change its names. */
  interface Names {
    scope: string;
    key: string;
    identifier: string;
    clientId: string;
    name: string;
    connector: string;
  }

  async function withWorkspace(
    check: (input: {
      names: Names;
      /** Applies the manifest and returns what it did. Null leaves a part out. */
      apply: (parts: {
        [part in keyof Names]?: string | null;
      }) => Promise<string[]>;
      managed: () => Promise<TestResource>;
      managedService: () => Promise<TestMachine>;
    }) => Promise<void>,
  ) {
    const id = randomUUID();
    const names: Names = {
      scope: world.scope(`managed-${id}`),
      key: `${world.prefix}-${id}`,
      identifier: `https://${id}.example.com/api`,
      clientId: `${world.prefix}-${id}`,
      name: "Goals",
      connector: `${world.prefix}-${id}-jira`,
    };
    const workspace = { id, name: names.key, issuer: WELDALL_ISSUER };
    let applied: Record<keyof Names, string | null> = names;
    const machineKey = await generateEs256KeyPair();
    const apply = async (parts: { [part in keyof Names]?: string | null }) => {
      applied = { ...applied, ...parts };
      const { scope, key, identifier, clientId, name, connector } = applied;
      const manifest = parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace,
        scopes: { goals: { key: scope, description: "Goals" } },
        resources: key
          ? {
              managed: {
                key,
                name,
                resourceIdentifier: identifier,
                authorizationServer: new URL(identifier!).origin,
                downstreamClientId: `weldall-cli-at-${key}`,
                enabled: true,
                requestPrefixes: [identifier],
                scopes: [scope],
                delegation: {
                  maxDays: 90,
                  agentServices: [service.clientId],
                  scopes: { [scope!]: { mode: "read", says: "Read goals and activities" } },
                },
              },
            }
          : {},
        connectors: connector
          ? {
              jira: {
                key: connector,
                name: "Jira",
                type: "mcp",
                enabled: true,
                envelopeProvider: "LOCAL_ENV",
                requiredScopes: [],
                provider: { url: "https://mcp.example.com/mcp", scopes: [] },
                delegation: {
                  access: "full",
                  maxDays: 90,
                  agentServices: [service.clientId],
                },
              },
            }
          : {},
        machines: clientId
          ? {
              runner: {
                clientId,
                name: "Agent runner",
                enabled: true,
                publicKeys: { current: machineKey.publicJwk },
                resources: [],
                scopes: [DELEGATIONS_SCOPE_KEY],
              },
            }
          : {},
      });
      const plan = await planIac(manifest);
      expect(plan.blockers).toEqual([]);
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
      return plan.actions
        .filter(({ action }) => action !== "noop")
        .map(({ action, address }) => `${action} ${address}`)
        .sort();
    };
    const managed = async (): Promise<TestResource> => {
      const row = await db.downstreamResource.findUniqueOrThrow({
        where: { key: applied.key! },
        include: { scopes: { include: { scope: true } } },
      });
      return {
        ...row,
        identifier: row.resourceIdentifier,
        scopes: Object.fromEntries(row.scopes.map(({ scope }) => [scope.key, scope.id])),
      };
    };
    const managedService = async (): Promise<TestMachine> => {
      const where = { clientId: applied.clientId! };
      const { id, clientId } = await db.machineClient.findUniqueOrThrow({ where });
      return { ...service, id, clientId, key: machineKey };
    };
    try {
      await apply({});
      await check({ names, apply, managed, managedService });
    } finally {
      const where = { workspace: { id } };
      await db.iacOperation.deleteMany({ where });
      await db.iacObjectBinding.deleteMany({ where });
      await db.iacWorkspace.deleteMany({ where: { id } });
    }
  }
  const allow = (resource: TestResource) =>
    world.delegation({
      owner: alice,
      service,
      rights: [{ resource, scopes: Object.keys(resource.scopes) }],
    });
  /** What is halted, without the names that a manifest can change. */
  const kept = async () =>
    (await own()).map(({ id, target, createdAt }) => [id, target, createdAt]);
  const lifted = () =>
    db.auditEvent.findMany({
      where: {
        actorId: { in: [runner.clientId, admin.id] },
        eventType: "agent_halt.lifted",
        requestId: `${world.prefix}-apply`,
      },
      orderBy: { occurredAt: "asc" },
    });

  it("keeps every halt when `weldall up` saves the resource again", () =>
    withWorkspace(async ({ names, apply, managed }) => {
      await world.grant(alice.email, [names.scope]);
      const before = await managed();
      const delegation = await allow(before);
      expect(await issue(before, [names.scope], delegation)).toBe(200);
      await caller().halt({ target: "right", resource: names.key, scope: names.scope });
      await caller().halt({ target: "resource", resource: names.key });
      const halts = await own();

      expect(await apply({ name: "Goals and activities" })).toEqual(["update resource.managed"]);
      expect((await managed()).id).toBe(before.id);
      expect((await own()).map(({ id }) => id)).toEqual(halts.map(({ id }) => id));
      for (const { id } of halts) {
        expect(await issue(before, [names.scope], delegation)).toBe("service_stopped");
        await caller().lift({ id });
      }
      expect(await issue(before, [names.scope], delegation)).toBe(200);
    }));

  it.each<[string, (names: Names) => Partial<Names>, string[]]>([
    [
      "the address of the resource",
      ({ identifier }) => ({ identifier: identifier.replace(".example.com", "-new.example.com") }),
      ["replace resource.managed"],
    ],
    ["the key of the resource", ({ key }) => ({ key: `${key}-new` }), ["replace resource.managed"]],
    [
      "the key of the scope",
      ({ scope }) => ({ scope: `${scope}-new` }),
      ["replace scope.goals", "update resource.managed"],
    ],
  ])("keeps every halt when `weldall up` replaces %s", (_name, change, actions) =>
    withWorkspace(async ({ names, apply, managed }) => {
      await caller().halt({ target: "right", resource: names.key, scope: names.scope });
      await caller().halt({ target: "resource", resource: names.key });
      const halts = await kept();

      const changed = { ...names, ...change(names) };
      expect(await apply(change(names))).toEqual(actions);
      await world.grant(alice.email, [changed.scope]);
      const after = await managed();
      // Even with a new permission nobody gets in, until an administrator lifts both.
      const delegation = await allow(after);
      const rights = [{ resource: changed.identifier, scopes: [changed.scope] }];
      expect(await kept()).toEqual(halts);
      for (const [id] of halts) {
        expect(await issue(after, [changed.scope], delegation)).toBe("service_stopped");
        await expect(openDelegation(asAlice(), await startRequest(rights))).rejects.toMatchObject({
          delegationReason: "service_stopped",
        });
        await caller().lift({ id: id! });
      }
      expect(await issue(after, [changed.scope], delegation)).toBe(200);
      expect(await lifted()).toEqual([]);
    }),
  );

  it("keeps the halt of an agent service when `weldall up` replaces its machine", () =>
    withWorkspace(async ({ names, apply, managedService }) => {
      await caller().halt({ target: "service", service: names.clientId });
      const halts = await kept();
      const clientId = `${names.clientId}-new`;
      expect(await apply({ clientId })).toEqual(["replace machine.runner"]);
      expect(await kept()).toEqual(halts);
      expect(await own()).toMatchObject([{ target: "service", service: { clientId } }]);
      const machine = await managedService();
      const id = await world.delegation({
        owner: alice,
        service: machine,
        rights: [{ resource: goals, scopes: [read] }],
      });
      const input = { service: machine, delegationId: id, resource: goals.identifier };
      expect(await requestGrant({ ...input, scopes: [read] })).toMatchObject({
        reason: "service_stopped",
      });
      expect(await lifted()).toEqual([]);
    }));

  it("halts a connector and moves with its replacement", () =>
    withWorkspace(async ({ names, apply }) => {
      await caller().halt({ target: "connector", connector: names.connector });
      const halts = await kept();
      const { id } = await db.connector.findUniqueOrThrow({ where: { key: names.connector } });
      const waiting = await world.delegation({
        owner: alice,
        service,
        connections: [{ id: null, connectorId: id }],
        data: { status: "OPEN", confirmedAt: null, ownerAccountId: null },
      });
      const connector = `${names.connector}-new`;
      expect(await apply({ connector })).toEqual(["replace connector.jira"]);
      expect(await kept()).toEqual(halts);
      expect(await own()).toMatchObject([{ target: "connector", connector: { key: connector } }]);
      expect(await lifted()).toEqual([]);
      // The request was for the connector that is gone.
      expect((await world.history(waiting)).map(({ metadata }) => metadata)).toMatchObject([
        { endedBy: "ADMIN", connectors: [{ connector: names.connector, connections: [] }] },
      ]);
    }));

  it("lifts a halt with a record when what it stops is deleted", async () => {
    await withWorkspace(async ({ names, apply }) => {
      await caller().halt({ target: "service", service: names.clientId });
      await caller().halt({ target: "resource", resource: names.key });
      await caller().halt({ target: "connector", connector: names.connector });
      const ids = (await own()).map(({ id }) => id).sort();
      expect(await apply({ key: null, clientId: null, connector: null })).toEqual([
        "delete connector.jira",
        "delete machine.runner",
        "delete resource.managed",
      ]);
      expect(await own()).toEqual([]);
      const events = await lifted();
      expect(events.map(({ subjectId }) => subjectId).sort()).toEqual(ids);
      for (const event of events)
        expect(event).toMatchObject({
          actorType: "machine",
          actorId: runner.clientId,
          clientId: runner.clientId,
        });
      expect(events.map(({ metadata }) => metadata)).toEqual(
        expect.arrayContaining([
          { target: "service", machineClientId: names.clientId },
          { target: "resource", resource: names.identifier },
          { target: "connector", connector: names.connector },
        ]),
      );
    });
  });
});
