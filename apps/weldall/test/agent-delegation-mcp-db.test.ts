import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { createWeldallMcpClient, WeldallMcpError } from "@weldall/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentBan } from "../src/server/delegations/bans.js";
import { endDelegation } from "../src/server/delegations/lifecycle.js";
import { agentOf, callsOf, personToken, send } from "./agent-calls.js";
import {
  createDelegationWorld,
  halt,
  type DelegationWorld,
  type TestConnection,
  type TestConnector,
  type TestPerson,
} from "./agent-delegation-world.js";
import { FIXTURE_AUTHORIZATION, startMcpFixture, type McpFixture } from "./fixtures/mcp-server.js";
import type { TestMachine } from "./machine-api-client.js";

const network = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }));
vi.mock("../src/server/connectors/core/secure-fetch", () => ({
  resolvePublicIpv4: vi.fn(async () => "93.184.216.34"),
  createPinnedFetch: () => network.fetch,
}));

let world: DelegationWorld;
let service: TestMachine;
let other: TestMachine;
let tickets: TestConnector;
let alice: TestPerson;
let work: TestConnection;
let team: TestConnection;
let later: TestConnection;
let [use, useTeam] = ["", ""];
let delegationId: string;
let upstream: McpFixture;
/** The connection that Weldall is expected to use. */
let chosen: TestConnection;
/** Runs before a message of this kind reaches the MCP server, and after Weldall's own checks. */
let before: { method: string; run: () => Promise<unknown> } | undefined;

beforeAll(async () => {
  world = await createDelegationWorld("deleg-mcp");
  [use, useTeam] = [world.scope("use"), world.scope("use-team")];
  service = await world.agentService("agent-runner");
  other = await world.agentService("other-runner");
  const agentServices = [service.clientId, other.clientId];
  await world.resource("goals", { scopes: ["use", "use-team"], agentServices });
  tickets = await world.connector("tickets", {
    agentServices,
    requiredScopes: [use],
    type: "mcp",
  });
  alice = await world.person("alice", [use, useTeam]);
  work = await world.connection({ owner: alice, connector: tickets, name: "work" });
  team = await world.sharedConnection({ connector: tickets, useScopes: [useTeam] });
  later = await world.connection({ owner: alice, connector: tickets, name: "later" });
  upstream = await startMcpFixture();
  network.fetch.mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://mcp.example.com/mcp");
    const headers = new Headers(init?.headers);
    // The server sees the connection that the person chose and nothing about an agent.
    expect(headers.get("authorization")).toBe(`Bearer ${chosen.accessToken}`);
    expect([...headers.keys()].filter((name) => /weldall|dpop/.test(name))).toEqual([]);
    headers.set("authorization", FIXTURE_AUTHORIZATION);
    const { method } = init?.body ? (JSON.parse(init.body as string) as { method?: string }) : {};
    if (before && method === before.method) {
      const { run } = before;
      before = undefined;
      await run();
    }
    return fetch(upstream.endpoint, { ...init, headers });
  });
});

beforeEach(async () => {
  before = undefined;
  chosen = work;
  await db.agentDelegation.deleteMany({
    where: { machineClientId: { in: [service.id, other.id] } },
  });
  await db.connection.updateMany({
    where: { connectorId: tickets.id },
    data: { rateCount: 0, status: "READY" },
  });
  delegationId = await allow();
});

afterAll(async () => {
  await upstream.close();
  await world.remove();
});

const allow = (except?: AgentBan[]) =>
  world.delegation({
    owner: alice,
    service,
    connections: [{ ...work, ...(except && { except }) }],
  });
const target = () => ({ connectorKey: tickets.key, connection: work.id });
const client = async (machine = service, id = delegationId) =>
  createWeldallMcpClient(await agentOf(machine, id));
const write = async (connection = work.id, machine = service, id = delegationId) =>
  (await client(machine, id)).callTool({
    ...target(),
    connection,
    name: "fixture.write",
    arguments: {},
  });
const forbid = (delegationExcept: AgentBan[]) =>
  db.connector.update({ where: { id: tickets.id }, data: { delegationExcept } });
const ending = () =>
  endDelegation(
    { type: "user", id: alice.id, email: alice.email, requestId: "end" },
    delegationId,
    "OWNER",
  );
