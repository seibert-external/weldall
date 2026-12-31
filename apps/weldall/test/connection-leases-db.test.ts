import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, ensureSystemScopes, AUTOMATIONS_SCOPE_KEY } from "@weldall/db";
import type { AuthorizedConnectorActor } from "../src/server/connectors/contracts";
import { ADMIN_SCOPE_KEY } from "../src/server/admin/service";
import { WELDALL_ISSUER } from "../src/server/oauth/constants";
import type { TrpcContext } from "../src/server/trpc/context";
import { appRouter } from "../src/server/trpc/router";
import {
  listActiveLeasesForOwner,
  listLeasesForMachine,
} from "../src/server/connectors/core/leases";
import {
  canonicalizeScopes,
  requiredScopes,
} from "../src/server/connectors/providers/microsoft/setup";

const mocks = vi.hoisted(() => ({ actor: undefined as AuthorizedConnectorActor | undefined }));
vi.mock("../src/server/connectors/http", async (original) => ({
  ...(await original<typeof import("../src/server/connectors/http")>()),
  authenticateConnectorActor: async () => mocks.actor,
  authenticateConnectorBrowserActor: async () => mocks.actor,
  authenticateBrowserSession: async () => ({ user: mocks.actor }),
  authorizeConnectorActor: async () => mocks.actor,
}));
import * as leasesRoute from "../src/app/api/me/connection-leases/route";
import * as revokeRoute from "../src/app/api/me/connection-leases/[id]/revoke/route";
import * as leaseRoute from "../src/app/api/connectors/leases/[id]/route";

const runId = randomUUID().replaceAll("-", "");
const prefix = `leases-${runId}`;
const graph = "https://graph.microsoft.com/v1.0";
const sendMail = `${graph}/me/sendMail`;
const person = (name: string): AuthorizedConnectorActor => ({
  type: "user",
  id: `${prefix}-${name}`,
  email: `${prefix}-${name}@example.com`,
  requestId: `${prefix}-${name}-request`,
  scopeKeys: [],
});
const owner = person("owner");
const other = person("other");
const admin = person("admin");
const connectorKey = `${prefix}-microsoft`;
const googleKey = `${prefix}-google`;
const secondKey = `${prefix}-microsoft-second`;
const googleScopes = [
  "openid",
  "https://www.googleapis.com/auth/chat.messages.create",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/userinfo.email",
];
const allowedScopes = ["Mail.Send", "Sites.Read.All"];
const scopes = canonicalizeScopes([...requiredScopes, ...allowedScopes]);
// The call list of an example automation file.
const exampleQuery = { $expand: "fields", $filter: "fields/Status eq 'offen'", $top: "50" };
const exampleCalls = [
  {
    method: "GET",
    url: `${graph}/sites/root/lists/Rechnungen/items`,
    dailyLimit: 6,
    queries: [exampleQuery],
  },
  {
    method: "POST",
    url: sendMail,
    dailyLimit: 2,
    bodies: [
      {
        message: {
          subject: '${ "\\(.value | length) offene Rechnungen" }',
          body: { contentType: "Text", content: '${ [.value[].fields.Title] | join("\\n") }' },
          toRecipients: [{ emailAddress: { address: "rechnungen-team@example.com" } }],
        },
      },
    ],
  },
];
const request = (overrides: Record<string, unknown> = {}) => ({
  connector: connectorKey,
  automationId: "finance/offene-rechnungen",
  title: "Offene Rechnungen täglich melden",
  fileHash: "a".repeat(64),
  days: 90,
  calls: exampleCalls,
  ...overrides,
});
const json = (url: string, method: string, body?: unknown) =>
  new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
const context = (id: string) => ({ params: Promise.resolve({ id }) });
async function requestLease(as: AuthorizedConnectorActor, body: unknown = request()) {
  mocks.actor = as;
  const response = await leasesRoute.POST(
    json(`${WELDALL_ISSUER}/api/me/connection-leases`, "POST", body),
  );
  return { status: response.status, body: await response.json() };
}
async function decide(
  as: AuthorizedConnectorActor,
  id: string,
  decision: "confirm" | "decline" | "revoke",
) {
  mocks.actor = as;
  const response = await leaseRoute.POST(
    json(`${WELDALL_ISSUER}/api/connectors/leases/${id}`, "POST", { decision }),
    context(id),
  );
  return { status: response.status, body: await response.json() };
}
async function revoke(as: AuthorizedConnectorActor, id: string) {
  mocks.actor = as;
  const response = await revokeRoute.POST(
    json(`${WELDALL_ISSUER}/api/me/connection-leases/${id}/revoke`, "POST"),
    context(id),
  );
  return { status: response.status, body: await response.json() };
}
const lease = (id: string) => db.connectionLease.findUniqueOrThrow({ where: { id } });
const adminCaller = () =>
  appRouter.createCaller({
    request: new Request(`${WELDALL_ISSUER}/api/trpc`),
    requestId: randomUUID(),
    session: { user: { id: admin.id } } as TrpcContext["session"],
  });

let connectorId: string;
let secondConnectorId: string;
let automationsScopeId: string;
async function addMachine(name: string) {
  await db.machineClient.create({
    data: {
      clientId: `${prefix}-${name}`,
      name,
      createdBy: prefix,
      updatedBy: prefix,
      allowedScopes: { create: { scopeId: automationsScopeId } },
    },
  });
}
async function addConnection(name: string, as = owner, connector = connectorId, granted = scopes) {
  return db.connection.create({
    data: {
      ownerId: as.id,
      connectorId: connector,
      name,
      accountId: `${name}-account`,
      accountName: `${name}@example.com`,
      providerSelection: { scopes: granted },
      providerGrant: { scopes: granted },
    },
  });
}

