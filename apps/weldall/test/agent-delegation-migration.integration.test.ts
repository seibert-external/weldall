import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@prisma/client";
import { deployMigrations, withMigrationSubset } from "./migrations.js";

const server = process.env.OIDC_TEST_SERVER_URL;
if (process.env.CI && process.env.CI !== "false" && !server)
  throw new Error("OIDC_TEST_SERVER_URL is required in CI; migration tests must not skip.");

const day = 86_400_000;

describe.skipIf(!server)("agent delegations migration (isolated real PostgreSQL)", () => {
  const name = `weldall_agent_delegations_${randomUUID().replaceAll("-", "")}`;
  let upgrade: PrismaClient;

  beforeAll(async () => {
    const url = new URL(server!);
    url.pathname = `/${name}`;
    execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE "${name}"`]);
    upgrade = new PrismaClient({ datasourceUrl: url.toString() });
    withMigrationSubset(
      (migration) => migration < "0036_",
      (schema) => deployMigrations(url.toString(), schema),
    );
    await upgrade.user.create({
      data: { id: "usr_alice", name: "Alice", email: "alice@example.com", emailVerified: true },
    });
    await upgrade.machineClient.create({
      data: {
        id: "machine",
        clientId: "agent-runner",
        name: "Agent runner",
        createdBy: "test",
        updatedBy: "test",
      },
    });
    await upgrade.scope.create({
      data: {
        id: "scope",
        key: "goals:read",
        description: "Read goals",
        createdBy: "test",
        updatedBy: "test",
      },
    });
    // The client already knows the new columns, which this schema lacks: write as 0035 had it.
    await upgrade.$executeRaw`
      INSERT INTO "DownstreamResource" ("id", "key", "name", "resourceIdentifier",
        "authorizationServer", "downstreamClientId", "updatedAt", "createdBy", "updatedBy")
      VALUES ('resource', 'goals', 'Goals', 'https://goals.example.com/api',
        'https://goals.example.com', 'weldall-cli-at-goals', now(), 'test', 'test')`;
    await upgrade.$executeRaw`
      INSERT INTO "ResourceScope" ("resourceId", "scopeId") VALUES ('resource', 'scope')`;
    await upgrade.$executeRaw`
      INSERT INTO "Connector" ("id", "key", "name", "providerType", "providerConfig",
        "envelopeProvider", "updatedAt", "createdBy", "updatedBy")
      VALUES ('connector', 'google', 'Google Workspace', 'google', '{}', 'LOCAL_ENV', now(),
        'test', 'test')`;
    await upgrade.$executeRaw`
      INSERT INTO "Connection" ("id", "ownerId", "connectorId", "name", "accountId", "accountName",
        "providerSelection", "providerGrant", "updatedAt")
      VALUES ('connection', 'usr_alice', 'connector', 'work', 'alice', 'alice@example.com', '{}',
        '{}', now())`;
    await upgrade.$executeRaw`
      INSERT INTO "AuditEvent" ("id", "eventType", "actorType", "actorId", "requestId", "outcome", "metadata")
      VALUES ('event', 'login.succeeded', 'user', 'usr_alice', 'request', 'success', '{}')`;
    deployMigrations(url.toString());
  }, 60_000);

  afterAll(async () => {
    await upgrade.$disconnect();
    execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE "${name}"`]);
  });

  const createdAt = new Date("2027-01-01T00:00:00.000Z");
  const delegation = (
    overrides: Partial<Prisma.AgentDelegationUncheckedCreateInput> = {},
  ): Prisma.AgentDelegationUncheckedCreateInput => ({
    id: randomUUID(),
    ownerId: "usr_alice",
    machineClientId: "machine",
    agentId: randomUUID(),
    title: "Monday report",
    definitionHash: "0".repeat(64),
    requestJti: randomUUID(),
    openUntil: new Date(createdAt.getTime() + 15 * 60_000),
    expiresAt: new Date(createdAt.getTime() + 365 * day),
    createdAt,
    ...overrides,
  });
  const active = { status: "ACTIVE", confirmedAt: createdAt, ownerAccountId: "account" } as const;
  const ended = { status: "ENDED", endedAt: createdAt, endedBy: "OWNER" } as const;
  const create = (overrides?: Partial<Prisma.AgentDelegationUncheckedCreateInput>) =>
    upgrade.agentDelegation.create({ data: delegation(overrides) });

  it("keeps what was stored and opens nothing", async () => {
    await expect(
      upgrade.downstreamResource.findUniqueOrThrow({
        where: { id: "resource" },
        include: { scopes: true },
      }),
    ).resolves.toMatchObject({
      key: "goals",
      delegationMaxDays: null,
      delegationServices: [],
      delegationFull: false,
      delegationNarrowedBy: [],
      delegationExcept: [],
      scopes: [{ scopeId: "scope", delegationMode: null, delegationSays: null }],
    });
    await expect(
      upgrade.connector.findUniqueOrThrow({ where: { id: "connector" } }),
    ).resolves.toMatchObject({
      key: "google",
      delegationMaxDays: null,
      delegationServices: [],
      delegationExcept: [],
    });
    await expect(
      upgrade.auditEvent.findUniqueOrThrow({ where: { id: "event" } }),
    ).resolves.toMatchObject({ actorId: "usr_alice", delegationId: null, runId: null });
  });

  it("allows one active delegation per person, service and agent", async () => {
    const first = await create({ agentId: "report", ...active });
    await expect(create({ agentId: "report", ...active })).rejects.toMatchObject({ code: "P2002" });
    // Requests and history stand beside it.
    await create({ agentId: "report" });
    await create({ agentId: "report", ...ended });
    await upgrade.agentDelegation.update({ where: { id: first.id }, data: ended });
    await create({ agentId: "report", ...active });
  });

  it("opens each signed request once", async () => {
    await create({ requestJti: "request" });
    await expect(create({ requestJti: "request" })).rejects.toMatchObject({ code: "P2002" });
  });

  it("allows 365 days and no more", async () => {
    await create();
    await expect(
      create({ expiresAt: new Date(createdAt.getTime() + 365 * day + 1) }),
    ).rejects.toThrow("AgentDelegation_expiry");
    const saved = { data: { delegationMaxDays: 365 } };
    await upgrade.downstreamResource.update({ where: { id: "resource" }, ...saved });
    await upgrade.connector.update({ where: { id: "connector" }, ...saved });
    for (const delegationMaxDays of [0, 366]) {
      const data = { delegationMaxDays };
      await expect(
        upgrade.downstreamResource.update({ where: { id: "resource" }, data }),
      ).rejects.toThrow("DownstreamResource_delegationMaxDays");
      await expect(upgrade.connector.update({ where: { id: "connector" }, data })).rejects.toThrow(
        "Connector_delegationMaxDays",
      );
    }
  });

  it("refuses states that contradict themselves", async () => {
    for (const [constraint, overrides] of [
      ["AgentDelegation_active_is_confirmed", { ...active, confirmedAt: null }],
      ["AgentDelegation_active_is_confirmed", { ...active, ownerAccountId: null }],
      ["AgentDelegation_end_is_complete", { status: "ENDED" }],
      ["AgentDelegation_end_is_complete", { ...ended, endedBy: null }],
      ["AgentDelegation_end_is_complete", { endedAt: createdAt, endedBy: "OWNER" }],
    ] as const)
      await expect(create(overrides), constraint).rejects.toThrow(constraint);
  });

  it("halts a service, a connector, a resource or one of its scopes, each once", async () => {
    const halt = (target: Omit<Prisma.AgentHaltUncheckedCreateInput, "id" | "createdBy">) =>
      upgrade.agentHalt.create({ data: { id: randomUUID(), createdBy: "admin", ...target } });
    const targets = [
      { machineClientId: "machine" },
      { connectorId: "connector" },
      { resourceId: "resource" },
      { resourceId: "resource", scopeId: "scope" },
    ];
    for (const target of targets) await halt(target);
    for (const target of targets)
      await expect(halt(target)).rejects.toMatchObject({ code: "P2002" });
    for (const target of [
      {},
      { scopeId: "scope" },
      { machineClientId: "machine", resourceId: "resource" },
      { machineClientId: "machine", scopeId: "scope" },
      { connectorId: "connector", machineClientId: "machine" },
      { connectorId: "connector", resourceId: "resource" },
      { connectorId: "connector", scopeId: "scope" },
    ])
      await expect(halt(target)).rejects.toThrow("AgentHalt_target");
  });

  const event = (eventType: string, actorType: string, delegationId = "delegation") =>
    upgrade.auditEvent.create({
      data: {
        eventType,
        actorType,
        actorId: "usr_alice",
        requestId: "request",
        outcome: "success",
        metadata: {},
        delegationId,
        runId: "run-42",
      },
    });

  it("records agents and their events", async () => {
    for (const eventType of [
      "id_jag.issued",
      "agent_delegation.granted",
      "agent_delegation.declined",
      "agent_delegation.ended",
      "agent_halt.set",
      "agent_halt.lifted",
      // One of the oldest and one of the newest names before this migration.
      "machine_token.issued",
      "audit.viewed",
    ])
      await event(eventType, "agent");
    await expect(event("agent_delegation.suspended", "agent")).rejects.toThrow(
      "AuditEvent_event_type",
    );
    await expect(event("id_jag.issued", "robot")).rejects.toThrow("AuditEvent_actor_type");
  });

  it("never loses a halt with what it stops", async () => {
    await upgrade.agentHalt.deleteMany();
    const halt = { createdBy: "admin" };
    await upgrade.agentHalt.createMany({
      data: [
        { ...halt, id: "halted-machine", machineClientId: "machine" },
        { ...halt, id: "halted-right", resourceId: "resource", scopeId: "scope" },
        { ...halt, id: "halted-connector", connectorId: "connector" },
      ],
    });
    await upgrade.resourceScope.deleteMany({ where: { resourceId: "resource" } });
    for (const deletion of [
      () => upgrade.machineClient.delete({ where: { id: "machine" } }),
      () => upgrade.downstreamResource.delete({ where: { id: "resource" } }),
      () => upgrade.scope.delete({ where: { id: "scope" } }),
      () =>
        upgrade.$transaction([
          upgrade.connection.deleteMany({ where: { connectorId: "connector" } }),
          upgrade.connector.delete({ where: { id: "connector" } }),
        ]),
    ])
      await expect(deletion()).rejects.toMatchObject({ code: "P2003" });
    await expect(upgrade.agentHalt.deleteMany()).resolves.toEqual({ count: 3 });
  });

  it("keeps what an agent lost with a connection, and nothing of a deleted connector", async () => {
    const chosen = { connectorId: "connector", connectionId: "connection" };
    const { id } = await create({ connections: { create: { id: randomUUID(), ...chosen } } });
    const connections = () =>
      upgrade.agentDelegationConnection.findMany({
        where: { delegationId: id },
        select: { connectorId: true, connectionId: true },
      });
    await expect(
      upgrade.agentDelegationConnection.create({
        data: { id: randomUUID(), delegationId: id, ...chosen },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
    await upgrade.connection.delete({ where: { id: "connection" } });
    await expect(connections()).resolves.toEqual([
      { connectorId: "connector", connectionId: null },
    ]);
    await upgrade.connector.delete({ where: { id: "connector" } });
    await expect(connections()).resolves.toEqual([]);
    await expect(upgrade.agentDelegation.count({ where: { id } })).resolves.toBe(1);
  });

  it("removes a delegation with its person or service and a right with its scope", async () => {
    const { id } = await create({
      scopes: {
        create: { resourceId: "resource", scopeId: "scope", says: "Read goals", mode: "READ" },
      },
    });
    await event("agent_delegation.granted", "user", id);
    // Saving a resource recreates these rows: a delegation must not depend on them.
    await upgrade.resourceScope.deleteMany({ where: { resourceId: "resource" } });
    await expect(upgrade.agentDelegationScope.count({ where: { delegationId: id } })).resolves.toBe(
      1,
    );
    await upgrade.scope.delete({ where: { id: "scope" } });
    await expect(
      upgrade.agentDelegation.findUniqueOrThrow({ where: { id }, include: { scopes: true } }),
    ).resolves.toMatchObject({ scopes: [] });
    await upgrade.machineClient.delete({ where: { id: "machine" } });
    await expect(upgrade.agentDelegation.count()).resolves.toBe(0);
    await expect(upgrade.auditEvent.count({ where: { delegationId: id } })).resolves.toBe(1);
  });
});
