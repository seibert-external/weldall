import { randomUUID } from "node:crypto";
import { db, DELEGATE_SCOPE_KEY, LOGIN_SCOPE_KEY } from "@weldall/db";
import { createDelegationRequest } from "@weldall/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";
import type { DelegationView } from "../src/server/delegations/lifecycle";
import { WELDALL_ISSUER } from "../src/server/oauth/constants";
import {
  createDelegationWorld,
  halt,
  type DelegationWorld,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world";
import { providerJson, type TestMachine } from "./machine-api-client";
import { expireCachedMemberships } from "./membership-cache";

const mocks = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../src/server/auth/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));

import { POST as openRequest } from "../src/app/api/delegations/requests/route";
import { POST as decideRequest } from "../src/app/api/delegations/[id]/decision/route";
import { POST as endDelegation } from "../src/app/api/delegations/[id]/end/route";
import { POST as answerLease } from "../src/app/api/connectors/leases/[id]/route";

const TITLE = "Private title of the agent";
let world: DelegationWorld;
let service: TestMachine;
let goals: TestResource;
let alice: TestPerson;
let bob: TestPerson;
let read: string;
let providerId: string;
/** Bob is a member of the staff there. The directory knows nobody else. */
const directory = { unreachable: false };

beforeAll(async () => {
  world = await createDelegationWorld("deleg-routes");
  read = world.scope("read");
  service = await world.agentService("agent-runner");
  goals = await world.resource("goals", { scopes: ["read"], agentServices: [service.clientId] });
  alice = await world.person("alice", [read]);
  bob = await world.person("bob", [read]);

  const { createGroupAssignments, createGroupProvider } =
    await import("../src/server/group-providers/service");
  const actor = { id: world.adminId, requestId: `setup-${world.prefix}` };
  ({ id: providerId } = await createGroupProvider(
    {
      key: world.prefix,
      name: "Directory",
      adapterType: "management-api-v1",
      baseUrl: `https://${world.prefix}.example`,
      token: "test-token",
      enabled: true,
    },
    actor,
  ));
  await createGroupAssignments({ providerId, groupIds: ["staff"], scopeKeys: [read] }, actor);
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    if (directory.unreachable) return new Response(null, { status: 503 });
    const url = new URL(input instanceof Request ? input.url : String(input));
    const user = { username: "bob", email: bob.email, is_active: true };
    if (url.pathname !== "/api/management/users/")
      return providerJson({ ...user, groups: ["staff"] });
    return providerJson(url.searchParams.get("mail") === bob.email ? [user] : []);
  });
});

beforeEach(async () => {
  directory.unreachable = false;
  expireCachedMemberships();
  signIn(alice);
  await db.agentDelegation.deleteMany({ where: { machineClientId: service.id } });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.groupScopeAssignment.deleteMany({ where: { providerId } });
  await db.groupProvider.deleteMany({ where: { id: providerId } });
  await world.remove();
});

function signIn(person: TestPerson | null, emailVerified = true, createdAt = new Date()) {
  mocks.getSession.mockResolvedValue(
    person && {
      session: { createdAt },
      user: { id: person.id, email: person.email, emailVerified },
    },
  );
}

/** What the browser sends from Weldall's own pages; `headers` replaces or, with "", removes some. */
function browserRequest(path: string, body: unknown, headers: Record<string, string> = {}) {
  const sent = new Headers({
    origin: WELDALL_ISSUER,
    "content-type": "application/json",
    "x-weldall-csrf": "1",
    "sec-fetch-site": "same-origin",
  });
  for (const [name, value] of Object.entries(headers))
    if (value) sent.set(name, value);
    else sent.delete(name);
  return new Request(`${WELDALL_ISSUER}${path}`, {
    method: "POST",
    headers: sent,
    body: JSON.stringify(body),
  });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });
type Answer = DelegationView & { error?: string; error_description?: string };
async function answerOf(pending: Response | Promise<Response>) {
  const response = await pending;
  const text = await response.text();
  return {
    status: response.status,
    reason: response.headers.get("x-weldall-error"),
    headers: response.headers,
    text,
    body: JSON.parse(text) as Answer,
  };
}

