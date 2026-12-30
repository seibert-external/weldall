import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import {
  createDelegationRequest,
  DELEGATION_ASSERTION_TYP,
  DELEGATION_REQUEST_TYP,
  generateEs256KeyPair,
} from "@weldall/sdk";
import { decodeJwt, importJWK, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { removeOldDelegations } from "../src/server/delegations/clean-up.js";
import {
  decideDelegation,
  endDelegation,
  listDelegationsForOwner,
  openDelegation,
} from "../src/server/delegations/lifecycle.js";
import { WELDALL_ISSUER, WELDALL_TOKEN_ENDPOINT } from "../src/server/oauth/constants.js";
import {
  createDelegationWorld,
  halt,
  requestGrant,
  type DelegationWorld,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world.js";
import { providerJson, type TestMachine } from "./machine-api-client.js";
import { expireCachedMemberships } from "./membership-cache.js";

vi.mock("../src/server/auth/auth.js", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

const DAY = 86_400_000;
const TITLE = "Private title of the agent";
let world: DelegationWorld;
let service: TestMachine;
let other: TestMachine;
let goals: TestResource;
let wiki: TestResource;
let alice: TestPerson;
let bob: TestPerson;
let read: string;
let list: string;
let search: string;
let providerId: string;
const directory = { unreachable: false, inactive: "", active: "" };

beforeAll(async () => {
  world = await createDelegationWorld("deleg-life");
  [read, list, search] = ["read", "list", "search"].map(world.scope) as [string, string, string];
  service = await world.agentService("agent-runner");
  other = await world.agentService("other-runner");
  const agentServices = [service.clientId, other.clientId];
  goals = await world.resource("goals", { scopes: ["read", "list"], agentServices });
  wiki = await world.resource("wiki", { scopes: ["search"], agentServices, maxDays: 30 });
  alice = await world.person("alice", [read, list, search]);
  bob = await world.person("bob", [read]);

  const { createGroupAssignments, createGroupProvider } =
    await import("../src/server/group-providers/service.js");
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
    const url = new URL(input instanceof Request ? input.url : String(input));
    const email = url.searchParams.get("mail");
    if (directory.unreachable) return new Response(null, { status: 503 });
    if (url.pathname !== "/api/management/users/")
      return providerJson({ username: "x", email: directory.active, is_active: true, groups: [] });
    return providerJson(
      email && [directory.inactive, directory.active].includes(email)
        ? [{ username: "x", email, is_active: email === directory.active }]
        : [],
    );
  });
});

beforeEach(async () => {
  Object.assign(directory, { unreachable: false, inactive: "", active: "" });
  expireCachedMemberships();
  await db.agentDelegation.deleteMany({
    where: { machineClientId: { in: [service.id, other.id] } },
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.groupScopeAssignment.deleteMany({ where: { providerId } });
  await db.groupProvider.deleteMany({ where: { id: providerId } });
  await world.remove();
});

const as = ({ id, email }: TestPerson) => ({
  type: "user" as const,
  id,
  email,
  signedInAt: new Date(),
  requestId: randomUUID(),
});
const admin = () => ({ type: "user" as const, id: world.adminId, requestId: randomUUID() });
const asService = ({ id, clientId }: TestMachine) => ({
  type: "machine" as const,
  id,
  clientId,
  requestId: randomUUID(),
});

type Request = Parameters<typeof createDelegationRequest>[0];
/** The link's request as the agent service signs it. */
async function startRequest(change: Partial<Request> = {}, machine = service) {
  const { request } = await createDelegationRequest({
    issuer: WELDALL_ISSUER,
    clientId: machine.clientId,
    kid: "current",
    privateJwk: machine.key.privateJwk,
    subject: alice.id,
    agent: { id: "monday-report", title: TITLE, definitionHash: "a".repeat(64) },
    rights: [{ resource: goals.identifier, scopes: [read] }],
    days: 90,
    ...change,
  });
  return request;
}

/** A request that the SDK would not sign. */
async function signed(
  claims: Record<string, unknown>,
  { typ = DELEGATION_REQUEST_TYP, key = service.key, kid = "current" } = {},
) {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    iss: service.clientId,
    sub: alice.id,
    aud: WELDALL_ISSUER,
    iat: now,
    exp: now + 900,
    jti: randomUUID(),
    agent: { id: "monday-report", title: TITLE, definition_hash: "a".repeat(64) },
    rights: [{ resource: goals.identifier, scopes: [read] }],
    days: 90,
    ...claims,
  })
    .setProtectedHeader({ alg: "ES256", typ, kid })
    .sign(await importJWK(key.privateJwk, "ES256"));
}

const open = async (change: Partial<Request> = {}) =>
  openDelegation(as(alice), await startRequest(change));
const allowed = async (change: Partial<Request> = {}) =>
  decideDelegation(as(alice), (await open(change)).id, true);
const stored = (id: string) => db.agentDelegation.findUniqueOrThrow({ where: { id } });
const count = () => db.agentDelegation.count({ where: { machineClientId: service.id } });
const issue = (delegationId: string) =>
  requestGrant({ service, delegationId, resource: goals.identifier, scopes: [read] });
const events = async (id: string) => (await world.history(id)).map(({ eventType }) => eventType);

describe("opening the link", () => {
  it("shows the person what the agent asks for and allows nothing yet", async () => {
    const before = Date.now();
    const view = await open({
      rights: [
        { resource: wiki.identifier, scopes: [search] },
        { resource: goals.identifier, scopes: [read, list] },
      ],
    });
    expect(view).toEqual({
      id: expect.any(String),
      status: "OPEN",
      endedBy: null,
      title: TITLE,
      agentId: "monday-report",
      service: { clientId: service.clientId, name: `Test machine ${service.clientId}` },
      rights: [
        {
          resource: { key: goals.key, name: "Service goals", identifier: goals.identifier },
          scopes: [
            { key: list, says: "Read with list", mode: "READ" },
            { key: read, says: "Read with read", mode: "READ" },
          ],
          limits: [],
        },
        {
          resource: { key: wiki.key, name: "Service wiki", identifier: wiki.identifier },
          scopes: [{ key: search, says: "Read with search", mode: "READ" }],
          limits: [],
        },
      ],
      connectors: [],
      choices: {},
      obstacle: null,
      openUntil: expect.any(String),
      expiresAt: expect.any(String),
      confirmedAt: null,
      endedAt: null,
      replaces: null,
      halted: null,
      canReturn: false,
    });
    // The wiki allows 30 days only, and the whole delegation has one date.
    const day = (new Date(view.expiresAt).getTime() - before) / DAY;
    expect(day).toBeGreaterThanOrEqual(30);
    expect(day).toBeLessThan(30.01);
    expect(new Date(view.openUntil).getTime() - before).toBeLessThan(15 * 60_000 + 5_000);
    expect(await issue(view.id)).toMatchObject({ reason: "confirmation_required" });
    expect(await events(view.id)).toEqual(["id_jag.denied"]);
  });

  it("stores one request however often and however fast the link is opened", async () => {
    const link = await startRequest();
    const views = await Promise.all(
      Array.from({ length: 5 }, () => openDelegation(as(alice), link)),
    );
    expect(new Set(views.map(({ id }) => id)).size).toBe(1);
    expect(await count()).toBe(1);
    // Decided once, the link shows the decision and never asks again.
    await decideDelegation(as(alice), views[0]!.id, false);
    await expect(openDelegation(as(alice), link)).resolves.toMatchObject({
      id: views[0]!.id,
      status: "ENDED",
      endedBy: "DECLINED",
    });
    expect(await count()).toBe(1);
  });

  it("shows a stored request after the link expired, but opens no new one", async () => {
    const now = Math.floor(Date.now() / 1_000) - 16 * 60;
    const jti = randomUUID();
    await expect(open({ now, jti })).rejects.toMatchObject({
      code: "request_expired",
      status: 410,
    });
    expect(await count()).toBe(0);
    const { id } = await open({ jti });
    await expect(open({ now, jti })).resolves.toMatchObject({ id });
  });

  it("refuses everyone but the person it was made for, before anything is stored", async () => {
    const link = await startRequest();
    const refused = await openDelegation(as(bob), link).catch((error: Error) => error);
    expect(refused).toMatchObject({ code: "forbidden", status: 403 });
    expect(String(refused)).not.toContain(TITLE);
    expect(await count()).toBe(0);
    // A service that signs two requests with one id does not show Bob what Alice was asked.
    const jti = randomUUID();
    await open({ jti });
    await expect(
      openDelegation(as(bob), await startRequest({ jti, subject: bob.id })),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("refuses links that the service did not sign for this purpose", async () => {
    const forger = await generateEs256KeyPair();
    const now = Math.floor(Date.now() / 1_000);
    const [header, payload, signature] = (await startRequest()).split(".");
    const changed = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), days: 1 }),
    ).toString("base64url");
    const links: Record<string, string> = {
      nothing: "",
      "no token": "a.b.c",
      tampered: [header, changed, signature].join("."),
      "another key": await signed({}, { key: forger }),
      "an unknown key id": await signed({}, { kid: "other" }),
      "an unknown service": await signed({ iss: "nobody" }),
      "the type of the grant": await signed({}, { typ: DELEGATION_ASSERTION_TYP }),
      "a plain JWT": await signed({}, { typ: "JWT" }),
      "another audience": await signed({ aud: WELDALL_TOKEN_ENDPOINT }),
      "a list of audiences": await signed({ aud: [WELDALL_ISSUER] }),
      "a longer life": await signed({ exp: now + 901 }),
      "a start in the future": await signed({ iat: now + 60, exp: now + 120 }),
      "no expiry": await signed({ exp: undefined }),
      "no id": await signed({ jti: undefined }),
      "too long": await signed({ padding: "x".repeat(6_000) }),
    };
    for (const [name, link] of Object.entries(links))
      await expect(openDelegation(as(alice), link), name).rejects.toMatchObject({
        code: "invalid_request",
        status: 400,
      });
    expect(await count()).toBe(0);
  });

  it("refuses a request that names nothing", async () => {
    for (const nothing of [
      { rights: undefined },
      { rights: [], connectors: [] },
      { rights: undefined, connectors: [] },
    ])
      await expect(openDelegation(as(alice), await signed(nothing))).rejects.toMatchObject({
        code: "invalid_request",
      });
    expect(await count()).toBe(0);
  });

  it("refuses what it could not show honestly", async () => {
    const agent = { id: "monday-report", title: TITLE, definition_hash: "a".repeat(64) };
    const right = { resource: goals.identifier, scopes: [read] };
    for (const claims of [
      { agent: { ...agent, title: "Monday\u202Etroper" } },
      { agent: { ...agent, title: "line\nbreak" } },
      { agent: { ...agent, title: "   " } },
      { agent: { ...agent, title: "x".repeat(201) } },
      { agent: { ...agent, id: "two words" } },
      { agent: { ...agent, definition_hash: "abc" } },
      { agent: { ...agent, writes: true } },
      { rights: [] },
      { rights: undefined, connectors: ["google", "google"] },
      { rights: undefined, connectors: ["Google Workspace"] },
      { rights: undefined, connectors: [{ key: "google", access: "read" }] },
      {
        rights: undefined,
        connectors: Array.from({ length: 51 }, (_, index) => `connector-${index}`),
      },
      { rights: [{ ...right, scopes: [] }] },
      { rights: [{ ...right, scopes: [read, read] }] },
      { rights: [right, right] },
      { rights: [{ ...right, mode: "write" }] },
      { days: 0 },
      { days: 366 },
      { days: "90" },
    ])
      await expect(
        openDelegation(as(alice), await signed(claims)),
        JSON.stringify(claims),
      ).rejects.toMatchObject({ code: "invalid_request" });
    expect(await count()).toBe(0);
  });

  it("shows the description without a sentence, how each scope is open and what limits", async () => {
    const [write, look] = ["write", "look"].map(world.scope) as [string, string];
    const notes = await world.resource("notes", {
      scopes: ["write", "own-team", "look"],
      modes: { write: "FULL", "own-team": null },
      narrowedBy: ["own-team"],
      agentServices: [service.clientId],
    });
    await db.resourceScope.updateMany({
      where: { resourceId: notes.id, scopeId: notes.scopes[write]! },
      data: { delegationSays: null },
    });
    await world.grant(alice.email, [write, look]);
    const link = await startRequest({
      rights: [{ resource: notes.identifier, scopes: [write, look] }],
    });
    const { id, rights } = await openDelegation(as(alice), link);
    expect(rights).toMatchObject([
      {
        scopes: [
          { key: look, says: "Read with look", mode: "READ" },
          { key: write, says: "write", mode: "FULL" },
        ],
        // Alice sees everything there, and so will her agent.
        limits: [],
      },
    ]);
    const shown = async () => {
      const { rights, obstacle } = await openDelegation(as(alice), link);
      return { limits: rights[0]!.limits, obstacle: obstacle?.reason };
    };
    await world.grant(alice.email, [world.scope("own-team")]);
    expect(await shown()).toEqual({ limits: ["own-team"], obstacle: undefined });
    // Nobody can tell now which of them she has, so all that there are.
    directory.unreachable = true;
    expireCachedMemberships();
    await world.withdraw(alice.email, world.scope("own-team"));
    expect(await shown()).toEqual({ limits: ["own-team"], obstacle: "directory_unavailable" });
    directory.unreachable = false;
    expireCachedMemberships();
    expect(await shown()).toEqual({ limits: [], obstacle: undefined });
    // Reading that became full since then needs a new request: the page said something else.
    await db.resourceScope.updateMany({
      where: { resourceId: notes.id, scopeId: notes.scopes[look]! },
      data: { delegationMode: "FULL" },
    });
    await expect(decideDelegation(as(alice), id, true)).rejects.toMatchObject({
      delegationReason: "not_delegable",
      detail: "mode_changed",
    });
  });

  it("keeps the limits that the person read, and adds those of today", async () => {
    const [edit, team, region] = ["edit", "of-team", "of-region"].map(world.scope) as [
      string,
      string,
      string,
    ];
    const plans = await world.resource("plans", {
      scopes: ["edit", "of-team", "of-region"],
      full: true,
      narrowedBy: ["of-team"],
      agentServices: [service.clientId],
    });
    const limit = (keys: string[]) =>
      db.downstreamResource.update({
        where: { id: plans.id },
        data: { delegationNarrowedBy: keys },
      });
    await world.grant(alice.email, [edit, team, region]);
    const request = { rights: [{ resource: plans.identifier, scopes: [edit] }] };
    const granted = async (delegationId: string) => {
      const { idJag } = await requestGrant({
        service,
        delegationId,
        resource: plans.identifier,
        scopes: [edit],
      });
      return (decodeJwt(idJag!).scope as string).split(" ");
    };
    const limitsNow = async (id: string) =>
      (await listDelegationsForOwner(alice.id)).find((view) => view.id === id)!.rights[0]!.limits;

    const { id } = await open(request);
    // Dropped while the person still reads the page, and again after another one took its place.
    await limit([]);
    expect(await limitsNow(id)).toEqual(["of-team"]);
    await expect(decideDelegation(as(alice), id, true)).resolves.toMatchObject({
      rights: [{ limits: ["of-team"] }],
    });
    expect(await granted(id)).toEqual([edit, team]);
    await limit([region]);
    expect(await limitsNow(id)).toEqual(["of-region", "of-team"]);
    expect(await granted(id)).toEqual([edit, region, team]);
    await limit([]);
    expect(await granted(id)).toEqual([edit, team]);
    // A new request shows what is true by then.
    const again = await open(request);
    expect(again.rights[0]!.limits).toEqual([]);
    await decideDelegation(as(alice), again.id, true);
    expect(await granted(again.id)).toEqual([edit]);
  });

  it("opens the largest request a link carries", async () => {
    const names = Array.from({ length: 100 }, (_, index) => `area-${index}`);
    const large = await world.resource("large", {
      scopes: names,
      agentServices: [service.clientId],
      full: true,
      maxDays: 365,
    });
    const scopes = names.map(world.scope);
    await world.grant(alice.email, scopes);
    const { id, rights, expiresAt } = await open({
      rights: [{ resource: large.identifier, scopes }],
      days: 365,
    });
    expect(rights[0]!.scopes).toHaveLength(100);
    expect((new Date(expiresAt).getTime() - Date.now()) / DAY).toBeGreaterThan(364.9);
    await expect(decideDelegation(as(alice), id, true)).resolves.toMatchObject({
      status: "ACTIVE",
    });
  });

  it("refuses links of a disabled service and of a revoked key", async () => {
    const link = await startRequest();
    for (const [change, back] of [
      [{ enabled: false }, { enabled: true }],
      [
        { keys: { updateMany: { where: {}, data: { revokedAt: new Date() } } } },
        { keys: { updateMany: { where: {}, data: { revokedAt: null } } } },
      ],
    ]) {
      await db.machineClient.update({ where: { id: service.id }, data: change! });
      try {
        await expect(openDelegation(as(alice), link)).rejects.toMatchObject({
          code: "invalid_request",
        });
      } finally {
        await db.machineClient.update({ where: { id: service.id }, data: back! });
      }
    }
  });
});

