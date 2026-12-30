import { MACHINE_TOKEN_TYP, generateEs256KeyPair, signEs256 } from "@weldall/sdk";
import { importJWK, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GOALS,
  RUN_EVERY_SECONDS,
  RUNNER,
  WELDALL,
  createWorld,
  type Delegation,
} from "./world.js";

const definition = {
  id: "goal-watch",
  title: "Alice's private goal watch",
  resource: `${GOALS}/api`,
  scopes: ["goals:read"],
  url: `${GOALS}/api/goals?year=2026`,
};

const invitation = {
  id: "weekly-invitation",
  title: "Weekly invitation",
  connector: "google",
  call: {
    method: "POST",
    url: "https://www.googleapis.com/calendar/v3/calendars/primary/events",
    body: { summary: "Goals of the week" },
  },
};

let world: Awaited<ReturnType<typeof createWorld>>;
let logged: string[];
let now: number;

beforeEach(async () => {
  logged = [];
  for (const level of ["log", "info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => {
      logged.push(parts.map((part) => (part instanceof Error ? part.stack : part)).join(" "));
    });
  world = await createWorld();
  now = Date.now();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Alice hands the agent over; answers the signed request inside the link. */
const push = (change: Partial<typeof definition> = {}) => pushAgent({ ...definition, ...change });
async function pushAgent(agent: object) {
  const response = await world.call("alice", "/api/agents", agent);
  expect(response.status, await response.clone().text()).toBe(201);
  const { confirm } = (await response.json()) as { confirm: string };
  const { payload } = await jwtVerify<{ agent: { definition_hash: string } }>(
    new URL(confirm).searchParams.get("request")!,
    await importJWK(world.machineKey.publicJwk, "ES256"),
  );
  return { confirm, claims: payload };
}

/** What Weldall knows once Alice clicked "Allow". */
async function pushAndAllow(agent: { id: string } = definition) {
  const { claims } = await pushAgent(agent);
  const delegation: Delegation = {
    id: "6f0c2a4e",
    agentId: agent.id,
    status: "ACTIVE",
    person: { id: "alice" },
    definitionHash: claims.agent.definition_hash,
  };
  world.weldall.delegations = [delegation];
  return delegation;
}

const nextInterval = async () => {
  now += RUN_EVERY_SECONDS * 1_000;
  await world.runner.runDue(now);
};
const state = async ({ id }: { id: string } = definition) =>
  (await (await world.call("alice", `/api/agents/${id}`)).json()) as Record<string, unknown> & {
    lastRun?: Record<string, unknown>;
  };

describe("handing an agent over", () => {
  it("answers a link that asks this person for exactly these rights", async () => {
    const { confirm, claims } = await push();
    expect(confirm.startsWith(`${WELDALL}/delegations/start?request=`)).toBe(true);
    expect(claims).toMatchObject({
      iss: "agent-runner",
      sub: "alice",
      aud: WELDALL,
      agent: { id: "goal-watch", title: definition.title },
      rights: [{ resource: `${GOALS}/api`, scopes: ["goals:read"] }],
      days: 30,
    });
    expect(claims.agent.definition_hash).toMatch(/^[a-f0-9]{64}$/);
    await expect(state()).resolves.toEqual({
      agent: "goal-watch",
      title: definition.title,
      status: "waiting",
    });
  });

  it("changes the definition hash with everything that a run does", async () => {
    const hash = async (change: Partial<typeof definition>) =>
      (await push(change)).claims.agent.definition_hash;
    const first = await hash({});
    expect(await hash({})).toBe(first);
    expect(await hash({ url: `${GOALS}/api/goals?year=2027` })).not.toBe(first);
  });

  it("refuses an address outside of the resource", async () => {
    for (const url of [
      "https://attacker.example.com/api/goals",
      `${GOALS}/api-other/goals`,
      `${GOALS}/api/../admin`,
      `${GOALS}/admin`,
    ])
      expect((await world.call("alice", "/api/agents", { ...definition, url })).status, url).toBe(
        400,
      );
  });

  it("refuses incomplete and unknown fields", async () => {
    for (const change of [{ id: "two words" }, { title: " " }, { scopes: [] }, { extra: true }])
      expect(
        (await world.call("alice", "/api/agents", { ...definition, ...change })).status,
        JSON.stringify(change),
      ).toBe(400);
    expect((await world.call("alice", "/api/agents", "x".repeat(20_000))).status).toBe(413);
  });

  it("shows an agent only to the person who handed it over", async () => {
    await push();
    expect((await world.call("bob", `/api/agents/${definition.id}`)).status).toBe(404);
  });

  it("limits the agents of one person", async () => {
    for (let index = 0; index < 10; index += 1) await push({ id: `agent-${index}` });
    expect(
      (await world.call("alice", "/api/agents", { ...definition, id: "one-more" })).status,
    ).toBe(409);
    await push({ id: "agent-3" });
  });

  it("refuses machines, because an agent works in the name of a person", async () => {
    const key = await generateEs256KeyPair();
    const issuedAt = Math.floor(Date.now() / 1_000);
    const token = await signEs256(
      {
        iss: WELDALL,
        sub: "machine:other",
        client_id: "other",
        azp: "other",
        aud: `${RUNNER}/api`,
        scope: "agents:push",
        identity_type: "machine",
        token_type: "machine",
        cnf: { jkt: key.jkt },
        iat: issuedAt,
        exp: issuedAt + 300,
        jti: crypto.randomUUID(),
      },
      { kid: world.issuerKid, privateJwk: world.issuerKey.privateJwk, typ: MACHINE_TOKEN_TYP },
    );
    expect((await world.callWith(token, key, "/api/agents", definition)).status).toBe(403);
  });
});

describe("running an agent", () => {
  it("reads as the person, with a new key for each run", async () => {
    const delegation = await pushAndAllow();
    await world.runner.runDue(now);
    await expect(state()).resolves.toMatchObject({
      status: "active",
      lastRun: {
        outcome: "succeeded",
        result: { goals: ["Ship it"], identityType: "user", subject: "alice" },
      },
    });
    await nextInterval();

    const { grants } = world.weldall;
    expect(grants).toHaveLength(2);
    for (const { claims, jkt } of grants)
      expect(claims).toMatchObject({
        weldall_delegation: delegation.id,
        weldall_definition_hash: delegation.definitionHash,
        resource: `${GOALS}/api`,
        scope: "goals:read",
        cnf: { jkt },
      });
    expect(new Set(grants.map(({ jkt }) => jkt)).size).toBe(2);
    expect(grants.some(({ jkt }) => jkt === world.machineKey.jkt)).toBe(false);
    expect(new Set(grants.map(({ claims }) => claims.weldall_run_id)).size).toBe(2);
  });

  it("runs once per interval", async () => {
    await pushAndAllow();
    await world.runner.runDue(now);
    await world.runner.runDue(now + 1_000);
    expect(world.weldall.grants).toHaveLength(1);
  });

  it("waits until the right person allowed this very definition", async () => {
    const allowed = await pushAndAllow();
    world.weldall.delegations = [
      { ...allowed, id: "of-bob", person: { id: "bob" } },
      { ...allowed, id: "earlier-definition", definitionHash: "b".repeat(64) },
      { ...allowed, id: "not-decided", status: "OPEN" },
      { ...allowed, id: "over", status: "ENDED" },
    ];
    await world.runner.runDue(now);
    expect(world.weldall).toMatchObject({ lookups: 1, grants: [] });
    await expect(state()).resolves.toMatchObject({ status: "waiting" });

    world.weldall.delegations.push(allowed);
    await nextInterval();
    await expect(state()).resolves.toMatchObject({ status: "active" });
  });

  it("finds the delegation of the owner however many others use the same agent id", async () => {
    const allowed = await pushAndAllow();
    const ofBob = { ...allowed, person: { id: "bob" } };
    world.weldall.delegations.unshift(
      ...Array.from({ length: 200 }, (_, index) => ({ ...ofBob, id: `of-bob-${index}` })),
    );
    await world.runner.runDue(now);
    await expect(state()).resolves.toMatchObject({ status: "active" });
  });

  it.each(["delegation_ended", "confirmation_required"])(
    "stops after %s and goes on with the next delegation",
    async (reason) => {
      const ended = await pushAndAllow();
      await world.runner.runDue(now);
      world.weldall.refusal = { reason, status: 400 };
      await nextInterval();
      await expect(state()).resolves.toMatchObject({
        status: "stopped",
        reason,
        lastRun: { outcome: "refused", reason },
      });

      // Without a delegation it asks for no token.
      world.weldall.delegations = [{ ...ended, status: "ENDED" }];
      world.weldall.refusal = undefined;
      await nextInterval();
      expect(world.weldall.grants).toHaveLength(2);
      await expect(state()).resolves.toMatchObject({ status: "stopped", reason });

      world.weldall.delegations.push({ ...ended, id: "next" });
      await nextInterval();
      expect(world.weldall.grants.at(-1)?.claims.weldall_delegation).toBe("next");
      await expect(state()).resolves.toMatchObject({
        status: "active",
        lastRun: { outcome: "succeeded" },
      });
    },
  );

  it("comes back when Weldall says so while a directory is unavailable", async () => {
    await pushAndAllow();
    world.weldall.refusal = { reason: "directory_unavailable", status: 503, retryAfter: 5 };
    await world.runner.runDue(now);
    await world.runner.runDue(now + 4_000);
    expect(world.weldall.grants).toHaveLength(1);

    world.weldall.refusal = undefined;
    await world.runner.runDue(now + 5_000);
    await expect(state()).resolves.toMatchObject({
      status: "active",
      lastRun: { outcome: "succeeded" },
    });
  });

  it.each(["service_stopped", "not_delegable", "right_withdrawn"])(
    "skips a run after %s and tries the next one",
    async (reason) => {
      await pushAndAllow();
      world.weldall.refusal = { reason, status: 400 };
      await world.runner.runDue(now);
      await expect(state()).resolves.toMatchObject({
        status: "active",
        lastRun: { outcome: "refused", reason },
      });
      world.weldall.refusal = undefined;
      await nextInterval();
      await expect(state()).resolves.toMatchObject({ lastRun: { outcome: "succeeded" } });
    },
  );

  it("keeps other agents running when one of them fails", async () => {
    await push({ id: "broken", url: `${GOALS}/api/missing` });
    const broken = (await push({ id: "broken", url: `${GOALS}/api/missing` })).claims;
    const allowed = await pushAndAllow();
    world.weldall.delegations.push({
      ...allowed,
      id: "broken-1",
      agentId: "broken",
      definitionHash: broken.agent.definition_hash,
    });
    await world.runner.runDue(now);
    await expect(state()).resolves.toMatchObject({ lastRun: { outcome: "succeeded" } });
    await expect((await world.call("alice", "/api/agents/broken")).json()).resolves.toMatchObject({
      status: "active",
      lastRun: { outcome: "failed" },
    });
  });

  it("logs neither credentials nor what an agent is about", async () => {
    await pushAndAllow();
    await world.runner.runDue(now);
    world.weldall.refusal = { reason: "right_withdrawn", status: 400 };
    await nextInterval();
    const text = logged.join("\n");
    expect(text).toContain("right_withdrawn");
    expect(text).not.toContain("eyJ");
    expect(text).not.toContain(definition.title);
    expect(text).not.toContain("Ship it");
    expect(text).not.toContain(world.machineKey.privateJwk.d);
  });
});

describe("an agent that uses a connector", () => {
  const connections = [
    { id: "connection-jira", connectorKey: "jira" },
    { id: "connection-work", connectorKey: "google" },
  ];

  it("asks for the connector, and for no right at a service", async () => {
    const { claims } = await pushAgent(invitation);
    expect(claims).toMatchObject({ sub: "alice", connectors: ["google"], days: 30 });
    expect(claims).not.toHaveProperty("rights");
  });

  it("writes through a connector", async () => {
    const delegation = await pushAndAllow(invitation);
    world.weldall.connections = connections;
    await world.runner.runDue(now);
    await nextInterval();
    await expect(state(invitation)).resolves.toMatchObject({
      status: "active",
      lastRun: { outcome: "succeeded", result: { id: "event-1" } },
    });

    // No token for a service: every call goes to Weldall with the token of the machine.
    expect(world.weldall.grants).toEqual([]);
    const { calls } = world.weldall;
    expect(calls).toHaveLength(2);
    for (const { headers, ...call } of calls) {
      expect(call).toEqual({
        connector: "google",
        method: "POST",
        body: JSON.stringify(invitation.call.body),
      });
      expect(Object.fromEntries(headers)).toMatchObject({
        "content-type": "application/json",
        "x-weldall-connection": "connection-work",
        "x-weldall-upstream-url": invitation.call.url,
        "x-weldall-delegation": delegation.id,
        "x-weldall-definition-hash": delegation.definitionHash,
      });
    }
    const runs = calls.map(({ headers }) => headers.get("x-weldall-run"));
    expect(new Set(runs).size).toBe(2);
    await expect(state(invitation)).resolves.toMatchObject({ lastRun: { id: runs[1] } });
  });

  it("sends no body where it has none", async () => {
    const { body: _body, ...call } = { ...invitation.call, method: "GET" };
    await pushAndAllow({ ...invitation, call } as typeof invitation);
    world.weldall.connections = connections;
    await world.runner.runDue(now);
    expect(world.weldall.calls).toMatchObject([{ method: "GET", body: "" }]);
    expect(world.weldall.calls[0]!.headers.has("content-type")).toBe(false);
  });

  it("changes the definition hash with everything that a run sends", async () => {
    const hash = async (change: object) =>
      (await pushAgent({ ...invitation, ...change })).claims.agent.definition_hash;
    const { call } = invitation;
    const hashes = [
      await hash({}),
      await hash({ connector: "google-2" }),
      await hash({ call: { ...call, method: "PUT" } }),
      await hash({ call: { ...call, url: `${call.url}?sendUpdates=all` } }),
      await hash({ call: { ...call, body: { summary: "Something else" } } }),
    ];
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(await hash({ title: "Another title" })).toBe(hashes[0]);
  });

  it("refuses an agent that is neither the one kind nor the other", async () => {
    const { call } = invitation;
    for (const change of [
      { call: undefined },
      { connector: "Not a key" },
      { call: { ...call, method: "CONNECT" } },
      { call: { ...call, url: "http://www.googleapis.com/" } },
      { resource: definition.resource, scopes: definition.scopes, url: definition.url },
    ])
      expect(
        (await world.call("alice", "/api/agents", { ...invitation, ...change })).status,
        JSON.stringify(change),
      ).toBe(400);
  });

  it.each(["delegation_ended", "not_delegable"])(
    "treats the refusal %s like one for a service",
    async (reason) => {
      await pushAndAllow(invitation);
      world.weldall.connections = connections;
      world.weldall.refusal = { reason, status: 403 };
      await world.runner.runDue(now);
      expect(world.weldall.calls).toEqual([]);
      await expect(state(invitation)).resolves.toMatchObject({
        status: reason === "delegation_ended" ? "stopped" : "active",
        lastRun: { outcome: "refused", reason },
      });
    },
  );

  it("does not repeat a call that the provider refused, before the next interval", async () => {
    await pushAndAllow(invitation);
    world.weldall.connections = connections;
    world.weldall.provider = { status: 500, body: { error: "private details" } };
    await world.runner.runDue(now);
    await world.runner.runDue(now + 1_000);
    expect(world.weldall.calls).toHaveLength(1);
    await expect(state(invitation)).resolves.toMatchObject({ lastRun: { outcome: "failed" } });
    expect(logged.join("\n")).not.toContain("private details");
  });

  it("waits while no connection for it works", async () => {
    await pushAndAllow(invitation);
    world.weldall.connections = [connections[0]!];
    await world.runner.runDue(now);
    await expect(state(invitation)).resolves.toMatchObject({
      status: "active",
      lastRun: { outcome: "failed" },
    });
    world.weldall.connections = connections;
    await nextInterval();
    await expect(state(invitation)).resolves.toMatchObject({ lastRun: { outcome: "succeeded" } });
  });
});
