import { randomUUID } from "node:crypto";
import {
  AUTOMATIONS_SCOPE_KEY,
  db,
  DELEGATE_SCOPE_KEY,
  DELEGATIONS_SCOPE_KEY,
  LOGIN_SCOPE_KEY,
} from "@weldall/db";
import {
  connectorFetch,
  DelegationRefusedError,
  type DelegationRun,
  type DpopKeyPair,
} from "@weldall/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildConnectorState,
  runConnectorTransaction,
  saveConnectorConfiguration,
} from "../src/server/connectors/configuration.js";
import { connectorScopeInclude } from "../src/server/connectors/access.js";
import type { AgentBan } from "../src/server/delegations/bans.js";
import { endDelegation } from "../src/server/delegations/lifecycle.js";
import {
  agentOf,
  callsOf,
  personToken,
  runHeaders,
  send,
  slowBody,
  type Answer,
} from "./agent-calls.js";
import {
  createDelegationWorld,
  halt,
  type DelegationWorld,
  type TestConnection,
  type TestConnector,
  type TestPerson,
} from "./agent-delegation-world.js";
import { providerJson, type TestMachine } from "./machine-api-client.js";
import { expireCachedMemberships } from "./membership-cache.js";

const DAY = 86_400_000;
const events = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const sendMail = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
const driveFile = "https://www.googleapis.com/drive/v3/files/file-1";

let world: DelegationWorld;
let service: TestMachine;
let other: TestMachine;
let google: TestConnector;
let second: TestConnector;
let alice: TestPerson;
let bob: TestPerson;
let work: TestConnection;
let home: TestConnection;
let team: TestConnection;
let ofBob: TestConnection;
let atSecond: TestConnection;
let delegationId: string;
let providerId: string;
let [mail, useTeam] = ["", ""];
const directory = { unreachable: false, inactive: "", active: "" };
/** Google, as Weldall reaches it. */
const provider = vi.fn<(request: Request) => Promise<Response>>();
/** Google's endpoint for new access tokens. */
const refresh = vi.fn<() => Promise<Response>>();

beforeAll(async () => {
  world = await createDelegationWorld("deleg-calls");
  [mail, useTeam] = [world.scope("mail"), world.scope("use-team")];
  service = await world.agentService("agent-runner");
  other = await world.agentService("other-runner");
  const agentServices = [service.clientId, other.clientId];
  await world.resource("goals", { scopes: ["mail", "use-team"], agentServices });
  google = await world.connector("google", { agentServices, requiredScopes: [mail] });
  second = await world.connector("second", { agentServices });
  alice = await world.person("alice", [mail, useTeam]);
  bob = await world.person("bob", [mail]);
  work = await world.connection({ owner: alice, connector: google, name: "work" });
  home = await world.connection({ owner: alice, connector: google, name: "home" });
  ofBob = await world.connection({ owner: bob, connector: google, name: "work" });
  atSecond = await world.connection({ owner: alice, connector: second, name: "second" });
  team = await world.sharedConnection({ connector: google, useScopes: [useTeam] });

  // A directory that knows nobody, but decides about someone: all answers depend on it.
  const { createGroupAssignments, createGroupProvider } =
    await import("../src/server/group-providers/service.js");
  const actor = { id: world.adminId, requestId: `setup-${world.prefix}` };
  const origin = `https://${world.prefix}.example`;
  ({ id: providerId } = await createGroupProvider(
    {
      key: world.prefix,
      name: "Directory",
      adapterType: "management-api-v1",
      baseUrl: origin,
      token: "test-token",
      enabled: true,
    },
    actor,
  ));
  await createGroupAssignments({ providerId, groupIds: ["staff"], scopeKeys: [mail] }, actor);
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.startsWith(origin))
      return directory.unreachable
        ? new Response(null, { status: 503 })
        : providerJson(
            new URL(request.url).pathname === "/api/management/users/"
              ? [directory.inactive, directory.active]
                  .filter((email) => email === new URL(request.url).searchParams.get("mail"))
                  .map((email) => ({
                    username: "x",
                    email,
                    is_active: email === directory.active,
                  }))
              : { username: "x", email: directory.active, is_active: true, groups: [] },
          );
    if (request.url === "https://oauth2.googleapis.com/token") return refresh();
    return provider(request);
  });
});

beforeEach(async () => {
  Object.assign(directory, { unreachable: false, inactive: "", active: "" });
  expireCachedMemberships();
  provider.mockReset().mockImplementation(async () => Response.json({ ok: true }));
  refresh
    .mockReset()
    .mockImplementation(async () =>
      Response.json({ access_token: "refreshed-token", expires_in: 3_600, token_type: "Bearer" }),
    );
  await db.agentDelegation.deleteMany({
    where: { machineClientId: { in: [service.id, other.id] } },
  });
  await db.connection.updateMany({
    where: { connector: { key: { startsWith: world.prefix } } },
    data: { rateCount: 0, status: "READY" },
  });
  delegationId = await allow([work, atSecond]);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.groupScopeAssignment.deleteMany({ where: { providerId } });
  await db.groupProvider.deleteMany({ where: { id: providerId } });
  await world.remove();
});