/** What makes opening and allowing impossible, each with a way back. */
const obstacles: [string, () => Promise<() => Promise<unknown>>][] = [
  ["service_stopped", () => halt(world.adminId, { machineClientId: service.id })],
  [
    "service_stopped",
    () => halt(world.adminId, { resourceId: goals.id, scopeId: goals.scopes[read]! }),
  ],
  [
    "not_delegable",
    async () => {
      const set = (delegationMaxDays: number | null) =>
        db.downstreamResource.update({ where: { id: goals.id }, data: { delegationMaxDays } });
      await set(null);
      return () => set(90);
    },
  ],
  [
    "right_withdrawn",
    async () => {
      await world.withdraw(alice.email, read);
      return () => world.grant(alice.email, [read]);
    },
  ],
  [
    "directory_unavailable",
    async () => {
      directory.unreachable = true;
      expireCachedMemberships();
      return async () => {
        directory.unreachable = false;
      };
    },
  ],
];

describe("deciding", () => {
  it.each(obstacles)(
    "cannot open or allow while the answer would be %s",
    async (reason, change) => {
      const { id } = await open();
      const link = await startRequest();
      const undo = await change();
      try {
        const refusal = { delegationReason: reason };
        await expect(openDelegation(as(alice), link)).rejects.toMatchObject(refusal);
        await expect(decideDelegation(as(alice), id, true)).rejects.toMatchObject(refusal);
        expect(await stored(id)).toMatchObject({ status: "OPEN" });
        expect(await count()).toBe(1);
        expect(await events(id)).toEqual([]);
      } finally {
        await undo();
      }
      await expect(decideDelegation(as(alice), id, true)).resolves.toMatchObject({
        status: "ACTIVE",
      });
    },
  );

  it("allows exactly what was shown, from then on", async () => {
    const shown = await open({ rights: [{ resource: goals.identifier, scopes: [read] }] });
    const { choices: _choices, obstacle: _obstacle, ...shownThen } = shown;
    const view = await decideDelegation(as(alice), shown.id, true);
    expect(view).toEqual({
      ...shownThen,
      status: "ACTIVE",
      confirmedAt: expect.any(String),
    });
    expect(await stored(shown.id)).toMatchObject({
      ownerId: alice.id,
      ownerAccountId: alice.accountId,
      // The directory of these tests does not know her.
      directoryIds: [],
      definitionHash: "a".repeat(64),
    });
    expect((await issue(shown.id)).status).toBe(200);
    expect(
      await requestGrant({
        service,
        delegationId: shown.id,
        resource: goals.identifier,
        scopes: [list],
      }),
    ).toMatchObject({ reason: "not_delegable" });
  });

  it("takes a no also while a directory is down, and for good", async () => {
    const { id } = await open();
    directory.unreachable = true;
    expireCachedMemberships();
    await expect(decideDelegation(as(alice), id, false)).resolves.toMatchObject({
      status: "ENDED",
      endedBy: "DECLINED",
      confirmedAt: null,
    });
    await expect(decideDelegation(as(alice), id, true)).rejects.toMatchObject({
      code: "conflict",
      status: 409,
    });
    expect(await events(id)).toEqual(["agent_delegation.declined"]);
  });

  it("shows a request for connectors again while a directory is down, to read or decline it", async () => {
    const google = await world.connector("google", { agentServices: [service.clientId] });
    const link = await startRequest({ connectors: [google.key] });
    const { id } = await openDelegation(as(alice), link);
    directory.unreachable = true;
    expireCachedMemberships();
    await expect(openDelegation(as(alice), link)).resolves.toMatchObject({
      id,
      status: "OPEN",
      connectors: [{ connector: { key: google.key } }],
      // Not an empty list: nobody can tell at the moment what there is to choose from.
      choices: null,
      obstacle: { reason: "directory_unavailable" },
    });
    await expect(decideDelegation(as(alice), id, true)).rejects.toMatchObject({
      delegationReason: "directory_unavailable",
    });
    // A new link would show rights that nobody can check.
    await expect(open({ connectors: [google.key] })).rejects.toMatchObject({
      delegationReason: "directory_unavailable",
    });
    await expect(decideDelegation(as(alice), id, false)).resolves.toMatchObject({
      endedBy: "DECLINED",
    });
  });

  it("belongs to the person alone", async () => {
    const { id } = await open();
    for (const allow of [true, false])
      for (const someone of [bob, { ...bob, id: world.adminId }])
        await expect(decideDelegation(as(someone), id, allow)).rejects.toMatchObject({
          code: "not_found",
          status: 404,
        });
    expect(await stored(id)).toMatchObject({ status: "OPEN" });
  });

  it("is possible for 15 minutes", async () => {
    const { id } = await open();
    await db.agentDelegation.update({ where: { id }, data: { openUntil: new Date() } });
    for (const allow of [true, false])
      await expect(decideDelegation(as(alice), id, allow)).rejects.toMatchObject({
        code: "request_expired",
        status: 410,
      });
    await expect(listDelegationsForOwner(alice.id)).resolves.toMatchObject([
      { id, status: "ENDED", endedBy: "EXPIRED" },
    ]);
  });

  it("counts once when two tabs decide at the same time", async () => {
    const { id } = await open();
    const outcomes = await Promise.allSettled(
      [true, false, true, false].map((allow) => decideDelegation(as(alice), id, allow)),
    );
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    for (const outcome of outcomes)
      if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ code: "conflict" });
    expect(await events(id)).toHaveLength(1);
  });

  it("needs an account to remember", async () => {
    const { id } = await open();
    const link = await startRequest();
    const accounts = await db.account.findMany({ where: { userId: alice.id } });
    await db.account.deleteMany({ where: { userId: alice.id } });
    try {
      await expect(decideDelegation(as(alice), id, true)).rejects.toMatchObject({
        code: "sign_in_again",
        status: 401,
      });
      // Said before the person reads and decides, not only after "Allow".
      await expect(openDelegation(as(alice), link)).rejects.toMatchObject({
        code: "sign_in_again",
        status: 401,
      });
    } finally {
      await db.account.createMany({ data: accounts });
    }
  });

  it("remembers the directories that know the account", async () => {
    directory.active = alice.email;
    expireCachedMemberships();
    const { id } = await allowed();
    expect(await stored(id)).toMatchObject({ status: "ACTIVE", directoryIds: [providerId] });
  });

  it("ends everything when a directory reports the account as disabled", async () => {
    const running = await allowed({
      agent: { id: "other-agent", title: "Other", definitionHash: "b".repeat(64) },
    });
    const request = await open();
    const link = await startRequest();
    directory.inactive = alice.email;
    expireCachedMemberships();
    const refusal = { delegationReason: "right_withdrawn", detail: "account_disabled" };
    await expect(decideDelegation(as(alice), request.id, true)).rejects.toMatchObject(refusal);
    await expect(openDelegation(as(alice), link)).rejects.toMatchObject(refusal);
    for (const { id } of [running, request])
      expect(await stored(id)).toMatchObject({ status: "ENDED", endedBy: "ACCOUNT_DISABLED" });
  });

  it("shows what became of a request when opening it again finds the account disabled", async () => {
    const link = await startRequest();
    const { id } = await openDelegation(as(alice), link);
    directory.inactive = alice.email;
    expireCachedMemberships();
    await expect(openDelegation(as(alice), link)).resolves.toMatchObject({
      id,
      status: "ENDED",
      endedBy: "ACCOUNT_DISABLED",
    });
  });
});

