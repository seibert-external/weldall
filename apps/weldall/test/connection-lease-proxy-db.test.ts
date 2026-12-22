import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, ensureSystemScopes, AUTOMATIONS_SCOPE_KEY, type Prisma } from "@weldall/db";
import {
  createDpopProof,
  generateEs256KeyPair,
  requestMachineToken,
  type DpopKeyPair,
} from "@weldall/sdk";
import { WELDALL_ISSUER, WELDALL_RESOURCE } from "../src/server/oauth/constants";
import { signWeldallJwt } from "../src/server/oauth/jwt";
import { tokenFacade } from "../src/server/oauth/facade";
import { saveConnectorSecrets } from "../src/server/connectors/configuration";
import {
  decryptSecretEnvelope,
  loadSecretEnvelope,
  persistSecretEnvelope,
  prepareSecretEnvelope,
} from "../src/server/connectors/encryption";
import { refreshMicrosoftCredentials } from "../src/server/connectors/providers/microsoft/oauth";
import {
  canonicalizeScopes,
  requiredScopes,
} from "../src/server/connectors/providers/microsoft/setup";
import { microsoftProvider } from "../src/server/connectors/providers/microsoft";
import { googleProvider } from "../src/server/connectors/providers/google";
import { getLease, requestLease } from "../src/server/connectors/core/leases";
import type { AuthorizedConnectorActor } from "../src/server/connectors/contracts";
import * as route from "../src/app/connectors/[key]/route";
import * as namesRoute from "../src/app/api/connectors/leases/[id]/names/route";

const mocks = vi.hoisted(() => ({
  browserActor: undefined as AuthorizedConnectorActor | undefined,
}));
vi.mock("../src/server/connectors/http", async (original) => ({
  ...(await original<typeof import("../src/server/connectors/http")>()),
  authenticateConnectorBrowserActor: async () => mocks.browserActor,
}));

vi.mock("../src/server/connectors/providers/microsoft/oauth", async (original) => ({
  ...(await original<typeof import("../src/server/connectors/providers/microsoft/oauth")>()),
  refreshMicrosoftCredentials: vi.fn(),
}));
const fetcher = vi.fn<typeof fetch>();
vi.stubGlobal("fetch", fetcher);

const prefix = `lease-proxy-${randomUUID()}`;
const graph = "https://graph.microsoft.com/v1.0";
const items = `${graph}/sites/root/lists/Rechnungen/items`;
const sendMail = `${graph}/me/sendMail`;
const connectorKey = `${prefix}-microsoft`;
const otherConnectorKey = `${prefix}-other`;
const googleConnectorKey = `${prefix}-google`;
const atlassianConnectorKey = `${prefix}-atlassian`;
const owner = { id: `${prefix}-owner`, email: `${prefix}-owner@example.com` };
const hash = "a".repeat(64);
const allowedScopes = ["Mail.Send", "Sites.Read.All"];
const scopes = canonicalizeScopes([...requiredScopes, ...allowedScopes]);
const credentials = (accessToken: string, expiresAt = Date.now() + 3_600_000) => ({
  accessToken,
  refreshToken: `${accessToken}-refresh`,
  expiresAt,
  grantedScopes: scopes,
});
const mail = (address: string) => ({
  message: {
    subject: "Offene Rechnungen",
    toRecipients: [{ emailAddress: { address } }],
  },
});

let connectorId: string;
let connectionId: string;
let sharedConnectionId: string;
let loginGrantId: string;
const machines: Record<
  "automations" | "mcp",
  { id: string; keys: DpopKeyPair; clientId: string; token: string }
> = {} as never;

async function addMachine(name: keyof typeof machines, scope: string) {
  const keys = await generateEs256KeyPair();
  const clientId = `${prefix}-${name}`;
  const { id } = await db.machineClient.create({
    data: {
      clientId,
      name,
      createdBy: prefix,
      updatedBy: prefix,
      keys: {
        create: {
          kid: "current",
          publicJwk: keys.publicJwk,
          thumbprint: keys.jkt,
          createdBy: prefix,
        },
      },
      allowedScopes: {
        create: { scopeId: (await db.scope.findUniqueOrThrow({ where: { key: scope } })).id },
      },
    },
  });
  const { accessToken } = await requestMachineToken({
    issuer: WELDALL_ISSUER,
    resource: WELDALL_RESOURCE,
    clientId,
    kid: "current",
    key: keys,
    scopes: [scope],
    fetch: async (url, init) => tokenFacade(new Request(url, init)),
  });
  machines[name] = { id, keys, clientId, token: accessToken };
}

async function storeCredentials(value: object) {
  const credential = await persistSecretEnvelope({
    tx: db,
    envelope: await prepareSecretEnvelope({
      provider: "LOCAL_ENV",
      context: `connection:${connectionId}:credentials`,
      plaintext: JSON.stringify(value),
    }),
  });
  const { credentialId } = await db.connection.findUniqueOrThrow({ where: { id: connectionId } });
  await db.connection.update({
    where: { id: connectionId },
    data: {
      credentialId: credential.id,
      status: "READY",
      enabled: true,
      refreshStartedAt: null,
      rateCount: 0,
      rateWindow: new Date(),
    },
  });
  if (credentialId) await db.encryptedValue.delete({ where: { id: credentialId } });
}

async function readCredentials() {
  const { credentialId } = await db.connection.findUniqueOrThrow({ where: { id: connectionId } });
  return JSON.parse(
    await decryptSecretEnvelope({
      ...(await loadSecretEnvelope({ tx: db, id: credentialId!, connectorId })),
      context: `connection:${connectionId}:credentials`,
    }),
  ) as { accessToken: string };
}

async function grant(overrides: Partial<Prisma.ConnectionLeaseUncheckedCreateInput> = {}) {
  const id = randomUUID();
  return db.connectionLease.create({
    data: {
      id,
      groupId: id,
      connectionId,
      ownerId: owner.id,
      machineClientId: machines.automations.id,
      automationId: "finance/offene-rechnungen",
      title: "Offene Rechnungen",
      fileHash: hash,
      calls: [
        { method: "GET", url: items, dailyLimit: 100, queries: [{}] },
        microsoftProvider.leases!.prepareCall({
          method: "POST",
          url: sendMail,
          dailyLimit: 100,
          bodies: [mail("team@example.com")],
        }),
      ],
      status: "ACTIVE",
      confirmBy: new Date(),
      days: 90,
      expiresAt: new Date(Date.now() + 86_400_000),
      ...overrides,
    },
  });
}

