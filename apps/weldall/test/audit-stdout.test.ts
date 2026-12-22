import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, Prisma } from "@weldall/db";
import { prismaAuditWriter, type AuditEventInput } from "../src/server/audit/service";
import { auditStdoutEnabled } from "../src/server/audit/store";
import {
  deleteLoginProviderConfiguration,
  saveLoginProviderConfiguration,
} from "../src/server/domain/login-provider-configuration";

const actorId = `audit-stdout-${randomUUID()}`;
const actorEmail = "auditor@example.com";

function event(overrides: Partial<AuditEventInput> = {}): AuditEventInput {
  return {
    eventType: "audit.viewed",
    actorType: "user",
    actorId,
    actorEmail,
    requestId: randomUUID(),
    outcome: "success",
    metadata: {},
    ...overrides,
  };
}

let written: string[];
const lines = () => written.join("").split("\n").filter(Boolean);
const records = () => lines().map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => {
  written = [];
  vi.stubEnv("WELDALL_AUDIT_STDOUT", "true");
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.auditEvent.deleteMany({ where: { actorId } });
});

describe("audit lines on standard output", () => {
  it("writes the stored record as one line with the fields of the admin API", async () => {
    const input = event({ correlationId: "correlation-1", clientId: "weldall-cli" });
    await prismaAuditWriter.write(input);

    const stored = await db.auditEvent.findFirstOrThrow({ where: { requestId: input.requestId } });
    expect(lines()).toHaveLength(1);
    expect(records()[0]).toEqual({
      event: "audit.recorded",
      service: "weldall",
      ...stored,
      occurredAt: stored.occurredAt.toISOString(),
      createdAt: stored.createdAt.toISOString(),
    });
    expect(records()[0]).toMatchObject({ actorEmail, correlationId: "correlation-1" });
  });

  it("writes the line of a transaction once, after the commit", async () => {
    const input = event();
    await db.$transaction(async (tx) => {
      await prismaAuditWriter.write(input, tx);
      expect(lines()).toEqual([]);
    });
    expect(records()).toMatchObject([{ requestId: input.requestId }]);
  });

  it("writes no line for a transaction that rolls back, and one for its retry", async () => {
    const input = event();
    const attempt = (fail: boolean) =>
      db.$transaction(async (tx) => {
        await prismaAuditWriter.write(input, tx);
        if (fail) throw new Error("check after the write");
      });
    await expect(attempt(true)).rejects.toThrow("check after the write");
    expect(lines()).toEqual([]);
    await expect(db.auditEvent.count({ where: { requestId: input.requestId } })).resolves.toBe(0);

    await attempt(false);
    expect(lines()).toHaveLength(1);
  });

  it("keeps a committed transaction when the line cannot be written", async () => {
    vi.mocked(process.stdout.write).mockImplementation(() => {
      throw new Error("stdout closed");
    });
    const input = event();
    await expect(
      db.$transaction(async (tx) => {
        await prismaAuditWriter.write(input, tx);
        return "committed";
      }),
    ).resolves.toBe("committed");
    await expect(db.auditEvent.count({ where: { requestId: input.requestId } })).resolves.toBe(1);
  });

  it("passes the array form and the transaction options through", async () => {
    await expect(
      db.$transaction([
        db.$queryRaw`SELECT 1 AS one`,
        db.auditEvent.count({ where: { actorId: "nobody" } }),
      ]),
    ).resolves.toEqual([[{ one: 1 }], 0]);
    const isolation = await db.$transaction(
      (tx) => tx.$queryRaw<unknown[]>`SELECT current_setting('transaction_isolation') AS level`,
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    expect(isolation).toEqual([{ level: "serializable" }]);
  });

  it("covers the login provider records, which do not use the audit writer", async () => {
    const id = randomUUID();
    const actor = {
      type: "user" as const,
      id: actorId,
      email: actorEmail,
      requestId: randomUUID(),
      source: "admin_api" as const,
    };
    const config = {
      id,
      name: "Audit line provider",
      buttonLabel: "Continue",
      buttonColor: "#ffffff",
      sortOrder: 0,
      issuer: "https://id.example.com",
      clientId: "client",
      tokenEndpointAuthMethod: "client_secret_post" as const,
      scopes: ["openid", "profile", "email"],
      allowedEmailDomains: [],
      enabled: false,
    };
    await db.$transaction((tx) =>
      saveLoginProviderConfiguration(
        tx,
        {
          config,
          expectedVersion: null,
          encryptedClientSecret: null,
          validatedAt: null,
          secretChanged: false,
        },
        actor,
        { authority: false, allowLastDisable: false },
      ),
    );
    await db.$transaction((tx) => deleteLoginProviderConfiguration(tx, id, actor));
    expect(records()).toMatchObject([
      { eventType: "login.provider.saved", subjectId: id, actorEmail },
      { eventType: "login.provider.saved", subjectId: id, metadata: { deleted: true } },
    ]);
  });

  it.each([undefined, "", " "])("writes nothing while the setting is %j", async (value) => {
    vi.stubEnv("WELDALL_AUDIT_STDOUT", value);
    const input = event();
    await db.$transaction((tx) => prismaAuditWriter.write(input, tx));
    await expect(db.auditEvent.count({ where: { requestId: input.requestId } })).resolves.toBe(1);
    expect(lines()).toEqual([]);
  });

  it("rejects any other value when the server starts", async () => {
    expect(auditStdoutEnabled("true")).toBe(true);
    for (const value of ["false", "1", "TRUE", "stdout"])
      expect(() => auditStdoutEnabled(value)).toThrow(`Invalid WELDALL_AUDIT_STDOUT "${value}"`);

    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("WELDALL_AUDIT_STDOUT", "yes");
    const { register } = await import("../src/instrumentation");
    await expect(register()).rejects.toThrow('Invalid WELDALL_AUDIT_STDOUT "yes"');
  });

  it("is independent of LOG_LEVEL and of the masking in the service log", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOG_LEVEL", "WARN");
    const serviceLog: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation((...values) => {
        serviceLog.push(values.join(" "));
      });
    vi.resetModules();
    const { logger } = await import("../src/server/observability/logger");
    const { prismaAuditWriter: writer } = await import("../src/server/audit/service");
    logger.info({ event: "test.info", actorEmail });
    logger.warn({ event: "test.warn", actorEmail });
    const input = event();
    await writer.write(input);

    const serviceLines = [...serviceLog, ...lines()].filter((line) => line.includes('"test.'));
    expect(serviceLines).toHaveLength(1);
    expect(serviceLines[0]).toContain("test.warn");
    expect(serviceLines[0]).not.toContain(actorEmail);
    expect(records().filter(({ event }) => event === "audit.recorded")).toMatchObject([
      { requestId: input.requestId, actorEmail },
    ]);
  });
});