beforeAll(async () => {
  await ensureSystemScopes(db, prefix);
  automationsScopeId = (await db.scope.findUniqueOrThrow({ where: { key: AUTOMATIONS_SCOPE_KEY } }))
    .id;
  await db.user.createMany({
    data: [owner, other, admin].map(({ id, email }) => ({
      id,
      name: id,
      email: email!,
      emailVerified: true,
    })),
  });
  const adminScope = await db.scope.findUniqueOrThrow({ where: { key: ADMIN_SCOPE_KEY } });
  await db.emailScopeAssignment.create({
    data: {
      normalizedEmail: admin.email!,
      createdBy: prefix,
      updatedBy: prefix,
      grants: { create: { id: randomUUID(), scopeId: adminScope.id, createdBy: prefix } },
    },
  });
  connectorId = (
    await db.connector.create({
      data: {
        key: connectorKey,
        name: "Microsoft 365 Automation",
        providerType: "microsoft",
        providerConfig: {
          tenantId: "11111111-2222-3333-4444-555555555555",
          clientId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          allowedScopes,
        },
        envelopeProvider: "LOCAL_ENV",
        leaseMaxDays: 90,
        createdBy: prefix,
        updatedBy: prefix,
      },
    })
  ).id;
  await addMachine("automations");
  await addConnection("work");
  const google = await db.connector.create({
    data: {
      key: googleKey,
      name: "Google Automation",
      providerType: "google",
      providerConfig: {
        clientId: "test.apps.googleusercontent.com",
        allowedScopes: googleScopes.slice(1, 3),
        defaultScopes: [],
      },
      envelopeProvider: "LOCAL_ENV",
      leaseMaxDays: 30,
      createdBy: prefix,
      updatedBy: prefix,
    },
  });
  await addConnection("google", owner, google.id, googleScopes);
  secondConnectorId = (
    await db.connector.create({
      data: {
        key: secondKey,
        name: "Microsoft 365 Second Tenant",
        providerType: "microsoft",
        providerConfig: {
          tenantId: "66666666-7777-8888-9999-000000000000",
          clientId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          allowedScopes,
        },
        envelopeProvider: "LOCAL_ENV",
        leaseMaxDays: 90,
        createdBy: prefix,
        updatedBy: prefix,
      },
    })
  ).id;
  await addConnection("second-tenant", owner, secondConnectorId);
});

beforeEach(async () => {
  await db.connectionLease.deleteMany({ where: { ownerId: { startsWith: prefix } } });
});

afterAll(async () => {
  await db.connectionLease.deleteMany({ where: { ownerId: { startsWith: prefix } } });
  await db.connection.deleteMany({ where: { ownerId: { startsWith: prefix } } });
  await db.connector.deleteMany({ where: { key: { startsWith: prefix } } });
  await db.machineClient.deleteMany({ where: { clientId: { startsWith: prefix } } });
  await db.emailScopeAssignment.deleteMany({ where: { normalizedEmail: admin.email! } });
  await db.auditEvent.deleteMany({ where: { actorId: { startsWith: prefix } } });
  await db.user.deleteMany({ where: { id: { startsWith: prefix } } });
});