/** The same operation by the person's own CLI. */
const asPerson = async (operation: string, body: object = {}) =>
  send({
    as: await personToken(alice),
    path: `/api/me/mcp/connectors/${tickets.key}/${operation}`,
    method: "POST",
    body: JSON.stringify({ connection: work.id, ...body }),
  });

/** A refusal as the agent service sees it. Nothing changed, and there is exactly one record. */
async function refused(run: () => Promise<unknown>, id = delegationId) {
  const [effects, records] = [upstream.effects, await callsOf(id)];
  const error = await run().then(
    () => "answered",
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(WeldallMcpError);
  expect(upstream.effects).toBe(effects);
  const added = (await callsOf(id)).slice(records.length);
  expect(added).toHaveLength(1);
  const { status, delegationReason, retryAfter } = error as WeldallMcpError;
  const { outcome, subjectId, metadata } = added[0]!;
  const { reason, detail, ban } = metadata.delegation as Record<string, string>;
  expect(reason).toBe(delegationReason);
  return {
    status,
    reason,
    ...(retryAfter === undefined ? {} : { retryAfter }),
    record: { outcome, subjectId, detail, ...(ban === undefined ? {} : { ban }) },
  };
}
const refusal = (reason: string, detail: string, subjectId = work.id) => ({
  status: 403,
  reason,
  record: { outcome: "denied", subjectId, detail },
});

describe("MCP connectors for agents", () => {
  it("calls a changing tool once", async () => {
    const effects = upstream.effects;
    await expect(write()).resolves.toMatchObject({
      structuredContent: { effects: effects + 1 },
    });
    expect(upstream.effects).toBe(effects + 1);
    expect(await callsOf(delegationId)).toMatchObject([
      {
        eventType: "connector.request",
        actorType: "agent",
        actorId: alice.id,
        clientId: service.clientId,
        runId: "run-42",
        outcome: "success",
        subjectId: work.id,
        metadata: {
          operation: "mcp.tool_call.succeeded",
          toolName: "fixture.write",
          connectorKey: tickets.key,
          actorType: "agent",
        },
      },
    ]);
  });

  it("lists tools and reads resources like the person", async () => {
    const agent = await client();
    const { tools } = await agent.listTools(target());
    expect(tools.map(({ name }) => name)).toEqual(["fixture.read", "fixture.write"]);
    await expect(asPerson("tools")).resolves.toMatchObject({ status: 200, body: { tools } });
    const { resources } = await agent.listResources(target());
    expect(resources.map(({ name }) => name)).toEqual(["Report", "Bytes"]);
    await expect(
      agent.readResource({ ...target(), uri: "fixture:///report.txt" }),
    ).resolves.toMatchObject({ contents: [{ text: "Disposable report." }] });
    expect((await callsOf(delegationId)).map(({ metadata }) => metadata.operation)).toEqual([
      "mcp.discovery.succeeded",
      "mcp.discovery.succeeded",
      "mcp.resource_read.succeeded",
    ]);
  });

  it("refuses what the person did not choose, and what is halted or closed", async () => {
    const notConfirmed = refusal("not_delegable", "connection_not_confirmed", "unknown");
    for (const connection of [later.id, "later", randomUUID()])
      expect(await refused(() => write(connection)), connection).toEqual(notConfirmed);
    expect(await refused(() => write(work.id, other))).toEqual(
      refusal("delegation_ended", "unknown", "unknown"),
    );
    const lift = await halt(world.adminId, { connectorId: tickets.id });
    try {
      expect(await refused(() => write())).toEqual(refusal("service_stopped", "halted_connector"));
    } finally {
      await lift();
    }
    await db.connector.update({ where: { id: tickets.id }, data: { delegationMaxDays: null } });
    try {
      for (const run of [
        () => write(),
        async () => (await client()).listTools(target()),
        async () => (await client()).listResources(target()),
        async () => (await client()).readResource({ ...target(), uri: "fixture:///report.txt" }),
      ])
        expect(await refused(run)).toEqual(refusal("not_delegable", "closed"));
      // The person goes on.
      await expect(asPerson("tools")).resolves.toMatchObject({ status: 200 });
    } finally {
      await db.connector.update({ where: { id: tickets.id }, data: { delegationMaxDays: 90 } });
    }
    await world.withdraw(alice.email, use);
    try {
      expect(await refused(() => write())).toEqual(refusal("right_withdrawn", "missing"));
    } finally {
      await world.grant(alice.email, [use]);
    }
    await write();
  });

  it("uses a shared connection as long as the person may use it", async () => {
    chosen = team;
    const id = await world.delegation({ owner: alice, service, connections: [team] });
    const effects = upstream.effects;
    await write(team.id, service, id);
    expect(upstream.effects).toBe(effects + 1);
    await world.withdraw(alice.email, useTeam);
    try {
      expect(await refused(() => write(team.id, service, id), id)).toEqual(
        refusal("right_withdrawn", "missing", team.id),
      );
    } finally {
      await world.grant(alice.email, [useTeam]);
    }
  });

  it.each([
    // The list of tools, the start of the session for the call, and the step before the call.
    ["tools/list", "ended", "delegation_ended", "ended", ending],
    ["notifications/initialized", "ended", "delegation_ended", "ended", ending],
    [
      "tools/list",
      "halted",
      "service_stopped",
      "halted_connector",
      () => halt(world.adminId, { connectorId: tickets.id }),
    ],
    [
      "notifications/initialized",
      "closed",
      "not_delegable",
      "closed",
      () => db.connector.update({ where: { id: tickets.id }, data: { delegationMaxDays: null } }),
    ],
    [
      "notifications/initialized",
      "forbidden",
      "not_delegable",
      "forbidden",
      () => forbid([{ tool: "*write" }]),
    ],
  ] as const)(
    "sends nothing once it is ended, halted or closed during the preparation: %s, %s",
    async (method, _name, reason, detail, change) => {
      // Known tools leave only the session of the call itself.
      if (method !== "tools/list") await (await client()).listTools(target());
      before = { method, run: change };
      try {
        const answer = await refused(() => write());
        expect(before, "it was changed on the way").toBeUndefined();
        expect(answer).toMatchObject(refusal(reason, detail));
      } finally {
        await db.agentHalt.deleteMany({ where: { createdBy: world.adminId } });
        await db.connector.update({
          where: { id: tickets.id },
          data: { delegationMaxDays: 90, delegationExcept: [] },
        });
      }
    },
  );

  it("does not let the person wait for the lookup of their agent", async () => {
    // A new version of the connector: nobody knows the tools yet.
    await db.connector.update({
      where: { id: tickets.id },
      data: { version: { increment: 1 } },
    });
    let persons: ReturnType<typeof asPerson> | undefined;
    before = {
      method: "tools/list",
      run: async () => {
        await expect(asPerson("tools")).resolves.toMatchObject({ status: 200 });
        persons = asPerson("tools");
        await ending();
      },
    };
    expect(await refused(async () => (await client()).listTools(target()))).toEqual(
      refusal("delegation_ended", "ended"),
    );
    await expect(persons).resolves.toMatchObject({ status: 200 });
  });

  it("hides forbidden tools and refuses them, for agents only", async () => {
    const names = async (id = delegationId) =>
      (await (await client(service, id)).listTools(target())).tools.map(({ name }) => name);
    const forbidden = {
      ...refusal("not_delegable", "forbidden"),
      record: { ...refusal("not_delegable", "forbidden").record, ban: "Tool fixture.w*" },
    };
    // Known tools do not help either.
    expect(await names()).toEqual(["fixture.read", "fixture.write"]);
    await forbid([{ tool: "fixture.w*" }]);
    try {
      expect(await names()).toEqual(["fixture.read"]);
      expect(await refused(() => write())).toEqual(forbidden);
      const { rateCount } = await db.connection.findUniqueOrThrow({ where: { id: work.id } });
      expect(rateCount, "only the two lists count").toBe(2);
      const agent = await client();
      await agent.callTool({ ...target(), name: "fixture.read", arguments: {} });

      const effects = upstream.effects;
      await expect(
        asPerson("call", { name: "fixture.write", arguments: {} }),
      ).resolves.toMatchObject({
        status: 200,
        body: { structuredContent: { effects: effects + 1 } },
      });
    } finally {
      await forbid([]);
    }
    expect(await names()).toEqual(["fixture.read", "fixture.write"]);
    // Who allowed the agent with the ban was told that it holds.
    const careful = await allow([{ tool: "fixture.w*" }]);
    expect(await names(careful)).toEqual(["fixture.read"]);
    expect(await refused(() => write(work.id, service, careful), careful)).toEqual(forbidden);
  });
});
