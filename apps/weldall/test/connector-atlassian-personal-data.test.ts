import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connections: vi.fn(),
  deleteConnections: vi.fn(),
  deleteValues: vi.fn(),
  updateConnector: vi.fn(),
  audit: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
}));
vi.mock("@weldall/db", () => ({
  db: {
    connection: { findMany: mocks.connections, deleteMany: mocks.deleteConnections },
    connectionAuthorization: { findMany: vi.fn(async () => []), deleteMany: vi.fn() },
    encryptedValue: { deleteMany: mocks.deleteValues },
    connector: { update: mocks.updateConnector },
    agentDelegation: { findMany: vi.fn(async () => []) },
  },
  Prisma: {},
}));
vi.mock("../src/server/connectors/configuration", async () => {
  const { db } = await import("@weldall/db");
  return { runConnectorTransaction: (operation: (tx: unknown) => unknown) => operation(db) };
});
vi.mock("../src/server/connectors/core/connection-access", () => ({
  liveConnectorActor: vi.fn(async (actor: object) => ({ ...actor, scopeKeys: [] })),
}));
vi.mock("../src/server/connectors/core/connections", () => ({
  accessCredentials: vi.fn(async () => ({
    credentials: {
      accessToken: "private-access",
      refreshToken: "private-refresh",
      expiresAt: Date.now() + 3_600_000,
      grantedScopes: [],
    },
  })),
}));
vi.mock("../src/server/connectors/audit", () => ({ writeConnectorAuditLog: mocks.audit }));
import { reportConnectorAccounts } from "../src/server/connectors/providers/atlassian/personal-data";

const connection = (index: number) => ({
  id: `connection-${index}`,
  ownerId: "owner",
  accountId: `account-${index}`,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  status: "READY",
  enabled: true,
  credentialId: `credential-${index}`,
  connectorId: "connector",
  accessMode: "OWNER_ONLY",
});
const reportedIds = () =>
  mocks.fetch.mock.calls.map(([, init]) =>
    (JSON.parse(String(init?.body)) as { accounts: { accountId: string }[] }).accounts.map(
      ({ accountId }) => accountId,
    ),
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockImplementation(async () => new Response(null, { status: 204 }));
});

describe("Atlassian personal data reporting", () => {
  it("reports every account in batches of 90 with the time its data was retrieved", async () => {
    mocks.connections.mockResolvedValue(Array.from({ length: 181 }, (_, i) => connection(i)));
    await reportConnectorAccounts("connector");
    expect(reportedIds().map((batch) => batch.length)).toEqual([90, 90, 1]);
    const [url, init] = mocks.fetch.mock.calls[0]!;
    expect(url).toBe("https://api.atlassian.com/app/report-accounts/");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer private-access");
    expect(JSON.parse(String(init?.body)).accounts[0]).toEqual({
      accountId: "account-0",
      updatedAt: "2026-12-01T10:00:00.000Z",
    });
  });

  it("changes nothing when Atlassian answers 204", async () => {
    mocks.connections.mockResolvedValue([connection(1)]);
    await reportConnectorAccounts("connector");
    expect(mocks.deleteConnections).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.updateConnector).toHaveBeenCalledOnce();
  });

  it("deletes the connections of a closed account with an audit entry", async () => {
    mocks.connections
      .mockResolvedValueOnce([connection(1), connection(2)])
      .mockResolvedValueOnce([{ id: "connection-1" }])
      .mockResolvedValueOnce([connection(1)]);
    mocks.fetch.mockResolvedValue(
      Response.json({
        accounts: [
          { accountId: "account-1", status: "closed" },
          { accountId: "account-2", status: "updated" },
        ],
      }),
    );
    await reportConnectorAccounts("connector");
    expect(mocks.connections).toHaveBeenCalledWith(
      expect.objectContaining({ where: { connectorId: "connector", accountId: "account-1" } }),
    );
    expect(mocks.deleteConnections).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: ["connection-1"] } },
    });
    expect(mocks.deleteValues).toHaveBeenCalledWith({ where: { id: { in: ["credential-1"] } } });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "connection.deleted",
        actor: expect.objectContaining({ id: "atlassian-personal-data-reporting" }),
        details: { connectorId: "connector", accountId: "account-1" },
      }),
    );
    expect(mocks.audit).toHaveBeenCalledOnce();
  });

  it("stops at 429 without marking the connector reported", async () => {
    mocks.connections.mockResolvedValue([connection(1)]);
    mocks.fetch.mockResolvedValue(
      new Response(null, { status: 429, headers: { "retry-after": "120" } }),
    );
    await expect(reportConnectorAccounts("connector")).resolves.toEqual({ retryAfterMs: 120_000 });
    expect(mocks.updateConnector).not.toHaveBeenCalled();
  });
});