type LinkInput = Partial<Parameters<typeof createDelegationRequest>[0]>;
const link = async (change: LinkInput = {}) =>
  (
    await createDelegationRequest({
      issuer: WELDALL_ISSUER,
      clientId: service.clientId,
      kid: "current",
      privateJwk: service.key.privateJwk,
      subject: alice.id,
      agent: { id: "monday-report", title: TITLE, definitionHash: "a".repeat(64) },
      rights: [{ resource: goals.identifier, scopes: [read] }],
      days: 90,
      ...change,
    })
  ).request;
const open = (request: string, headers?: Record<string, string>) =>
  answerOf(openRequest(browserRequest("/api/delegations/requests", { request }, headers)));
const decide = (
  id: string,
  decision: unknown,
  headers?: Record<string, string>,
  chosen: { connections?: unknown } = {},
) =>
  answerOf(
    decideRequest(
      browserRequest(`/api/delegations/${id}/decision`, { decision, ...chosen }, headers),
      params(id),
    ),
  );
const end = (id: string, headers?: Record<string, string>) =>
  answerOf(endDelegation(browserRequest(`/api/delegations/${id}/end`, {}, headers), params(id)));
const stored = (id: string) => db.agentDelegation.findUniqueOrThrow({ where: { id } });
const count = () => db.agentDelegation.count({ where: { machineClientId: service.id } });