async function call({
  lease,
  method = "GET",
  url = items,
  fileHash = hash,
  machine = machines.automations,
  connector = connectorKey,
  headers = {},
  body,
}: {
  lease?: string;
  method?: string;
  url?: string;
  fileHash?: string;
  machine?: { keys: DpopKeyPair; token: string };
  connector?: string;
  headers?: Record<string, string>;
  body?: string | ReadableStream<Uint8Array>;
}) {
  const target = `${WELDALL_ISSUER}/connectors/${connector}`;
  const response = await route.POST(
    new Request(target, {
      method,
      headers: {
        authorization: `DPoP ${machine.token}`,
        dpop: await createDpopProof({
          ...machine.keys,
          method,
          url: target,
          accessToken: machine.token,
        }),
        "x-weldall-upstream-url": url,
        "x-weldall-file-hash": fileHash,
        ...(lease ? { "x-weldall-lease": lease } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body, duplex: "half" }),
    } as RequestInit),
    { params: Promise.resolve({ key: connector }) },
  );
  const text = await response.text();
  const json =
    text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  return {
    status: response.status,
    error: response.headers.get("x-weldall-error"),
    json,
    response,
  };
}

const requestEvents = (leaseId: string) =>
  db.auditEvent.findMany({
    where: { eventType: "connector.request", metadata: { path: ["leaseId"], equals: leaseId } },
    orderBy: { occurredAt: "asc" },
  });

/**
 * Every rejection by the proxy names its code in x-weldall-error, nothing reached Microsoft, and
 * a refusal of an authenticated leased call leaves exactly one request event with its code.
 */
async function expectDenied(input: Parameters<typeof call>[0], status: number, code: string) {
  const before = input.lease ? (await requestEvents(input.lease)).length : 0;
  const result = await call(input);
  expect({ status: result.status, error: result.error, body: result.json.error }).toEqual({
    status,
    error: code,
    body: code,
  });
  expect(fetcher).not.toHaveBeenCalled();
  if (!input.lease) return;
  const added = (await requestEvents(input.lease)).slice(before);
  expect(
    added.map(({ actorType, outcome, metadata }) => ({
      actorType,
      outcome,
      leaseError: (metadata as { leaseError?: string }).leaseError,
    })),
  ).toEqual(
    // A failed authentication leaves no machine to attribute the call to.
    ["invalid_token", "insufficient_scope"].includes(code)
      ? []
      : [
          {
            actorType: "machine",
            // A lease refusal is denied also at 409 and 429; other codes only at 403 and 404.
            outcome: code.startsWith("lease_") || [403, 404].includes(status) ? "denied" : "failed",
            leaseError: code,
          },
        ],
  );
}

/** The owner's own DPoP-bound token. */
async function personToken() {
  const keys = await generateEs256KeyPair();
  const now = Math.floor(Date.now() / 1000);
  const token = await signWeldallJwt({
    iss: WELDALL_ISSUER,
    aud: WELDALL_RESOURCE,
    sub: owner.id,
    scope: "weldall:scopes",
    cnf: { jkt: keys.jkt },
    iat: now,
    exp: now + 300,
  });
  return { keys, token };
}

const usages = (leaseId: string) =>
  db.connectionLeaseUsage.findMany({ where: { leaseId }, orderBy: { callIndex: "asc" } });

beforeAll(async () => {
  await ensureSystemScopes(db, prefix);
  await db.user.create({
    data: { id: owner.id, name: owner.id, email: owner.email, emailVerified: true },
  });
  const login = await db.scope.findUniqueOrThrow({ where: { key: "weldall:login" } });
  loginGrantId = randomUUID();
  await db.emailScopeAssignment.create({
    data: {
      normalizedEmail: owner.email,
      createdBy: prefix,
      updatedBy: prefix,
      grants: { create: { id: loginGrantId, scopeId: login.id, createdBy: prefix } },
    },
  });
  const connector = await db.connector.create({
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
      enabled: true,
      leaseMaxDays: 90,
      createdBy: prefix,
      updatedBy: prefix,
    },
  });
  connectorId = connector.id;
  await db.connector.create({
    data: {
      key: otherConnectorKey,
      name: "Other Microsoft 365",
      providerType: "microsoft",
      providerConfig: connector.providerConfig as Prisma.InputJsonObject,
      envelopeProvider: "LOCAL_ENV",
      enabled: true,
      createdBy: prefix,
      updatedBy: prefix,
    },
  });
  await saveConnectorSecrets({
    id: connectorId,
    secrets: { clientSecret: "test-client-secret" },
    expectedVersion: connector.version,
    actor: { id: prefix, requestId: prefix },
  });
  const connection = (name: string, extra: Partial<Prisma.ConnectionUncheckedCreateInput> = {}) =>
    db.connection.create({
      data: {
        ownerId: owner.id,
        connectorId,
        name,
        accountId: `${name}-account`,
        accountName: `${name}@example.com`,
        providerSelection: { scopes },
        providerGrant: { scopes },
        ...extra,
      },
    });
  connectionId = (await connection("work")).id;
  sharedConnectionId = (
    await connection("shared", { accessMode: "SCOPED", key: `${prefix}-shared` })
  ).id;
  await addMachine("automations", AUTOMATIONS_SCOPE_KEY);
  await addMachine("mcp", "weldall:mcp");
});

beforeEach(async () => {
  fetcher.mockReset();
  fetcher.mockImplementation(async () => Response.json({ value: [] }));
  vi.mocked(refreshMicrosoftCredentials).mockReset();
  await storeCredentials(credentials("owner-access-token"));
  await db.connector.update({
    where: { id: connectorId },
    data: { enabled: true, leaseMaxDays: 90 },
  });
});

afterAll(async () => {
  await db.connectionLease.deleteMany({ where: { ownerId: owner.id } });
  const rows = await db.connection.findMany({ where: { ownerId: owner.id } });
  await db.connection.deleteMany({ where: { ownerId: owner.id } });
  await db.encryptedValue.deleteMany({
    where: { id: { in: rows.flatMap(({ credentialId }) => credentialId ?? []) } },
  });
  await db.connector.deleteMany({
    where: {
      key: { in: [connectorKey, otherConnectorKey, googleConnectorKey, atlassianConnectorKey] },
    },
  });
  await db.machineClient.deleteMany({ where: { clientId: { startsWith: prefix } } });
  await db.emailScopeAssignment.deleteMany({ where: { normalizedEmail: owner.email } });
  await db.auditEvent.deleteMany({
    where: {
      OR: [
        { actorId: { startsWith: prefix } },
        { actorId: { in: Object.values(machines).map(({ id }) => id) } },
      ],
    },
  });
  await db.user.deleteMany({ where: { id: owner.id } });
});

