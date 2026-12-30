import { randomUUID } from "node:crypto";
import { db, DELEGATIONS_SCOPE_KEY, GROUPS_LIST_SCOPE_KEY } from "@weldall/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as endRoute } from "../src/app/api/machine/v1/agent-delegations/[id]/end/route.js";
import { GET as getRoute } from "../src/app/api/machine/v1/agent-delegations/[id]/route.js";
import { GET as listRoute } from "../src/app/api/machine/v1/agent-delegations/route.js";
import { WELDALL_ISSUER } from "../src/server/oauth/constants.js";
import {
  createDelegationWorld,
  halt,
  requestGrant,
  type DelegationWorld,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world.js";
import type { TestMachine } from "./machine-api-client.js";

vi.mock("../src/server/auth/auth.js", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

const DAY = 86_400_000;
const endpoint = `${WELDALL_ISSUER}/api/machine/v1/agent-delegations`;
let world: DelegationWorld;
let service: TestMachine;
let other: TestMachine;
let goals: TestResource;
let wiki: TestResource;
let alice: TestPerson;
let [read, list, search] = ["", "", ""];

beforeAll(async () => {
  world = await createDelegationWorld("deleg-api");
  [read, list, search] = ["read", "list", "search"].map(world.scope) as [string, string, string];
  service = await world.agentService("agent-runner", [
    DELEGATIONS_SCOPE_KEY,
    GROUPS_LIST_SCOPE_KEY,
  ]);
  other = await world.agentService("other-runner");
  const agentServices = [service.clientId, other.clientId];
  goals = await world.resource("goals", { scopes: ["read", "list"], agentServices });
  wiki = await world.resource("wiki", { scopes: ["search"], agentServices });
  alice = await world.person("alice", [read, list, search]);
});

beforeEach(async () => {
  await db.agentDelegation.deleteMany({
    where: { machineClientId: { in: [service.id, other.id] } },
  });
});

afterAll(() => world.remove());

type Data = Parameters<DelegationWorld["delegation"]>[0]["data"];
const allow = (data: Data = {}, machine = service) =>
  world.delegation({
    owner: alice,
    service: machine,
    rights: [
      { resource: wiki, scopes: [search] },
      { resource: goals, scopes: [read, list] },
    ],
    data: data!,
  });

async function send(
  path: string,
  { machine = service, method = "GET" as "GET" | "POST", scope = DELEGATIONS_SCOPE_KEY } = {},
) {
  const url = `${endpoint}${path}`;
  return dispatch(await machine.request({ method, url, token: await machine.token([scope]) }));
}
async function dispatch(request: Request) {
  const [, id, end] = new URL(request.url).pathname.split("agent-delegations")[1]!.split("/");
  const context = { params: Promise.resolve({ id: id ?? "" }) };
  const response = await (end
    ? endRoute(request, context)
    : id
      ? getRoute(request, context)
      : listRoute(request));
  expect(response.headers.get("cache-control")).toBe("no-store");
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
const ids = ({ body }: { body: Record<string, unknown> }) =>
  (body.delegations as { id: string }[]).map(({ id }) => id);

describe("the delegations of an agent service", () => {
  // First, because each process removes old delegations with its first list.
  it("no longer lists what ended long ago", async () => {
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    const old = await allow({
      createdAt: ago(120),
      status: "ENDED",
      endedAt: ago(91),
      endedBy: "OWNER",
    });
    const recent = await allow();
    expect(ids(await send(""))).toEqual([recent]);
    expect(await db.agentDelegation.count({ where: { id: old } })).toBe(0);
  });

  it("are listed newest first with everything a run needs", async () => {
    const id = await allow({
      agentId: "monday-report",
      createdAt: new Date(Date.now() - 1_000),
    });
    const newer = await allow({ agentId: "other-agent" });
    const answer = await send("");
    expect(answer.status).toBe(200);
    expect(ids(answer)).toEqual([newer, id]);
    const expected = {
      id,
      agentId: "monday-report",
      status: "ACTIVE",
      endedBy: null,
      person: { id: alice.id, email: alice.email },
      rights: [
        { resource: goals.identifier, scopes: [list, read] },
        { resource: wiki.identifier, scopes: [search] },
      ],
      definitionHash: "a".repeat(64),
      confirmedAt: expect.any(String),
      expiresAt: expect.any(String),
      endedAt: null,
    };
    expect((answer.body.delegations as unknown[])[1]).toEqual(expected);
    // The filter is part of the address that the proof does not cover.
    expect(await send("?agentId=monday-report")).toEqual({
      status: 200,
      body: { delegations: [expected] },
    });
    expect(await send("?agentId=unknown")).toEqual({ status: 200, body: { delegations: [] } });
    expect(await send(`/${id}`)).toEqual({ status: 200, body: expected });
  });

  it("name the person's address only once the person confirmed", async () => {
    const open = await allow({ status: "OPEN", confirmedAt: null, ownerAccountId: null });
    const declined = await allow({
      status: "ENDED",
      endedAt: new Date(),
      endedBy: "DECLINED",
      confirmedAt: null,
      ownerAccountId: null,
    });
    for (const [id, status] of [
      [open, "OPEN"],
      [declined, "ENDED"],
    ])
      expect((await send(`/${id}`)).body).toMatchObject({ status, person: { id: alice.id } });
    expect(JSON.stringify((await send("")).body)).not.toContain(alice.email);

    const active = await allow();
    await db.user.update({ where: { id: alice.id }, data: { emailVerified: false } });
    try {
      expect((await send(`/${active}`)).body.person).toEqual({ id: alice.id });
    } finally {
      await db.user.update({ where: { id: alice.id }, data: { emailVerified: true } });
    }
  });

  it("show an expired delegation as ended", async () => {
    const id = await allow({ createdAt: new Date(Date.now() - 31 * DAY) });
    expect((await send(`/${id}`)).body).toMatchObject({
      status: "ENDED",
      endedBy: "EXPIRED",
      endedAt: null,
    });
  });

  it("stay invisible to every other service", async () => {
    const id = await allow();
    const unknown = randomUUID();
    expect(ids(await send("", { machine: other }))).toEqual([]);
    for (const [path, method] of [
      ["", "GET"],
      ["/end", "POST"],
    ] as const) {
      const foreign = await send(`/${id}${path}`, { machine: other, method });
      expect(foreign).toEqual(await send(`/${unknown}${path}`, { machine: other, method }));
      expect(foreign).toMatchObject({ status: 404, body: { error: "not_found" } });
    }
    expect((await send(`/${id}`)).body).toMatchObject({ status: "ACTIVE" });
  });

  it("can be handed back, once", async () => {
    const id = await allow();
    const first = await send(`/${id}/end`, { method: "POST" });
    expect(first).toMatchObject({ status: 200, body: { id, status: "ENDED", endedBy: "SERVICE" } });
    expect(await send(`/${id}/end`, { method: "POST" })).toEqual(first);
    expect(
      await requestGrant({
        service,
        delegationId: id,
        resource: goals.identifier,
        scopes: [read],
      }),
    ).toMatchObject({ reason: "delegation_ended" });
    expect(await world.history(id)).toMatchObject([
      {
        eventType: "agent_delegation.ended",
        actorType: "machine",
        actorId: service.clientId,
        clientId: service.clientId,
        metadata: { endedBy: "SERVICE" },
      },
      { eventType: "id_jag.denied" },
    ]);
  });

  it("can be read and handed back while an administrator halts the service", async () => {
    const id = await allow();
    const lift = await halt(world.adminId, { machineClientId: service.id });
    try {
      expect(ids(await send(""))).toEqual([id]);
      expect((await send(`/${id}/end`, { method: "POST" })).status).toBe(200);
    } finally {
      await lift();
    }
  });
});

describe("access", () => {
  it("needs a machine token with weldall:delegations and a fresh proof", async () => {
    const id = await allow();
    expect(await dispatch(new Request(endpoint))).toMatchObject({
      status: 401,
      body: { error: "invalid_token" },
    });
    for (const [path, method] of [
      ["", "GET"],
      [`/${id}`, "GET"],
      [`/${id}/end`, "POST"],
    ] as const) {
      expect(await send(path, { method, scope: GROUPS_LIST_SCOPE_KEY })).toMatchObject({
        status: 403,
        body: { error: "insufficient_scope" },
      });
      const url = `${endpoint}${path}`;
      const token = await service.token([DELEGATIONS_SCOPE_KEY]);
      const request = await service.request({ method, url, token });
      expect((await dispatch(request.clone())).status).toBe(200);
      expect(await dispatch(request)).toMatchObject({
        status: 401,
        body: { error: "invalid_dpop_proof" },
      });
    }
  });

  it("refuses a malformed filter instead of listing everything", async () => {
    for (const query of ["?agentId=", "?agentId=two%20words", "?agentId=a&agentId=b", "?agent=a"])
      expect(await send(query), query).toMatchObject({
        status: 400,
        body: { error: "invalid_request" },
      });
  });
});
