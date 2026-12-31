import type { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  db,
  DELEGATE_SCOPE_KEY,
  DELEGATIONS_SCOPE_KEY,
  ensureSystemScopes,
  GROUPS_CHECK_SCOPE_KEY,
  GROUPS_LIST_SCOPE_KEY,
  isMachineOnlySystemScope,
  LOGIN_SCOPE_KEY,
  Prisma,
  STATISTICS_SCOPE_KEY,
  SYSTEM_SCOPE_DEFINITIONS,
} from "@weldall/db";
import { seedProduction } from "../../../packages/db/prisma/seed.js";
import { prepareProductionDatabase } from "../src/server/deployment.js";
import { parseDesiredState } from "../src/server/iac/contracts.js";

const rollback = new Error("rollback system scope test");

describe("built-in system scope provisioning", () => {
  it("defines weldall:statistics as a system scope for people", () => {
    expect(STATISTICS_SCOPE_KEY).toBe("weldall:statistics");
    expect(SYSTEM_SCOPE_DEFINITIONS).toContainEqual({
      id: "scope-weldall-statistics",
      key: STATISTICS_SCOPE_KEY,
      description: "View org-wide Weldall usage statistics.",
    });
    expect(isMachineOnlySystemScope(STATISTICS_SCOPE_KEY)).toBe(false);
  });

  it("defines the group check and list scopes as machine-only system scopes", () => {
    expect(SYSTEM_SCOPE_DEFINITIONS).toContainEqual({
      id: "scope-weldall-groups-list",
      key: GROUPS_LIST_SCOPE_KEY,
      description: "Search group names and IDs of the connected group providers.",
    });
    expect(SYSTEM_SCOPE_DEFINITIONS).toContainEqual({
      id: "scope-weldall-groups-check",
      key: GROUPS_CHECK_SCOPE_KEY,
      description: "Check whether a person is a member of given directory groups.",
    });
    for (const scope of [GROUPS_LIST_SCOPE_KEY, GROUPS_CHECK_SCOPE_KEY]) {
      expect(isMachineOnlySystemScope(scope)).toBe(true);
      for (const assignments of [
        { emailAssignments: { alice: { email: "alice@example.com", scopes: [scope] } } },
        { groupAssignments: { staff: { provider: "entra", groupId: "staff", scopes: [scope] } } },
      ]) {
        expect(() =>
          parseDesiredState({
            apiVersion: "weldall.dev/v1",
            workspace: {
              id: "00000000-0000-4000-8000-000000000001",
              name: "x",
              issuer: "https://weldall.example.com",
            },
            ...assignments,
          }),
        ).toThrow(/machine-only/);
      }
    }
  });

  it("defines one scope for agent services and one for the people who allow agents", () => {
    expect(SYSTEM_SCOPE_DEFINITIONS).toContainEqual({
      id: "scope-weldall-delegations",
      key: DELEGATIONS_SCOPE_KEY,
      description: "Run agents that people allow to act for them.",
    });
    expect(SYSTEM_SCOPE_DEFINITIONS).toContainEqual({
      id: "scope-weldall-delegate",
      key: DELEGATE_SCOPE_KEY,
      description: "Allow agents to act in your name.",
    });
    expect(isMachineOnlySystemScope(DELEGATIONS_SCOPE_KEY)).toBe(true);
    expect(isMachineOnlySystemScope(DELEGATE_SCOPE_KEY)).toBe(false);
  });

  it("creates missing system scopes and reruns without granting login", async () => {
    const grantsBefore = await db.emailScopeGrant.count({
      where: { scope: { key: LOGIN_SCOPE_KEY } },
    });

    await expect(
      db.$transaction(async (tx) => {
        await tx.emailScopeGrant.deleteMany({ where: { scope: { key: LOGIN_SCOPE_KEY } } });
        await tx.scope.deleteMany({ where: { key: LOGIN_SCOPE_KEY } });

        await ensureSystemScopes(tx, "system-scope-test-first");
        await ensureSystemScopes(tx, "system-scope-test-second");

        const scopes = await tx.scope.findMany({
          where: { key: { in: SYSTEM_SCOPE_DEFINITIONS.map(({ key }) => key) } },
          orderBy: { key: "asc" },
        });
        expect(scopes).toHaveLength(SYSTEM_SCOPE_DEFINITIONS.length);
        expect(scopes).toEqual(
          expect.arrayContaining(
            SYSTEM_SCOPE_DEFINITIONS.map((definition) =>
              expect.objectContaining({
                id: definition.id,
                key: definition.key,
                description: definition.description,
                isSystem: true,
                updatedBy: "system-scope-test-second",
              }),
            ),
          ),
        );
        await expect(
          tx.emailScopeGrant.count({ where: { scope: { key: LOGIN_SCOPE_KEY } } }),
        ).resolves.toBe(0);
        throw rollback;
      }),
    ).rejects.toBe(rollback);

    await expect(
      db.emailScopeGrant.count({ where: { scope: { key: LOGIN_SCOPE_KEY } } }),
    ).resolves.toBe(grantsBefore);
  });

  it.each(SYSTEM_SCOPE_DEFINITIONS.map(({ key }) => key))(
    "fails closed instead of promoting a user-created %s collision",
    async (key) => {
      await expect(
        db.$transaction(async (tx) => {
          await tx.emailScopeGrant.deleteMany({ where: { scope: { key } } });
          await tx.machineAllowedScope.deleteMany({ where: { scope: { key } } });
          await tx.resourceScope.deleteMany({ where: { scope: { key } } });
          await tx.scope.deleteMany({ where: { key } });
          await tx.scope.create({
            data: {
              key,
              description: "User-created collision.",
              createdBy: "system-scope-test",
              updatedBy: "system-scope-test",
            },
          });
          await expect(ensureSystemScopes(tx, "system-scope-test")).rejects.toThrow(
            `System scope collision for ${key}.`,
          );
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    },
  );

  it("keeps the production seed and deployment initializer idempotent without adding grants", async () => {
    await expect(
      db.$transaction(async (tx) => {
        const grantsBefore = await tx.emailScopeGrant.count({
          where: { scope: { key: LOGIN_SCOPE_KEY } },
        });
        const prisma = {
          $transaction: async (operation: (nested: Prisma.TransactionClient) => Promise<unknown>) =>
            operation(tx),
          groupProvider: { findMany: async () => [] },
          connector: tx.connector,
          encryptedValue: tx.encryptedValue,
        } as unknown as PrismaClient;

        await seedProduction(prisma);
        await seedProduction(prisma);
        await prepareProductionDatabase(prisma);
        await prepareProductionDatabase(prisma);

        await expect(
          tx.scope.count({ where: { key: LOGIN_SCOPE_KEY, isSystem: true } }),
        ).resolves.toBe(1);
        await expect(
          tx.emailScopeGrant.count({ where: { scope: { key: LOGIN_SCOPE_KEY } } }),
        ).resolves.toBe(grantsBefore);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