describe("a resource that allows less by now", () => {
  it("shortens what people allowed, for them, for administrators and for the service", async () => {
    const createdAt = new Date(Date.now() - 60 * DAY);
    const allow = (resource: TestResource, scope: string) =>
      world.delegation({
        owner: alice,
        service,
        rights: [{ resource, scopes: [scope] }],
        data: { createdAt, expiresAt: new Date(createdAt.getTime() + 89 * DAY) },
      });
    const [long, other] = [await allow(goals, read), await allow(wiki, search)];
    const limit = (delegationMaxDays: number) =>
      db.downstreamResource.update({ where: { id: goals.id }, data: { delegationMaxDays } });
    const status = async (id: string) => {
      const { listDelegationsForAdmin } = await import("../src/server/delegations/admin.js");
      const { getDelegationForMachine, listDelegationsForMachine } =
        await import("../src/server/delegations/lifecycle.js");
      const views = [
        (await listDelegationsForOwner(alice.id)).find((view) => view.id === id)!,
        await getDelegationForMachine(service.id, id),
        (await listDelegationsForMachine(service.id)).delegations.find((view) => view.id === id)!,
        (await listDelegationsForAdmin({ page: 1, pageSize: 200, person: alice.email })).items.find(
          (view) => view.id === id,
        )!,
      ];
      const shown = views.map(({ status, endedBy, expiresAt }) =>
        JSON.stringify([
          endedBy ?? status,
          Math.round((new Date(expiresAt).getTime() - createdAt.getTime()) / DAY),
        ]),
      );
      expect(new Set(shown).size, shown.join(" ")).toBe(1);
      const active = await listDelegationsForAdmin({
        page: 1,
        pageSize: 200,
        person: alice.email,
        status: "ACTIVE",
      });
      expect(active.items.some((view) => view.id === id)).toBe(views[0]!.status === "ACTIVE");
      return JSON.parse(shown[0]!);
    };
    // The wiki has allowed 30 days all the time.
    expect(await status(other)).toEqual(["EXPIRED", 30]);
    expect(await status(long)).toEqual(["ACTIVE", 89]);
    try {
      await limit(70);
      expect(await status(long)).toEqual(["ACTIVE", 70]);
      expect((await issue(long)).status).toBe(200);
      await limit(30);
      expect(await status(long)).toEqual(["EXPIRED", 30]);
      expect(await issue(long)).toMatchObject({ reason: "delegation_ended" });
    } finally {
      await limit(90);
    }
    // Only the date counts: a slip in the manifest does not end anything for good.
    expect(await status(long)).toEqual(["ACTIVE", 89]);
  });

  it.each(["OWNER", "ADMIN", "SERVICE", "ACCOUNT_DISABLED"] as const)(
    "does not keep what it stops from ending for good: %s",
    async (endedBy) => {
      const { listDelegationsForAdmin } = await import("../src/server/delegations/admin.js");
      const id = await world.delegation({
        owner: alice,
        service,
        rights: [
          { resource: goals, scopes: [read] },
          { resource: wiki, scopes: [search] },
        ],
        data: { createdAt: new Date(Date.now() - 20 * DAY) },
      });
      const limit = (delegationMaxDays: number) =>
        db.downstreamResource.update({ where: { id: wiki.id }, data: { delegationMaxDays } });
      const page = { page: 1, pageSize: 1, person: alice.email };
      try {
        await limit(10);
        const stopped = { id, status: "ENDED", endedBy: "EXPIRED", canReturn: true };
        await expect(listDelegationsForOwner(alice.id)).resolves.toMatchObject([stopped]);
        expect((await listDelegationsForAdmin(page)).items).toMatchObject([stopped]);
        if (endedBy === "ACCOUNT_DISABLED") {
          const link = await startRequest();
          directory.inactive = alice.email;
          await expect(openDelegation(as(alice), link)).rejects.toMatchObject({
            detail: "account_disabled",
          });
          directory.inactive = "";
          expireCachedMemberships();
        } else {
          const actor = { OWNER: as(alice), ADMIN: admin(), SERVICE: asService(service) }[endedBy];
          await expect(endDelegation(actor, id, endedBy)).resolves.toMatchObject({
            status: "ENDED",
            endedBy,
          });
        }
      } finally {
        await limit(30);
      }
      expect(await issue(id)).toMatchObject({ reason: "delegation_ended" });
      const ended = { id, status: "ENDED", endedBy, canReturn: false };
      await expect(listDelegationsForOwner(alice.id)).resolves.toMatchObject([ended]);
      expect((await listDelegationsForAdmin(page)).items).toMatchObject([ended]);
      expect(await events(id)).toEqual(["agent_delegation.ended", "id_jag.denied"]);
    },
  );
});

