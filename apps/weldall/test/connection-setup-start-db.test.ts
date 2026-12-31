import { db } from "@weldall/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WELDALL_ISSUER } from "../src/server/oauth/constants";
import {
  createDelegationWorld,
  type DelegationWorld,
  type TestConnector,
  type TestPerson,
} from "./agent-delegation-world";

const mocks = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../src/server/auth/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));

import { POST } from "../src/app/api/connectors/setup/route";

let world: DelegationWorld;
let google: TestConnector;
let restricted: TestConnector;
let second: TestConnector;
let alice: TestPerson;
let mail: string;

beforeAll(async () => {
  world = await createDelegationWorld("setup-start");
  mail = world.scope("mail");
  await world.resource("mail", { scopes: ["mail"], agentServices: [] });
  google = await world.connector("google", { agentServices: [] });
  restricted = await world.connector("restricted", { agentServices: [], requiredScopes: [mail] });
  second = await world.connector("second", { agentServices: [] });
  alice = await world.person("alice", []);
});
beforeEach(async () => {
  signIn(alice);
  await db.connectionAuthorization.deleteMany({ where: { ownerId: alice.id } });
});
afterAll(() => world.remove());

const signIn = (person: TestPerson | null) =>
  mocks.getSession.mockResolvedValue(
    person && {
      session: { createdAt: new Date() },
      user: { id: person.id, email: person.email, emailVerified: true },
    },
  );