describe("requesting a connection lease", () => {
  it("passes and confirms the call list of an example automation file", async () => {
    const { status, body } = await requestLease(owner);
    expect(status).toBe(200);
    expect(body).toEqual({
      id: expect.any(String),
      confirmUrl: `${WELDALL_ISSUER}/connections/leases/${body.id}`,
    });
    const stored = await lease(body.id);
    expect(stored).toMatchObject({
      ownerId: owner.id,
      machineClientId: (
        await db.machineClient.findUniqueOrThrow({ where: { clientId: `${prefix}-automations` } })
      ).id,
      automationId: "finance/offene-rechnungen",
      fileHash: "a".repeat(64),
      days: 90,
      calls: [
        {
          method: "GET",
          url: `${graph}/sites/root/lists/Rechnungen/items`,
          dailyLimit: 6,
          queries: [exampleQuery],
        },
        { method: "POST", url: sendMail, dailyLimit: 2, bodies: exampleCalls[1]!.bodies },
      ],
    });
    await decide(owner, body.id, "confirm");
    expect((await lease(body.id)).status).toBe("ACTIVE");
  });

  it.each([
    ["a GET without queries", { queries: undefined }, "A read call names 1 to 20 queries."],
    ["a GET with no entry", { queries: [] }, "A read call names 1 to 20 queries."],
    [
      "more than 20 entries",
      { queries: Array.from({ length: 21 }, (_, n) => ({ a: `${n}` })) },
      "A read call names 1 to 20 queries.",
    ],
    ["an entry that is no object", { queries: ["$top=50"] }, "A query is an object of"],
    ["an entry that is a list", { queries: [["$top", "50"]] }, "A query is an object of"],
    [
      "21 names in one entry",
      { queries: [Object.fromEntries(Array.from({ length: 21 }, (_, n) => [`n${n}`, null]))] },
      "A query is an object of at most 20 names.",
    ],
    ["a value that is a number", { queries: [{ $top: 50 }] }, 'The value of "$top" must be'],
    ["an empty name", { queries: [{ "": "x" }] }, 'The query name "" must be 1 to 100'],
    ["a control character in a name", { queries: [{ "$top\n": "50" }] }, '"$top\\n" must'],
    [
      "a bidi control in a value",
      { queries: [{ $search: "a\u202eb" }] },
      'The value of "$search" must',
    ],
    ["a name over 100 characters", { queries: [{ ["n".repeat(101)]: "x" }] }, "1 to 100"],
    ["a value over 1000 characters", { queries: [{ $search: "v".repeat(1001) }] }, "1000"],
    ...[
      ["a soft hyphen", "$fil\u00adter"],
      ["a zero width joiner", "$filter\u200d"],
      ["a combining grapheme joiner", "$filter\u034f"],
      ["a Hangul filler", "$filter\u3164"],
      ["a leading space", " $filter"],
      ["a trailing space", "$filter "],
    ].map(([label, name]) => [
      `${label} in a name`,
      { queries: [{ [name!]: "x" }] },
      "printable ASCII characters without a space",
    ]),
    [
      "an invisible operator in a name",
      { queries: [{ "a\u2063b": "x" }] },
      'The query name "a\\u2063b" must be 1 to 100 printable ASCII characters without a space',
    ],
    [
      "a line separator in a value",
      { queries: [{ $search: "a\u2028b" }] },
      "without control, invisible or direction-changing characters",
    ],
    [
      "the same entry twice",
      {
        queries: [
          { $top: "5", $skip: null },
          { $skip: null, $top: "5" },
        ],
      },
      "A read call names the same query twice.",
    ],
  ])("refuses %s: 400 with the rule", async (_label, change, rule) => {
    const calls = [{ ...exampleCalls[0], ...change }, exampleCalls[1]];
    const { status, body } = await requestLease(owner, request({ calls }));
    expect({ status, error: body.error }).toEqual({ status: 400, error: "invalid_request" });
    expect(body.error_description).toContain(rule);
  });

  it("allows the joiners and the soft hyphen in titles and query values", async () => {
    const title =
      "Wochenbericht \u{1F469}\u200D\u{1F4BB} f\u00FCr Zusammen\u00ADarbeit \u2764\uFE0F";
    const queries = [
      { $search: "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645", $select: "a\u00ADb" },
    ];
    const { status, body } = await requestLease(
      owner,
      request({ title, calls: [{ ...exampleCalls[0], queries }] }),
    );
    expect(status).toBe(200);
    expect(await lease(body.id)).toMatchObject({
      title,
      calls: [expect.objectContaining({ queries })],
    });
  });

  it("refuses a POST with queries and stores a 100-character name and a 1000-character value", async () => {
    const post = { ...exampleCalls[1], queries: [{}] };
    expect(await requestLease(owner, request({ calls: [exampleCalls[0], post] }))).toMatchObject({
      status: 400,
      body: { error: "invalid_request", error_description: "Only a read call names queries." },
    });
    const queries = [
      { ["n".repeat(100)]: "v".repeat(1000), $skiptoken: null, ConsistencyLevel: "eventual" },
    ];
    const { body } = await requestLease(
      owner,
      request({ calls: [{ ...exampleCalls[0], queries }] }),
    );
    expect((await lease(body.id)).calls).toEqual([expect.objectContaining({ queries })]);
    // Prisma drops a __proto__ key between write and read, which would drop a fixed option.
    const proto = JSON.parse('[{"__proto__":"x"}]') as Record<string, string>[];
    expect(
      await requestLease(owner, request({ calls: [{ ...exampleCalls[0], queries: proto }] })),
    ).toMatchObject({ status: 400, body: { error: "invalid_request" } });
  });

  it("stores an unusable pending request that expires after 15 minutes", async () => {
    const before = Date.now();
    const { body } = await requestLease(owner);
    const stored = await lease(body.id);
    expect(stored.status).toBe("PENDING");
    expect(stored.expiresAt).toBeNull();
    expect(stored.confirmBy.getTime() - before).toBeGreaterThanOrEqual(15 * 60_000);
    expect(stored.confirmBy.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    expect(await adminCaller().admin.managed.leases()).toEqual([]);
  });

  it("needs an own connection at the connector: 409 no_connection", async () => {
    expect(await requestLease(other)).toMatchObject({
      status: 409,
      body: { error: "no_connection" },
    });
    expect(await requestLease(owner, request({ connection: "missing" }))).toMatchObject({
      status: 409,
      body: { error: "no_connection" },
    });
  });

  it("needs the connection named when the person has two: 409 connection_ambiguous", async () => {
    const second = await addConnection("second");
    try {
      expect(await requestLease(owner)).toMatchObject({
        status: 409,
        body: { error: "connection_ambiguous" },
      });
      const { status, body } = await requestLease(owner, request({ connection: "second" }));
      expect(status).toBe(200);
      expect((await lease(body.id)).connectionId).toBe(second.id);
    } finally {
      await db.connection.delete({ where: { id: second.id } });
    }
  });

  it("is off with the switch off: 403 leases_disabled", async () => {
    await db.connector.update({ where: { id: connectorId }, data: { leaseMaxDays: null } });
    try {
      expect(await requestLease(owner)).toMatchObject({
        status: 403,
        body: { error: "leases_disabled" },
      });
    } finally {
      await db.connector.update({ where: { id: connectorId }, data: { leaseMaxDays: 90 } });
    }
  });

  it("is off unless exactly one machine holds weldall:automations: 403 leases_disabled", async () => {
    await addMachine("second-automations");
    expect(await requestLease(owner)).toMatchObject({
      status: 403,
      body: {
        error: "leases_disabled",
        error_description: expect.stringContaining("exactly one enabled machine client"),
      },
    });
    await db.machineClient.deleteMany({
      where: { clientId: { in: [`${prefix}-automations`, `${prefix}-second-automations`] } },
    });
    expect(await requestLease(owner)).toMatchObject({
      status: 403,
      body: { error: "leases_disabled" },
    });
    await addMachine("automations");
    expect((await requestLease(owner)).status).toBe(200);
  });

  it("counts only enabled machines holding weldall:automations", async () => {
    await addMachine("disabled-automations");
    await db.machineClient.update({
      where: { clientId: `${prefix}-disabled-automations` },
      data: { enabled: false },
    });
    try {
      expect((await requestLease(owner)).status).toBe(200);
      await db.machineClient.update({
        where: { clientId: `${prefix}-automations` },
        data: { enabled: false },
      });
      expect(await requestLease(owner)).toMatchObject({
        status: 403,
        body: { error: "leases_disabled" },
      });
    } finally {
      await db.machineClient.delete({ where: { clientId: `${prefix}-disabled-automations` } });
      await db.machineClient.update({
        where: { clientId: `${prefix}-automations` },
        data: { enabled: true },
      });
    }
  });

  it("refuses control, bidi and invisible characters in title and automation id: 400", async () => {
    for (const overrides of [
      { title: "Rechnungen \u202Egnp.exe" },
      { title: "Offene\nRechnungen" },
      { title: "Offene\u2028Rechnungen" },
      { title: "Bericht\u{E0062}\u{E0061}\u{E0064}" },
      { title: "Bericht\u180E" },
      { automationId: "finance/offene\u200B-rechnungen" },
      // Characters that render as nothing without being format characters.
      { automationId: "finance/offene\u034F-rechnungen" },
      { title: "Bericht\u3164" },
      { calls: [{ ...exampleCalls[0], queries: [{ $select: "a\u034Fb" }] }] },
    ])
      expect(await requestLease(owner, request(overrides))).toMatchObject({
        status: 400,
        body: { error: "invalid_request" },
      });
  });

  it("allows a daily limit of at most 10000: 400 above", async () => {
    const calls = (dailyLimit: number) => [
      { method: "GET", url: `${graph}/me/messages`, dailyLimit, queries: [{}] },
    ];
    expect(await requestLease(owner, request({ calls: calls(10_001) }))).toMatchObject({
      status: 400,
      body: { error: "invalid_request" },
    });
    expect((await requestLease(owner, request({ calls: calls(10_000) }))).status).toBe(200);
  });

  it("gives the lease to the machine's row, and deleting the machine removes it", async () => {
    await addMachine("gone");
    await db.machineClient.delete({ where: { clientId: `${prefix}-automations` } });
    try {
      const { body } = await requestLease(owner);
      const machine = await db.machineClient.findUniqueOrThrow({
        where: { clientId: `${prefix}-gone` },
      });
      expect((await lease(body.id)).machineClientId).toBe(machine.id);
      await db.machineClient.delete({ where: { id: machine.id } });
      // A machine created again under the same client id does not get the lease back.
      await addMachine("gone");
      expect(await db.connectionLease.count({ where: { id: body.id } })).toBe(0);
    } finally {
      await db.machineClient.deleteMany({ where: { clientId: `${prefix}-gone` } });
      await addMachine("automations");
    }
  });

  it("rejects calls that are the same after normalization: 400", async () => {
    const calls = [
      { method: "GET", url: `${graph}/me/messages`, dailyLimit: 1, queries: [{}] },
      {
        method: "GET",
        url: "https://GRAPH.microsoft.com/v1.0/me/messages",
        dailyLimit: 100,
        queries: [{}],
      },
    ];
    expect(await requestLease(owner, request({ calls }))).toMatchObject({
      status: 400,
      body: { error: "invalid_request" },
    });
    await expect(db.connectionLease.count({ where: { ownerId: owner.id } })).resolves.toBe(0);
  });

  it("is off for a provider without lease rules: 403 leases_disabled", async () => {
    const mcp = await db.connector.create({
      data: {
        key: `${prefix}-mcp`,
        name: "Notes",
        providerType: "mcp",
        providerConfig: { url: "https://notes.example.com/mcp", scopes: [] },
        envelopeProvider: "LOCAL_ENV",
        leaseMaxDays: 90,
        createdBy: prefix,
        updatedBy: prefix,
      },
    });
    await db.connection.create({
      data: {
        ownerId: owner.id,
        connectorId: mcp.id,
        name: "notes",
        accountId: "notes",
        accountName: "notes@example.com",
        providerSelection: {},
        providerGrant: {},
      },
    });
    expect(await requestLease(owner, request({ connector: mcp.key }))).toMatchObject({
      status: 403,
      body: { error: "leases_disabled" },
    });
  });

  it.each([
    ["no calls", { calls: [] }],
    [
      "51 calls",
      {
        calls: Array.from({ length: 51 }, (_, i) => ({
          ...exampleCalls[0],
          url: `${graph}/me/x${i}`,
        })),
      },
    ],
    ["a dailyLimit of 0", { calls: [{ ...exampleCalls[0], dailyLimit: 0 }] }],
    ["a fileHash that is no sha256", { fileHash: "abc" }],
  ])("rejects a request with %s: 400 before the provider rules", async (_label, overrides) => {
    expect(await requestLease(owner, request(overrides))).toMatchObject({
      status: 400,
      body: { error: "invalid_request" },
    });
  });

  it.each([
    ["lease_call_denied", 403, [{ method: "POST", url: `${graph}/me/messages`, dailyLimit: 1 }]],
    ["invalid_method", 400, [{ method: "DELETE", url: `${graph}/me/events/x`, dailyLimit: 1 }]],
    [
      "invalid_target",
      400,
      [{ method: "GET", url: "https://example.com/v1.0/me", dailyLimit: 1, queries: [{}] }],
    ],
  ])("pins %s from the provider rules to %i", async (code, status, calls) => {
    const { body, ...rest } = await requestLease(owner, request({ calls }));
    expect({ ...rest, error: body.error }).toEqual({ status, error: code });
    expect(body.error_description).toMatch(/^Call 1 \(/);
  });

  it.each([
    "https://graph.microsoft.com/beta/me",
    `${graph}/subscriptions`,
    `${graph}/$batch`,
    `${graph}/me/messages/a%2Fb`,
    "http://graph.microsoft.com/v1.0/me",
  ])("holds a read to Graph v1.0 without subscriptions and batches: %s", async (url) => {
    const calls = [{ method: "GET", url, dailyLimit: 1, queries: [{}] }];
    const { body, ...rest } = await requestLease(owner, request({ calls }));
    expect({ ...rest, error: body.error }).toEqual({ status: 400, error: "invalid_target" });
  });

  it("passes a mail and an event in the person's calendar", async () => {
    const event = {
      method: "POST",
      url: `${graph}/me/events`,
      dailyLimit: 2,
      bodies: [
        {
          subject: "${ .title }",
          start: { dateTime: "${ .start }", timeZone: "UTC" },
          end: { dateTime: "${ .end }", timeZone: "UTC" },
          attendees: [{ emailAddress: { address: "team@example.com" } }],
        },
      ],
    };
    const { status, body } = await requestLease(
      owner,
      request({ calls: [exampleCalls[1], event] }),
    );
    expect(status).toBe(200);
    expect((await lease(body.id)).calls).toEqual([{ ...exampleCalls[1] }, { ...event }]);
  });

  it("checks each address against the chosen connection before the person confirms", async () => {
    const readOnly = await db.connector.create({
      data: {
        key: `${prefix}-read-only`,
        name: "Microsoft 365 Read-only",
        providerType: "microsoft",
        providerConfig: {
          tenantId: "11111111-2222-3333-4444-555555555555",
          clientId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          allowedScopes: ["Sites.Read.All"],
        },
        envelopeProvider: "LOCAL_ENV",
        leaseMaxDays: 90,
        createdBy: prefix,
        updatedBy: prefix,
      },
    });
    await addConnection(
      "read-only",
      owner,
      readOnly.id,
      canonicalizeScopes([...requiredScopes, "Sites.Read.All"]),
    );
    const { status, body } = await requestLease(
      owner,
      request({ connector: readOnly.key, calls: [exampleCalls[1]] }),
    );
    expect({ status, error: body.error }).toEqual({ status: 400, error: "invalid_method" });
    expect(body.error_description).toMatch(/^Call 1 \(POST /);
  });
});

describe("confirming a connection lease", () => {
  it("shows the stored calls after normalization, not the sent ones", async () => {
    const { body } = await requestLease(
      owner,
      request({
        calls: [
          {
            method: "GET",
            url: "https://GRAPH.microsoft.com/v1.0/me/messages",
            dailyLimit: 6,
            queries: [{}],
          },
          {
            method: "POST",
            url: sendMail,
            dailyLimit: 2,
            bodies: [
              { message: { toRecipients: [{ emailAddress: { address: "Team@Example.com" } }] } },
            ],
          },
        ],
      }),
    );
    mocks.actor = owner;
    const response = await leaseRoute.GET(
      new Request(`${WELDALL_ISSUER}/api/connectors/leases/${body.id}`),
      context(body.id),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: body.id,
      title: "Offene Rechnungen täglich melden",
      status: "pending",
      expiresAt: expect.any(String),
      parts: [
        {
          account: "work@example.com",
          connection: "work",
          calls: [
            { method: "GET", url: `${graph}/me/messages`, dailyLimit: 6, queries: [{}] },
            {
              method: "POST",
              url: sendMail,
              dailyLimit: 2,
              bodies: [
                { message: { toRecipients: [{ emailAddress: { address: "Team@Example.com" } }] } },
              ],
              description: {
                about: expect.stringMatching(
                  /^The mail is sent from you to the recipients shown here/,
                ),
              },
            },
          ],
          details: [],
        },
      ],
    });
  });

  it("hides the lease page from anyone but the owner", async () => {
    const { body } = await requestLease(owner);
    mocks.actor = other;
    const response = await leaseRoute.GET(
      new Request(`${WELDALL_ISSUER}/api/connectors/leases/${body.id}`),
      context(body.id),
    );
    expect(response.status).toBe(404);
  });

  it("lets only the owner confirm: 403 for another person and for an admin", async () => {
    const { body } = await requestLease(owner);
    for (const as of [other, admin])
      expect(await decide(as, body.id, "confirm")).toMatchObject({ status: 403 });
    expect((await lease(body.id)).status).toBe("PENDING");
  });

  it("refuses to confirm after 15 minutes: 410", async () => {
    const { body } = await requestLease(owner);
    await db.connectionLease.update({
      where: { id: body.id },
      data: { confirmBy: new Date(Date.now() - 1) },
    });
    expect(await decide(owner, body.id, "confirm")).toMatchObject({ status: 410 });
    expect((await lease(body.id)).status).toBe("PENDING");
  });

  it("stores on confirm the expiry the page showed, at most 90 days, across midnight", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-12T23:52:00.000Z") });
    try {
      const { body } = await requestLease(owner, request({ days: 400 }));
      vi.setSystemTime(new Date("2026-12-12T23:58:00.000Z"));
      mocks.actor = owner;
      const page = await leaseRoute.GET(
        new Request(`${WELDALL_ISSUER}/api/connectors/leases/${body.id}`),
        context(body.id),
      );
      const shown = (await page.json()).expiresAt;
      vi.setSystemTime(new Date("2026-12-13T00:05:00.000Z"));
      expect(await decide(owner, body.id, "confirm")).toMatchObject({ status: 200 });
      expect((await lease(body.id)).expiresAt!.toISOString()).toBe(shown);
      expect(shown).toBe("2027-03-12T23:52:00.000Z");
      expect((await lease(body.id)).status).toBe("ACTIVE");
      expect(await decide(owner, body.id, "confirm")).toMatchObject({ status: 409 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the contract status and tells the page whether a revoked lease was confirmed", async () => {
    const page = async (id: string) => {
      mocks.actor = owner;
      const response = await leaseRoute.GET(
        new Request(`${WELDALL_ISSUER}/api/connectors/leases/${id}`),
        context(id),
      );
      const { status, confirmed } = await response.json();
      return { status, confirmed };
    };
    const declined = (await requestLease(owner)).body.id;
    await decide(owner, declined, "decline");
    expect(await page(declined)).toEqual({ status: "revoked", confirmed: false });
    const revokedByAdmin = (await requestLease(owner)).body.id;
    await adminCaller().admin.managed.revokeLease({ id: revokedByAdmin });
    expect(await page(revokedByAdmin)).toEqual({ status: "revoked", confirmed: false });
    const revoked = (await requestLease(owner)).body.id;
    await decide(owner, revoked, "confirm");
    await revoke(owner, revoked);
    expect(await page(revoked)).toEqual({ status: "revoked", confirmed: true });
  });
});

describe("listing and revoking connection leases", () => {
  it("lists the owner's leases", async () => {
    const { body } = await requestLease(owner);
    mocks.actor = owner;
    const response = await leasesRoute.GET(
      new Request(`${WELDALL_ISSUER}/api/me/connection-leases`),
    );
    expect(await response.json()).toEqual({
      leases: [
        {
          id: body.id,
          groupId: body.id,
          automationId: "finance/offene-rechnungen",
          title: "Offene Rechnungen täglich melden",
          connector: connectorKey,
          connection: "work",
          status: "pending",
          fileHash: "a".repeat(64),
          expiresAt: null,
          createdAt: expect.any(String),
        },
      ],
    });
    mocks.actor = other;
    const empty = await leasesRoute.GET(new Request(`${WELDALL_ISSUER}/api/me/connection-leases`));
    expect(await empty.json()).toEqual({ leases: [] });
  });

  it("lets the owner revoke, but not another person", async () => {
    const { body } = await requestLease(owner);
    await decide(owner, body.id, "confirm");
    expect(await revoke(other, body.id)).toMatchObject({ status: 404 });
    expect((await lease(body.id)).status).toBe("ACTIVE");
    expect(await revoke(owner, body.id)).toMatchObject({ status: 200 });
    expect(await lease(body.id)).toMatchObject({ status: "REVOKED", revokedById: owner.id });
  });

  it("lets the owner end an active lease in the browser, but not another person", async () => {
    const { body } = await requestLease(owner);
    await decide(owner, body.id, "confirm");
    expect(await decide(other, body.id, "revoke")).toMatchObject({
      status: 404,
      body: { error: "not_found" },
    });
    expect((await lease(body.id)).status).toBe("ACTIVE");
    expect(await decide(owner, body.id, "revoke")).toEqual({
      status: 200,
      body: { status: "revoked" },
    });
    expect(await lease(body.id)).toMatchObject({ status: "REVOKED", revokedById: owner.id });
  });

  it("lists every active lease of a person for the page, whatever ended after it", async () => {
    const { body } = await requestLease(owner);
    await decide(owner, body.id, "confirm");
    const row = await lease(body.id);
    const newer = Array.from({ length: 200 }, (_, index) => ({
      ...row,
      id: `${prefix}-newer-${index}`,
      groupId: `${prefix}-newer-${index}`,
      calls: [],
      status: index % 2 ? ("REVOKED" as const) : ("ACTIVE" as const),
      // The active ones among them are past their date.
      expiresAt: new Date(index % 2 ? row.expiresAt! : Date.now() - 1_000),
      createdAt: new Date(row.createdAt.getTime() + 1_000 + index),
    }));
    await db.connectionLease.createMany({ data: newer });
    try {
      await expect(listActiveLeasesForOwner(owner.id)).resolves.toMatchObject([
        { id: body.id, status: "active" },
      ]);
      await expect(listActiveLeasesForOwner(other.id)).resolves.toEqual([]);
    } finally {
      await db.connectionLease.deleteMany({ where: { id: { startsWith: `${prefix}-newer-` } } });
    }
  });

  it("lets an admin list all active leases and revoke one", async () => {
    const { body } = await requestLease(owner);
    await decide(owner, body.id, "confirm");
    await requestLease(owner);
    expect(await adminCaller().admin.managed.leases()).toEqual([
      expect.objectContaining({ id: body.id, owner: owner.email, status: "active" }),
    ]);
    await adminCaller().admin.managed.revokeLease({ id: body.id });
    expect(await lease(body.id)).toMatchObject({ status: "REVOKED", revokedById: admin.id });
    expect(await adminCaller().admin.managed.leases()).toEqual([]);
  });
});

describe("lease audit", () => {
  const events = (id: string) =>
    db.auditEvent.findMany({
      where: { eventType: "connector.lifecycle", subjectType: "connection_lease", subjectId: id },
      orderBy: { occurredAt: "asc" },
    });
  const fields = { ownerId: owner.id, automationId: "finance/offene-rechnungen" };

  it("writes lease.grant on confirm and lease.decline on decline", async () => {
    const confirmed = (await requestLease(owner)).body.id;
    await decide(owner, confirmed, "confirm");
    expect(await events(confirmed)).toEqual([
      expect.objectContaining({
        actorType: "user",
        actorId: owner.id,
        outcome: "success",
        metadata: expect.objectContaining({
          operation: "lease.grant",
          ...fields,
          fileHash: "a".repeat(64),
          machineClientId: (
            await db.machineClient.findUniqueOrThrow({
              where: { clientId: `${prefix}-automations` },
            })
          ).id,
          expiresAt: (await lease(confirmed)).expiresAt!.toISOString(),
        }),
      }),
    ]);
    const declined = (await requestLease(owner)).body.id;
    await decide(owner, declined, "decline");
    expect((await events(declined)).map(({ metadata }) => metadata)).toEqual([
      expect.objectContaining({ operation: "lease.decline", ...fields }),
    ]);
  });

  it("writes lease.revoke for a revoke and for the lease a confirm replaces, not before", async () => {
    const first = (await requestLease(owner)).body.id;
    await decide(owner, first, "confirm");
    const second = (await requestLease(owner)).body.id;
    expect((await lease(first)).status).toBe("ACTIVE");
    await decide(owner, second, "confirm");
    expect((await lease(first)).status).toBe("REVOKED");
    expect((await lease(second)).status).toBe("ACTIVE");
    expect((await events(first)).map(({ metadata }) => metadata)).toEqual([
      expect.objectContaining({ operation: "lease.grant" }),
      expect.objectContaining({ operation: "lease.revoke", ...fields, replacedBy: second }),
    ]);
    await revoke(owner, second);
    await revoke(owner, second);
    expect((await events(second)).map(({ metadata }) => metadata)).toEqual([
      expect.objectContaining({ operation: "lease.grant" }),
      expect.objectContaining({ operation: "lease.revoke", ...fields }),
    ]);
    const third = (await requestLease(owner)).body.id;
    await adminCaller().admin.managed.revokeLease({ id: third });
    expect(await events(third)).toEqual([
      expect.objectContaining({
        actorId: admin.id,
        metadata: expect.objectContaining({ operation: "lease.revoke", ...fields }),
      }),
    ]);
  });
});

describe("a lease over several connections", () => {
  const chatUrl = "https://chat.googleapis.com/v1/spaces/AAAAxyz/messages";
  const microsoft = { connector: connectorKey, calls: exampleCalls };
  const google = {
    connector: googleKey,
    calls: [{ method: "POST", url: chatUrl, dailyLimit: 100, bodies: [{ text: "${ .summary }" }] }],
  };
  const second = { connector: secondKey, calls: [exampleCalls[0]] };
  const group = (connections: object[], overrides: Record<string, unknown> = {}) => ({
    automationId: "finance/offene-rechnungen",
    title: "Offene Rechnungen täglich melden",
    fileHash: "a".repeat(64),
    days: 90,
    connections,
    ...overrides,
  });
  // In id order; the group's id is the id of its first row.
  const rows = (groupId: string) =>
    db.connectionLease.findMany({ where: { groupId }, orderBy: { id: "asc" } });
  const secondRow = async (groupId: string) =>
    (await rows(groupId)).find(({ id }) => id !== groupId)!;
  const events = (id: string) =>
    db.auditEvent.findMany({
      where: { eventType: "connector.lifecycle", subjectType: "connection_lease", subjectId: id },
      orderBy: { occurredAt: "asc" },
    });
  const operations = async (id: string) =>
    (await events(id)).map(({ metadata }) => (metadata as { operation: string }).operation);
  const page = async (id: string) => {
    mocks.actor = owner;
    const response = await leaseRoute.GET(
      new Request(`${WELDALL_ISSUER}/api/connectors/leases/${id}`),
      context(id),
    );
    return { status: response.status, body: await response.json() };
  };

  it("stores one pending row per connection under one group, cut to the shortest maximum", async () => {
    const { status, body } = await requestLease(owner, group([microsoft, google], { days: 400 }));
    expect(status).toBe(200);
    expect(body).toEqual({
      id: expect.any(String),
      confirmUrl: `${WELDALL_ISSUER}/connections/leases/${body.id}`,
    });
    const stored = await rows(body.id);
    expect(stored).toHaveLength(2);
    const [a, b] = [
      stored.find(({ id }) => id === body.id)!,
      stored.find(({ id }) => id !== body.id)!,
    ];
    expect(a).toMatchObject({ status: "PENDING", groupId: body.id, days: 30 });
    expect(b).toMatchObject({ status: "PENDING", groupId: body.id, days: 30 });
    expect(b.confirmBy).toEqual(a.confirmBy);
    expect(b.createdAt).toEqual(a.createdAt);
    const connections = await db.connection.findMany({
      where: { id: { in: [a.connectionId, b.connectionId] } },
    });
    expect(connections.find(({ id }) => id === a.connectionId)!.name).toBe("work");
    expect(connections.find(({ id }) => id === b.connectionId)!.name).toBe("google");
  });

  it("refuses a connector named twice, 11 connections and a connection the person lacks", async () => {
    expect(await requestLease(owner, group([microsoft, microsoft]))).toMatchObject({
      status: 400,
      body: { error: "invalid_request", error_description: "A request names each connector once." },
    });
    const eleven = Array.from({ length: 11 }, (_, n) => ({ ...microsoft, connector: `c${n}` }));
    expect(await requestLease(owner, group(eleven))).toMatchObject({
      status: 400,
      body: { error: "invalid_request" },
    });
    expect(
      await requestLease(owner, group([microsoft, { ...google, connection: "missing" }])),
    ).toMatchObject({ status: 409, body: { error: "no_connection" } });
    expect(await db.connectionLease.count({ where: { ownerId: owner.id } })).toBe(0);
  });

  it("names the connector of the entry a refusal comes from, only when there are several", async () => {
    const missing = { ...google, connection: "missing" };
    expect(await requestLease(owner, group([microsoft, missing]))).toMatchObject({
      status: 409,
      body: {
        error: "no_connection",
        error_description: `Connection ${googleKey}: You have no connection at this connector.`,
      },
    });
    const elsewhere = { ...google, calls: [{ ...google.calls[0]!, url: "https://example.com/x" }] };
    const { status, body } = await requestLease(owner, group([microsoft, elsewhere]));
    expect({ status, error: body.error }).toEqual({ status: 400, error: "invalid_target" });
    expect(body.error_description).toMatch(
      new RegExp(`^Connection ${googleKey}: Call 1 \\(POST https://example\\.com/x\\): `),
    );
    expect(await requestLease(owner, group([missing]))).toMatchObject({
      body: { error_description: "You have no connection at this connector." },
    });
  });

  it("shows every connection of the group with its account and calls", async () => {
    const { body } = await requestLease(owner, group([microsoft, google]));
    const { status, body: lease } = await page((await secondRow(body.id)).id);
    expect(status).toBe(200);
    expect(lease).toMatchObject({
      id: body.id,
      title: "Offene Rechnungen täglich melden",
      automationId: "finance/offene-rechnungen",
      status: "pending",
      confirmed: false,
      parts: [
        {
          connector: "Google Automation",
          account: "google@example.com",
          details: [],
          calls: [{ url: chatUrl, description: { link: "https://chat.google.com/room/AAAAxyz" } }],
        },
        {
          connector: "Microsoft 365 Automation",
          account: "work@example.com",
          details: [],
          calls: [{ url: exampleCalls[0]!.url }, { url: sendMail }],
        },
      ],
    });
  });

  it("orders connections with the same connector name by connector key", async () => {
    await db.connector.update({
      where: { id: secondConnectorId },
      data: { name: "Microsoft 365 Automation" },
    });
    try {
      const { body } = await requestLease(owner, group([second, microsoft, google]));
      const parts = (await page(body.id)).body.parts.map(
        ({ connector, account }: { connector: string; account: string }) =>
          `${connector} ${account}`,
      );
      // connectorKey sorts before secondKey, which only appends to it.
      expect(parts).toEqual([
        "Google Automation google@example.com",
        "Microsoft 365 Automation work@example.com",
        "Microsoft 365 Automation second-tenant@example.com",
      ]);
    } finally {
      await db.connector.update({
        where: { id: secondConnectorId },
        data: { name: "Microsoft 365 Second Tenant" },
      });
    }
  });

  it("refuses another person the page, the confirmation and the revoke of a group through its second row", async () => {
    const { body } = await requestLease(owner, group([microsoft, google]));
    const id = (await secondRow(body.id)).id;
    mocks.actor = other;
    const response = await leaseRoute.GET(
      new Request(`${WELDALL_ISSUER}/api/connectors/leases/${id}`),
      context(id),
    );
    expect(response.status).toBe(404);
    expect(await decide(other, id, "confirm")).toMatchObject({
      status: 403,
      body: { error: "forbidden" },
    });
    expect(await revoke(other, id)).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect((await rows(body.id)).map(({ status }) => status)).toEqual(["PENDING", "PENDING"]);
  });

  it("confirms the group from any row's id and replaces older leases at every connector", async () => {
    const older = (await requestLease(owner, group([second, microsoft]))).body.id;
    expect(await decide(owner, older, "confirm")).toMatchObject({ status: 200 });
    const newer = (await requestLease(owner, group([microsoft, google]))).body.id;
    expect(await decide(owner, (await secondRow(newer)).id, "confirm")).toEqual({
      status: 200,
      body: { status: "active" },
    });
    for (const row of await rows(newer)) {
      expect(row).toMatchObject({ status: "ACTIVE", expiresAt: expect.any(Date) });
      expect(await operations(row.id)).toEqual(["lease.grant"]);
    }
    const replaced = await rows(older);
    expect(replaced.map(({ status }) => status)).toEqual(["REVOKED", "REVOKED"]);
    for (const row of replaced)
      expect((await events(row.id)).map(({ metadata }) => metadata)).toEqual([
        expect.objectContaining({ operation: "lease.grant" }),
        expect.objectContaining({ operation: "lease.revoke", replacedBy: newer }),
      ]);
  });

  it("declines the whole group", async () => {
    const { body } = await requestLease(owner, group([microsoft, google]));
    expect(await decide(owner, body.id, "decline")).toMatchObject({ status: 200 });
    for (const row of await rows(body.id)) {
      expect(row.status).toBe("REVOKED");
      expect(await operations(row.id)).toEqual(["lease.decline"]);
    }
  });

  it("revokes the whole group when the person revokes one row, and when an admin does", async () => {
    const mine = (await requestLease(owner, group([microsoft, google]))).body.id;
    await decide(owner, mine, "confirm");
    expect(await revoke(owner, mine)).toMatchObject({ status: 200 });
    for (const row of await rows(mine)) {
      expect(row).toMatchObject({ status: "REVOKED", revokedById: owner.id });
      expect(await operations(row.id)).toEqual(["lease.grant", "lease.revoke"]);
    }
    const theirs = (await requestLease(owner, group([microsoft, google]))).body.id;
    await decide(owner, theirs, "confirm");
    await adminCaller().admin.managed.revokeLease({ id: (await secondRow(theirs)).id });
    for (const row of await rows(theirs))
      expect(row).toMatchObject({ status: "REVOKED", revokedById: admin.id });
  });

  it("keeps the group findable by its id after the first row's connection is deleted", async () => {
    const { body } = await requestLease(owner, group([second, google]));
    await decide(owner, body.id, "confirm");
    const remaining = await secondRow(body.id);
    await db.connection.deleteMany({ where: { connectorId: secondConnectorId } });
    try {
      expect(await rows(body.id)).toEqual([expect.objectContaining({ id: remaining.id })]);
      expect(remaining.status).toBe("ACTIVE");
      const { body: grouped } = await page(body.id);
      expect(grouped).toMatchObject({
        id: body.id,
        status: "active",
        parts: [{ account: "google@example.com" }],
      });
      const machine = await db.machineClient.findUniqueOrThrow({
        where: { clientId: `${prefix}-automations` },
      });
      const listed = await listLeasesForMachine({
        actor: { id: machine.id, requestId: prefix, type: "machine" },
        automationId: "finance/offene-rechnungen",
      });
      expect(listed.leases.map(({ id }) => id)).toEqual([remaining.id]);
      expect(await revoke(owner, body.id)).toMatchObject({ status: 200 });
      expect((await lease(remaining.id)).status).toBe("REVOKED");
    } finally {
      await addConnection("second-tenant", owner, secondConnectorId);
    }
  });

  it("lists rows of the same moment by id, whatever order they were stored in", async () => {
    const createdAt = new Date();
    const machine = await db.machineClient.findUniqueOrThrow({
      where: { clientId: `${prefix}-automations` },
    });
    const connections = await db.connection.findMany({
      where: { ownerId: owner.id, name: { in: ["work", "google"] } },
      orderBy: { name: "asc" },
    });
    // Stored in reverse id order: only the id tiebreaker puts them in id order.
    const ids = [`${prefix}-group-b`, `${prefix}-group-a`];
    for (const [index, id] of ids.entries())
      await db.connectionLease.create({
        data: {
          id,
          groupId: ids[0]!,
          connectionId: connections[index]!.id,
          ownerId: owner.id,
          machineClientId: machine.id,
          automationId: "finance/offene-rechnungen",
          title: "Offene Rechnungen täglich melden",
          fileHash: "a".repeat(64),
          calls: [],
          status: "PENDING",
          createdAt,
          confirmBy: new Date(createdAt.getTime() + 60_000),
          days: 30,
        },
      });
    mocks.actor = owner;
    const response = await leasesRoute.GET(
      new Request(`${WELDALL_ISSUER}/api/me/connection-leases`),
    );
    const { leases } = await response.json();
    expect(leases.map(({ id, groupId }: { id: string; groupId: string }) => [id, groupId])).toEqual(
      [...ids].reverse().map((id) => [id, ids[0]]),
    );
  });
});