describe("allowing an agent again", () => {
  it("replaces the earlier delegation, which works until then", async () => {
    const first = await allowed();
    const second = await open({
      rights: [{ resource: goals.identifier, scopes: [read, list] }],
      days: 10,
    });
    expect(second.replaces).toEqual({ expiresAt: first.expiresAt });
    expect((await issue(first.id)).status).toBe(200);

    await expect(decideDelegation(as(alice), second.id, true)).resolves.toMatchObject({
      status: "ACTIVE",
      replaces: null,
    });
    expect(await issue(first.id)).toMatchObject({ reason: "delegation_ended" });
    expect((await issue(second.id)).status).toBe(200);
    expect(await stored(first.id)).toMatchObject({ status: "ENDED", endedBy: "REPLACED" });
    const ended = (await world.history(first.id)).find(
      ({ eventType }) => eventType === "agent_delegation.ended",
    );
    expect(ended).toMatchObject({ metadata: { endedBy: "REPLACED", replacedBy: second.id } });
  });

  it("leaves the earlier one alone when the person declines", async () => {
    const first = await allowed();
    await decideDelegation(as(alice), (await open()).id, false);
    expect((await issue(first.id)).status).toBe(200);
  });

  it("works after the earlier one expired", async () => {
    const first = await allowed();
    await db.agentDelegation.update({ where: { id: first.id }, data: { expiresAt: new Date() } });
    const second = await open();
    expect(second.replaces).toBeNull();
    await expect(decideDelegation(as(alice), second.id, true)).resolves.toMatchObject({
      status: "ACTIVE",
    });
  });

  it("keeps one active delegation when two requests are allowed at the same time", async () => {
    const requests = [await open(), await open(), await open()];
    const views = await Promise.all(
      requests.map(({ id }) => decideDelegation(as(alice), id, true)),
    );
    expect(views.every(({ status }) => status === "ACTIVE")).toBe(true);
    const active = await db.agentDelegation.count({
      where: { ownerId: alice.id, status: "ACTIVE" },
    });
    expect(active).toBe(1);
  });

  it("does not touch the same agent id of another service or person", async () => {
    const mine = await allowed();
    const atOther = await openDelegation(as(alice), await startRequest({}, other));
    const ofBob = await openDelegation(as(bob), await startRequest({ subject: bob.id }));
    expect([atOther.replaces, ofBob.replaces]).toEqual([null, null]);
    await decideDelegation(as(alice), atOther.id, true);
    await decideDelegation(as(bob), ofBob.id, true);
    expect((await issue(mine.id)).status).toBe(200);
  });
});