describe("machine authentication for leased calls", () => {
  it("rejects a machine without x-weldall-lease on a connector route", async () => {
    await expectDenied({}, 401, "invalid_token");
  });
  it("requires weldall:automations for a leased call", async () => {
    const { id } = await grant();
    await expectDenied({ lease: id, machine: machines.mcp }, 403, "insufficient_scope");
  });
  it("gives a person's token with lease headers no lease treatment", async () => {
    const { id } = await grant();
    const person = await personToken();
    await expectDenied({ lease: id, machine: person }, 401, "invalid_token");
    // Without the lease header the same person keeps their own connection.
    const own = await call({ machine: person, headers: { "x-weldall-connection": connectionId } });
    expect(own.status).toBe(200);
    expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get("authorization")).toBe(
      "Bearer owner-access-token",
    );
  });
});

describe("lease state", () => {
  it("rereads the machine on every resolution, not only at authentication", async () => {
    const { id } = await grant();
    const machine = await db.machineClient.findUniqueOrThrow({
      where: { clientId: machines.automations.clientId },
    });
    const scope = await db.machineAllowedScope.findFirstOrThrow({
      where: { machineClientId: machine.id },
    });
    // Token verification already rereads the machine, so the change lands during the refresh.
    await storeCredentials(credentials("owner-access-token", Date.now() - 1000));
    vi.mocked(refreshMicrosoftCredentials).mockImplementationOnce(async () => {
      await db.machineAllowedScope.delete({ where: { machineClientId_scopeId: scope } });
      return credentials("owner-fresh-token");
    });
    try {
      await expectDenied({ lease: id }, 403, "connection_denied");
    } finally {
      await db.machineAllowedScope.create({ data: scope });
    }
  });
  it("refuses an active lease once its machine is disabled", async () => {
    const { id } = await grant();
    const where = { clientId: machines.automations.clientId };
    await db.machineClient.update({ where, data: { enabled: false } });
    try {
      // Token verification already rereads the machine.
      await expectDenied({ lease: id }, 401, "invalid_token");
    } finally {
      await db.machineClient.update({ where, data: { enabled: true } });
    }
  });
  it("denies a lease of another machine or an unknown lease", async () => {
    const { id } = await grant({ machineClientId: machines.mcp.id });
    await expectDenied({ lease: id }, 403, "connection_denied");
    await expectDenied({ lease: randomUUID() }, 403, "connection_denied");
  });
  it("never uses a pending or revoked lease", async () => {
    const pending = await grant({
      status: "PENDING",
      expiresAt: null,
      confirmBy: new Date(Date.now() + 60_000),
    });
    await expectDenied({ lease: pending.id }, 403, "lease_revoked");
    const revoked = await grant({ status: "REVOKED", revokedAt: new Date() });
    await expectDenied({ lease: revoked.id }, 403, "lease_revoked");
  });
  it("denies an expired lease", async () => {
    const { id } = await grant({ expiresAt: new Date(Date.now() - 1000) });
    await expectDenied({ lease: id }, 403, "lease_expired");
  });
  it("denies a file whose hash differs from the confirmed one", async () => {
    const { id } = await grant();
    await expectDenied({ lease: id, fileHash: "b".repeat(64) }, 409, "lease_hash_mismatch");
  });
  it("denies when the connector turned leases off after the grant", async () => {
    const { id } = await grant();
    await db.connector.update({ where: { id: connectorId }, data: { leaseMaxDays: null } });
    await expectDenied({ lease: id }, 403, "leases_disabled");
  });
  it("denies when the owner lost weldall:login", async () => {
    const { id } = await grant();
    await db.emailScopeGrant.delete({ where: { id: loginGrantId } });
    try {
      await expectDenied({ lease: id }, 403, "connection_denied");
    } finally {
      const login = await db.scope.findUniqueOrThrow({ where: { key: "weldall:login" } });
      const assignment = await db.emailScopeAssignment.findFirstOrThrow({
        where: { normalizedEmail: owner.email },
      });
      await db.emailScopeGrant.create({
        data: {
          id: loginGrantId,
          assignmentId: assignment.id,
          scopeId: login.id,
          createdBy: prefix,
        },
      });
    }
  });
  it("denies a lease presented on another connector's route", async () => {
    const { id } = await grant();
    await expectDenied({ lease: id, connector: otherConnectorKey }, 403, "connection_denied");
  });
  it("denies when the owner lacks the connector's scope", async () => {
    const { id } = await grant();
    const scope = await db.scope.findUniqueOrThrow({ where: { key: "weldall:administer" } });
    await db.connectorRequiredScope.create({ data: { connectorId, scopeId: scope.id } });
    try {
      await expectDenied({ lease: id }, 403, "connection_denied");
    } finally {
      await db.connectorRequiredScope.deleteMany({ where: { connectorId } });
    }
  });
  it("answers its own code before reconnect_required", async () => {
    const { id } = await grant();
    await db.connection.update({
      where: { id: connectionId },
      data: { status: "RECONNECT_REQUIRED", enabled: false },
    });
    await expectDenied({ lease: id }, 403, "connection_denied");
    await db.connection.update({ where: { id: connectionId }, data: { enabled: true } });
    await db.connector.update({ where: { id: connectorId }, data: { enabled: false } });
    try {
      await expectDenied({ lease: id }, 403, "connection_denied");
    } finally {
      await db.connector.update({ where: { id: connectorId }, data: { enabled: true } });
    }
  });
  it("does not send a write when the connection changes during the call", async () => {
    const { id } = await grant();
    const bytes = new TextEncoder().encode(JSON.stringify(mail("team@example.com")));
    // The body is read after the credentials and before the last check before dispatch.
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await db.connection.update({
            where: { id: connectionId },
            data: { version: { increment: 1 } },
          });
          controller.enqueue(bytes);
          controller.close();
        },
      },
      // Without it the stream pulls at once, before the proxy reads it.
      { highWaterMark: 0 },
    );
    // expectDenied also checks that no request reached Microsoft.
    await expectDenied({ lease: id, method: "POST", url: sendMail, body }, 409, "conflict");
  });

  it("answers reconnect_required for a connection that needs reconnecting", async () => {
    const { id } = await grant();
    await db.connection.update({
      where: { id: connectionId },
      data: { status: "RECONNECT_REQUIRED" },
    });
    await expectDenied({ lease: id }, 409, "reconnect_required");
  });
});

