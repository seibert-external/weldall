import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

const server = process.env.OIDC_TEST_SERVER_URL;
if (process.env.CI && process.env.CI !== "false" && !server)
  throw new Error("OIDC_TEST_SERVER_URL is required in CI; migration tests must not skip.");
const root = fileURLToPath(new URL("../../../", import.meta.url));

function deployMigrations(databaseUrl: string, schema = "prisma/schema.prisma") {
  execFileSync(
    "pnpm",
    ["--filter", "@weldall/db", "exec", "prisma", "migrate", "deploy", "--schema", schema],
    { cwd: root, env: { ...process.env, POSTGRES_URL: databaseUrl }, stdio: "pipe" },
  );
}
// Deploys only the migrations matching `include`, to leave the database as an earlier release did.
function withMigrationSubset(
  include: (migration: string) => boolean,
  run: (schema: string) => void,
) {
  const workspace = fileURLToPath(
    new URL(`../../../.tmp-prisma-prior-migrations-${randomUUID()}/`, import.meta.url),
  );
  try {
    const migrations = `${workspace}/prisma/migrations`;
    mkdirSync(migrations, { recursive: true });
    cpSync(`${root}/packages/db/prisma/schema.prisma`, `${workspace}/prisma/schema.prisma`);
    cpSync(
      `${root}/packages/db/prisma/migrations/migration_lock.toml`,
      `${migrations}/migration_lock.toml`,
    );
    for (const entry of readdirSync(`${root}/packages/db/prisma/migrations`, {
      withFileTypes: true,
    }))
      if (entry.isDirectory() && include(entry.name))
        cpSync(
          `${root}/packages/db/prisma/migrations/${entry.name}`,
          `${migrations}/${entry.name}`,
          {
            recursive: true,
          },
        );
    run(`${workspace}/prisma/schema.prisma`);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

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
      const connector = await upgrade.connector.create({
        data: {
          key: "microsoft-365",
          name: "Microsoft 365",
          providerType: "microsoft",
          providerConfig: {},
          envelopeProvider: "LOCAL_ENV",
          leaseMaxDays: 90,
          createdBy: "test",
          updatedBy: "test",
        },
      });
      const connection = await upgrade.connection.create({
        data: {
          ownerId: owner.id,
          connectorId: connector.id,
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