describe("ending", () => {
  it("is open to the person, an administrator and the service, and happens once", async () => {
    for (const [by, actor] of [
      ["OWNER", as(alice)],
      ["ADMIN", admin()],
      ["SERVICE", asService(service)],
    ] as const) {
      const { id } = await allowed();
      const view = await endDelegation(actor, id, by);
      expect(view).toMatchObject({ id, status: "ENDED", endedBy: by });
      await expect(endDelegation(as(alice), id, "OWNER")).resolves.toEqual(view);
      expect(await issue(id)).toMatchObject({ reason: "delegation_ended" });
      const history = await world.history(id);
      expect(history.map(({ eventType }) => eventType)).toEqual([
        "agent_delegation.granted",
        "agent_delegation.ended",
        "id_jag.denied",
      ]);
      expect(history[1]).toMatchObject({
        actorType: actor.type,
        actorId: by === "SERVICE" ? service.clientId : actor.id,
        clientId: by === "SERVICE" ? service.clientId : null,
        metadata: { endedBy: by },
      });
    }
  });

  it("is hidden from other people and other services", async () => {
    const { id } = await allowed();
    for (const [by, actor] of [
      ["OWNER", as(bob)],
      ["SERVICE", asService(other)],
      // The kind of actor decides which delegations it finds, not a matching id.
      ["SERVICE", as(alice)],
      ["OWNER", asService(service)],
    ] as const)
      await expect(endDelegation(actor, id, by)).rejects.toMatchObject({
        code: "not_found",
        status: 404,
      });
    await expect(endDelegation(admin(), randomUUID(), "ADMIN")).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await issue(id)).status).toBe(200);
  });

  it("leaves an expired delegation as it is", async () => {
    const { id } = await allowed();
    await db.agentDelegation.update({ where: { id }, data: { expiresAt: new Date() } });
    await expect(endDelegation(as(alice), id, "OWNER")).resolves.toMatchObject({
      status: "ENDED",
      endedBy: "EXPIRED",
      canReturn: false,
    });
    expect(await events(id)).toEqual(["agent_delegation.granted"]);
  });
});

