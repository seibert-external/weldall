import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { createDelegationRequest } from "@weldall/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  decideDelegation,
  getDelegationForMachine,
  listDelegationsForOwner,
  openDelegation,
} from "../src/server/delegations/lifecycle.js";
import { WELDALL_ISSUER } from "../src/server/oauth/constants.js";
import {
  createDelegationWorld,
  halt,
  type DelegationWorld,
  type TestConnection,
  type TestConnector,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world.js";
import type { TestMachine } from "./machine-api-client.js";

const DAY = 86_400_000;
let world: DelegationWorld;
let service: TestMachine;
let goals: TestResource;
let google: TestConnector;
let jira: TestConnector;
let alice: TestPerson;
let bob: TestPerson;
let work: TestConnection;
let home: TestConnection;
let team: TestConnection;
let ofBob: TestConnection;
let [read, useTeam, mail] = ["", "", ""];

beforeAll(async () => {
  world = await createDelegationWorld("deleg-conn");
  [read, useTeam, mail] = ["read", "use-team", "mail"].map(world.scope) as [string, string, string];
  service = await world.agentService("agent-runner");
  const agentServices = [service.clientId];
  goals = await world.resource("goals", {
    scopes: ["read", "use-team", "mail"],
    agentServices,
  });
  google = await world.connector("google", {
    agentServices,
    requiredScopes: [mail],
    maxDays: 30,
  });
  jira = await world.connector("jira", { agentServices, type: "mcp" });
  alice = await world.person("alice", [read, mail]);
  bob = await world.person("bob", [read, mail]);
  work = await world.connection({ owner: alice, connector: google, name: "work" });
  home = await world.connection({ owner: alice, connector: google, name: "home" });
  ofBob = await world.connection({ owner: bob, connector: google, name: "work" });
  team = await world.sharedConnection({ connector: google, useScopes: [useTeam] });
});

beforeEach(async () => {
  await db.agentDelegation.deleteMany({ where: { machineClientId: service.id } });
});

afterAll(() => world.remove());

const as = ({ id, email }: TestPerson) => ({
  type: "user" as const,
  id,
  email,
  signedInAt: new Date(),
  requestId: randomUUID(),
});
type Request = Parameters<typeof createDelegationRequest>[0];
async function link({ rights, ...change }: Partial<Request> = {}) {
  const { request } = await createDelegationRequest({
    issuer: WELDALL_ISSUER,
    clientId: service.clientId,
    kid: "current",
    privateJwk: service.key.privateJwk,
    subject: alice.id,
    agent: { id: "monday-report", title: "Monday report", definitionHash: "a".repeat(64) },
    connectors: [google.key],
    days: 365,
    ...(rights ? { rights } : {}),
    ...change,
  });
  return request;
}
const open = async (change?: Partial<Request>, person = alice) =>
  openDelegation(as(person), await link({ subject: person.id, ...change }));
const allow = (id: string, connections: TestConnection[], person = alice) =>
  decideDelegation(
    as(person),
    id,
    true,
    connections.map((connection) => connection.id),
  );
const chosenAt = (id: string) =>
  db.agentDelegationConnection.findMany({
    where: { delegationId: id },
    select: { connectorId: true, connectionId: true },
    orderBy: { connectionId: "asc" },
  });
const setConnector = (connector: TestConnector, data: object) =>
  db.connector.update({ where: { id: connector.id }, data });

describe("asking for connectors", () => {
  it("offers own and shared connections and binds the chosen ones", async () => {
    await world.grant(alice.email, [useTeam]);
    try {
      const opened = await open();
      expect(opened).toMatchObject({
        status: "OPEN",
        rights: [],
        connectors: [
          {
            connector: { key: google.key, name: "Connector google", capabilities: ["http"] },
            connections: [],
            lost: false,
          },
        ],
      });
      const choice = {
        shared: false,
        needsReconnect: false,
        chosenBefore: false,
        covers: expect.arrayContaining([expect.stringMatching(/calendar/i)]),
      };
      // Neither Bob's connection nor the name of the person who manages the shared one.
      expect(opened.choices).toEqual({
        [google.key]: [
          { ...choice, id: home.id, name: "home", accountName: "home@example.com" },
          { ...choice, id: team.id, name: "team", accountName: "team@example.com", shared: true },
          { ...choice, id: work.id, name: "work", accountName: "work@example.com" },
        ],
      });
      // The connector allows 30 days only.
      expect((new Date(opened.expiresAt).getTime() - Date.now()) / DAY).toBeLessThan(30.01);

      const view = await allow(opened.id, [work, team]);
      expect(view).toMatchObject({
        status: "ACTIVE",
        connectors: [
          {
            connections: [
              { id: team.id, name: "team", accountName: "team@example.com", shared: true },
              { id: work.id, name: "work", accountName: "work@example.com", shared: false },
            ],
            lost: false,
          },
        ],
      });
      expect(await chosenAt(opened.id)).toEqual(
        [team.id, work.id].sort().map((connectionId) => ({ connectorId: google.id, connectionId })),
      );
      await expect(getDelegationForMachine(service.id, opened.id)).resolves.toMatchObject({
        rights: [],
        connectors: [{ connector: google.key, connections: [team.id, work.id].sort() }],
      });
      expect((await world.history(opened.id)).map(({ metadata }) => metadata)).toMatchObject([
        {
          rights: [],
          connectors: [{ connector: google.key, connections: [team.id, work.id].sort() }],
        },
      ]);
    } finally {
      await world.withdraw(alice.email, useTeam);
    }
  });

  it("leaves out what the person cannot use and marks what needs to be renewed", async () => {
    const set = (status: "READY" | "RECONNECT_REQUIRED" | "DISABLED") =>
      db.connection.update({ where: { id: home.id }, data: { status } });
    const offered = async () => (await open()).choices[google.key]!;
    try {
      await set("RECONNECT_REQUIRED");
      expect(await offered()).toMatchObject([
        { id: home.id, needsReconnect: true },
        { id: work.id, needsReconnect: false },
      ]);
      await set("DISABLED");
      expect(await offered()).toMatchObject([{ id: work.id }]);
    } finally {
      await set("READY");
    }
  });

  it("opens the request also without any connection, and then shows a new one", async () => {
    const request = await link({ connectors: [jira.key] });
    const opened = await openDelegation(as(alice), request);
    expect(opened).toMatchObject({
      connectors: [{ connector: { key: jira.key, capabilities: ["mcp"] } }],
      choices: { [jira.key]: [] },
    });
    await expect(allow(opened.id, [])).rejects.toMatchObject({
      code: "connection_required",
      status: 409,
    });
    const connected = await world.connection({ owner: alice, connector: jira, name: "jira" });
    // The person comes back to the same link.
    await expect(openDelegation(as(alice), request)).resolves.toMatchObject({
      id: opened.id,
      choices: { [jira.key]: [{ id: connected.id }] },
    });
    await expect(allow(opened.id, [connected])).resolves.toMatchObject({ status: "ACTIVE" });
    // Once decided there is nothing to choose any more.
    await expect(openDelegation(as(alice), request)).resolves.toMatchObject({
      status: "ACTIVE",
      choices: {},
    });
    await db.connection.delete({ where: { id: connected.id } });
  });

  it("takes rights and connectors in one request", async () => {
    const { id } = await open({ rights: [{ resource: goals.identifier, scopes: [read] }] });
    await expect(allow(id, [work])).resolves.toMatchObject({
      rights: [{ scopes: [{ key: read }] }],
      connectors: [{ connections: [{ id: work.id }] }],
    });
  });

  it("refuses a connector that nobody opened", async () => {
    const refused = (detail: string) => ({ delegationReason: "not_delegable", detail });
    const { id } = await open();
    for (const [change, back, detail] of [
      [{ delegationMaxDays: null }, { delegationMaxDays: 30 }, "closed"],
      [{ enabled: false }, { enabled: true }, "closed"],
      [
        { delegationServices: [] },
        { delegationServices: [service.clientId] },
        "service_not_allowed",
      ],
    ] as const) {
      await setConnector(google, change);
      try {
        await expect(open()).rejects.toMatchObject(refused(detail));
        await expect(allow(id, [work])).rejects.toMatchObject(refused(detail));
      } finally {
        await setConnector(google, back);
      }
    }
    await expect(open({ connectors: ["unknown"] })).rejects.toMatchObject(refused("closed"));
    await expect(allow(id, [work])).resolves.toMatchObject({ status: "ACTIVE" });
  });

  it("needs what the connector requires, and stops at its halt", async () => {
    const request = await link();
    const { id } = await openDelegation(as(alice), request);
    const refusals = async (reason: object) => {
      await expect(open()).rejects.toMatchObject(reason);
      // Not an empty list, which would look like a missing connection.
      await expect(openDelegation(as(alice), request)).rejects.toMatchObject(reason);
      await expect(allow(id, [work])).rejects.toMatchObject(reason);
    };
    await world.withdraw(alice.email, mail);
    try {
      await refusals({
        delegationReason: "right_withdrawn",
        message: expect.stringContaining(mail),
      });
    } finally {
      await world.grant(alice.email, [mail]);
    }
    const lift = await halt(world.adminId, { connectorId: google.id });
    try {
      await refusals({ delegationReason: "service_stopped", detail: "halted_connector" });
    } finally {
      await lift();
    }
  });
});

describe("choosing connections", () => {
  it("accepts no connection of another person, connector or request", async () => {
    const other = await world.connection({ owner: alice, connector: jira, name: "jira" });
    const { id } = await open();
    const changed = { code: "connection_changed", status: 409 };
    for (const chosen of [
      [ofBob],
      [work, ofBob],
      // Alice's, but at a connector that the request does not name.
      [other],
      [work, other],
      // She holds no scope for the shared one.
      [team],
      [{ ...work, id: "unknown" }],
      [{ ...work, id: work.name }],
    ])
      await expect(allow(id, chosen)).rejects.toMatchObject(changed);
    await expect(allow(id, [])).rejects.toMatchObject({ code: "connection_required" });
    expect(await chosenAt(id)).toEqual([{ connectorId: google.id, connectionId: null }]);

    // Each connector needs one, and rights alone take none.
    const both = await open({ connectors: [google.key, jira.key] });
    await expect(allow(both.id, [work])).rejects.toMatchObject({ code: "connection_required" });
    const rights = await open({
      connectors: [],
      rights: [{ resource: goals.identifier, scopes: [read] }],
    });
    await expect(allow(rights.id, [work])).rejects.toMatchObject(changed);
    await expect(allow(both.id, [work, other])).resolves.toMatchObject({ status: "ACTIVE" });
    await db.connection.delete({ where: { id: other.id } });
  });

  it("notices a connection that is deleted while the person decides", async () => {
    const short = await world.connection({ owner: alice, connector: google, name: "short" });
    const { id } = await open();
    let deleted: Promise<unknown> | undefined;
    // The deletion holds the row until the choice was listed and is about to be stored.
    await db.$transaction(async (tx) => {
      await tx.connection.delete({ where: { id: short.id } });
      deleted = allow(id, [short]).then(
        () => "allowed",
        (error: { code: string }) => error.code,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await expect(deleted).resolves.toBe("connection_changed");
    await expect(allow(id, [work])).resolves.toMatchObject({ status: "ACTIVE" });
  });

  it("ignores them when the person declines", async () => {
    const { id } = await open();
    await expect(decideDelegation(as(alice), id, false, [ofBob.id])).resolves.toMatchObject({
      status: "ENDED",
      endedBy: "DECLINED",
      connectors: [{ connections: [], lost: false }],
    });
  });

  it("marks the connections of the delegation it replaces", async () => {
    const first = await open();
    await allow(first.id, [home]);
    const next = await open();
    expect(next.replaces).not.toBeNull();
    expect(next.choices[google.key]).toMatchObject([
      { id: home.id, chosenBefore: true },
      { id: work.id, chosenBefore: false },
    ]);
    await allow(next.id, [work]);
    await expect(listDelegationsForOwner(alice.id)).resolves.toMatchObject([
      { id: next.id, connectors: [{ connections: [{ id: work.id }] }] },
      { id: first.id, status: "ENDED", endedBy: "REPLACED" },
    ]);
    // Another agent starts without a choice.
    const agent = { id: "other", title: "Other agent", definitionHash: "b".repeat(64) };
    expect((await open({ agent })).choices[google.key]).toMatchObject([
      { chosenBefore: false },
      { chosenBefore: false },
    ]);
  });
});

describe("a connector that allows less by now", () => {
  it("shortens what people allowed, in lists and filters", async () => {
    const id = await world.delegation({
      owner: alice,
      service,
      connections: [work],
      data: {
        createdAt: new Date(Date.now() - 20 * DAY),
        expiresAt: new Date(Date.now() + 10 * DAY),
      },
    });
    const status = async () => (await listDelegationsForOwner(alice.id))[0]!;
    expect(await status()).toMatchObject({ id, status: "ACTIVE" });
    await setConnector(google, { delegationMaxDays: 19 });
    try {
      expect(await status()).toMatchObject({
        status: "ENDED",
        endedBy: "EXPIRED",
        canReturn: true,
      });
    } finally {
      await setConnector(google, { delegationMaxDays: 30 });
    }
  });
});
