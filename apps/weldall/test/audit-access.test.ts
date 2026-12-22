import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE_KEY,
  AUDIT_SCOPE_KEY,
  db,
  ensureSystemScopes,
  STATISTICS_SCOPE_KEY,
} from "@weldall/db";

const page = vi.hoisted(() => ({
  headers: new Headers(),
  session: null as { user: { id: string; email: string } } | null,
}));
vi.mock("next/headers", () => ({ headers: async () => page.headers }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("../src/server/auth/auth", () => ({
  auth: { api: { getSession: async () => page.session } },
}));
vi.mock("../src/app/_components/directory-user-menu", () => ({
  DirectoryUserMenu: ({ canViewAudit }: { canViewAudit: boolean }) =>
    canViewAudit ? "audit entry" : "no audit entry",
}));
vi.mock("../src/app/admin/audit/audit-events-table", () => ({
  AuditEventsTable: () => "audit table",
}));

import AuditPage from "../src/app/audit/page";
import AdminAuditPage from "../src/app/admin/audit/page";
import { WELDALL_ISSUER } from "../src/server/oauth/constants";
import { appRouter } from "../src/server/trpc/router";
import type { TrpcContext } from "../src/server/trpc/context";

const runId = randomUUID();
const person = (name: string) => ({
  id: `audit-${name}-${runId}`,
  email: `audit-${name}-${runId}@example.com`,
});
const auditor = person("auditor");
const admin = person("admin");
const other = person("other");
const people = [auditor, admin, other];

beforeAll(async () => {
  await ensureSystemScopes(db, runId);
  await db.user.createMany({
    data: people.map((user) => ({ ...user, name: user.id, emailVerified: true })),
  });
  for (const [user, key] of [
    [auditor, AUDIT_SCOPE_KEY],
    [admin, ADMIN_SCOPE_KEY],
    [other, STATISTICS_SCOPE_KEY],
  ] as const) {
    const scope = await db.scope.findUniqueOrThrow({ where: { key } });
    await db.emailScopeAssignment.create({
      data: {
        normalizedEmail: user.email,
        createdBy: runId,
        updatedBy: runId,
        grants: { create: { scopeId: scope.id, createdBy: runId } },
      },
    });
  }
});
afterAll(async () => {
  await db.auditEvent.deleteMany({ where: { actorId: { in: people.map(({ id }) => id) } } });
  await db.emailScopeAssignment.deleteMany({
    where: { normalizedEmail: { in: people.map(({ email }) => email) } },
  });
  await db.user.deleteMany({ where: { id: { in: people.map(({ id }) => id) } } });
});

function caller(user?: { id: string }) {
  return appRouter.createCaller({
    request: new Request(`${WELDALL_ISSUER}/api/trpc`),
    requestId: randomUUID(),
    session: user ? ({ user } as TrpcContext["session"]) : null,
  });
}
const list = { page: 1, pageSize: 1 };

describe("audit queries", () => {
  it("open for weldall:audit and administrators only", async () => {
    for (const user of [auditor, admin]) {
      const { items } = await caller(user).admin.auditEvents.list(list);
      await expect(
        caller(user).admin.auditEvents.get({ id: items[0]?.id ?? "none" }),
      ).resolves.toEqual(items[0] ?? null);
    }
    await expect(caller(other).admin.auditEvents.list(list)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Audit log access is required.",
    });
    await expect(caller(other).admin.auditEvents.get({ id: "any" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(caller().admin.auditEvents.list(list)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("are the only administration procedures weldall:audit opens", async () => {
    const paths = Object.keys(appRouter._def.procedures).filter((path) =>
      path.startsWith("admin."),
    );
    const open: string[] = [];
    for (const path of paths) {
      const procedure = path
        .split(".")
        .reduce<any>((node, key) => node[key], caller(auditor)) as () => Promise<unknown>;
      const code = await procedure().then(
        () => "OK",
        (error: { code?: string }) => error.code,
      );
      if (code !== "FORBIDDEN") open.push(path);
    }
    expect(paths.length).toBeGreaterThan(50);
    expect(open.sort()).toEqual(["admin.auditEvents.get", "admin.auditEvents.list"]);
  });
});

describe("audit pages", () => {
  beforeEach(() => {
    page.headers = new Headers({ "x-request-id": randomUUID() });
  });
  const open = async (Page: () => Promise<React.ReactNode>, user: typeof auditor | null) => {
    page.session = user && { user };
    return renderToStaticMarkup(await Page());
  };
  const views = () =>
    db.auditEvent.findMany({ where: { requestId: page.headers.get("x-request-id")! } });

  it("shows the log at /audit to an auditor and records the opening once", async () => {
    const html = await open(AuditPage, auditor);
    expect(html).toContain("audit table");
    expect(html).toContain(">audit entry");
    await expect(views()).resolves.toMatchObject([
      {
        eventType: "audit.viewed",
        actorType: "user",
        actorId: auditor.id,
        actorEmail: auditor.email,
        outcome: "success",
      },
    ]);
  });

  it("records an administrator's opening at /admin/audit and adds no entry to their navigation", async () => {
    expect(await open(AdminAuditPage, admin)).toContain("audit table");
    await expect(views()).resolves.toMatchObject([
      { eventType: "audit.viewed", actorId: admin.id },
    ]);
    expect(await open(AuditPage, admin)).toContain("no audit entry");
  });

  it("shows and records nothing for anyone else", async () => {
    const html = await open(AuditPage, other);
    expect(html).toContain("Audit log access required");
    expect(html).not.toContain("audit table");
    expect(await open(AdminAuditPage, other)).toBe("");
    expect(await open(AdminAuditPage, auditor)).toBe("");
    expect(await open(AdminAuditPage, null)).toBe("");
    await expect(open(AuditPage, null)).rejects.toThrow("redirect /login");
    await expect(views()).resolves.toEqual([]);
  });

  it("does not open the log when the opening cannot be recorded", async () => {
    const create = vi.spyOn(db.auditEvent, "create").mockRejectedValue(new Error("audit store"));
    try {
      await expect(open(AuditPage, auditor)).rejects.toThrow("audit store");
      await expect(open(AdminAuditPage, admin)).rejects.toThrow("audit store");
    } finally {
      create.mockRestore();
    }
  });
});