describe("the history of a delegation", () => {
  it("finds grant, issuances, refusals and end by delegationId", async () => {
    const { id } = await allowed();
    await issue(id);
    const lift = await halt(world.adminId, { resourceId: goals.id });
    await issue(id);
    await lift();
    await endDelegation(as(alice), id, "OWNER");
    await issue(id);
    const { listAuditEvents } = await import("../src/server/audit/service.js");
    const { items, total } = await listAuditEvents({
      page: 1,
      pageSize: 50,
      delegationId: id,
      sort: "occurredAt.asc",
    });
    expect(total).toBe(5);
    expect(items.map(({ eventType }) => eventType)).toEqual([
      "agent_delegation.granted",
      "id_jag.issued",
      "id_jag.denied",
      "agent_delegation.ended",
      "id_jag.denied",
    ]);
    expect(items[0]).toMatchObject({
      actorType: "user",
      actorId: alice.id,
      actorEmail: alice.email,
      subjectType: "agent_delegation",
      subjectId: id,
      metadata: {
        machineClientId: service.clientId,
        agentId: "monday-report",
        definitionHash: "a".repeat(64),
        rights: [{ resource: goals.identifier, scopes: [read] }],
        expiresAt: expect.any(String),
      },
    });
  });

  it("never writes the title into an audit row", async () => {
    const { id } = await allowed();
    await issue(id);
    await endDelegation(as(alice), id, "OWNER");
    await decideDelegation(as(alice), (await open()).id, false);
    const rows = await db.auditEvent.findMany({
      where: { OR: [{ delegationId: { not: null } }, { actorId: alice.id }] },
    });
    expect(rows.length).toBeGreaterThan(3);
    expect(JSON.stringify(rows)).not.toContain(TITLE);
  });
});

