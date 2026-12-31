import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE_KEY } from "../src/server/admin/service";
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

const DAY = 86_400_000;
const TITLE = "Private title of the agent";
let world: DelegationWorld;
let service: TestMachine;
let other: TestMachine;
let goals: TestResource;
let wiki: TestResource;
let closed: TestResource;
let alice: TestPerson;
let bob: TestPerson;
let admin: TestPerson;
let read: string;
let search: string;
let write: string;
/** Ids by what the delegation is there for. */
const ids: Record<string, string> = {};

beforeAll(async () => {
  // Not "admin": the name becomes part of the scope keys, and no agent gets a key with that word.
  world = await createDelegationWorld("deleg-overview");
  [read, search, write] = ["read", "search", "write"].map(world.scope) as [string, string, string];
  service = await world.agentService("agent-runner");
  other = await world.agentService("other-runner");
  const agentServices = [service.clientId, other.clientId];
  goals = await world.resource("goals", { scopes: ["read"], agentServices });
  wiki = await world.resource("wiki", { scopes: ["search"], agentServices });
  closed = await world.resource("closed", { scopes: ["write"], agentServices: [], maxDays: null });
  await db.resourceScope.updateMany({
    where: { resourceId: closed.id },
    data: { delegationMode: null },
  });
  alice = await world.person("alice", [read, search]);
  bob = await world.person("bob", [read]);
  admin = await world.person("root", [], [ADMIN_SCOPE_KEY]);

  const now = Date.now();
  const at = (days: number) => new Date(now + days * DAY);
  const both = [
    { resource: goals, scopes: [read] },
    { resource: wiki, scopes: [search] },
  ];
  const one = [{ resource: goals, scopes: [read] }];
  ids.active = await world.delegation({
    owner: alice,
    service,
    rights: both,
    data: { title: TITLE, createdAt: at(-1) },
  });
  ids.bobs = await world.delegation({
    owner: bob,
    service: other,
    rights: one,
    data: { createdAt: at(-2) },
  });
  ids.open = await world.delegation({
    owner: bob,
    service,
    rights: one,
    data: { status: "OPEN", confirmedAt: null, ownerAccountId: null, createdAt: new Date(now) },
  });
  ids.unanswered = await world.delegation({
    owner: bob,
    service,
    rights: one,
    data: { status: "OPEN", confirmedAt: null, ownerAccountId: null, createdAt: at(-3) },
  });
  ids.expired = await world.delegation({
    owner: alice,
    service,
    rights: one,
    data: { createdAt: at(-40), expiresAt: at(-10) },
  });
  ids.ended = await world.delegation({
    owner: alice,
    service: other,
    rights: one,
    data: { status: "ENDED", endedAt: at(-4), endedBy: "OWNER", createdAt: at(-5) },
  });
});

afterAll(() => world.remove());

const caller = (person: TestPerson | null = admin) =>
  appRouter.createCaller({
    request: new Request(`${WELDALL_ISSUER}/api/trpc`),
    requestId: randomUUID(),
    session:
      person &&
      ({
        user: { id: person.id, email: person.email, emailVerified: true },
      } as TrpcContext["session"]),
  }).admin;
/** What the filters find of this file's delegations, by the names above. */
async function find(filters: Parameters<ReturnType<typeof caller>["delegations"]["list"]>[0]) {
  const { items } = await caller().delegations.list({ pageSize: 200, ...filters });
  const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
  return items.flatMap(({ id }) => names.get(id) ?? []);
}

