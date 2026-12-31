import { randomUUID } from "node:crypto";
import { db, DELEGATIONS_SCOPE_KEY } from "@weldall/db";
import { createWeldallMcpClient, listDelegatedConnections } from "@weldall/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentOf, callsOf, personToken, runHeaders, send } from "./agent-calls.js";
import {
  createDelegationWorld,
  halt,
  type DelegationWorld,
  type TestConnection,
  type TestConnector,
  type TestPerson,
} from "./agent-delegation-world.js";
import type { TestMachine } from "./machine-api-client.js";

let world: DelegationWorld;
let service: TestMachine;
let google: TestConnector;
let tickets: TestConnector;
let alice: TestPerson;
let calendar: TestConnection;
let team: TestConnection;
let issues: TestConnection;
let delegationId: string;
let [mail, useTeam] = ["", ""];

beforeAll(async () => {
  world = await createDelegationWorld("deleg-lists");
  [mail, useTeam] = [world.scope("mail"), world.scope("use-team")];
  service = await world.agentService("agent-runner");
  const agentServices = [service.clientId];
  await world.resource("goals", { scopes: ["mail", "use-team"], agentServices });
  google = await world.connector("google", { agentServices, requiredScopes: [mail] });
  tickets = await world.connector("tickets", { agentServices, type: "mcp" });
  const further = await world.connector("further", { agentServices, type: "mcp" });
  alice = await world.person("alice", [mail, useTeam]);
  calendar = await world.connection({ owner: alice, connector: google, name: "calendar" });
  issues = await world.connection({ owner: alice, connector: tickets, name: "issues" });
  team = await world.sharedConnection({ connector: google, useScopes: [useTeam] });
  // Neither of these is ever chosen.
  await world.connection({ owner: alice, connector: google, name: "private" });
  await world.connection({ owner: alice, connector: further, name: "further" });
  await world.sharedConnection({ connector: tickets, useScopes: [useTeam], name: "other-team" });
});

beforeEach(async () => {
  await db.agentDelegation.deleteMany({ where: { machineClientId: service.id } });
  delegationId = await allow();
});

afterAll(() => world.remove());

const allow = (data = {}) =>
  world.delegation({ owner: alice, service, connections: [calendar, team, issues], data });
const listed = async (id = delegationId) =>
  (await listDelegatedConnections(await agentOf(service, id))).map(({ name }) => name).sort();
const mcp = async () => createWeldallMcpClient(await agentOf(service, delegationId));
const get = async (path: string, headers = runHeaders(delegationId)) =>
  send({
    as: { key: service.key, token: await service.token([DELEGATIONS_SCOPE_KEY]) },
    path,
    headers,
  });
const paths = [
  "/api/me/connectors",
  "/api/me/connections",
  "/api/me/mcp/connectors",
  "/api/me/mcp/connections",
];

describe("what an agent finds", () => {
  it("lists the chosen connections and nothing else", async () => {
    const connections = await listDelegatedConnections(await agentOf(service, delegationId));
    expect(connections.sort((left, right) => (left.name < right.name ? -1 : 1))).toEqual([
      {
        id: calendar.id,
        name: "calendar",
        accountName: "calendar@example.com",
        connectorKey: google.key,
        capabilities: ["http"],
        status: "READY",
      },
      expect.objectContaining({ id: issues.id, connectorKey: tickets.key, capabilities: ["mcp"] }),
      expect.objectContaining({ id: team.id, name: "team" }),
    ]);
    await expect((await mcp()).listConnectors()).resolves.toMatchObject([{ key: tickets.key }]);
    await expect((await mcp()).listConnections()).resolves.toMatchObject([{ id: issues.id }]);
    await expect((await mcp()).listConnections({ connectorKey: google.key })).resolves.toEqual([]);
    const { status, body } = await get("/api/me/connectors");
    expect(status).toBe(200);
    expect((body as { key: string }[]).map(({ key }) => key)).toEqual([google.key, tickets.key]);
    // Looking is no call: nothing to record.
    expect(await callsOf(delegationId)).toEqual([]);
  });

  it("answers in the shapes that the person's CLI knows", async () => {
    const as = await personToken(alice);
    for (const path of paths) {
      const all = (await send({ as, path })).body as { id?: string; key: string }[];
      const found = (await get(path)).body as typeof all;
      expect(found.length, path).toBeGreaterThan(0);
      expect(found.length, path).toBeLessThan(all.length);
      for (const entry of found) expect(all).toContainEqual(entry);
    }
  });

  it("leaves out what is halted, closed or not the person's any more", async () => {
    const lift = await halt(world.adminId, { connectorId: tickets.id });
    try {
      expect(await listed()).toEqual(["calendar", "team"]);
      expect(await (await mcp()).listConnectors()).toEqual([]);
    } finally {
      await lift();
    }
    const close = (delegationMaxDays: number | null) =>
      db.connector.update({ where: { id: google.id }, data: { delegationMaxDays } });
    await close(null);
    try {
      expect(await listed()).toEqual(["issues"]);
      expect((await get("/api/me/connectors")).body).toMatchObject([{ key: tickets.key }]);
    } finally {
      await close(90);
    }
    for (const [scope, left] of [
      [useTeam, ["calendar", "issues"]],
      [mail, ["issues"]],
    ] as const) {
      await world.withdraw(alice.email, scope);
      try {
        expect(await listed()).toEqual(left);
      } finally {
        await world.grant(alice.email, [scope]);
      }
    }
    expect(await listed()).toEqual(["calendar", "issues", "team"]);
  });

  it("shows a connection that must be reconnected with this state, as the person sees it", async () => {
    const set = (status: "READY" | "RECONNECT_REQUIRED") =>
      db.connection.update({ where: { id: calendar.id }, data: { status } });
    await set("RECONNECT_REQUIRED");
    try {
      const connections = await listDelegatedConnections(await agentOf(service, delegationId));
      expect(connections.find(({ id }) => id === calendar.id)).toMatchObject({
        status: "RECONNECT_REQUIRED",
      });
    } finally {
      await set("READY");
    }
  });

  it("names the reason where the delegation itself does not work", async () => {
    const open = await allow({ status: "OPEN", confirmedAt: null, ownerAccountId: null });
    const over = await allow({ expiresAt: new Date(Date.now() - 1_000) });
    const refusesAll = async (id: string, reason: string) => {
      for (const path of paths)
        await expect(get(path, runHeaders(id)), path).resolves.toMatchObject({
          status: 403,
          error: reason,
        });
    };
    await refusesAll(open, "confirmation_required");
    await refusesAll(over, "delegation_ended");
    await refusesAll(randomUUID(), "delegation_ended");
    const lift = await halt(world.adminId, { machineClientId: service.id });
    try {
      await refusesAll(delegationId, "service_stopped");
    } finally {
      await lift();
    }
  });
});
