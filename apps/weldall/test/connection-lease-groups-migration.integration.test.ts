import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { deployMigrations, withMigrationSubset } from "./migrations.js";

const server = process.env.OIDC_TEST_SERVER_URL;
if (process.env.CI && process.env.CI !== "false" && !server)
  throw new Error("OIDC_TEST_SERVER_URL is required in CI; migration tests must not skip.");

describe.skipIf(!server)("connection lease groups migration (isolated real PostgreSQL)", () => {
  it("gives a lease stored before 0033 its own id as its group", async () => {
    const name = `weldall_lease_groups_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(server!);
    url.pathname = `/${name}`;
    execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE "${name}"`]);
    const upgrade = new PrismaClient({ datasourceUrl: url.toString() });
    try {
      withMigrationSubset(
        (migration) => migration < "0033_",
        (schema) => deployMigrations(url.toString(), schema),
      );
      const owner = await upgrade.user.create({
        data: { id: randomUUID(), name: "Anna", email: "anna@example.com", emailVerified: true },
      });
      const connectorId = randomUUID();
      // The client already writes delegationServices, which this schema lacks.
      await upgrade.$executeRaw`
        INSERT INTO "Connector" ("id", "key", "name", "providerType", "providerConfig",
          "envelopeProvider", "leaseMaxDays", "createdBy", "updatedBy", "updatedAt")
        VALUES (${connectorId}, 'microsoft-365', 'Microsoft 365', 'microsoft', '{}', 'LOCAL_ENV',
          90, 'test', 'test', now())`;
      const connection = await upgrade.connection.create({
        data: {
          ownerId: owner.id,
          connectorId,
          name: "work",
          accountId: "work",
          accountName: "anna@example.com",
          providerSelection: {},
          providerGrant: {},
        },
      });
      const machine = await upgrade.machineClient.create({
        data: {
          clientId: "automations",
          name: "automations",
          createdBy: "test",
          updatedBy: "test",
        },
      });
      const id = randomUUID();
      // The client already knows groupId, which this schema lacks: write the row as 0032 had it.
      await upgrade.$executeRaw`
        INSERT INTO "ConnectionLease" ("id", "connectionId", "ownerId", "machineClientId",
          "automationId", "title", "fileHash", "calls", "status", "confirmBy", "days")
        VALUES (${id}, ${connection.id}, ${owner.id}, ${machine.id}, 'finance/open-invoices',
          'Open invoices', ${"0".repeat(64)}, '[]'::jsonb, 'ACTIVE', now(), 90)`;
      deployMigrations(url.toString());
      expect(await upgrade.connectionLease.findUniqueOrThrow({ where: { id } })).toMatchObject({
        id,
        groupId: id,
      });
    } finally {
      await upgrade.$disconnect();
      execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE "${name}"`]);
    }
  });
});