describe("browser API for delegations", () => {
  it("opens a link, allows the agent and ends it again", async () => {
    const opened = await open(await link());
    expect(opened).toMatchObject({
      status: 200,
      body: { status: "OPEN", title: TITLE, rights: [{ scopes: [{ key: read }] }] },
    });
    expect(opened.headers.get("cache-control")).toBe("no-store");
    expect(opened.headers.get("referrer-policy")).toBe("no-referrer");

    const { id } = opened.body;
    expect(await decide(id, "allow")).toMatchObject({
      status: 200,
      body: { id, status: "ACTIVE", confirmedAt: expect.any(String) },
    });
    expect(await end(id)).toMatchObject({
      status: 200,
      body: { id, status: "ENDED", endedBy: "OWNER" },
    });
    const history = await world.history(id);
    expect(history.map(({ eventType, actorId }) => [eventType, actorId])).toEqual([
      ["agent_delegation.granted", alice.id],
      ["agent_delegation.ended", alice.id],
    ]);
  });

  it("takes the connections that the person chose from the body", async () => {
    const google = await world.connector("google", { agentServices: [service.clientId] });
    const [work, ofBob] = [
      await world.connection({ owner: alice, connector: google, name: "calendar" }),
      await world.connection({ owner: bob, connector: google, name: "calendar" }),
    ];
    const opened = await open(await link({ connectors: [google.key] }));
    expect(opened.body).toMatchObject({ choices: { [google.key]: [{ id: work.id }] } });
    const { id } = opened.body;
    const allow = (connections?: unknown) => decide(id, "allow", undefined, { connections });
    for (const invalid of [work.id, [1], [""], [work.id, work.id], Array(101).fill("x")])
      expect(await allow(invalid)).toMatchObject({ status: 400, reason: "invalid_request" });
    expect(await allow([ofBob.id])).toMatchObject({ status: 409, reason: "connection_changed" });
    for (const nothing of [undefined, []])
      expect(await allow(nothing)).toMatchObject({ status: 409, reason: "connection_required" });
    expect(await allow([work.id])).toMatchObject({
      status: 200,
      body: { status: "ACTIVE", connectors: [{ connections: [{ id: work.id }] }] },
    });
  });

  it("declines, and never decides twice", async () => {
    const { id } = (await open(await link())).body;
    expect(await decide(id, "decline")).toMatchObject({
      status: 200,
      body: { status: "ENDED", endedBy: "DECLINED" },
    });
    for (const decision of ["allow", "decline"])
      expect(await decide(id, decision)).toMatchObject({ status: 409, reason: "conflict" });
    expect(await stored(id)).toMatchObject({ status: "ENDED", confirmedAt: null });
  });

  it("another person gets 403 and no details", async () => {
    const request = await link();
    signIn(bob);
    const answer = await open(request);
    expect(answer).toMatchObject({ status: 403, reason: "forbidden" });
    expect(Object.keys(answer.body).sort()).toEqual(["error", "error_description"]);
    for (const detail of [TITLE, "monday-report", read, goals.identifier, alice.email, alice.id])
      expect(answer.text).not.toContain(detail);
    expect(await count()).toBe(0);
  });

  it("another person neither decides nor ends, and does not learn that there is anything", async () => {
    signIn(alice);
    const { id } = (await open(await link())).body;
    signIn(bob);
    const unknown = await end(randomUUID());
    expect(unknown).toMatchObject({ status: 404, reason: "not_found" });
    for (const answer of [await decide(id, "allow"), await decide(id, "decline"), await end(id)])
      expect(answer).toMatchObject({ status: 404, body: unknown.body });
    expect(await stored(id)).toMatchObject({ status: "OPEN" });
  });

  it.each<[string, () => void]>([
    ["nobody is signed in", () => signIn(null)],
    ["the address is not verified", () => signIn(alice, false)],
  ])("changes nothing while %s", async (_name, change) => {
    const request = await link({ agent: { ...agent, id: "another-report" } });
    const { id } = (await open(await link())).body;
    change();
    for (const answer of [
      await open(request),
      await decide(id, "allow"),
      await decide(id, "decline"),
      await end(id),
    ])
      expect(answer).toMatchObject({ status: 401, reason: "unauthorized" });
    expect(await stored(id)).toMatchObject({ status: "OPEN" });
    expect(await count()).toBe(1);
  });

  it("lets a person who may not log in any more only decline and end", async () => {
    const running = (await open(await link({ agent: { ...agent, id: "running" } }))).body.id;
    await decide(running, "allow");
    const { id } = (await open(await link())).body;
    await world.withdraw(alice.email, LOGIN_SCOPE_KEY);
    try {
      // Not "unauthorized": signing in again would lead straight back here.
      for (const answer of [await decide(id, "allow"), await open(await link())])
        expect(answer).toMatchObject({
          status: 409,
          reason: "right_withdrawn",
          body: { error_description: expect.stringContaining(LOGIN_SCOPE_KEY) },
        });
      expect(await stored(id)).toMatchObject({ status: "OPEN" });
      expect(await decide(id, "decline")).toMatchObject({ body: { endedBy: "DECLINED" } });
      expect(await end(running)).toMatchObject({ body: { endedBy: "OWNER" } });
    } finally {
      await world.grant(alice.email, [LOGIN_SCOPE_KEY]);
    }
  });

  it("lets a person end and decline while the directory that lets them log in is down", () =>
    whileDirectoryLetsBobLogIn(async () => {
      const ofBob = (id: string) => link({ subject: bob.id, agent: { ...agent, id } });
      const running = (await open(await ofBob("running"))).body.id;
      expect(await decide(running, "allow")).toMatchObject({ body: { status: "ACTIVE" } });
      const request = await ofBob("asked");
      const { id } = (await open(request)).body;

      directory.unreachable = true;
      expireCachedMemberships();
      // Nobody can tell whether Bob may log in: that is no ended session.
      for (const answer of [await decide(id, "allow"), await open(await ofBob("new"))]) {
        expect(answer).toMatchObject({ status: 503, reason: "directory_unavailable" });
        expect(answer.headers.get("retry-after")).toBe("30");
      }
      // He can still read what he was asked, and say no.
      expect(await open(request)).toMatchObject({ status: 200, body: { id, status: "OPEN" } });
      expect(await decide(id, "decline")).toMatchObject({ body: { endedBy: "DECLINED" } });
      expect(await end(running)).toMatchObject({ status: 200, body: { endedBy: "OWNER" } });
      expect(await stored(running)).toMatchObject({ status: "ENDED" });
    }));

  it("lets a person end a connection lease meanwhile, and only their own", () =>
    whileDirectoryLetsBobLogIn(async () => {
      const id = `${world.prefix}-lease`;
      const by = { createdBy: world.adminId, updatedBy: world.adminId };
      await db.connector.create({
        data: {
          id,
          key: id,
          name: id,
          providerType: "google",
          providerConfig: {},
          ...local,
          ...by,
        },
      });
      const account = { accountId: "bob", accountName: "Bob", ...grants };
      await db.connection.create({
        data: { id, ownerId: bob.id, connectorId: id, name: "work", ...account },
      });
      const inAnHour = new Date(Date.now() + 60 * 60_000);
      await db.connectionLease.create({
        data: {
          id,
          groupId: id,
          connectionId: id,
          ownerId: bob.id,
          machineClientId: service.id,
          automationId: "team/report",
          title: "Report",
          fileHash: "a".repeat(64),
          calls: [],
          status: "ACTIVE",
          confirmBy: inAnHour,
          days: 1,
          expiresAt: inAnHour,
        },
      });
      const revoke = (headers?: Record<string, string>) =>
        answerOf(
          answerLease(
            browserRequest(`/api/connectors/leases/${id}`, { decision: "revoke" }, headers),
            params(id),
          ),
        );
      try {
        directory.unreachable = true;
        expireCachedMemberships();
        signIn(alice);
        expect(await revoke()).toMatchObject({ status: 404 });
        signIn(null);
        expect(await revoke()).toMatchObject({ status: 401 });
        signIn(bob);
        expect(await revoke({ origin: "https://evil.example" })).toMatchObject({ status: 403 });
        const lease = () => db.connectionLease.findUniqueOrThrow({ where: { id } });
        expect(await lease()).toMatchObject({ status: "ACTIVE" });
        expect(await revoke()).toMatchObject({ status: 200, body: { status: "revoked" } });
        expect(await lease()).toMatchObject({ status: "REVOKED", revokedById: bob.id });
      } finally {
        await db.connection.delete({ where: { id } });
        await db.connector.delete({ where: { id } });
      }
    }));

  it("asks for a new login when the session does not show who is behind it", async () => {
    const { id } = (await open(await link())).body;
    // Another account has been linked since this session began.
    signIn(alice, true, new Date(Date.now() - 60 * 60_000));
    for (const answer of [await decide(id, "allow"), await open(await link())])
      expect(answer).toMatchObject({ status: 401, reason: "sign_in_again" });
    expect(await stored(id)).toMatchObject({ status: "OPEN" });
    expect(await decide(id, "decline")).toMatchObject({ status: 200 });
  });

  it.each<[string, Record<string, string>]>([
    ["another site", { origin: "https://evil.example" }],
    ["no origin", { origin: "" }],
    ["no CSRF header", { "x-weldall-csrf": "" }],
    ["a form", { "content-type": "application/x-www-form-urlencoded" }],
    ["a cross-site fetch", { "sec-fetch-site": "cross-site" }],
  ])("refuses a request with %s", async (_name, headers) => {
    const request = await link({ agent: { ...agent, id: "another-report" } });
    const { id } = (await open(await link())).body;
    for (const answer of [
      await open(request, headers),
      await decide(id, "allow", headers),
      await end(id, headers),
    ])
      expect(answer).toMatchObject({ status: 403, reason: "csrf" });
    expect(await stored(id)).toMatchObject({ status: "OPEN" });
    expect(await count()).toBe(1);
  });

  it("says that the link expired, and shows an earlier decision for a used one", async () => {
    const old = Math.floor(Date.now() / 1_000) - 16 * 60;
    expect(await open(await link({ now: old }))).toMatchObject({
      status: 410,
      reason: "request_expired",
    });
    expect(await count()).toBe(0);

    const used = await link();
    const { id } = (await open(used)).body;
    await decide(id, "allow");
    expect(await open(used)).toMatchObject({ status: 200, body: { id, status: "ACTIVE" } });

    const late = (await open(await link())).body.id;
    await db.agentDelegation.update({ where: { id: late }, data: { openUntil: new Date() } });
    expect(await decide(late, "allow")).toMatchObject({ status: 410, reason: "request_expired" });
  });

  it("names the reason when the person or the agent may not do this now", async () => {
    const { id } = (await open(await link())).body;
    const refusals: [string, number, () => Promise<unknown>, () => Promise<unknown>][] = [
      [
        "right_withdrawn",
        409,
        () => world.withdraw(alice.email, read),
        () => world.grant(alice.email, [read]),
      ],
      [
        "right_withdrawn",
        409,
        () => world.withdraw(alice.email, DELEGATE_SCOPE_KEY),
        () => world.grant(alice.email, [DELEGATE_SCOPE_KEY]),
      ],
      ["not_delegable", 409, () => openFor(null), () => openFor(90)],
    ];
    for (const [reason, status, change, back] of refusals) {
      await change();
      try {
        for (const answer of [await decide(id, "allow"), await open(await link())])
          expect(answer).toMatchObject({ status, reason, body: { error: reason } });
      } finally {
        await back();
      }
    }
    const lift = await halt(world.adminId, { machineClientId: service.id });
    try {
      expect(await decide(id, "allow")).toMatchObject({ status: 409, reason: "service_stopped" });
      expect(await open(await link())).toMatchObject({ status: 409, reason: "service_stopped" });
    } finally {
      await lift();
    }
    directory.unreachable = true;
    expireCachedMemberships();
    const later = await decide(id, "allow");
    expect(later).toMatchObject({ status: 503, reason: "directory_unavailable" });
    expect(later.headers.get("retry-after")).toBe("30");
    // The audit's detail stays inside.
    expect(later.text).not.toContain("unreachable");
    directory.unreachable = false;
    expireCachedMemberships();
    expect(await decide(id, "allow")).toMatchObject({ status: 200, body: { status: "ACTIVE" } });
  });

  it("refuses anything but the two answers and one link", async () => {
    const { id } = (await open(await link())).body;
    for (const decision of ["confirm", true, undefined])
      expect(await decide(id, decision)).toMatchObject({ status: 400, reason: "invalid_request" });
    for (const request of ["", "a.b.c", "x".repeat(6_001)])
      expect(await open(request)).toMatchObject({ status: 400, reason: "invalid_request" });
    expect(await stored(id)).toMatchObject({ status: "OPEN" });
  });

  it("answers an unexpected failure without its text", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    mocks.getSession.mockRejectedValue(new Error("secret of the database"));
    const answer = await open(await link());
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("secret");
  });
});