const allow = (
  connections: (TestConnection & { except?: AgentBan[] })[],
  { owner = alice, machine = service, data = {} as object } = {},
) => world.delegation({ owner, service: machine, connections, data });

type Call = {
  connector?: TestConnector;
  connection?: string;
  method?: string;
  url?: string;
  body?: string;
  headers?: Record<string, string>;
  /** Another delegation, run or service than the usual one. */
  run?: Partial<DelegationRun>;
  machine?: TestMachine;
};
/** One call as an agent service makes it, with the SDK. */
const call = async ({
  connector = google,
  connection = work.id,
  url = events,
  run = {},
  machine = service,
  ...request
}: Call = {}) =>
  connectorFetch({
    ...(await agentOf(machine, delegationId, run)),
    connectorKey: connector.key,
    connection,
    url,
    ...request,
  });

/** A refusal as the agent service sees it. It reached no provider and left exactly one record. */
async function refused(input: Call = {}) {
  const id = input.run?.delegationId ?? delegationId;
  const before = await callsOf(id);
  provider.mockClear();
  const error = await call(input).then(
    (response) => ({ answered: response.status }),
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(DelegationRefusedError);
  expect(provider).not.toHaveBeenCalled();
  const { delegationReason: reason, status, code, retryAfter } = error as DelegationRefusedError;
  const added = (await callsOf(id)).slice(before.length);
  expect(added).toHaveLength(1);
  const { outcome, metadata, subjectId, actorType } = added[0]!;
  const { detail, reason: recorded, ban } = (metadata.delegation ?? {}) as Record<string, string>;
  expect(recorded).toBe(reason);
  return {
    status,
    reason: reason ?? code,
    ...(retryAfter === undefined ? {} : { retryAfter }),
    record: {
      actorType,
      outcome,
      detail,
      subjectId,
      ...(ban === undefined ? {} : { ban }),
    },
  };
}
const refusal = (reason: string, detail: string, subjectId = work.id) => ({
  status: reason === "directory_unavailable" ? 503 : 403,
  reason,
  record: {
    actorType: "agent",
    outcome: reason === "directory_unavailable" ? "failed" : "denied",
    detail,
    subjectId,
  },
});

/** Changes something for one check and puts it back, also when the check fails. */
async function during<T>(change: () => Promise<() => Promise<unknown>>, check: () => Promise<T>) {
  const undo = await change();
  try {
    return await check();
  } finally {
    await undo();
  }
}
const setConnector =
  (data: object, connector = google) =>
  async () => {
    const before = await db.connector.findUniqueOrThrow({ where: { id: connector.id } });
    const set = (values: object) =>
      db.connector.update({ where: { id: connector.id }, data: values });
    await set(data);
    return () =>
      set(Object.fromEntries(Object.keys(data).map((key) => [key, before[key as never] ?? null])));
  };
const without = (person: TestPerson, scope: string) => async () => {
  await world.withdraw(person.email, scope);
  return () => world.grant(person.email, [scope]);
};
const halting = (target: Parameters<typeof halt>[1]) => () => halt(world.adminId, target);
const rateCount = async (id = work.id) =>
  (await db.connection.findUniqueOrThrow({ where: { id } })).rateCount;

const asAgent = async (machine = service, scope = DELEGATIONS_SCOPE_KEY as string) => ({
  key: machine.key as DpopKeyPair,
  token: await machine.token([scope]),
});
const connectorHeaders = (connection = work.id, url = events) => ({
  "x-weldall-connection": connection,
  "x-weldall-upstream-url": url,
});
/** The same call by the person's own CLI. */
const asPerson = async (person = alice, headers: Record<string, string> = {}): Promise<Answer> =>
  send({
    as: await personToken(person),
    path: `/connectors/${google.key}`,
    headers: { ...connectorHeaders(), ...headers },
  });

describe("what an agent can do", () => {
  it("writes, sends and deletes through the person's connection", async () => {
    const calls = [
      { method: "POST", url: events, body: '{"summary":"Review"}', status: 200 },
      { method: "POST", url: sendMail, body: '{"raw":"QQ=="}', status: 200 },
      { method: "PATCH", url: driveFile, body: '{"name":"New"}', status: 200 },
      { method: "DELETE", url: driveFile, status: 204 },
      { method: "GET", url: `${events}?maxResults=1`, status: 200 },
    ];
    for (const { status, ...request } of calls) {
      provider.mockReset().mockImplementation(async (sent) => {
        expect(sent.method).toBe(request.method);
        expect(sent.url).toBe(request.url);
        expect(await sent.text()).toBe(request.body ?? "");
        const headers = Object.fromEntries(sent.headers);
        // For Google it is the person. Nothing says that it was an agent.
        expect(headers).toMatchObject({
          authorization: `Bearer ${work.accessToken}`,
          prefer: "minimal",
        });
        expect(Object.keys(headers).filter((name) => /weldall|dpop/.test(name))).toEqual([]);
        return status === 204 ? new Response(null, { status }) : Response.json({ id: "1" });
      });
      const response = await call({
        ...request,
        headers: { prefer: "minimal", ...(request.body && { "content-type": "application/json" }) },
      });
      expect(response.status).toBe(status);
      expect(await response.text()).toBe(status === 204 ? "" : '{"id":"1"}');
      expect(provider).toHaveBeenCalledOnce();
    }
    expect((await callsOf(delegationId)).map(({ outcome }) => outcome)).toEqual(
      calls.map(() => "success"),
    );
  });

  it("takes the connection by its name, and one of several chosen ones", async () => {
    const both = await allow([work, home]);
    for (const connection of [work, home]) {
      const response = await call({ connection: connection.name, run: { delegationId: both } });
      expect(response.status).toBe(200);
      expect(provider.mock.lastCall![0].headers.get("authorization")).toBe(
        `Bearer ${connection.accessToken}`,
      );
    }
  });

  it("returns what the provider refuses, and records it", async () => {
    provider.mockResolvedValue(Response.json({ error: "no" }, { status: 404 }));
    const response = await call();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "no" });
    expect(await callsOf(delegationId)).toMatchObject([
      { outcome: "failed", metadata: { status: 404 } },
    ]);
  });

  it("refuses what the person cannot do, and shares their rate limit", async () => {
    await expect(refused({ url: "https://evil.example.com/steal" })).resolves.toMatchObject({
      status: 400,
      reason: "invalid_target",
      record: { actorType: "agent", outcome: "failed" },
    });
    await call();
    await asPerson();
    expect(await rateCount()).toBe(2);
    await db.connection.update({
      where: { id: work.id },
      data: { rateCount: 60, rateWindow: new Date() },
    });
    await expect(refused()).resolves.toMatchObject({ status: 429, reason: "rate_limit" });
    await expect(asPerson()).resolves.toMatchObject({ status: 429, error: "rate_limit" });
  });

  it("uses a shared connection as the person does", async () => {
    const shared = { run: { delegationId: await allow([team]) }, connection: team.id };
    expect((await call(shared)).status).toBe(200);
    expect(provider.mock.lastCall![0].headers.get("authorization")).toBe(
      `Bearer ${team.accessToken}`,
    );
    await during(without(alice, useTeam), async () => {
      expect(await refused(shared)).toEqual(refusal("right_withdrawn", "missing", team.id));
      await expect(asPerson(alice, connectorHeaders(team.id))).resolves.toMatchObject({
        status: 403,
        error: "connection_denied",
      });
    });
    expect((await call(shared)).status).toBe(200);
  });

  it("records a changed definition and goes on", async () => {
    expect((await call({ run: { definitionHash: "b".repeat(64) } })).status).toBe(200);
    expect((await call()).status).toBe(200);
    expect((await callsOf(delegationId)).map(({ metadata }) => metadata.delegation)).toEqual([
      expect.objectContaining({ definitionHash: "b".repeat(64), definitionChanged: true }),
      expect.not.objectContaining({ definitionChanged: true }),
    ]);
  });

  it("renews expired credentials, and the record says that it was the agent", async () => {
    const expired = await world.connection({
      owner: alice,
      connector: google,
      name: "expired",
      credentials: { expiresAt: 0 },
    });
    const id = await allow([expired]);
    const response = await call({ connection: expired.id, run: { delegationId: id } });
    expect(response.status).toBe(200);
    expect(provider.mock.lastCall![0].headers.get("authorization")).toBe("Bearer refreshed-token");
    expect(await callsOf(id)).toMatchObject([
      {
        eventType: "connector.lifecycle",
        actorType: "agent",
        metadata: { operation: "connection.refreshed" },
      },
      { eventType: "connector.request", actorType: "agent", outcome: "success" },
    ]);
  });
});

