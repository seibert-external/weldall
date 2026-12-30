import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { createDelegationRequest } from "@weldall/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectorScopeInclude } from "../src/server/connectors/access.js";
import {
  buildConnectorState,
  deleteConnectorConfiguration,
  runConnectorTransaction,
  saveConnectorConfiguration,
} from "../src/server/connectors/configuration.js";
import {
  deleteConnection,
  disconnectConnection,
} from "../src/server/connectors/core/connections.js";
import { bansOf, type AgentBan } from "../src/server/delegations/bans.js";
import { listDelegationsForAdmin } from "../src/server/delegations/admin.js";
import {
  decideDelegation,
  endDelegation,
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
            except: [],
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
        connectors: [{ connector: google.key, connections: [team.id, work.id].sort(), except: [] }],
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

  it("says where the person can name a site to connect", async () => {
    const wiki = await world.connector("wiki-sites", { agentServices: [service.clientId] });
    await setConnector(wiki, {
      providerType: "atlassian",
      providerConfig: {
        clientId: "test-client",
        grantType: "resource",
        products: ["jira"],
        allowedScopes: ["read:jira-work"],
        defaultScopes: [],
      },
    });
    const { connectors, choices } = await open({ connectors: [google.key, wiki.key] });
    expect(choices[wiki.key]).toEqual([]);
    expect(connectors.map(({ connector: { key, sites } }) => ({ key, sites }))).toEqual([
      { key: google.key, sites: undefined },
      { key: wiki.key, sites: true },
    ]);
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
    const refusals = async (refusal: { delegationReason: string; detail?: string }, more = {}) => {
      await expect(open()).rejects.toMatchObject({ ...refusal, ...more });
      await expect(allow(id, [work])).rejects.toMatchObject({ ...refusal, ...more });
      // Who opened it before can still read and decline it. An empty list of connections would look
      // as if one were missing.
      await expect(openDelegation(as(alice), request)).resolves.toMatchObject({
        id,
        status: "OPEN",
        connectors: [{ connector: { key: google.key } }],
        choices: null,
        obstacle: { reason: refusal.delegationReason, ...more },
      });
    };
    await world.withdraw(alice.email, mail);
    try {
      await refusals(
        { delegationReason: "right_withdrawn" },
        { message: expect.stringContaining(mail) },
      );
    } finally {
      await world.grant(alice.email, [mail]);
    }
    const lift = await halt(world.adminId, { connectorId: google.id });
    try {
      await refusals({ delegationReason: "service_stopped", detail: "halted_connector" });
    } finally {
      await lift();
    }
    await setConnector(google, { delegationMaxDays: null });
    try {
      await refusals({ delegationReason: "not_delegable", detail: "closed" });
    } finally {
      await setConnector(google, { delegationMaxDays: 30 });
    }
    await expect(openDelegation(as(alice), request)).resolves.toMatchObject({
      choices: { [google.key]: [{}, {}] },
      obstacle: null,
    });
    await expect(decideDelegation(as(alice), id, false)).resolves.toMatchObject({
      endedBy: "DECLINED",
    });
  });
});