const local = { envelopeProvider: "LOCAL_ENV" as const };
const grants = { providerSelection: {}, providerGrant: {} };
/** Bob is signed in, and only his group at the directory lets him log in. */
async function whileDirectoryLetsBobLogIn(check: () => Promise<void>) {
  const { createGroupAssignments } = await import("../src/server/group-providers/service");
  const assign = (scopeKeys: string[]) =>
    createGroupAssignments(
      { providerId, groupIds: ["staff"], scopeKeys },
      { id: world.adminId, requestId: `setup-${world.prefix}` },
    );
  signIn(bob);
  await db.groupScopeAssignment.deleteMany({ where: { providerId } });
  await assign([LOGIN_SCOPE_KEY]);
  await world.withdraw(bob.email, LOGIN_SCOPE_KEY);
  try {
    await check();
  } finally {
    await world.grant(bob.email, [LOGIN_SCOPE_KEY]);
    await db.groupScopeAssignment.deleteMany({ where: { providerId } });
    await assign([read]);
  }
}

const agent = { id: "monday-report", title: TITLE, definitionHash: "a".repeat(64) };
const openFor = (delegationMaxDays: number | null) =>
  db.downstreamResource.update({ where: { id: goals.id }, data: { delegationMaxDays } });

describe("pages for delegations", () => {
  it("are never framed, cached or named to another site", async () => {
    const rules = await nextConfig.headers!();
    const rule = rules.find(({ source }) => source === "/delegations/:path*");
    expect(rule?.headers).toEqual([
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "Cache-Control", value: "no-store" },
      { key: "X-Frame-Options", value: "DENY" },
    ]);
  });
});