describe("the person's list", () => {
  it("starts with what is running, newest first", async () => {
    const agent = (id: string) => ({ agent: { id, title: id, definitionHash: "a".repeat(64) } });
    const [a, b, c, d] = [
      await allowed(agent("a")),
      await allowed(agent("b")),
      await allowed(agent("c")),
      await open(agent("d")),
    ];
    await endDelegation(as(alice), c.id, "OWNER");
    await db.agentDelegation.update({ where: { id: a.id }, data: { expiresAt: new Date() } });
    const views = await listDelegationsForOwner(alice.id);
    expect(views.map(({ id }) => id)).toEqual([d.id, b.id, c.id, a.id]);
    expect(views.map(({ endedBy }) => endedBy)).toEqual([null, null, "OWNER", "EXPIRED"]);
    await expect(listDelegationsForOwner(bob.id)).resolves.toEqual([]);
  });
});

describe("a halt", () => {
  it("is shown on everything it stops, as a whole or in part", async () => {
    const { listDelegationsForAdmin } = await import("../src/server/delegations/admin.js");
    const id = await world.delegation({
      owner: alice,
      service,
      rights: [
        { resource: goals, scopes: [read, list] },
        { resource: wiki, scopes: [search] },
      ],
    });
    const halted = async () => {
      const [view] = await listDelegationsForOwner(alice.id);
      const { items } = await listDelegationsForAdmin({
        page: 1,
        pageSize: 1,
        person: alice.email,
      });
      expect(view).toMatchObject({ id, status: "ACTIVE" });
      expect(items[0]).toMatchObject({ id, status: "ACTIVE", halted: view!.halted });
      return view!.halted;
    };
    expect(await halted()).toBeNull();
    const at = (resource: TestResource, scope?: string) => ({
      resourceId: resource.id,
      ...(scope ? { scopeId: resource.scopes[scope]! } : {}),
    });
    for (const [targets, expected] of [
      [[{ machineClientId: service.id }], "all"],
      [[{ machineClientId: other.id }], null],
      [[at(goals, read)], "part"],
      [[at(goals)], "part"],
      [[at(goals), at(wiki, search)], "all"],
    ] as const) {
      const lifts = await Promise.all(targets.map((target) => halt(world.adminId, target)));
      try {
        expect(await halted()).toBe(expected);
      } finally {
        for (const lift of lifts) await lift();
      }
    }
  });
});

