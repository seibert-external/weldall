import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));

/** Deploys the migrations of `schema` (the repository's by default) to the database at `databaseUrl`. */
export function deployMigrations(databaseUrl: string, schema = "prisma/schema.prisma") {
  execFileSync(
    "pnpm",
    ["--filter", "@weldall/db", "exec", "prisma", "migrate", "deploy", "--schema", schema],
    { cwd: root, env: { ...process.env, POSTGRES_URL: databaseUrl }, stdio: "pipe" },
  );
}
// Deploys only the migrations matching `include` into a throwaway workspace so a test can
// reproduce the database state an earlier release left behind before upgrading it.
export function withMigrationSubset(
  include: (migration: string) => boolean,
  run: (schema: string) => void,
) {
  const workspace = fileURLToPath(
    new URL(`../../../.tmp-prisma-prior-migrations-${randomUUID()}/`, import.meta.url),
  );
  try {
    const prisma = `${workspace}/prisma`;
    const migrations = `${prisma}/migrations`;
    mkdirSync(migrations, { recursive: true });
    cpSync(`${root}/packages/db/prisma/schema.prisma`, `${prisma}/schema.prisma`);
    cpSync(
      `${root}/packages/db/prisma/migrations/migration_lock.toml`,
      `${migrations}/migration_lock.toml`,
    );
    const selectedMigrations = readdirSync(`${root}/packages/db/prisma/migrations`, {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory() && include(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const name of selectedMigrations)
      cpSync(`${root}/packages/db/prisma/migrations/${name}`, `${migrations}/${name}`, {
        recursive: true,
      });
    run(`${prisma}/schema.prisma`);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}
