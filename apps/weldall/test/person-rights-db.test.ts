import { randomUUID } from "node:crypto";
import { db, ensureSystemScopes, LOGIN_SCOPE_KEY } from "@weldall/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { expireCachedMemberships } from "./membership-cache.js";

const runId = randomUUID();
const actorId = `person-rights-test-${runId}`;
const directKey = `personrights:direct-${runId}`;
const groupKey = `personrights:group-${runId}`;
const otherKey = `personrights:other-${runId}`;
const alice = `alice-${runId}@example.com`;
const inactive = `inactive-${runId}@example.com`;
const directories = ["main", "partner"].map((name) => ({
  key: `personrights-${name}-${runId}`,
  origin: `https://personrights-${name}-${runId}.example`,
  id: "",
}));
const [main, partner] = directories as [(typeof directories)[0], (typeof directories)[0]];
const unreachable = new Set<string>();
let inactiveAt = main.origin;

beforeAll(async () => {
  process.env.WELDALL_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 12).toString("base64");
  await ensureSystemScopes(db, actorId);
  const created = await Promise.all(
    [directKey, groupKey, otherKey].map((key) =>
      db.scope.create({ data: { key, description: key, createdBy: actorId, updatedBy: actorId } }),
    ),
  );
  const login = await db.scope.findUniqueOrThrow({ where: { key: LOGIN_SCOPE_KEY } });
  for (const normalizedEmail of [alice, inactive])
    await db.emailScopeAssignment.create({
      data: {
        normalizedEmail,
        createdBy: actorId,
        updatedBy: actorId,
        grants: {
          create: [created[0]!.id, login.id].map((scopeId) => ({ scopeId, createdBy: actorId })),
        },
      },
    });
  const { createGroupAssignments, createGroupProvider } =
    await import("../src/server/group-providers/service.js");
  const actor = { id: actorId, requestId: `setup-${runId}` };
  for (const directory of directories) {
    const provider = await createGroupProvider(
      {
        key: directory.key,
        name: "Person rights directory",
        adapterType: "management-api-v1",
        baseUrl: directory.origin,
        token: "test-token",
        enabled: true,
      },
      actor,
    );
    directory.id = provider.id;
    await createGroupAssignments(
      { providerId: provider.id, groupIds: ["staff"], scopeKeys: [groupKey] },
      actor,
    );
  }
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (unreachable.has(url.origin)) return new Response(null, { status: 503 });
    const json = (body: unknown) => Response.json(body);
    // Alice is known to the main directory only.
    if (url.pathname === "/api/management/users/") {
      const email = url.searchParams.get("mail");
      if (email === inactive && url.origin === inactiveAt)
        return json([{ username: "inactive", email, is_active: false }]);
      return json(
        email === alice && url.origin === main.origin
          ? [{ username: "alice", email, is_active: true }]
          : [],
      );
    }
    return json({ username: "alice", email: alice, is_active: true, groups: ["staff"] });
  });
});

beforeEach(() => {
  unreachable.clear();
  inactiveAt = main.origin;
  expireCachedMemberships();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  const ids = directories.map(({ id }) => id);
  await db.groupScopeAssignment.deleteMany({ where: { providerId: { in: ids } } });
  await db.groupProvider.deleteMany({ where: { id: { in: ids } } });
  await db.emailScopeAssignment.deleteMany({ where: { createdBy: actorId } });
  await db.scope.deleteMany({ where: { key: { in: [directKey, groupKey, otherKey] } } });
  await db.auditEvent.deleteMany({ where: { actorId } });
});

async function prepare(email: string) {
  const { preparePersonRights } = await import("../src/server/policy/resources.js");
  return preparePersonRights(email);
}

describe("the rights of a person who is away", () => {
  it("names the scopes that the person does not hold", async () => {
    const rights = await prepare(alice.toUpperCase());
    expect(rights.accountInactive).toBe(false);
    await expect(
      db.$transaction((tx) => rights.read(tx, [otherKey, directKey, groupKey, LOGIN_SCOPE_KEY])),
    ).resolves.toEqual({
      uncertain: false,
      scopes: [directKey, groupKey, LOGIN_SCOPE_KEY].sort(),
      missing: [otherKey],
    });
  });

  it("reports an inactive account despite a direct grant", async () => {
    for (const { origin } of directories) {
      inactiveAt = origin;
      expireCachedMemberships();
      await expect(prepare(inactive)).resolves.toMatchObject({ accountInactive: true });
      // The answer is kept for the membership cache time, like any other.
      await expect(prepare(inactive)).resolves.toMatchObject({ accountInactive: true });
    }
  });

  it("reports an inactive account also while another directory is unreachable", async () => {
    unreachable.add(partner.origin);
    await expect(prepare(inactive)).resolves.toMatchObject({ accountInactive: true });
  });

  it("is uncertain while a directory is unreachable, also about direct grants", async () => {
    unreachable.add(partner.origin);
    const rights = await prepare(alice);
    expect(rights.accountInactive).toBe(false);
    await expect(
      db.$transaction((tx) => rights.read(tx, [directKey, otherKey])),
    ).resolves.toMatchObject({
      uncertain: true,
      missing: [otherKey],
    });
  });

  it("is uncertain about a directory that changed after it was asked", async () => {
    const rights = await prepare(alice);
    const rollback = new Error("roll back");
    await expect(
      db.$transaction(async (tx) => {
        await tx.groupProvider.update({
          where: { id: main.id },
          data: { version: { increment: 1 } },
        });
        await expect(rights.read(tx, [directKey])).resolves.toMatchObject({
          uncertain: true,
          missing: [],
        });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it("waits for every enabled directory, also for one that assigns nothing", async () => {
    unreachable.add(partner.origin);
    const rights = await prepare(alice);
    const rollback = new Error("roll back");
    for (const [change, uncertain] of [
      [{ enabled: false }, false],
      [{ assignments: { deleteMany: {} } }, true],
    ] as const)
      await expect(
        db.$transaction(async (tx) => {
          await tx.groupProvider.update({ where: { id: partner.id }, data: change });
          await expect(rights.read(tx, [groupKey])).resolves.toMatchObject({
            uncertain,
            missing: [],
          });
          throw rollback;
        }),
      ).rejects.toBe(rollback);
  });

  it("says which directories know the account as an active one", async () => {
    const { directories: known } = await prepare(alice);
    expect(known.get(main.id)).toBe(true);
    expect(known.get(partner.id)).toBe(false);
    unreachable.add(partner.origin);
    expireCachedMemberships();
    expect((await prepare(alice)).directories.has(partner.id)).toBe(false);
    expect((await prepare(inactive)).directories.get(main.id)).toBe(false);
  });

  it("counts a system scope only while it is protected", async () => {
    const rights = await prepare(alice);
    const rollback = new Error("roll back");
    await expect(
      db.$transaction(async (tx) => {
        await tx.scope.update({ where: { key: LOGIN_SCOPE_KEY }, data: { isSystem: false } });
        await expect(rights.read(tx, [LOGIN_SCOPE_KEY])).resolves.toMatchObject({
          uncertain: false,
          missing: [LOGIN_SCOPE_KEY],
        });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