describe("leased connection", () => {
  it("uses the lease's connection and never resolves x-weldall-connection", async () => {
    const { id } = await grant();
    for (const selector of [`${prefix}-shared`, sharedConnectionId, connectionId, undefined])
      expect(
        (
          await call({
            lease: id,
            headers: selector ? { "x-weldall-connection": selector } : {},
          })
        ).status,
      ).toBe(200);
    expect(
      fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")),
    ).toEqual(Array(4).fill("Bearer owner-access-token"));
  });
});

describe("call list", () => {
  it("denies a call outside the list before Microsoft sees it", async () => {
    const { id } = await grant();
    await expectDenied({ lease: id, url: `${graph}/me/messages` }, 403, "lease_call_denied");
    await expectDenied(
      { lease: id, url: `${graph}/sites/root/lists/rechnungen/items` },
      403,
      "lease_call_denied",
    );
    await expectDenied(
      { lease: id, method: "POST", url: items, body: "{}" },
      403,
      "lease_call_denied",
    );
  });
  it("applies the provider's rules to an address a wildcard reaches", async () => {
    const { id } = await grant({
      calls: [{ method: "GET", url: `${graph}/*`, dailyLimit: 100, queries: [{}] }],
    });
    for (const url of [`${graph}/subscriptions`, `${graph}/$batch`])
      await expectDenied({ lease: id, url }, 400, "invalid_target");
  });

  it("forwards an allowed GET with the owner's token", async () => {
    const { id } = await grant();
    fetcher.mockResolvedValueOnce(Response.json({ value: [{ id: "1" }] }));
    const { status, json } = await call({ lease: id });
    expect({ status, json }).toEqual({ status: 200, json: { value: [{ id: "1" }] } });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe(items);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer owner-access-token");
  });
  it("removes a file's download address from the answer", async () => {
    fetcher.mockResolvedValueOnce(
      Response.json({ value: [{ id: "1", "@microsoft.graph.downloadUrl": "https://x.example" }] }),
    );
    const { json } = await call({ lease: (await grant()).id });
    expect(json).toEqual({ value: [{ id: "1" }] });
  });
  it("strips x-weldall-error from a Microsoft response", async () => {
    const { id } = await grant();
    fetcher.mockResolvedValueOnce(
      Response.json(
        { error: { code: "Forbidden" } },
        {
          status: 403,
          headers: { "x-weldall-error": "lease_revoked" },
        },
      ),
    );
    const { status, error, json } = await call({ lease: id });
    expect({ status, error, json }).toEqual({
      status: 403,
      error: null,
      json: { error: { code: "Forbidden" } },
    });
  });
});

describe("token refresh", () => {
  it("refreshes an expired access token and forwards the call", async () => {
    const { id } = await grant();
    await storeCredentials(credentials("owner-access-token", Date.now() - 1000));
    vi.mocked(refreshMicrosoftCredentials).mockResolvedValueOnce(credentials("owner-fresh-token"));
    expect((await call({ lease: id })).status).toBe(200);
    expect(refreshMicrosoftCredentials).toHaveBeenCalledTimes(1);
    expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get("authorization")).toBe(
      "Bearer owner-fresh-token",
    );
  });
  it("never refreshes for a revoked lease", async () => {
    const { id } = await grant({ status: "REVOKED", revokedAt: new Date() });
    await storeCredentials(credentials("owner-access-token", Date.now() - 1000));
    await expectDenied({ lease: id }, 403, "lease_revoked");
    expect(refreshMicrosoftCredentials).not.toHaveBeenCalled();
  });
  it("keeps the refreshed token but denies the call when the lease is revoked during refresh", async () => {
    const { id } = await grant();
    await storeCredentials(credentials("owner-access-token", Date.now() - 1000));
    vi.mocked(refreshMicrosoftCredentials).mockImplementationOnce(async () => {
      await db.connectionLease.update({
        where: { id },
        data: { status: "REVOKED", revokedAt: new Date() },
      });
      return credentials("owner-fresh-token");
    });
    await expectDenied({ lease: id }, 403, "lease_revoked");
    expect((await readCredentials()).accessToken).toBe("owner-fresh-token");
    expect((await db.connection.findUniqueOrThrow({ where: { id: connectionId } })).status).toBe(
      "READY",
    );
  });
});

describe("query of a read call", () => {
  // The query of the example automation file's read.
  const fileQuery = { $expand: "fields", $filter: "fields/Status eq 'offen'", $top: "50" };
  const sent = "$expand=fields&$filter=fields/Status%20eq%20%27offen%27&$top=50";
  const leased = (queries: Record<string, string | null>[]) =>
    grant({ calls: [{ method: "GET", url: items, dailyLimit: 100, queries }] });

  it("passes the file's query and forwards it rebuilt from the checked pairs", async () => {
    const { id } = await leased([{}, fileQuery]);
    const url = `${items}?$top=50&%24filter=fields%2FStatus+eq%20'offen'&$expand=fields`;
    expect((await call({ lease: id, url: `${items}?${sent}` })).status).toBe(200);
    expect(
      (
        await call({
          lease: id,
          url: `${items}?$top=50&$filter=fields/Status%20eq%20'offen'&$expand=fields`,
        })
      ).status,
    ).toBe(200);
    expect((await call({ lease: id })).status).toBe(200);
    expect(fetcher.mock.calls.map(([upstream]) => String(upstream))).toEqual([
      `${items}?%24expand=fields&%24filter=fields%2FStatus%20eq%20%27offen%27&%24top=50`,
      `${items}?%24top=50&%24filter=fields%2FStatus%20eq%20%27offen%27&%24expand=fields`,
      items,
    ]);
    fetcher.mockClear();
    // A + is a plus here, not a space: the value differs from the file's, so it does not fit.
    await expectDenied({ lease: id, url }, 403, "lease_call_denied");
  });

  it.each([
    ["an added $expand", [{ $top: "50" }], "$top=50&$expand=fields"],
    ["a changed fixed value", [fileQuery], sent.replace("$top=50", "$top=51")],
    ["a dropped fixed option", [fileQuery], "$expand=fields&$top=50"],
    ["a doubled name", [fileQuery], `${sent}&$top=50`],
    ["expand without $", [fileQuery], sent.replace("$expand", "expand")],
    ["a differently cased name", [fileQuery], sent.replace("$expand", "$Expand")],
    ["%24expand next to $expand", [fileQuery], `%24expand=fields&${sent}`],
    ["a query on a call without options", [{}], "$top=50"],
  ])("refuses %s", async (_label, queries, query) => {
    const { id } = await leased(queries);
    await expectDenied({ lease: id, url: `${items}?${query}` }, 403, "lease_call_denied");
  });

  it("lets a computed option be missing or carry any value", async () => {
    const { id } = await leased([{ $filter: "fields/Status eq 'offen'", $skiptoken: null }]);
    const filter = "$filter=fields/Status%20eq%20%27offen%27";
    for (const query of [filter, `${filter}&$skiptoken=X%26$top=1`, `$skiptoken=&${filter}`])
      expect((await call({ lease: id, url: `${items}?${query}` })).status).toBe(200);
    expect(String(fetcher.mock.calls[1]![0])).toBe(
      `${items}?%24filter=fields%2FStatus%20eq%20%27offen%27&%24skiptoken=X%26%24top%3D1`,
    );
  });
});

