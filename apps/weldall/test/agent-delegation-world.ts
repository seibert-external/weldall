import { randomUUID } from "node:crypto";
import {
  db,
  DELEGATE_SCOPE_KEY,
  DELEGATIONS_SCOPE_KEY,
  LOGIN_SCOPE_KEY,
  type Prisma,
} from "@weldall/db";
import {
  AGENT_DELEGATION_GRANT,
  createDpopProof,
  DELEGATION_ASSERTION_TYP,
  generateEs256KeyPair,
  PRIVATE_KEY_JWT_ASSERTION_TYPE,
  type DpopKeyPair,
} from "@weldall/sdk";
import { importJWK, SignJWT } from "jose";
import type { AuditWriter } from "../src/server/audit/service.js";
import { WELDALL_ISSUER, WELDALL_TOKEN_ENDPOINT } from "../src/server/oauth/constants.js";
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
            delegationMode: "READ" as const,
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
            keys.map((key) => ({
              resourceId,
              scopeId: scopes[key]!,
              says: `Read with ${key}`,
              mode: "READ" as const,
            })),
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

export interface GrantInput {
  service: TestMachine;
  delegationId: string;
  resource: string;
  scopes: string[];
  runId?: string;
  runKey?: DpopKeyPair;
  /** Replaces or, with undefined, removes claims of the assertion. */
  claims?: Record<string, unknown>;
  /** Replaces the `typ` of the assertion. */
  typ?: string;
  /** Signs the assertion instead of the machine's key. */
  signedBy?: DpopKeyPair;
}

/** The client assertion that an agent service signs for one run. */
export async function signGrantAssertion(input: GrantInput, runKey: DpopKeyPair) {
  const now = Math.floor(Date.now() / 1_000);
  const claims: Record<string, unknown> = {
    iss: input.service.clientId,
    sub: input.service.clientId,
    aud: WELDALL_ISSUER,
    iat: now,
    exp: now + 60,
    jti: randomUUID(),
    cnf: { jkt: runKey.jkt },
    weldall_delegation: input.delegationId,
    weldall_run_id: input.runId ?? "run-42",
    weldall_definition_hash: "a".repeat(64),
    resource: input.resource,
    scope: input.scopes.join(" "),
    ...input.claims,
  };
  for (const [name, value] of Object.entries(claims)) if (value === undefined) delete claims[name];
  return new SignJWT(claims)
    .setProtectedHeader({
      alg: "ES256",
      typ: input.typ ?? DELEGATION_ASSERTION_TYP,
      kid: "current",
    })
    .sign(await importJWK((input.signedBy ?? input.service.key).privateJwk, "ES256"));
}

/** A token request with an assertion, by default the one for agents. */
export async function tokenRequest(input: {
  clientId: string;
  assertion: string;
  proofKey: DpopKeyPair;
  proof?: string;
  form?: Record<string, string>;
  headers?: Record<string, string>;
}) {
  const proof =
    input.proof ??
    (await createDpopProof({ ...input.proofKey, method: "POST", url: WELDALL_TOKEN_ENDPOINT }));
  return new Request(WELDALL_TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      dpop: proof,
      ...input.headers,
    },
    body: new URLSearchParams({
      grant_type: AGENT_DELEGATION_GRANT,
      client_id: input.clientId,
      client_assertion_type: PRIVATE_KEY_JWT_ASSERTION_TYPE,
      client_assertion: input.assertion,
      ...input.form,
    }),
  });
}

/** What an agent service gets for one run: the token, or the refusal as it sees it. */
export async function requestGrant(input: GrantInput, auditWriter?: AuditWriter) {
  const { tokenFacade, tokenFacadeWithAuditWriter } = await import("../src/server/oauth/facade.js");
  const runKey = input.runKey ?? (await generateEs256KeyPair());
  const request = await tokenRequest({
    clientId: input.service.clientId,
    assertion: await signGrantAssertion(input, runKey),
    proofKey: runKey,
  });
  return readGrant(
    await (auditWriter ? tokenFacadeWithAuditWriter(request, auditWriter) : tokenFacade(request)),
  );
}

export async function readGrant(response: Response) {
  const body = (await response.json()) as Record<string, unknown>;
  return {
    status: response.status,
    reason: response.headers.get("x-weldall-error"),
    retryAfter: response.headers.get("retry-after"),
    error: body.error,
    description: body.error_description,
    idJag: body.access_token as string | undefined,
    body,
  };
}
