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
      connectors: [],
      definitionHash: "a".repeat(64),
      confirmedAt: expect.any(String),
      expiresAt: expect.any(String),
      endedAt: null,
    };
    expect((answer.body.delegations as unknown[])[1]).toEqual(expected);
    // The filter is part of the address that the proof does not cover.
    expect(await send("?agentId=monday-report")).toEqual({
      status: 200,
      body: { delegations: [expected], truncated: false },
    });
    expect(await send("?agentId=unknown")).toEqual({
      status: 200,
      body: { delegations: [], truncated: false },
    });
    expect(await send(`/${id}`)).toEqual({ status: 200, body: expected });
  });

  it("are found however many others use the same agent ID", async () => {
    const bob = await world.person("bob", [read]);
    const agentId = "monday-report";
    const active = await allow({ agentId, createdAt: new Date(Date.now() - 10 * DAY) });
    const ended = { status: "ENDED" as const, endedAt: new Date(), endedBy: "OWNER" as const };
    const earlier = await allow({ agentId, ...ended });
    const { scopes: _scopes, ...row } = {
      ...(await db.agentDelegation.findUniqueOrThrow({ where: { id: active } })),
      scopes: undefined,
    };
    // Bob opens links of his own; nothing limits how many.
    await db.agentDelegation.createMany({
      data: Array.from({ length: 200 }, () => ({
        ...row,
        id: randomUUID(),
        requestJti: randomUUID(),
        ownerId: bob.id,
        createdAt: new Date(),
        openUntil: new Date(Date.now() + 60_000),
        status: "OPEN" as const,
        confirmedAt: null,
        ownerAccountId: null,
      })),
    });

    const all = await send(`?agentId=${agentId}`);
    expect(ids(all)).toHaveLength(200);
    // What is active comes first, and the answer says that something is missing.
    expect(ids(all)[0]).toBe(active);
    expect(all.body.truncated).toBe(true);

    const ofAlice = await send(`?agentId=${agentId}&personId=${alice.id}`);
    expect(ids(ofAlice)).toEqual([active, earlier]);
    expect(ofAlice.body.truncated).toBe(false);
    expect(ids(await send(`?personId=${alice.id}`))).toEqual([active, earlier]);
    expect(ids(await send(`?personId=${alice.id}`, { machine: other }))).toEqual([]);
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
    for (const query of [
      "?agentId=",
      "?agentId=two%20words",
      "?agentId=a&agentId=b",
      "?agent=a",
      "?personId=",
      "?personId=a&personId=b",
      `?agentId=a&personId=${"x".repeat(192)}`,
    ])
      expect(await send(query), query).toMatchObject({
        status: 400,
        body: { error: "invalid_request" },
      });
  });
});