describe("limits", () => {
  it("allows dailyLimit calls per UTC day", async () => {
    const { id } = await grant({
      calls: [{ method: "GET", url: items, dailyLimit: 2, queries: [{}] }],
    });
    expect((await call({ lease: id })).status).toBe(200);
    expect((await call({ lease: id })).status).toBe(200);
    fetcher.mockClear();
    await expectDenied({ lease: id }, 429, "lease_limit_reached");
    const today = new Date().toISOString().slice(0, 10);
    expect(
      (await usages(id)).map(({ day, count }) => [day.toISOString().slice(0, 10), count]),
    ).toEqual([[today, 2]]);
    await db.connectionLeaseUsage.updateMany({
      where: { leaseId: id },
      data: { day: new Date(Date.now() - 86_400_000) },
    });
    expect((await call({ lease: id })).status).toBe(200);
  });
  it("keeps the per-minute limit of the connection", async () => {
    const { id } = await grant();
    await db.connection.update({
      where: { id: connectionId },
      data: { rateCount: 60, rateWindow: new Date() },
    });
    const limited = await call({ lease: id });
    expect({ status: limited.status, error: limited.error }).toEqual({
      status: 429,
      error: "rate_limit",
    });
  });
});

describe("Microsoft writes", () => {
  it("denies a foreign recipient after counting the call", async () => {
    const { id } = await grant();
    await expectDenied(
      {
        lease: id,
        method: "POST",
        url: sendMail,
        body: JSON.stringify(mail("someone@evil.example")),
      },
      403,
      "lease_call_denied",
    );
    expect((await usages(id)).map(({ callIndex, count }) => [callIndex, count])).toEqual([[1, 1]]);
  });
  it("forwards the checked mail as plain JSON whatever content headers the caller set", async () => {
    const { id } = await grant();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 202 }));
    const body = `{ "message": { "toRecipients": [ { "emailAddress": { "address": "team@example.com" } } ], "subject": "Offene Rechnungen" } }`;
    const { status } = await call({
      lease: id,
      method: "POST",
      url: sendMail,
      body,
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "content-encoding": "identity",
      },
    });
    expect(status).toBe(202);
    const init = fetcher.mock.calls[0]![1]!;
    const sent = new Headers(init.headers);
    expect({ type: sent.get("content-type"), encoding: sent.get("content-encoding") }).toEqual({
      type: "application/json",
      encoding: null,
    });
    expect(Buffer.from(init.body as Uint8Array).toString("utf8")).toBe(
      JSON.stringify(JSON.parse(body)),
    );
  });
  it("forwards only accept and the JSON content type besides the owner's token", async () => {
    const { id } = await grant();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 202 }));
    const { status } = await call({
      lease: id,
      method: "POST",
      url: sendMail,
      body: JSON.stringify(mail("team@example.com")),
      headers: { accept: "application/json", prefer: "x", "x-custom": "1" },
    });
    expect(status).toBe(202);
    expect([...new Headers(fetcher.mock.calls[0]![1]!.headers)]).toEqual([
      ["accept", "application/json"],
      ["authorization", "Bearer owner-access-token"],
      ["content-type", "application/json"],
    ]);
  });
  it("holds the recipient to the template as written, not in other case", async () => {
    const { id } = await grant();
    await expectDenied(
      {
        lease: id,
        method: "POST",
        url: sendMail,
        body: JSON.stringify(mail("Team@example.com")),
      },
      403,
      "lease_call_denied",
    );
  });
  it("creates an event in the person's calendar with the confirmed guests", async () => {
    const events = `${graph}/me/events`;
    const template = {
      subject: "${ .title }",
      start: { dateTime: "${ .start }", timeZone: "UTC" },
      end: { dateTime: "${ .end }", timeZone: "UTC" },
      attendees: [{ emailAddress: { address: "team@example.com" }, type: "required" }],
    };
    const { id } = await grant({
      calls: [
        microsoftProvider.leases!.prepareCall({
          method: "POST",
          url: events,
          dailyLimit: 100,
          bodies: [template],
        }),
      ],
    });
    const event = {
      ...template,
      subject: "Review",
      start: { dateTime: "2026-12-18T10:00:00", timeZone: "UTC" },
      end: { dateTime: "2026-12-18T11:00:00", timeZone: "UTC" },
    };
    await expectDenied(
      {
        lease: id,
        method: "POST",
        url: events,
        body: JSON.stringify({ ...event, isOnlineMeeting: true }),
      },
      403,
      "lease_call_denied",
    );
    fetcher.mockResolvedValueOnce(new Response("{}", { status: 201 }));
    const { status } = await call({
      lease: id,
      method: "POST",
      url: events,
      body: JSON.stringify(event),
    });
    expect(status).toBe(201);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe(events);
    expect(JSON.parse(Buffer.from(init!.body as Uint8Array).toString("utf8"))).toEqual(event);
  });
});