describe("calls at the same time", () => {
  it("all go through, each once, next to those of the person", async () => {
    // Agents call tools in parallel, and the provider takes its time.
    provider.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return Response.json({ ok: true });
    });
    for (let round = 1; round <= 4; round++) {
      const answers = await Promise.all([
        ...Array.from({ length: 3 }, async () => (await call()).status),
        ...Array.from({ length: 2 }, async () => (await asPerson()).status),
      ]);
      expect(answers, `round ${round}`).toEqual([200, 200, 200, 200, 200]);
    }
    expect(provider).toHaveBeenCalledTimes(20);
    expect(await rateCount()).toBe(20);
  });

  it("are told to come back, unsent, when others always commit first", async () => {
    // PostgreSQL answers this way to whoever changes a row that another call has just changed.
    const conflict = `test_conflict_${randomUUID().slice(0, 8)}`;
    await db.$executeRawUnsafe(
      `CREATE FUNCTION "${conflict}"() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'could not serialize access' USING ERRCODE = 'serialization_failure'; END $$ LANGUAGE plpgsql`,
    );
    const lose = async (condition: string, check: () => Promise<unknown>) => {
      await db.$executeRawUnsafe(
        `CREATE TRIGGER "${conflict}" BEFORE UPDATE ON "Connection" FOR EACH ROW WHEN (NEW."id" = '${work.id}' AND ${condition}) EXECUTE FUNCTION "${conflict}"()`,
      );
      try {
        await check();
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER "${conflict}" ON "Connection"`);
      }
    };
    try {
      // While the call is counted, and once more right before it is sent.
      for (const column of ["rateCount", "requestCount"])
        await lose(`NEW."${column}" <> OLD."${column}"`, async () => {
          expect(await refused(), column).toMatchObject({
            status: 429,
            reason: "rate_limit",
            retryAfter: 1,
            record: { outcome: "failed" },
          });
          await expect(asPerson(), column).resolves.toMatchObject({
            status: 429,
            error: "rate_limit",
            retryAfter: "1",
          });
        });
      expect(provider).not.toHaveBeenCalled();
    } finally {
      await db.$executeRawUnsafe(`DROP FUNCTION "${conflict}"()`);
    }
    expect((await call()).status).toBe(200);
  }, 30_000);
});

describe("who may call", () => {
  it("never falls back to another verifier", async () => {
    const path = `/connectors/${google.key}`;
    const headers = { ...connectorHeaders(), ...runHeaders(delegationId) };
    const mcp = await world.agentService("mcp-machine", ["weldall:mcp"]);
    const person = await personToken(alice);
    for (const target of [
      { path },
      { path: "/api/me/connectors" },
      { path: "/api/me/connections" },
      { path: "/api/me/mcp/connectors" },
      { path: "/api/me/mcp/connections" },
      ...["tools", "resources", "call", "read-resource"].map((name) => ({
        path: `/api/me/mcp/connectors/${google.key}/${name}`,
        method: "POST",
        body: "{}",
      })),
    ]) {
      // With the header it is an agent, whoever else the token could be.
      await expect(
        send({ ...target, as: person, headers }),
        `person at ${target.path}`,
      ).resolves.toMatchObject({ status: 401, error: "invalid_token" });
      await expect(
        send({ ...target, as: await asAgent(mcp, "weldall:mcp"), headers }),
        `other machine at ${target.path}`,
      ).resolves.toMatchObject({ status: 403, error: "insufficient_scope" });
      // Without it, the token of an agent service is good for nothing here.
      const plain = await send({
        ...target,
        as: await asAgent(),
        headers: connectorHeaders(),
      });
      expect([401, 403], `agent service at ${target.path}`).toContain(plain.status);
    }
    expect(provider).not.toHaveBeenCalled();
    expect(await callsOf(delegationId)).toEqual([]);
    // The same person without the header uses their own connection.
    await expect(asPerson()).resolves.toMatchObject({ status: 200, error: null });
  });

  it("refuses a lease and a delegation in one request, and a run without a name", async () => {
    for (const change of [
      { "x-weldall-lease": randomUUID() },
      { "x-weldall-delegation": "" },
      { "x-weldall-delegation": `${delegationId}, ${delegationId}` },
      { "x-weldall-run": "" },
      { "x-weldall-run": "two words" },
      { "x-weldall-definition-hash": "abc" },
    ])
      await expect(
        send({
          as: await asAgent(),
          path: `/connectors/${google.key}`,
          headers: { ...connectorHeaders(), ...runHeaders(delegationId, change) },
        }),
        JSON.stringify(change),
      ).resolves.toMatchObject({ status: 400, error: "invalid_request" });
    expect(provider).not.toHaveBeenCalled();
    expect(await callsOf(delegationId)).toEqual([]);
  });

  it("reaches no setup, deletion, lease or delegation route", async () => {
    const before = await db.connection.findUniqueOrThrow({ where: { id: work.id } });
    const setup = { connector: google.key, name: "new" };
    for (const [method, path, body] of [
      ["POST", "/api/me/connections", setup],
      ["POST", "/api/me/connections", { ...setup, reconnect: work.id }],
      ["GET", `/api/me/connections/${work.id}`],
      ["POST", `/api/me/connections/${work.id}`, {}],
      ["GET", `/api/me/connection-authorizations/${randomUUID()}`],
      ["DELETE", `/api/me/connection-authorizations/${randomUUID()}`],
      ["GET", "/api/me/connection-leases"],
      ["POST", "/api/me/connection-leases", { connection: work.id }],
      ["POST", `/api/me/connection-leases/${randomUUID()}/revoke`, {}],
      ["POST", "/api/delegations/requests", { request: "a.b.c" }],
      ["POST", `/api/delegations/${delegationId}/decision`, { decision: "allow" }],
      ["POST", `/api/delegations/${delegationId}/end`, {}],
    ] as const)
      await expect(
        send({
          as: await asAgent(),
          path,
          method,
          headers: { ...connectorHeaders(), ...runHeaders(delegationId) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        `${method} ${path}`,
      ).resolves.toMatchObject({ status: 401 });
    expect(await db.connection.findUniqueOrThrow({ where: { id: work.id } })).toEqual(before);
    expect(await db.connectionAuthorization.count({ where: { connectorId: google.id } })).toBe(0);
    await expect(
      db.agentDelegation.findUniqueOrThrow({ where: { id: delegationId } }),
    ).resolves.toMatchObject({ status: "ACTIVE" });
  });
});

describe("what stops an agent", () => {
  it("refuses another machine and a delegation of nobody alike", async () => {
    const id = delegationId;
    const unknown = {
      ...refusal("delegation_ended", "unknown", "unknown"),
      record: {
        actorType: "machine",
        outcome: "denied",
        detail: "unknown",
        subjectId: "unknown",
      },
    };
    expect(await refused({ machine: other })).toEqual(unknown);
    expect(await refused({ run: { delegationId: randomUUID() } })).toEqual(unknown);
    // The record names the machine that asked, not the person whose delegation it named.
    expect((await callsOf(id)).at(-1)).toMatchObject({
      actorId: other.id,
      actorEmail: null,
      clientId: other.clientId,
      runId: "run-42",
      metadata: { operation: "agent.request" },
    });
  });

  it("refuses another person, connection, a closed and a halted connector", async () => {
    // Bob allowed his own connection, and nothing leads from there to Alice's.
    const bobs = await allow([ofBob], { owner: bob });
    const notConfirmed = (subjectId: string) =>
      refusal("not_delegable", "connection_not_confirmed", subjectId);
    expect(await refused({ run: { delegationId: bobs } })).toEqual(notConfirmed("unknown"));
    expect((await call({ connection: "work", run: { delegationId: bobs } })).status).toBe(200);
    expect(provider.mock.lastCall![0].headers.get("authorization")).toBe(
      `Bearer ${ofBob.accessToken}`,
    );
    // Neither another person's, nor one that Alice did not choose, nor one that never was.
    for (const connection of [ofBob.id, home.id, "home", team.id, randomUUID(), "nothing"])
      expect(await refused({ connection }), connection).toEqual(notConfirmed("unknown"));

    const closed = refusal("not_delegable", "closed");
    for (const [change, expected] of [
      [setConnector({ delegationMaxDays: null }), closed],
      [setConnector({ enabled: false }), closed],
      [
        setConnector({ delegationServices: [other.clientId] }),
        refusal("not_delegable", "service_not_allowed"),
      ],
      [halting({ connectorId: google.id }), refusal("service_stopped", "halted_connector")],
      [halting({ machineClientId: service.id }), refusal("service_stopped", "halted_service")],
    ] as const)
      await during(change, async () => {
        expect(await refused()).toEqual(expected);
        // One connector that is closed or halted does not stop the others.
        if (expected.record.detail !== "halted_service")
          expect((await call({ connector: second, connection: atSecond.id })).status).toBe(200);
      });
    expect((await call()).status).toBe(200);
    // A connection works only at its own connector.
    await expect(refused({ connector: second })).resolves.toMatchObject({
      status: 403,
      reason: "connection_denied",
    });
  });

  it("refuses what is over, not decided yet or allowed for fewer days by now", async () => {
    const long = new Date(Date.now() - 40 * DAY);
    for (const [data, expected] of [
      [
        { status: "OPEN", confirmedAt: null, ownerAccountId: null },
        refusal("confirmation_required", "open"),
      ],
      [
        { status: "ENDED", endedAt: new Date(), endedBy: "OWNER" },
        refusal("delegation_ended", "ended"),
      ],
      [{ expiresAt: new Date(Date.now() - 1_000) }, refusal("delegation_ended", "expired")],
      [{ ownerAccountId: randomUUID() }, refusal("delegation_ended", "identity_changed")],
    ] as const) {
      const id = await allow([work], { data });
      expect(await refused({ run: { delegationId: id } })).toEqual(expected);
      if (expected.record.detail === "identity_changed")
        // Somebody else is behind the account now, so it is over for good.
        await expect(
          db.agentDelegation.findUniqueOrThrow({ where: { id } }),
        ).resolves.toMatchObject({ status: "ENDED", endedBy: "IDENTITY_CHANGED" });
    }
    const id = await allow([work], {
      data: { createdAt: long, expiresAt: new Date(Date.now() + DAY) },
    });
    await during(setConnector({ delegationMaxDays: 39 }), async () => {
      expect(await refused({ run: { delegationId: id } })).toEqual(
        refusal("delegation_ended", "expired"),
      );
    });
  });

  it("stops at the next call once the person loses a right", async () => {
    for (const scope of [mail, LOGIN_SCOPE_KEY, DELEGATE_SCOPE_KEY]) {
      expect((await call()).status).toBe(200);
      await during(without(alice, scope), async () => {
        expect(await refused(), scope).toEqual(refusal("right_withdrawn", "missing"));
      });
    }
    // The connector asks for more by now, and the person does not hold it.
    const { id: scopeId } = await db.scope.findUniqueOrThrow({ where: { key: useTeam } });
    await db.connectorRequiredScope.create({ data: { connectorId: google.id, scopeId } });
    try {
      expect((await call()).status).toBe(200);
      await during(without(alice, useTeam), async () => {
        expect(await refused()).toEqual(refusal("right_withdrawn", "missing"));
      });
    } finally {
      await db.connectorRequiredScope.deleteMany({ where: { connectorId: google.id, scopeId } });
    }
  });

  it("knows nothing of a connection made later", async () => {
    const later = await world.connection({ owner: alice, connector: google, name: "later" });
    const expected = refusal("not_delegable", "connection_not_confirmed", "unknown");
    expect(await refused({ connection: later.id })).toEqual(expected);
    // Not even with the name of the one that the person allowed and deleted.
    await db.agentDelegationConnection.updateMany({
      where: { delegationId, connectionId: work.id },
      data: { connectionId: null },
    });
    expect(await refused({ connection: "work" })).toEqual(expected);
  });

  it("answers 503 with Retry-After while a directory is silent", async () => {
    directory.unreachable = true;
    expect(await refused()).toEqual({
      ...refusal("directory_unavailable", "unreachable"),
      retryAfter: 30,
    });
    for (const path of ["/api/me/connections", "/api/me/mcp/connectors"])
      await expect(
        send({ as: await asAgent(), path, headers: runHeaders(delegationId) }),
      ).resolves.toMatchObject({ status: 503, error: "directory_unavailable", retryAfter: "30" });
    directory.unreachable = false;
    expireCachedMemberships();
    expect((await call()).status).toBe(200);
  });

  it("ends what a person allowed whose account is disabled", async () => {
    directory.inactive = alice.email;
    expect(await refused()).toEqual(refusal("delegation_ended", "account_disabled"));
    directory.inactive = "";
    expireCachedMemberships();
    expect(await refused()).toEqual(refusal("delegation_ended", "ended"));
  });

  it("ends what remembers a directory that no longer knows the account", async () => {
    await db.agentDelegation.update({
      where: { id: delegationId },
      data: { directoryIds: [providerId] },
    });
    directory.active = alice.email;
    expireCachedMemberships();
    expect((await call()).status).toBe(200);
    directory.active = "";
    expireCachedMemberships();
    expect(await refused()).toEqual(refusal("delegation_ended", "account_removed"));
    await expect(
      db.agentDelegation.findUniqueOrThrow({ where: { id: delegationId } }),
    ).resolves.toMatchObject({ status: "ENDED", endedBy: "ACCOUNT_DISABLED" });
  });

  it("asks for a reconnection and uses no blocked connection", async () => {
    const set = (status: "RECONNECT_REQUIRED" | "REVOCATION_PENDING") =>
      db.connection.update({ where: { id: work.id }, data: { status } });
    await set("RECONNECT_REQUIRED");
    await expect(refused()).resolves.toMatchObject({ status: 409, reason: "reconnect_required" });
    await set("REVOCATION_PENDING");
    await expect(refused()).resolves.toMatchObject({ status: 403, reason: "connection_denied" });
  });
});

describe("what administrators forbid", () => {
  const bans: AgentBan[] = [
    "mail.send",
    { method: "DELETE", url: "https://www.googleapis.com/drive/v3/files/*" },
  ];
  const forbidden = (ban: string) => {
    const { record, ...answer } = refusal("not_delegable", "forbidden");
    return { ...answer, record: { ...record, ban } };
  };

  it("refuses what is forbidden however it is written, and allows the rest", async () => {
    await during(setConnector({ delegationExcept: bans }), async () => {
      const write = { method: "POST", body: "{}" };
      const upload = "https://www.googleapis.com/upload/gmail/v1/users/me/messages/send";
      for (const url of [
        sendMail,
        sendMail.replace("me", encodeURIComponent(alice.email)),
        sendMail.replace("send", "%73end"),
        `${upload}?uploadType=media`,
        "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters",
      ])
        expect(await refused({ ...write, url }), url).toEqual(forbidden("Send mail"));
      expect(await refused({ method: "DELETE", url: driveFile })).toEqual(
        forbidden("DELETE www.googleapis.com/drive/v3/files/*"),
      );
      for (const hidden of [
        { ...write, url: "https://www.googleapis.com/batch/gmail/v1" },
        { ...write, url: driveFile, headers: { "x-http-method-override": "DELETE" } },
      ])
        expect(await refused(hidden)).toEqual(forbidden("Calls that can hide others"));
      // Nothing of that reached the rate limit that the agent shares with its person.
      expect(await rateCount()).toBe(0);
      const drafts = "https://gmail.googleapis.com/gmail/v1/users/me/drafts";
      for (const allowed of [
        { ...write, url: drafts },
        { ...write, url: events },
        { method: "PATCH", url: driveFile, body: "{}" },
        { url: driveFile },
      ])
        expect((await call(allowed)).status, allowed.url).toBe(200);
    });
  });

  it("refuses what is forbidden with a `*` for the version, and in the other version of Drive", async () => {
    const sheets = "https://sheets.googleapis.com/*/spreadsheets/secret/**";
    const files = "https://www.googleapis.com/drive/v3/files/*";
    const delegationExcept: AgentBan[] = [
      { method: "*", url: sheets },
      { method: "PATCH", url: files },
    ];
    await during(setConnector({ delegationExcept }), async () => {
      const values = "https://sheets.googleapis.com/v4/spreadsheets/secret/values/A1";
      for (const url of [values, values.replace("sheets.", "www.")])
        expect(await refused({ url }), url).toEqual(
          forbidden(`Every call to ${sheets.replace("https://", "")}`),
        );
      for (const url of [
        driveFile.replace("v3", "v2"),
        driveFile.replace("drive/v3", "upload/drive/v2"),
      ])
        expect(await refused({ method: "PUT", url, body: "{}" }), url).toEqual(
          forbidden(`PATCH ${files.replace("https://", "")}`),
        );
      expect(provider).not.toHaveBeenCalled();
      expect((await call({ url: values.replace("secret", "open") })).status).toBe(200);
    });
  });

  it("does not forbid people and leases anything", async () => {
    await during(
      setConnector({
        delegationExcept: ["mail.send", { method: "*", url: "https://www.googleapis.com/**" }],
        leaseMaxDays: 30,
      }),
      async () => {
        expect(await refused()).toEqual(forbidden("Every call to www.googleapis.com/**"));
        await expect(asPerson()).resolves.toMatchObject({ status: 200 });
        const sent = await send({
          as: await personToken(alice),
          path: `/connectors/${google.key}`,
          method: "POST",
          headers: connectorHeaders(work.id, sendMail),
          body: '{"raw":"QQ=="}',
        });
        expect(sent).toMatchObject({ status: 200 });

        const automations = await world.agentService("automations", [AUTOMATIONS_SCOPE_KEY]);
        const id = randomUUID();
        const lease = await db.connectionLease.create({
          data: {
            id,
            groupId: id,
            connectionId: work.id,
            ownerId: alice.id,
            machineClientId: automations.id,
            automationId: "reports/monday",
            title: "Monday",
            fileHash: "c".repeat(64),
            calls: [{ method: "GET", url: events, dailyLimit: 5, queries: [{}] }],
            status: "ACTIVE",
            confirmBy: new Date(),
            days: 30,
            expiresAt: new Date(Date.now() + DAY),
          },
        });
        await expect(
          send({
            as: await asAgent(automations, AUTOMATIONS_SCOPE_KEY),
            path: `/connectors/${google.key}`,
            headers: {
              "x-weldall-lease": lease.id,
              "x-weldall-file-hash": lease.fileHash!,
              "x-weldall-upstream-url": events,
            },
          }),
        ).resolves.toMatchObject({ status: 200, error: null });
      },
    );
  });

  it("holds for delegations that exist, and lifting it widens none", async () => {
    const send = { method: "POST", url: sendMail, body: "{}" };
    // Allowed before the ban: it counts from the next call on.
    expect((await call(send)).status).toBe(200);
    await during(setConnector({ delegationExcept: ["mail.send"] }), async () => {
      expect(await refused(send)).toEqual(forbidden("Send mail"));
    });
    expect((await call(send)).status).toBe(200);
    // Allowed with the ban: the person was told that this agent sends no mail.
    const careful = { run: { delegationId: await allow([{ ...work, except: ["mail.send"] }]) } };
    expect(await refused({ ...send, ...careful })).toEqual(forbidden("Send mail"));
    expect((await call(careful)).status).toBe(200);
  });
});

/** Saves the connector the way administrators do, with everything that follows from it. */
const saveDelegation = (delegation: object | undefined) =>
  runConnectorTransaction(async (tx) => {
    const row = await tx.connector.findUniqueOrThrow({
      where: { id: google.id },
      include: connectorScopeInclude,
    });
    const { delegation: _before, ...state } = buildConnectorState(row);
    await saveConnectorConfiguration({
      tx,
      id: google.id,
      expectedVersion: row.version,
      value: { ...state, ...(delegation && { delegation }) },
      actor: { id: world.adminId, requestId: "save" },
    });
  });
const opened = (except?: AgentBan[]) => ({
  access: "full",
  maxDays: 90,
  agentServices: [service.clientId, other.clientId].sort(),
  ...(except && { except }),
});

describe("while a call is prepared", () => {
  const ending = () =>
    endDelegation(
      { type: "user", id: alice.id, email: alice.email, requestId: "end" },
      delegationId,
      "OWNER",
    );
  const revokeKey = (revokedAt: Date | null) =>
    db.machineClientKey.updateMany({ where: { machineClientId: service.id }, data: { revokedAt } });
  it.each<[string, () => Promise<unknown>, reason: string, recorded: object]>([
    ["ended", ending, "delegation_ended", { detail: "ended" }],
    [
      "halted at the connector",
      () => halt(world.adminId, { connectorId: google.id }),
      "service_stopped",
      { detail: "halted_connector" },
    ],
    [
      "halted at the service",
      () => halt(world.adminId, { machineClientId: service.id }),
      "service_stopped",
      { detail: "halted_service" },
    ],
    ["closed", () => saveDelegation(undefined), "not_delegable", { detail: "closed" }],
    [
      "without the right",
      () => world.withdraw(alice.email, mail),
      "right_withdrawn",
      { detail: "missing" },
    ],
    [
      "forbidden",
      () => saveDelegation(opened(["mail.send"])),
      "not_delegable",
      { detail: "forbidden", ban: "Send mail" },
    ],
    ["with a revoked key", () => revokeKey(new Date()), "connection_denied", {}],
    [
      "without the connection",
      () =>
        db.agentDelegationConnection.updateMany({
          where: { delegationId, connectionId: work.id },
          data: { connectionId: null },
        }),
      "not_delegable",
      { detail: "connection_not_confirmed" },
    ],
  ])(
    "sends nothing once it is ended, halted or closed during the preparation: %s",
    async (_name, change, reason, recorded) => {
      const changed = vi.fn(change);
      try {
        // The server has checked everything and waits for the rest of the body.
        const answer = await send({
          as: await asAgent(),
          path: `/connectors/${google.key}`,
          method: "POST",
          headers: { ...connectorHeaders(work.id, sendMail), ...runHeaders(delegationId) },
          body: slowBody('{"raw":"QQ=="}', changed),
        });
        expect(changed).toHaveBeenCalledOnce();
        expect(provider).not.toHaveBeenCalled();
        expect(answer).toMatchObject({ status: 403, error: reason });
        expect(await callsOf(delegationId)).toMatchObject([
          { outcome: "denied", subjectId: work.id, metadata: { delegation: recorded } },
        ]);
        // The call was counted, since everything was fine then.
        expect(await rateCount()).toBe(1);
      } finally {
        await db.agentHalt.deleteMany({ where: { createdBy: world.adminId } });
        await world.grant(alice.email, [mail]);
        await saveDelegation(opened());
        await revokeKey(null);
      }
    },
  );

  it("keeps a renewed token although the delegation ended meanwhile", async () => {
    const expired = await world.connection({
      owner: alice,
      connector: google,
      name: "renewed",
      credentials: { expiresAt: 0 },
    });
    delegationId = await allow([expired]);
    refresh.mockImplementation(async () => {
      await ending();
      return Response.json({ access_token: "renewed", expires_in: 3_600, token_type: "Bearer" });
    });
    await expect(call({ connection: expired.id })).rejects.toMatchObject({
      delegationReason: "delegation_ended",
    });
    expect(provider).not.toHaveBeenCalled();
    // The person's connection goes on with the new token.
    await expect(asPerson(alice, connectorHeaders(expired.id))).resolves.toMatchObject({
      status: 200,
    });
    expect(provider.mock.lastCall![0].headers.get("authorization")).toBe("Bearer renewed");
  });
});