describe("what is forbidden at a connector", () => {
  const files = "https://www.googleapis.com/drive/v3/files/*";
  const remove: AgentBan = { method: "DELETE", url: files };
  const forbid = (...delegationExcept: AgentBan[]) => setConnector(google, { delegationExcept });
  const exceptOf = async (id: string) => {
    const [view] = (await listDelegationsForOwner(alice.id)).filter((found) => found.id === id);
    const { connectors } = await getDelegationForMachine(service.id, id);
    // The person and the service read the same.
    expect(connectors[0]!.except).toEqual(view!.connectors[0]!.except);
    return view!.connectors[0]!.except;
  };
  const stored = (delegationId: string) =>
    db.agentDelegationConnection.findMany({
      where: { delegationId },
      select: { except: true, connector: { select: { delegationExcept: true } } },
    });
  afterEach(() => forbid());

  it("is shown in words before the person decides", async () => {
    const opened = await open();
    expect(opened.connectors[0]!.except).toEqual([]);
    await forbid("mail.send", remove);
    const { connectors } = await open();
    expect(connectors[0]!.except).toEqual([
      "DELETE www.googleapis.com/drive/v3/files/*",
      "Send mail",
    ]);
  });

  it("stays forbidden for a delegation when administrators allow it again", async () => {
    await forbid("mail.send");
    const { id } = await open();
    // Lifted while the person still reads the page: they allow what it says.
    await forbid();
    const allowed = await allow(id, [work, home]);
    expect(allowed.connectors).toMatchObject([
      { connections: [{ id: home.id }, { id: work.id }], except: ["Send mail"] },
    ]);
    expect((await stored(id)).map(bansOf)).toEqual([["mail.send"], ["mail.send"]]);
    expect(await exceptOf(id)).toEqual(["Send mail"]);
    const [granted] = await world.history(id);
    expect(granted!.metadata).toMatchObject({
      connectors: [{ connector: google.key, except: ["Send mail"] }],
    });

    // Only a new permission of the person goes further.
    const again = await open();
    expect(again.connectors[0]!.except).toEqual([]);
    await allow(again.id, [work]);
    expect(await exceptOf(again.id)).toEqual([]);
    expect((await stored(again.id)).map(bansOf)).toEqual([[]]);
    const history = await world.history(again.id);
    expect(JSON.stringify(history.at(-1)!.metadata)).not.toContain("except");
  });

  it("counts for a delegation that exists already", async () => {
    const { id } = await open();
    // Forbidden while the person still reads the page.
    await forbid(remove);
    await allow(id, [work]);
    expect(await exceptOf(id)).toEqual(["DELETE www.googleapis.com/drive/v3/files/*"]);
    await forbid(remove, "mail.send");
    expect((await stored(id)).map(bansOf)).toEqual([[remove, "mail.send"]]);
    expect(await exceptOf(id)).toEqual(["DELETE www.googleapis.com/drive/v3/files/*", "Send mail"]);
    await forbid();
    expect((await stored(id)).map(bansOf)).toEqual([[remove]]);
  });

  it("never keeps a delegation from ending, however much is forbidden", async () => {
    /** As many as a manifest can name, and none of them twice. */
    const many = (kind: string): AgentBan[] =>
      Array.from({ length: 50 }, (_, index) => ({
        method: "DELETE",
        url: `https://www.googleapis.com/drive/v3/${kind}/${index}`,
      }));
    for (const by of ["OWNER", "ADMIN", "SERVICE"] as const) {
      await forbid(...many("opened"));
      const { id } = await open();
      await forbid(...many("allowed"));
      await allow(id, [work]);
      await forbid(...many("today"));
      expect(await exceptOf(id)).toHaveLength(150);
      const actor = by === "SERVICE" ? { ...as(alice), id: service.id } : as(alice);
      await expect(endDelegation(actor, id, by)).resolves.toMatchObject({
        status: "ENDED",
        endedBy: by,
      });
      const ended = (await world.history(id)).at(-1)!;
      expect(ended.eventType).toBe("agent_delegation.ended");
      const [recorded] = (ended.metadata as { connectors: { except: string[] }[] }).connectors;
      expect(recorded!.except).toHaveLength(150);
    }
  });

  it("stays with what is left when a connection is deleted or the connector closed", async () => {
    await forbid("mail.send");
    const spare = await world.connection({ owner: alice, connector: google, name: "spare" });
    const { id } = await open();
    await allow(id, [work, spare]);
    await db.connection.delete({ where: { id: spare.id } });
    await setConnector(google, { delegationMaxDays: null, delegationExcept: [] });
    try {
      expect(await exceptOf(id)).toEqual(["Send mail"]);
    } finally {
      await setConnector(google, { delegationMaxDays: 30 });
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

describe("deleting what an agent uses", () => {
  const admin = () => ({ type: "user" as const, id: world.adminId, requestId: randomUUID() });
  const fresh = (name: string, connector = google, owner = alice) =>
    world.connection({ owner, connector, name: `${name}-${randomUUID().slice(0, 8)}` });
  const delegate = (
    connections: { id: string | null; connectorId: string }[],
    more: Partial<Parameters<DelegationWorld["delegation"]>[0]> = {},
  ) => world.delegation({ owner: alice, service, connections, ...more });
  const shown = async (id: string) =>
    (await listDelegationsForOwner(alice.id)).find((view) => view.id === id)!;
  const ends = async (id: string) =>
    (await world.history(id)).map(({ eventType, actorId, metadata }) => ({
      eventType,
      actorId,
      ...(metadata as { endedBy: string; connectors: unknown }),
    }));

  it("ends with its last connection and keeps its other parts", async () => {
    const [first, second] = [await fresh("first"), await fresh("second")];
    const only = await delegate([first]);
    const both = await delegate([first, second]);
    const rights = await delegate([first], { rights: [{ resource: goals, scopes: [read] }] });
    const over = await delegate([first], { data: { expiresAt: new Date() } });

    await deleteConnection({ actor: admin(), id: first.id });
    expect(await shown(only)).toMatchObject({ status: "ENDED", endedBy: "ADMIN" });
    expect(await ends(only)).toMatchObject([
      {
        eventType: "agent_delegation.ended",
        actorId: world.adminId,
        endedBy: "ADMIN",
        // Written before the connection went.
        connectors: [{ connector: google.key, connections: [first.id] }],
      },
    ]);
    // The person sees what is missing.
    expect(await shown(both)).toMatchObject({
      status: "ACTIVE",
      connectors: [{ connections: [{ id: second.id }], lost: true }],
    });
    expect(await shown(rights)).toMatchObject({
      status: "ACTIVE",
      connectors: [{ connections: [], lost: true }],
    });
    expect([await ends(both), await ends(rights), await ends(over)]).toEqual([[], [], []]);
    // What is lost counts for nothing when the next one goes.
    await deleteConnection({ actor: admin(), id: second.id });
    expect(await shown(both)).toMatchObject({ status: "ENDED", endedBy: "ADMIN" });
  });

  it("is ended by the person who disconnects their account", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    try {
      const mine = await fresh("mine");
      const id = await delegate([mine]);
      await disconnectConnection({ actor: as(alice), selector: mine.id });
      expect(await shown(id)).toMatchObject({ status: "ENDED", endedBy: "OWNER" });
      expect(await ends(id)).toMatchObject([{ actorId: alice.id, endedBy: "OWNER" }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says which connection must be renewed and goes on after that", async () => {
    const [renewed, untouched] = [await fresh("renewed"), await fresh("untouched")];
    const id = await delegate([renewed, untouched]);
    for (const status of ["RECONNECT_REQUIRED", "READY"] as const) {
      await db.connection.update({ where: { id: renewed.id }, data: { status } });
      expect(await shown(id), status).toMatchObject({
        status: "ACTIVE",
        connectors: [
          {
            connections: [
              { id: renewed.id, needsReconnect: status === "RECONNECT_REQUIRED" },
              { id: untouched.id, needsReconnect: false },
            ],
            lost: false,
          },
        ],
      });
    }
  });

  it("ends with its connector, whose halt is lifted with a record", async () => {
    const wiki = await world.connector("wiki", { agentServices: [service.clientId], maxDays: 60 });
    const mine = await fresh("wiki", wiki);
    const only = await delegate([mine]);
    const open = await delegate([{ id: null, connectorId: wiki.id }], {
      data: { status: "OPEN", confirmedAt: null, ownerAccountId: null },
    });
    const mixed = await delegate([mine], {
      rights: [{ resource: goals, scopes: [read] }],
      data: { expiresAt: new Date(Date.now() + 90 * DAY) },
    });
    await halt(world.adminId, { connectorId: wiki.id });
    await runConnectorTransaction(async (tx) => {
      const { id, version } = await tx.connector.findUniqueOrThrow({ where: { id: wiki.id } });
      await deleteConnectorConfiguration({ tx, id, version, actor: admin() });
    });
    for (const id of [only, open])
      expect(await shown(id)).toMatchObject({
        status: "ENDED",
        endedBy: "ADMIN",
        connectors: [],
      });
    const rest = await shown(mixed);
    expect(rest).toMatchObject({ status: "ACTIVE", connectors: [], rights: [{}] });
    // Its limit stays with what it was part of.
    expect((new Date(rest.expiresAt).getTime() - Date.now()) / DAY).toBeLessThan(60.01);
    await expect(
      db.auditEvent.findFirst({
        where: { actorId: world.adminId, eventType: "agent_halt.lifted" },
        orderBy: { occurredAt: "desc" },
      }),
    ).resolves.toMatchObject({ metadata: { target: "connector", connector: wiki.key } });
  });

  it("keeps the limit of a connector that is closed", async () => {
    const wiki = await world.connector("closing", {
      agentServices: [service.clientId],
      maxDays: 10,
    });
    const id = await delegate([await fresh("closing", wiki)]);
    const row = await db.connector.findUniqueOrThrow({
      where: { id: wiki.id },
      include: connectorScopeInclude,
    });
    const { delegation, ...value } = buildConnectorState(row);
    expect(delegation).toMatchObject({ access: "full", maxDays: 10 });
    await runConnectorTransaction((tx) =>
      saveConnectorConfiguration({
        tx,
        id: wiki.id,
        expectedVersion: row.version,
        actor: admin(),
        value,
      }),
    );
    const until = async () => (new Date((await shown(id)).expiresAt).getTime() - Date.now()) / DAY;
    expect(await until()).toBeLessThan(10.01);
    // Nothing runs longer because it is opened again with a higher limit.
    await setConnector(wiki, { delegationMaxDays: 365 });
    expect(await until()).toBeLessThan(10.01);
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
    /** What an administrator finds under each status, by the filter of the database. */
    const found = async () =>
      Promise.all(
        (["ACTIVE", "ENDED"] as const).map(async (status) => {
          const { items } = await listDelegationsForAdmin({
            service: service.clientId,
            status,
            page: 1,
            pageSize: 10,
          });
          return items.map((delegation) => delegation.id);
        }),
      );
    expect(await status()).toMatchObject({ id, status: "ACTIVE" });
    expect(await found()).toEqual([[id], []]);
    await setConnector(google, { delegationMaxDays: 19 });
    try {
      expect(await found()).toEqual([[], [id]]);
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