describe("Google writes", () => {
  const chat = "https://chat.googleapis.com/v1/spaces/AAAA/messages";
  const sheet = "https://sheets.googleapis.com/v4/spreadsheets/SHEET1/values/Offboarding!A1:B9";
  const google = "https://www.googleapis.com/auth/";
  const googleScopes = [
    "openid",
    `${google}chat.messages.create`,
    `${google}spreadsheets`,
    `${google}userinfo.email`,
  ];
  let googleConnectionId: string;

  beforeAll(async () => {
    const connector = await db.connector.create({
      data: {
        key: googleConnectorKey,
        name: "Google Automation",
        providerType: "google",
        providerConfig: {
          clientId: "test.apps.googleusercontent.com",
          allowedScopes: [`${google}chat.messages.create`, `${google}spreadsheets`],
          defaultScopes: [],
        },
        envelopeProvider: "LOCAL_ENV",
        enabled: true,
        leaseMaxDays: 90,
        createdBy: prefix,
        updatedBy: prefix,
      },
    });
    await saveConnectorSecrets({
      id: connector.id,
      secrets: { clientSecret: "test-client-secret" },
      expectedVersion: connector.version,
      actor: { id: prefix, requestId: prefix },
    });
    googleConnectionId = (
      await db.connection.create({
        data: {
          ownerId: owner.id,
          connectorId: connector.id,
          name: "google",
          accountId: "google-account",
          accountName: "google@example.com",
          providerSelection: { scopes: googleScopes },
          providerGrant: { scopes: googleScopes },
        },
      })
    ).id;
    const credential = await persistSecretEnvelope({
      tx: db,
      envelope: await prepareSecretEnvelope({
        provider: "LOCAL_ENV",
        context: `connection:${googleConnectionId}:credentials`,
        plaintext: JSON.stringify({
          accessToken: "google-access-token",
          refreshToken: "google-refresh-token",
          expiresAt: Date.now() + 3_600_000,
          grantedScopes: googleScopes,
        }),
      }),
    });
    await db.connection.update({
      where: { id: googleConnectionId },
      data: { credentialId: credential.id, status: "READY", enabled: true },
    });
  });

  const googleLease = () =>
    grant({
      connectionId: googleConnectionId,
      calls: [
        {
          ...googleProvider.leases!.prepareCall({ method: "GET", url: sheet, dailyLimit: 100 }),
          queries: [{}],
        },
        googleProvider.leases!.prepareCall({
          method: "POST",
          url: chat,
          dailyLimit: 100,
          bodies: [{ text: "${ .summary }" }],
        }),
      ],
    });

  it("reads the sheet and posts the parsed chat message", async () => {
    const { id } = await googleLease();
    const read = await call({ lease: id, url: sheet, connector: googleConnectorKey });
    expect(read.status).toBe(200);
    const posted = await call({
      lease: id,
      method: "POST",
      url: chat,
      connector: googleConnectorKey,
      body: '{ "text" : "Neue Tickets: 3" }',
    });
    expect(posted.status).toBe(200);
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([sheet, chat]);
    const [, init] = fetcher.mock.calls[1]!;
    expect(new TextDecoder().decode(init!.body as Uint8Array)).toBe(
      JSON.stringify({ text: "Neue Tickets: 3" }),
    );
    expect(new Headers(init!.headers).get("authorization")).toBe("Bearer google-access-token");
  });

  it("tells the confirmation page what each write does and where it goes", async () => {
    const { id } = await googleLease();
    const [lease] = (await getLease({ actor: { id: owner.id, requestId: prefix }, id })).parts;
    expect(lease!.details).toEqual([]);
    expect(lease!.calls.map(({ description }) => description)).toMatchObject([
      { action: "Read cells in Google Sheets" },
      {
        action: "Post messages under your name in Google Chat",
        about:
          "Everyone in this Chat space sees the message. A message that mentions someone is refused.",
        link: "https://chat.google.com/room/AAAA",
      },
    ]);
  });

  describe("names for the confirmation page", () => {
    const pendingLease = async (overrides: object = {}) => {
      const { id } = await googleLease();
      await db.connectionLease.update({
        where: { id },
        data: {
          status: "PENDING",
          expiresAt: null,
          confirmBy: new Date(Date.now() + 60_000),
          ...overrides,
        },
      });
      return id;
    };
    const names = async (id: string, as = owner.id) => {
      mocks.browserActor = { type: "user", id: as, requestId: prefix, scopeKeys: [] };
      const response = await namesRoute.GET(
        new Request(`${WELDALL_ISSUER}/api/connectors/leases/${id}/names`),
        { params: Promise.resolve({ id }) },
      );
      return { status: response.status, body: await response.json() };
    };
    const title = `${sheet.split("/values")[0]}?fields=properties.title`;
    const space = chat.replace("/messages", "");

    it("come from the provider through the owner's connection, audited as the owner's call", async () => {
      fetcher.mockImplementation(async (url) =>
        Response.json(
          String(url) === title
            ? { properties: { title: "Testtabelle" } }
            : { displayName: "Automation test" },
        ),
      );
      const id = await pendingLease();
      expect(await names(id)).toEqual({
        status: 200,
        body: { names: { [sheet]: "Testtabelle", [chat]: "Automation test" } },
      });
      expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([title, space]);
      expect(
        await db.auditEvent.count({
          where: {
            eventType: "connector.request",
            actorId: owner.id,
            subjectId: googleConnectionId,
          },
        }),
      ).toBe(2);
      // The lease's own daily limit is for the automation alone.
      expect(await usages(id)).toEqual([]);
    });

    it("are left out where the provider refuses, fails or answers no plain name", async () => {
      const id = await pendingLease();
      for (const answer of [
        () => new Response("{}", { status: 403 }),
        () => new Response("no JSON"),
        () => Response.json({ displayName: "" }),
        () => Response.json({ displayName: "a\u202eb" }),
        () => Response.json({ displayName: "x".repeat(201) }),
        () => Response.json({ displayName: 7 }),
        () => Response.json(null),
        () => {
          throw new Error("network");
        },
      ]) {
        fetcher.mockImplementation(async (url) =>
          String(url) === title
            ? Response.json({ properties: { title: "Testtabelle" } })
            : answer(),
        );
        expect(await names(id)).toEqual({
          status: 200,
          body: { names: { [sheet]: "Testtabelle" } },
        });
      }
    });

    it("end after five seconds without the slow one", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        if (ms === 5000) setTimeout(() => controller.abort(new Error("timeout")), 200);
        return controller.signal;
      });
      try {
        fetcher.mockImplementation(
          (_url, init) =>
            new Promise((_, reject) =>
              init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)),
            ),
        );
        expect(await names(await pendingLease())).toEqual({ status: 200, body: { names: {} } });
        expect(fetcher).toHaveBeenCalledTimes(1);
      } finally {
        timeout.mockRestore();
      }
    });

    it("are asked once per target and for ten targets at most, in the order of the calls", async () => {
      fetcher.mockImplementation(async () => Response.json({ properties: { title: "Liste" } }));
      const cell = (n: number, range: string) =>
        `https://sheets.googleapis.com/v4/spreadsheets/S${n}/values/${range}`;
      const urls = [
        ...Array.from({ length: 11 }, (_, n) => cell(n, "A1")),
        // A target already asked for gets its name also after the tenth.
        cell(0, "B1"),
      ];
      const id = await pendingLease({
        calls: urls.map((url) => ({ method: "GET", url, dailyLimit: 1, queries: [{}] })),
      });
      expect(Object.keys((await names(id)).body.names)).toEqual([...urls.slice(0, 10), urls[11]]);
      expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(
        Array.from(
          { length: 10 },
          (_, n) => `https://sheets.googleapis.com/v4/spreadsheets/S${n}?fields=properties.title`,
        ),
      );
    });

    it("are looked up for the owner of a pending request only", async () => {
      const id = await pendingLease();
      expect((await names(id, `${prefix}-someone-else`)).status).toBe(404);
      const { id: active } = await googleLease();
      expect((await names(active)).status).toBe(404);
      const late = await pendingLease({ confirmBy: new Date(Date.now() - 1) });
      expect((await names(late)).status).toBe(404);
      expect(fetcher).not.toHaveBeenCalled();
    });
  });

  it("denies a row of a group at the route of the group's other connector", async () => {
    const { id } = await grant();
    await grant({ connectionId: googleConnectionId, groupId: id });
    await expectDenied({ lease: id, connector: googleConnectorKey }, 403, "connection_denied");
  });

  it("refuses a chat message that mentions everyone before Google sees it", async () => {
    const { id } = await googleLease();
    await expectDenied(
      {
        lease: id,
        method: "POST",
        url: chat,
        connector: googleConnectorKey,
        body: JSON.stringify({ text: "<users/all> bitte ansehen" }),
      },
      403,
      "lease_call_denied",
    );
  });
});

