import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, Prisma } from "@weldall/db";
import { prismaAuditWriter, type AuditEventInput } from "../src/server/audit/service";
import { auditStdoutEnabled } from "../src/server/audit/store";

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

  it("writes no line for a transaction that rolls back", async () => {
    const input = event();
    await expect(
      db.$transaction(async (tx) => {
        await prismaAuditWriter.write(input, tx);
        throw new Error("check after the write");
      }),
    ).rejects.toThrow("check after the write");
    expect(lines()).toEqual([]);
  });

  it("passes the transaction options through", async () => {
    const isolation = await db.$transaction(
      (tx) => tx.$queryRaw<unknown[]>`SELECT current_setting('transaction_isolation') AS level`,
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    expect(isolation).toEqual([{ level: "serializable" }]);
  });

  it.each([undefined, "", " "])("writes nothing while the setting is %j", async (value) => {
    vi.stubEnv("WELDALL_AUDIT_STDOUT", value);
    const input = event();
    await db.$transaction((tx) => prismaAuditWriter.write(input, tx));
    await expect(db.auditEvent.count({ where: { requestId: input.requestId } })).resolves.toBe(1);
    expect(lines()).toEqual([]);
  });

  it("rejects any other value", () => {
    expect(auditStdoutEnabled("true")).toBe(true);
    for (const value of ["false", "1", "TRUE", "stdout"])
      expect(() => auditStdoutEnabled(value)).toThrow(`Invalid WELDALL_AUDIT_STDOUT "${value}"`);
  });
});
