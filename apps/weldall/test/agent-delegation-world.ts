import { randomUUID } from "node:crypto";
import {
  db,
  DELEGATE_SCOPE_KEY,
  DELEGATIONS_SCOPE_KEY,
  LOGIN_SCOPE_KEY,
  type Prisma,
} from "@weldall/db";
import {
  createTestMachine,
  prepareMachineApiEnvironment,
  type TestMachine,
} from "./machine-api-client.js";

const DAY = 86_400_000;

export interface TestResource {
  id: string;
  key: string;
  identifier: string;
  authorizationServer: string;
  downstreamClientId: string;
  /** Scope ids by key. */
  scopes: Record<string, string>;
}

export interface TestPerson {
  id: string;
  email: string;
  accountId: string;
}

export type DelegationWorld = Awaited<ReturnType<typeof createDelegationWorld>>;

/**
 * People, agent services and resources of one test file, with names no other run uses. Everything
 * an administrator has to open is open, so that each test closes only what it is about.
 */
export async function createDelegationWorld(name: string) {
  const prefix = `${name}-${randomUUID().slice(0, 8)}`;
  const adminId = `${prefix}-admin`;
  await prepareMachineApiEnvironment(prefix, adminId);
  const createdBy = { createdBy: adminId, updatedBy: adminId };

  async function resource(
    service: string,
    options: {
      scopes: string[];
      agentServices: string[];
      maxDays?: number | null;
    },
  ): Promise<TestResource> {
    const key = `${prefix}-${service}`;
    const authorizationServer = `https://${key}.example.com`;
    const created = await db.downstreamResource.create({
      data: {
        key,
        name: `Service ${service}`,
        resourceIdentifier: `${authorizationServer}/api`,
        authorizationServer,
        downstreamClientId: `weldall-cli-at-${key}`,
        delegationMaxDays: options.maxDays === undefined ? 90 : options.maxDays,
        delegationServices: options.agentServices,
        ...createdBy,
        scopes: {
          create: options.scopes.map((scope) => ({
            delegationSays: `Read with ${scope}`,
            scope: {
              create: { key: `${prefix}:${scope}`, description: scope, ...createdBy },
            },
          })),
        },
      },
      include: { scopes: { include: { scope: true } } },
    });
    return {
      id: created.id,
      key,
      identifier: created.resourceIdentifier,
      authorizationServer,
      downstreamClientId: created.downstreamClientId,
      scopes: Object.fromEntries(created.scopes.map(({ scope }) => [scope.key, scope.id])),
    };
  }

  async function person(
    first: string,
    scopeKeys: string[],
    system = [LOGIN_SCOPE_KEY, DELEGATE_SCOPE_KEY],
  ): Promise<TestPerson> {
    const id = `${prefix}-${first}`;
    const email = `${first}-${prefix}@example.com`;
    const accountId = randomUUID();
    await db.user.create({
      data: {
        id,
        name: first,
        email,
        emailVerified: true,
        accounts: {
          create: {
            id: accountId,
            issuer: "https://id.example.com",
            providerAccountId: id,
            providerId: randomUUID(),
          },
        },
      },
    });
    await grant(email, [...system, ...scopeKeys]);
    return { id, email, accountId };
  }

  async function grant(normalizedEmail: string, scopeKeys: string[]) {
    const scopes = await db.scope.findMany({ where: { key: { in: scopeKeys } } });
    const assignment = await db.emailScopeAssignment.upsert({
      where: { normalizedEmail },
      create: { normalizedEmail, ...createdBy },
      update: {},
    });
    await db.emailScopeGrant.createMany({
      data: scopes.map(({ id: scopeId }) => ({
        assignmentId: assignment.id,
        scopeId,
        createdBy: adminId,
      })),
      skipDuplicates: true,
    });
  }

  async function withdraw(email: string, scopeKey: string) {
    await db.emailScopeGrant.deleteMany({
      where: { assignment: { normalizedEmail: email }, scope: { key: scopeKey } },
    });
  }

  function agentService(service: string, scopeKeys = [DELEGATIONS_SCOPE_KEY as string]) {
    return createTestMachine({ clientId: `${prefix}-${service}`, actorId: adminId, scopeKeys });
  }

  /** A delegation as the confirmation leaves it, unless `data` says otherwise. */
  async function delegation(input: {
    owner: TestPerson;
    service: TestMachine;
    rights: { resource: TestResource; scopes: string[] }[];
    data?: Partial<Prisma.AgentDelegationUncheckedCreateInput>;
  }) {
    const id = randomUUID();
    const createdAt = input.data?.createdAt ?? new Date();
    await db.agentDelegation.create({
      data: {
        id,
        ownerId: input.owner.id,
        machineClientId: input.service.id,
        agentId: `agent-${id.slice(0, 8)}`,
        title: "Private title of the agent",
        definitionHash: "a".repeat(64),
        requestJti: randomUUID(),
        status: "ACTIVE",
        createdAt,
        openUntil: new Date(new Date(createdAt).getTime() + 15 * 60_000),
        expiresAt: new Date(new Date(createdAt).getTime() + 30 * DAY),
        confirmedAt: createdAt,
        ownerAccountId: input.owner.accountId,
        ...input.data,
        scopes: {
          create: input.rights.flatMap(({ resource: { id: resourceId, scopes }, scopes: keys }) =>
            keys.map((key) => ({ resourceId, scopeId: scopes[key]!, says: `Read with ${key}` })),
          ),
        },
      },
    });
    return id;
  }

  /** Every audit row of a delegation, oldest first. */
  const history = (delegationId: string) =>
    db.auditEvent.findMany({
      where: { delegationId },
      orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    });

  async function remove() {
    const starts = { startsWith: prefix };
    const delegations = await db.agentDelegation.findMany({
      where: { machineClient: { clientId: starts } },
      select: { id: true },
    });
    await db.auditEvent.deleteMany({
      where: {
        OR: [
          { actorId: starts },
          { clientId: starts },
          { delegationId: { in: delegations.map(({ id }) => id) } },
        ],
      },
    });
    await db.agentHalt.deleteMany({ where: { createdBy: adminId } });
    await db.user.deleteMany({ where: { id: starts } });
    await db.machineClient.deleteMany({ where: { clientId: starts } });
    await db.emailScopeAssignment.deleteMany({ where: { createdBy: adminId } });
    await db.downstreamResource.deleteMany({ where: { key: starts } });
    await db.scope.deleteMany({ where: { key: starts } });
  }

  return {
    prefix,
    adminId,
    scope: (key: string) => `${prefix}:${key}`,
    resource,
    person,
    grant,
    withdraw,
    agentService,
    delegation,
    history,
    remove,
  };
}

/** Stops an agent service, a resource or one right the way an administrator does. */
export async function halt(
  createdBy: string,
  target: { machineClientId?: string; resourceId?: string; scopeId?: string },
) {
  const id = randomUUID();
  await db.agentHalt.create({ data: { id, createdBy, ...target } });
  return () => db.agentHalt.delete({ where: { id } });
}

/** Runs the check inside a transaction that changes something first and always rolls back. */
export async function whileChanged<T>(
  change: (tx: Prisma.TransactionClient) => Promise<unknown>,
  check: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const rollback = new Error("roll back");
  let result: { value: T } | undefined;
  await db
    .$transaction(async (tx) => {
      await change(tx);
      result = { value: await check(tx) };
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  return result!.value;
}