describe("Atlassian writes", () => {
  const cloud1 = "8594f221-9797-5f78-afa4-485e198d7cd0";
  const cloud2 = "11223344-a1b2-4b33-8444-def123456789";
  const comment = (cloud: string, issue: string) =>
    `https://api.atlassian.com/ex/jira/${cloud}/rest/api/2/issue/${issue}/comment`;
  const atlassianScopes = ["offline_access", "read:jira-work", "read:me", "write:jira-work"];
  const resources = [
    {
      id: cloud1,
      name: "Example",
      url: "https://example.atlassian.net",
      scopes: ["read:jira-work", "write:jira-work"],
    },
  ];

  beforeAll(async () => {
    const connector = await db.connector.create({
      data: {
        key: atlassianConnectorKey,
        name: "Jira and Confluence",
        providerType: "atlassian",
        providerConfig: {
          clientId: "client",
          grantType: "resource",
          products: ["jira"],
          allowedCloudIds: [cloud1, cloud2],
          allowedScopes: ["read:jira-work", "write:jira-work"],
          defaultScopes: [],
        },
        envelopeProvider: "LOCAL_ENV",
        enabled: true,
        leaseMaxDays: 90,
        createdBy: prefix,
        updatedBy: prefix,
      },
    });
    await saveConnectorSecrets({
      id: connector.id,
      secrets: { clientSecret: "test-client-secret" },
      expectedVersion: connector.version,
      actor: { id: prefix, requestId: prefix },
    });
    const { id } = await db.connection.create({
      data: {
        ownerId: owner.id,
        connectorId: connector.id,
        name: "jira",
        accountId: "atlassian-account",
        accountName: "jira@example.com",
        providerSelection: { scopes: atlassianScopes },
        providerGrant: {
          cloudId: cloud1,
          siteName: "Example",
          siteUrl: "https://example.atlassian.net",
          scopes: atlassianScopes,
          products: ["jira"],
        },
      },
    });
    const credential = await persistSecretEnvelope({
      tx: db,
      envelope: await prepareSecretEnvelope({
        provider: "LOCAL_ENV",
        context: `connection:${id}:credentials`,
        plaintext: JSON.stringify({
          accessToken: "atlassian-access-token",
          refreshToken: "atlassian-refresh-token",
          expiresAt: Date.now() + 3_600_000,
          grantedScopes: atlassianScopes,
        }),
      }),
    });
    await db.connection.update({
      where: { id },
      data: { credentialId: credential.id, status: "READY", enabled: true },
    });
  });

  beforeEach(() => {
    // Each call first rereads the connection's site from Atlassian.
    fetcher.mockImplementation(async (url) =>
      String(url).endsWith("/oauth/token/accessible-resources")
        ? Response.json(resources)
        : Response.json({}),
    );
  });

  const request = (url: string, method = "POST", bodies: object[] = [{ body: "${ .text }" }]) =>
    requestLease({
      actor: { type: "user", id: owner.id, requestId: prefix, scopeKeys: [] },
      input: {
        automationId: "ops/kommentare",
        title: "Kommentare",
        fileHash: hash,
        days: 90,
        connections: [
          {
            connector: atlassianConnectorKey,
            calls: [{ method: method as "POST", url, dailyLimit: 10, bodies }],
          },
        ],
      },
    });
  const activate = (id: string) =>
    db.connectionLease.update({
      where: { id },
      data: { status: "ACTIVE", expiresAt: new Date(Date.now() + 86_400_000) },
    });

  it("refuses an address at another site when the lease is requested", async () => {
    await expect(request(comment(cloud2, "ABC-*"))).rejects.toMatchObject({
      code: "upstream_denied",
      status: 403,
      message: expect.stringMatching(/^Call 1 \(POST /),
    });
  });

  it("holds a comment to the confirmed key prefix and names the site on the page", async () => {
    const { id } = await request(comment(cloud1, "ABC-*"));
    const [lease] = (await getLease({ actor: { id: owner.id, requestId: prefix }, id })).parts;
    expect(lease!.details).toEqual([
      { label: "Site", value: `Example (${cloud1})` },
      { label: "Site URL", value: "https://example.atlassian.net" },
    ]);
    expect(lease!.calls[0]!.description).toMatchObject({
      any: "any issue you can see",
    });
    await activate(id);
    const posted = await call({
      lease: id,
      method: "POST",
      url: comment(cloud1, "ABC-12"),
      connector: atlassianConnectorKey,
      body: JSON.stringify({ body: "Erledigt" }),
    });
    expect(posted.status).toBe(200);
    const sent = fetcher.mock.calls.filter(([url]) => String(url).includes("/ex/jira/"));
    expect(sent.map(([url]) => String(url))).toEqual([comment(cloud1, "ABC-12")]);
    expect(new Headers(sent[0]![1]!.headers).get("authorization")).toBe(
      "Bearer atlassian-access-token",
    );
    fetcher.mockClear();
    await expectDenied(
      {
        lease: id,
        method: "POST",
        url: comment(cloud1, "XYZ-12"),
        connector: atlassianConnectorKey,
        body: JSON.stringify({ body: "Erledigt" }),
      },
      403,
      "lease_call_denied",
    );
  });

  it("changes an issue's fields with the checked body and refuses one that does not fit", async () => {
    const issue = (key: string) =>
      `https://api.atlassian.com/ex/jira/${cloud1}/rest/api/3/issue/${key}`;
    const { id } = await request(issue("ABC-*"), "PUT", [{ fields: { summary: "${ .s }" } }]);
    await activate(id);
    const changed = await call({
      lease: id,
      method: "PUT",
      url: issue("ABC-7"),
      connector: atlassianConnectorKey,
      body: '{ "fields" : { "summary" : "Neu" } }',
    });
    expect(changed.status).toBe(200);
    const sent = fetcher.mock.calls.filter(([url]) => String(url).includes("/ex/jira/"));
    expect(sent.map(([url, init]) => [String(url), init!.method])).toEqual([
      [issue("ABC-7"), "PUT"],
    ]);
    expect(new TextDecoder().decode(sent[0]![1]!.body as Uint8Array)).toBe(
      JSON.stringify({ fields: { summary: "Neu" } }),
    );
    fetcher.mockClear();
    const refused = await call({
      lease: id,
      method: "PUT",
      url: issue("ABC-7"),
      connector: atlassianConnectorKey,
      body: JSON.stringify({ fields: { summary: "Neu", assignee: { id: "5b10" } } }),
    });
    expect({ status: refused.status, error: refused.error }).toEqual({
      status: 403,
      error: "lease_call_denied",
    });
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("/ex/jira/"))).toBe(false);
  });
});