/** What the browser sends from Weldall's own page; `headers` replaces some. */
async function start(body: unknown, headers: Record<string, string> = {}) {
  const response = await POST(
    new Request(`${WELDALL_ISSUER}/api/connectors/setup`, {
      method: "POST",
      headers: {
        origin: WELDALL_ISSUER,
        "content-type": "application/json",
        "x-weldall-csrf": "1",
        "sec-fetch-site": "same-origin",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
  return {
    status: response.status,
    reason: response.headers.get("x-weldall-error"),
    body: (await response.json()) as { id: string; setupUrl: string; expiresAt: string },
  };
}
const attempts = () =>
  db.connectionAuthorization.findMany({
    where: { ownerId: alice.id },
    select: { id: true, name: true, status: true, connectorId: true, connectionId: true },
  });

describe("connecting an account from the browser", () => {
  it("starts the setup of a new connection of the person signed in", async () => {
    const started = await start({ connector: google.key });
    expect(started).toMatchObject({ status: 200, body: { expiresAt: expect.any(String) } });
    const { id, setupUrl } = started.body;
    expect(setupUrl).toBe(`${WELDALL_ISSUER}/connections/setup/${id}`);
    expect(await attempts()).toEqual([
      { id, name: google.key, status: "SETUP", connectorId: google.id, connectionId: null },
    ]);
  });

  it("takes the first name that none of their connections has", async () => {
    const named = async () => {
      const { id } = (await start({ connector: google.key })).body;
      return (await attempts()).find((attempt) => attempt.id === id)?.name;
    };
    const taken = async (name: string, owner = alice) =>
      world.connection({ owner, connector: google, name });
    await taken(google.key);
    expect(await named()).toBe(`${google.key}-2`);
    await taken(`${google.key}-3`);
    expect(await named()).toBe(`${google.key}-2`);
    await taken(`${google.key}-2`);
    expect(await named()).toBe(`${google.key}-4`);
    // Names of others do not count.
    const bob = await world.person("bob", []);
    await taken(`${google.key}-4`, bob);
    expect(await named()).toBe(`${google.key}-4`);
  });

  it("keeps the name of a long key within what a name may have", async () => {
    const key = `${world.prefix}-${"k".repeat(120)}`.slice(0, 120);
    const { id } = await world.connector("long", { agentServices: [] });
    await db.connector.update({ where: { id }, data: { key } });
    await world.connection({
      owner: alice,
      connector: { id, key, name: "", type: "google" },
      name: key,
    });
    expect(await start({ connector: key })).toMatchObject({ status: 200 });
    expect((await attempts())[0]!.name).toBe(`${key.slice(0, 110)}-2`);
  });

  it.each<[string, () => string, object]>([
    ["a scope is missing", () => restricted.key, { status: 403, reason: "connection_denied" }],
    ["there is no such connector", () => "unknown", { status: 404, reason: "not_found" }],
  ])("starts nothing while %s", async (_name, connector, refusal) => {
    expect(await start({ connector: connector() })).toMatchObject(refusal);
    expect(await attempts()).toEqual([]);
  });

  it("starts at a connector whose scope the person holds", async () => {
    const carol = await world.person("carol", [mail]);
    signIn(carol);
    expect(await start({ connector: restricted.key })).toMatchObject({ status: 200 });
    await db.connectionAuthorization.deleteMany({ where: { ownerId: carol.id } });
  });

  it("starts nothing at a connector that an administrator switched off", async () => {
    const { id, key } = await world.connector("off", { agentServices: [] });
    await db.connector.update({ where: { id }, data: { enabled: false } });
    expect(await start({ connector: key })).toMatchObject({ status: 409, reason: "disabled" });
    expect(await attempts()).toEqual([]);
  });

  it("listens only to Weldall's own pages and to a person who is signed in", async () => {
    const request = { connector: google.key };
    for (const headers of [
      { origin: "https://evil.example" },
      { "x-weldall-csrf": "" },
      { "sec-fetch-site": "cross-site" },
    ])
      expect(await start(request, headers)).toMatchObject({ status: 403, reason: "csrf" });
    signIn(null);
    expect(await start(request)).toMatchObject({ status: 401, reason: "unauthorized" });
    expect(await attempts()).toEqual([]);
  });

  it("renews a connection of the person, which keeps its name", async () => {
    const expired = await world.connection({
      owner: alice,
      connector: google,
      name: "expired",
      data: { status: "RECONNECT_REQUIRED" },
    });
    const { body, status } = await start({ connector: google.key, reconnect: expired.id });
    expect(status).toBe(200);
    expect(await attempts()).toEqual([
      {
        id: body.id,
        name: "expired",
        status: "SETUP",
        connectorId: google.id,
        connectionId: expired.id,
      },
    ]);
    await db.connectionAuthorization.deleteMany({ where: { ownerId: alice.id } });

    const dave = await world.person("dave", []);
    const ofDave = await world.connection({ owner: dave, connector: google, name: "expired" });
    const team = await world.sharedConnection({ connector: google, useScopes: [] });
    for (const { id } of [ofDave, team, { id: "unknown" }])
      expect((await start({ connector: google.key, reconnect: id })).status).toBeGreaterThan(399);
    // Neither at another connector.
    expect(await start({ connector: second.key, reconnect: expired.id })).toMatchObject({
      status: 409,
      reason: "conflict",
    });
    expect(await attempts()).toEqual([]);
  });

  it("names the site at a provider that has several", async () => {
    // Every other provider refuses it, with the sentence that the CLI shows.
    expect(await start({ connector: google.key, site: "company.atlassian.net" })).toMatchObject({
      status: 400,
      reason: "site_unsupported",
    });
    await db.connector.update({
      where: { id: second.id },
      data: {
        providerType: "atlassian",
        providerConfig: {
          clientId: "test-client",
          grantType: "resource",
          products: ["jira"],
          allowedScopes: ["read:jira-work"],
          defaultScopes: ["read:jira-work"],
        },
      },
    });
    const site = "company.atlassian.net";
    const { id } = (await start({ connector: second.key, site })).body;
    await expect(
      db.connectionAuthorization.findUniqueOrThrow({ where: { id } }),
    ).resolves.toMatchObject({ providerSelection: { site } });
    expect(
      await start({ connector: second.key, site: "http://company.atlassian.net" }),
    ).toMatchObject({
      status: 400,
      reason: "invalid_site",
    });
  });

  it.each([
    {},
    { connector: 1 },
    { connector: "google", name: "other" },
    { connector: "" },
    { connector: "google", reconnect: "" },
    { connector: "google", site: 1 },
  ])("takes a connector, a connection or a site, and nothing else: %j", async (body) => {
    expect(await start(body)).toMatchObject({ status: 400, reason: "invalid_request" });
  });
});