describe("administrators and delegations", () => {
  it("see who allowed which agent what, but not its title", async () => {
    const { items } = await caller().delegations.list({ person: alice.email, status: "ACTIVE" });
    expect(items).toEqual([
      {
        id: ids.active,
        status: "ACTIVE",
        endedBy: null,
        person: { id: alice.id, email: alice.email },
        service: { clientId: service.clientId, name: `Test machine ${service.clientId}` },
        agentId: expect.stringMatching(/^agent-/),
        rights: [
          { resource: { key: goals.key, name: "Service goals" }, scopes: [read] },
          { resource: { key: wiki.key, name: "Service wiki" }, scopes: [search] },
        ],
        connectors: [],
        access: "read",
        confirmedAt: expect.any(String),
        expiresAt: expect.any(String),
        endedAt: null,
        halted: null,
        canReturn: false,
      },
    ]);
    const everything = await caller().delegations.list({ pageSize: 200 });
    expect(JSON.stringify(everything)).not.toContain(TITLE);
  });

  it("filter by person, agent service, resource, right and status", async () => {
    // Bob's requests and Alice's delegations, the newest first.
    expect(await find({ service: service.clientId })).toEqual([
      "open",
      "active",
      "unanswered",
      "expired",
    ]);
    expect(await find({ service: other.clientId })).toEqual(["bobs", "ended"]);
    expect(await find({ person: `ALICE-${world.prefix}` })).toEqual(["active", "ended", "expired"]);
    expect(await find({ resource: wiki.key })).toEqual(["active"]);
    expect(await find({ scope: search })).toEqual(["active"]);
    // One right is a scope at a resource, not a scope here and a resource there.
    expect(await find({ scope: read, resource: wiki.key })).toEqual([]);
    expect(await find({ person: bob.email, service: other.clientId })).toEqual(["bobs"]);
    const mine = { person: world.prefix };
    expect(await find({ ...mine, status: "OPEN" })).toEqual(["open"]);
    expect(await find({ ...mine, status: "ACTIVE" })).toEqual(["active", "bobs"]);
    expect(await find({ ...mine, status: "ENDED" })).toEqual(["unanswered", "ended", "expired"]);
  });

  it("see full access and the connectors, but not with which account", async () => {
    const google = await world.connector("google", {
      agentServices: [service.clientId],
      except: ["mail.send"],
    });
    const connection = await world.connection({
      owner: bob,
      connector: google,
      name: "secret-name",
    });
    const through = await world.delegation({
      owner: bob,
      service,
      connections: [
        {
          ...connection,
          except: [{ method: "DELETE", url: "https://www.googleapis.com/drive/v3/files/*" }],
        },
        { id: null, connectorId: google.id },
      ],
    });
    const writing = await world.delegation({
      owner: bob,
      service,
      rights: [{ resource: goals, scopes: [read], mode: "FULL" }],
    });
    try {
      const { items } = await caller().delegations.list({ connector: google.key });
      expect(items).toMatchObject([
        {
          id: through,
          rights: [],
          connectors: [
            {
              key: google.key,
              name: "Connector google",
              except: ["DELETE www.googleapis.com/drive/v3/files/*", "Send mail"],
            },
          ],
          access: "full",
        },
      ]);
      for (const secret of [connection.id, connection.accountName, "secret-name"])
        expect(JSON.stringify(items)).not.toContain(secret);
      const all = await caller().delegations.list({ person: bob.email });
      expect(all.items.find(({ id }) => id === writing)).toMatchObject({
        connectors: [],
        access: "full",
      });
      const { connectors } = await caller().delegations.filterOptions();
      expect(connectors).toContainEqual({ key: google.key, name: "Connector google" });
      // Closed and never used, it is nothing to filter by.
      const jira = await world.connector("jira", { agentServices: [], maxDays: null });
      expect((await caller().delegations.filterOptions()).connectors).not.toContainEqual(
        expect.objectContaining({ key: jira.key }),
      );
    } finally {
      await db.agentDelegation.deleteMany({ where: { id: { in: [through, writing] } } });
    }
  });

  it("see what is open for agents, what is forbidden there and what is halted", async () => {
    const files = "https://www.googleapis.com/drive/v3/files/*";
    const mail = await world.connector("mail", {
      agentServices: [service.clientId, "not-registered"],
      maxDays: 30,
      except: ["mail.send", { method: "DELETE", url: files }],
    });
    const tickets = await world.connector("tickets", {
      type: "mcp",
      agentServices: [other.clientId],
    });
    await db.connector.update({ where: { id: tickets.id }, data: { enabled: false } });
    const shut = await world.connector("shut", { agentServices: [], maxDays: null });
    const notes = await world.resource("notes", {
      scopes: ["note", "export", "own"],
      agentServices: [service.clientId],
      full: true,
      narrowedBy: ["own"],
      maxDays: 365,
    });
    await db.downstreamResource.update({
      where: { id: notes.id },
      data: { delegationExcept: [world.scope("export")] },
    });
    const keys = [mail, tickets, shut, goals, notes, wiki, closed].map(({ key }) => key);
    const own = async () =>
      (await caller().delegations.openForAgents()).filter(({ key }) => keys.includes(key));
    const agentService = ({ clientId }: TestMachine, halted = false) => ({
      clientId,
      name: `Test machine ${clientId}`,
      halted,
    });
    const usual = { enabled: true, halted: false, haltedScopes: [], except: [], narrowedBy: [] };
    const both = [agentService(service), agentService(other)];
    const expected = [
      {
        ...usual,
        kind: "connector",
        key: mail.key,
        name: "Connector mail",
        rights: "full",
        // Nobody registered it yet, so it has only the ID from the manifest.
        services: [
          agentService(service),
          { clientId: "not-registered", name: "not-registered", halted: false },
        ],
        maxDays: 30,
        except: ["DELETE www.googleapis.com/drive/v3/files/*", "Send mail"],
      },
      {
        ...usual,
        kind: "connector",
        key: tickets.key,
        name: "Connector tickets",
        enabled: false,
        rights: "full",
        services: [agentService(other)],
        maxDays: 90,
      },
      {
        ...usual,
        kind: "resource",
        key: goals.key,
        name: "Service goals",
        rights: [{ key: read, mode: "read" }],
        services: both,
        maxDays: 90,
      },
      {
        ...usual,
        kind: "resource",
        key: notes.key,
        name: "Service notes",
        rights: "full",
        services: [agentService(service)],
        maxDays: 365,
        except: [world.scope("export")],
        narrowedBy: [world.scope("own")],
      },
      {
        ...usual,
        kind: "resource",
        key: wiki.key,
        name: "Service wiki",
        rights: [{ key: search, mode: "read" }],
        services: both,
        maxDays: 90,
      },
    ];
    try {
      // The closed connector and the closed resource are missing.
      expect(await own()).toEqual(expected);

      for (const target of [
        { target: "connector", connector: mail.key },
        { target: "resource", resource: wiki.key },
        { target: "right", resource: goals.key, scope: read },
        { target: "service", service: other.clientId },
      ] as const)
        await caller().delegations.halt(target);
      const stopped = expected.map((row) => ({
        ...row,
        halted: [mail.key, wiki.key].includes(row.key),
        haltedScopes: row.key === goals.key ? [read] : [],
        services: row.services.map((entry) => ({
          ...entry,
          halted: entry.clientId === other.clientId,
        })),
      }));
      expect(await own()).toEqual(stopped);
      // It names no person, not even who halted something.
      expect(JSON.stringify(await caller().delegations.openForAgents())).not.toContain("@");
    } finally {
      for (const halt of await caller().delegations.halts())
        if (halt.createdBy === admin.email) await caller().delegations.lift({ id: halt.id });
      await db.downstreamResource.delete({ where: { id: notes.id } });
      await db.connector.deleteMany({ where: { id: { in: [mail.id, tickets.id, shut.id] } } });
    }
  });

  it("say of an expired delegation that it is over", async () => {
    const { items } = await caller().delegations.list({ person: world.prefix, status: "ENDED" });
    expect(Object.fromEntries(items.map(({ id, endedBy }) => [id, endedBy]))).toEqual({
      [ids.unanswered!]: "EXPIRED",
      [ids.expired!]: "EXPIRED",
      [ids.ended!]: "OWNER",
    });
  });

  it("read page by page", async () => {
    const page = async (page: number) =>
      caller().delegations.list({ person: world.prefix, pageSize: 4, page });
    const [first, second] = [await page(1), await page(2)];
    expect([first.total, second.total]).toEqual([6, 6]);
    expect([first.items.length, second.items.length]).toEqual([4, 2]);
    expect(new Set([...first.items, ...second.items].map(({ id }) => id)).size).toBe(6);
  });

  it("choose filters and halts from what agents can use or have used", async () => {
    const { services, resources } = await caller().delegations.filterOptions();
    const own = <T extends { key?: string; clientId?: string }>(rows: T[]) =>
      rows.filter(({ key, clientId }) => (key ?? clientId)!.startsWith(world.prefix));
    expect(own(services)).toEqual([
      { clientId: service.clientId, name: `Test machine ${service.clientId}` },
      { clientId: other.clientId, name: `Test machine ${other.clientId}` },
    ]);
    expect(own(resources)).toEqual([
      { key: goals.key, name: "Service goals", scopes: [read] },
      { key: wiki.key, name: "Service wiki", scopes: [search] },
    ]);
    // A closed right stays selectable while a delegation names it.
    const id = await world.delegation({
      owner: bob,
      service,
      rights: [{ resource: closed, scopes: [write] }],
    });
    try {
      expect(own((await caller().delegations.filterOptions()).resources)[0]).toEqual({
        key: closed.key,
        name: "Service closed",
        scopes: [write],
      });
    } finally {
      await db.agentDelegation.delete({ where: { id } });
    }
  });

  it("end a delegation, which the history records under their name", async () => {
    const id = await world.delegation({
      owner: bob,
      service,
      rights: [{ resource: goals, scopes: [read] }],
    });
    const issue = () =>
      requestGrant({ service, delegationId: id, resource: goals.identifier, scopes: [read] });
    expect((await issue()).status).toBe(200);
    const answer = await caller().delegations.end({ id });
    expect(JSON.stringify(answer)).not.toContain(TITLE);
    expect(await issue()).toMatchObject({ reason: "delegation_ended" });

    const { items, total } = await caller().auditEvents.list({
      delegationId: id,
      sort: "occurredAt.asc",
    });
    expect(total).toBe(3);
    expect(items).toMatchObject([
      { eventType: "id_jag.issued", actorType: "agent", actorId: bob.id, runId: "run-42" },
      {
        eventType: "agent_delegation.ended",
        actorType: "user",
        actorId: admin.id,
        actorEmail: admin.email,
        metadata: { endedBy: "ADMIN" },
      },
      { eventType: "id_jag.denied", actorType: "agent", actorId: bob.id },
    ]);
    for (const item of items) expect(item.delegationId).toBe(id);
    await expect(caller().delegations.end({ id: randomUUID() })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("cannot allow anything for anyone", () => {
    const procedures = Object.keys(appRouter._def.procedures).filter((name) =>
      name.startsWith("admin.delegations."),
    );
    expect(procedures.sort()).toEqual([
      "admin.delegations.end",
      "admin.delegations.filterOptions",
      "admin.delegations.halt",
      "admin.delegations.halts",
      "admin.delegations.lift",
      "admin.delegations.list",
      "admin.delegations.openForAgents",
    ]);
  });

  it("are the only ones who see or end other people's delegations here", async () => {
    for (const [person, code] of [
      [null, "UNAUTHORIZED"],
      [alice, "FORBIDDEN"],
    ] as const) {
      const { delegations } = caller(person);
      await expect(delegations.list({})).rejects.toMatchObject({ code });
      await expect(delegations.filterOptions()).rejects.toMatchObject({ code });
      await expect(delegations.openForAgents()).rejects.toMatchObject({ code });
      await expect(delegations.end({ id: ids.active! })).rejects.toMatchObject({ code });
    }
    await expect(
      db.agentDelegation.findUniqueOrThrow({ where: { id: ids.active! } }),
    ).resolves.toMatchObject({ status: "ACTIVE" });
  });
});