describe("lease audit", () => {
  it("names the machine, the lease and the run for a leased call", async () => {
    const { id } = await grant();
    expect((await call({ lease: id, headers: { "x-correlation-id": "run-42" } })).status).toBe(200);
    expect(await requestEvents(id)).toEqual([
      expect.objectContaining({
        actorType: "machine",
        actorId: machines.automations.id,
        correlationId: "run-42",
        subjectType: "connection",
        subjectId: connectionId,
        outcome: "success",
        metadata: expect.objectContaining({
          operation: "proxy.request",
          ownerId: owner.id,
          authorizationSource: "lease",
          leaseId: id,
          automationId: "finance/offene-rechnungen",
          status: 200,
        }),
      }),
    ]);
  });
});

describe("the machine's lease query", () => {
  const query = async (
    automationId: string | null,
    machine: typeof machines.mcp | null = machines.automations,
  ) => {
    const { GET } = await import("../src/app/api/machine/v1/connection-leases/route");
    const url = `${WELDALL_ISSUER}/api/machine/v1/connection-leases`;
    const response = await GET(
      new Request(
        automationId === null ? url : `${url}?automationId=${encodeURIComponent(automationId)}`,
        {
          headers: machine
            ? {
                authorization: `DPoP ${machine.token}`,
                dpop: await createDpopProof({
                  ...machine.keys,
                  method: "GET",
                  url,
                  accessToken: machine.token,
                }),
              }
            : {},
        },
      ),
    );
    return {
      status: response.status,
      error: response.headers.get("x-weldall-error"),
      body: await response.json(),
    };
  };

  it("answers the confirmed leases of the asking machine only", async () => {
    const automationId = `${prefix}/query`;
    const active = await grant({ automationId });
    await grant({ automationId, machineClientId: machines.mcp.id });
    await grant({ automationId: `${prefix}/other` });
    await grant({
      automationId,
      status: "PENDING",
      expiresAt: null,
      confirmBy: new Date(Date.now() + 60_000),
    });
    await grant({ automationId, status: "REVOKED", expiresAt: null, revokedAt: new Date() });
    expect(await query(automationId)).toEqual({
      status: 200,
      error: null,
      body: {
        leases: [
          {
            id: active.id,
            status: "active",
            fileHash: hash,
            expiresAt: active.expiresAt!.toISOString(),
            connector: connectorKey,
            owner: owner.email,
            ownerId: owner.id,
          },
        ],
      },
    });
  });

  it("answers a lease past its date as expired and stores nothing", async () => {
    const automationId = `${prefix}/expiring`;
    const { id } = await grant({ automationId, expiresAt: new Date(Date.now() - 1000) });
    expect((await query(automationId)).body.leases).toEqual([
      expect.objectContaining({ id, status: "expired" }),
    ]);
    expect((await db.connectionLease.findUniqueOrThrow({ where: { id } })).status).toBe("ACTIVE");
    await expectDenied({ lease: id }, 403, "lease_expired");
  });

  it("refuses a person and a machine without weldall:automations", async () => {
    const person = { ...(await personToken()), clientId: "", id: "" };
    expect(await query("finance/offene-rechnungen", person)).toMatchObject({
      status: 401,
      error: "invalid_token",
    });
    expect(await query("finance/offene-rechnungen", machines.mcp)).toMatchObject({
      status: 403,
      error: "insufficient_scope",
      body: { error: "insufficient_scope" },
    });
  });

  it("authenticates before it reads automationId, then needs one of at most 200 characters", async () => {
    expect(await query(null, null)).toMatchObject({ status: 401, error: "invalid_token" });
    expect(await query(null, machines.mcp)).toMatchObject({
      status: 403,
      error: "insufficient_scope",
    });
    for (const automationId of [null, "", "a".repeat(201)])
      expect(await query(automationId)).toMatchObject({
        status: 400,
        error: "invalid_request",
        body: { error: "invalid_request" },
      });
  });
});