describe("what is long over", () => {
  it("goes after 90 days, its record stays", async () => {
    const make = (data: Parameters<typeof world.delegation>[0]["data"]) =>
      world.delegation({
        owner: alice,
        service,
        rights: [{ resource: goals, scopes: [read] }],
        ...(data ? { data } : {}),
      });
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    const ended = (at: Date) => ({
      status: "ENDED" as const,
      endedAt: at,
      endedBy: "OWNER" as const,
    });
    const request = { status: "OPEN" as const, confirmedAt: null, ownerAccountId: null };
    const gone = [
      await make({ createdAt: ago(120), ...ended(ago(91)) }),
      await make({ createdAt: ago(122), expiresAt: ago(92) }),
      await make({ ...request, createdAt: ago(2) }),
    ];
    const kept = [
      await make({ createdAt: ago(120), ...ended(ago(89)) }),
      await make({ createdAt: ago(100), expiresAt: ago(80) }),
      await make({ ...request, createdAt: new Date(Date.now() - 60 * 60_000) }),
      await make({}),
    ];
    const { prismaAuditWriter } = await import("../src/server/audit/service.js");
    await prismaAuditWriter.write({
      eventType: "agent_delegation.ended",
      actorType: "user",
      actorId: alice.id,
      requestId: "old",
      outcome: "success",
      delegationId: gone[0]!,
      metadata: {
        machineClientId: service.clientId,
        agentId: "agent",
        definitionHash: "a".repeat(64),
        rights: [],
        expiresAt: ago(90).toISOString(),
        endedBy: "OWNER",
      },
    });
    await removeOldDelegations();
    const left = await db.agentDelegation.findMany({
      where: { id: { in: [...gone, ...kept] } },
      select: { id: true },
    });
    expect(left.map(({ id }) => id).sort()).toEqual(kept.sort());
    expect(await events(gone[0]!)).toEqual(["agent_delegation.ended"]);
  });

  it("goes without anyone using delegations, from the start of the server on", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const id = await world.delegation({
      owner: alice,
      service,
      rights: [{ resource: goals, scopes: [read] }],
      data: { createdAt: new Date(Date.now() - 200 * DAY) },
    });
    const { register } = await import("../src/instrumentation.js");
    try {
      await register();
      await expect.poll(() => db.agentDelegation.count({ where: { id } })).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
