import { randomUUID } from "node:crypto";
import type { AgentDelegation } from "@prisma/client";
import { db, Prisma } from "@weldall/db";
import { ConnectorError } from "../connectors/errors";
import { errorForLog, logger } from "../observability/logger";
import {
  askDirectories,
  assertAgentService,
  assertOpenRights,
  assertPersonHolds,
  newestAccount,
  statusOf,
} from "./checks";
import {
  delegatedRights,
  endDelegationRow,
  recordedDelegation,
  storeDelegationEvent,
  type DelegationActor,
  type RecordedDelegation,
} from "./end";
import { verifyStartRequest } from "./start-request";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const OPEN_FOR = 15 * MINUTE;
const LIST_LIMIT = 200;

type DelegationStatus = ReturnType<typeof statusOf>;
export type PersonActor = DelegationActor & { email: string };

/** A delegation as the person sees it. Only they and the agent service know the title. */
export interface DelegationView extends DelegationStatus {
  id: string;
  title: string;
  agentId: string;
  service: { clientId: string; name: string };
  rights: {
    resource: { key: string; name: string; identifier: string };
    scopes: { key: string; says: string }[];
  }[];
  openUntil: string;
  expiresAt: string;
  confirmedAt: string | null;
  endedAt: string | null;
  /** While the request is open: the active delegation of the same agent that allowing it ends. */
  replaces: { expiresAt: string } | null;
}

/** A delegation as the machine API answers it to the service that runs the agent. */
export interface MachineDelegation extends DelegationStatus {
  id: string;
  agentId: string;
  /** The address only once the person confirmed: before that, only the service has named them. */
  person: { id: string; email?: string };
  rights: { resource: string; scopes: string[] }[];
  definitionHash: string;
  confirmedAt: string | null;
  expiresAt: string;
  endedAt: string | null;
}

const notFound = () => new ConnectorError("not_found", "Agent delegation not found.", 404);
const requestExpired = () =>
  new ConnectorError(
    "request_expired",
    "This request has expired. Ask the service that runs the agent for a new link.",
    410,
  );
const byText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** The active delegation of the same person, service and agent. The database allows only one. */
const activeForAgent = (row: Pick<AgentDelegation, "ownerId" | "machineClientId" | "agentId">) => ({
  ownerId: row.ownerId,
  machineClientId: row.machineClientId,
  agentId: row.agentId,
  status: "ACTIVE" as const,
});

async function viewOf(
  client: Prisma.TransactionClient,
  row: RecordedDelegation,
  now: Date,
): Promise<DelegationView> {
  const state = statusOf(row, now);
  const replaces =
    state.status === "OPEN"
      ? await client.agentDelegation.findFirst({
          where: { ...activeForAgent(row), expiresAt: { gt: now } },
          select: { expiresAt: true },
        })
      : null;
  const rights = new Map<string, DelegationView["rights"][number]>();
  for (const { resourceId, resource, scope, says } of row.scopes) {
    const { key, name, resourceIdentifier: identifier } = resource;
    const right = rights.get(resourceId) ?? { resource: { key, name, identifier }, scopes: [] };
    right.scopes.push({ key: scope.key, says });
    rights.set(resourceId, right);
  }
  return {
    id: row.id,
    ...state,
    title: row.title,
    agentId: row.agentId,
    service: row.machineClient,
    rights: [...rights.values()]
      .map(({ resource, scopes }) => ({
        resource,
        scopes: scopes.sort((left, right) => byText(left.key, right.key)),
      }))
      .sort((left, right) => byText(left.resource.name, right.resource.name)),
    openUntil: row.openUntil.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    replaces: replaces && { expiresAt: replaces.expiresAt.toISOString() },
  };
}

/**
 * Stores the request of a link that the person opened, or finds it again: a link stands for one
 * request, whatever became of it. It allows nothing until the person decides. No audit event,
 * because nothing was allowed or refused yet.
 */
export async function openDelegation(
  actor: PersonActor,
  requestJwt: string,
): Promise<DelegationView> {
  const { machine, claims, expired } = await verifyStartRequest(requestJwt);
  // Before anything is stored or shown: a forwarded link must not reveal whose agent it is about.
  if (claims.sub !== actor.id)
    throw new ConnectorError("forbidden", "This link was made for another person.", 403);

  const findOpened = async () => {
    const row = await db.agentDelegation.findUnique({
      where: {
        machineClientId_requestJti: { machineClientId: machine.id, requestJti: claims.jti },
      },
      include: recordedDelegation,
    });
    if (row && row.ownerId !== actor.id)
      throw new ConnectorError("invalid_request", "The service used the id of this link before.");
    return row && viewOf(db, row, new Date());
  };
  const opened = await findOpened();
  if (opened) return opened;
  if (expired) throw requestExpired();
  await removeOldDelegationsHourly();

  await assertAgentService(db, machine.id, claims.rights);
  const createdAt = new Date();
  const targets = await Promise.all(
    claims.rights.map((right) => assertOpenRights(db, { ...right, machine, now: createdAt })),
  );
  const person = await askDirectories(actor, "right_withdrawn", actor.requestId);
  await assertPersonHolds(
    db,
    person,
    claims.rights.flatMap(({ scopes }) => scopes),
  );

  // Fixed now, so that the person confirms the date they were shown.
  const days = Math.min(claims.days, ...targets.map(({ maxDays }) => maxDays));
  try {
    const row = await db.agentDelegation.create({
      data: {
        id: randomUUID(),
        ownerId: actor.id,
        machineClientId: machine.id,
        agentId: claims.agent.id,
        title: claims.agent.title,
        definitionHash: claims.agent.definition_hash,
        requestJti: claims.jti,
        createdAt,
        openUntil: new Date(createdAt.getTime() + OPEN_FOR),
        expiresAt: new Date(createdAt.getTime() + days * DAY),
        scopes: {
          create: targets.flatMap(({ id: resourceId, scopes }) =>
            scopes.map(({ id: scopeId, says }) => ({ resourceId, scopeId, says })),
          ),
        },
      },
      include: recordedDelegation,
    });
    return await viewOf(db, row, createdAt);
  } catch (error) {
    // The same link in a second tab was faster.
    const found =
      error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
        ? await findOpened()
        : null;
    if (!found) throw error;
    return found;
  }
}

function assertUndecided(row: AgentDelegation, now: Date): void {
  const { status, endedBy } = statusOf(row, now);
  if (status === "OPEN") return;
  if (row.status === "OPEN" && endedBy === "EXPIRED") throw requestExpired();
  throw new ConnectorError("conflict", "This request was already decided.", 409);
}

/**
 * The person's answer. Allowing checks everything again and replaces the active delegation of the
 * same agent, if there is one. Administrators cannot answer for anyone.
 */
export async function decideDelegation(
  actor: PersonActor,
  id: string,
  allow: boolean,
): Promise<DelegationView> {
  const request = await db.agentDelegation.findFirst({ where: { id, ownerId: actor.id } });
  if (!request) throw notFound();
  assertUndecided(request, new Date());
  // A no needs no directory: it must work while one is down.
  const person = allow ? await askDirectories(actor, "right_withdrawn", actor.requestId) : null;

  return db.$transaction(async (tx) => {
    // All of the agent's, in the order of their ids: requests that the person answers at the same
    // time decide one after the other, and each sees what the other left.
    await tx.$queryRaw`
      SELECT 1 FROM "AgentDelegation"
      WHERE "ownerId" = ${request.ownerId} AND "machineClientId" = ${request.machineClientId}
        AND "agentId" = ${request.agentId} AND "status" <> 'ENDED'
      ORDER BY "id" FOR NO KEY UPDATE`;
    const find = () =>
      tx.agentDelegation.findUniqueOrThrow({ where: { id }, include: recordedDelegation });
    const row = await find();
    const now = new Date();
    assertUndecided(row, now);
    if (!person) {
      await endDelegationRow(tx, { row, actor, endedBy: "DECLINED", now });
      return viewOf(tx, await find(), now);
    }

    const rights = delegatedRights(row);
    await assertAgentService(tx, row.machineClientId, rights);
    for (const right of rights)
      await assertOpenRights(tx, { ...right, machine: row.machineClient, now });
    await assertPersonHolds(
      tx,
      person,
      rights.flatMap(({ scopes }) => scopes),
    );
    const owner = await tx.user.findUnique({ where: { id: actor.id }, select: newestAccount });
    const ownerAccountId = owner?.accounts[0]?.id;
    if (!ownerAccountId)
      throw new ConnectorError("unauthorized", "Sign in to Weldall again to allow this.", 401);

    const earlier = await tx.agentDelegation.findMany({
      where: activeForAgent(row),
      include: recordedDelegation,
    });
    for (const replaced of earlier)
      await endDelegationRow(tx, {
        row: replaced,
        actor,
        endedBy: "REPLACED",
        replacedBy: id,
        now,
      });
    await tx.agentDelegation.update({
      where: { id },
      data: { status: "ACTIVE", confirmedAt: now, ownerAccountId },
    });
    await storeDelegationEvent(tx, { event: "granted", row, actor });
    return viewOf(tx, await find(), now);
  });
}

/**
 * Ends a delegation or an open request for its owner, an administrator or the service that runs
 * the agent. Ending what is over changes nothing and records nothing.
 */
export async function endDelegation(
  actor: DelegationActor,
  id: string,
  by: "OWNER" | "ADMIN" | "SERVICE",
): Promise<DelegationView> {
  const own = {
    OWNER: { ownerId: actor.id },
    ADMIN: {},
    SERVICE: { machineClientId: actor.id },
  }[by];
  return db.$transaction(async (tx) => {
    const find = () =>
      tx.agentDelegation.findFirst({ where: { id, ...own }, include: recordedDelegation });
    const row = await find();
    if (!row) throw notFound();
    const now = new Date();
    if (statusOf(row, now).status === "ENDED") return viewOf(tx, row, now);
    await endDelegationRow(tx, { row, actor, endedBy: by, now });
    return viewOf(tx, (await find())!, now);
  });
}

/** The person's own delegations: open and active ones first, then those that ended. */
export async function listDelegationsForOwner(ownerId: string): Promise<DelegationView[]> {
  const now = new Date();
  const live = {
    OR: [
      { status: "OPEN" as const, openUntil: { gt: now } },
      { status: "ACTIVE" as const, expiresAt: { gt: now } },
    ],
  };
  const list = (where: Prisma.AgentDelegationWhereInput, take: number) =>
    db.agentDelegation.findMany({
      where: { ownerId, ...where },
      include: recordedDelegation,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take,
    });
  const running = await list(live, LIST_LIMIT);
  const ended = await list({ NOT: live }, LIST_LIMIT - running.length);
  return Promise.all([...running, ...ended].map((row) => viewOf(db, row, now)));
}

const forMachine = {
  ...recordedDelegation,
  owner: { select: { id: true, email: true, emailVerified: true } },
} satisfies Prisma.AgentDelegationInclude;

function machineView(
  row: Prisma.AgentDelegationGetPayload<{ include: typeof forMachine }>,
  now: Date,
): MachineDelegation {
  const { id, email, emailVerified } = row.owner;
  return {
    id: row.id,
    agentId: row.agentId,
    ...statusOf(row, now),
    person: { id, ...(row.confirmedAt && emailVerified ? { email } : {}) },
    rights: delegatedRights(row),
    definitionHash: row.definitionHash,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}

/** The delegations that people gave to the agents of one service, newest first. */
export async function listDelegationsForMachine(
  machineId: string,
  agentId?: string,
): Promise<MachineDelegation[]> {
  await removeOldDelegationsHourly();
  const rows = await db.agentDelegation.findMany({
    where: { machineClientId: machineId, ...(agentId === undefined ? {} : { agentId }) },
    include: forMachine,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: LIST_LIMIT,
  });
  const now = new Date();
  return rows.map((row) => machineView(row, now));
}

export async function getDelegationForMachine(
  machineId: string,
  id: string,
): Promise<MachineDelegation> {
  const row = await db.agentDelegation.findFirst({
    where: { id, machineClientId: machineId },
    include: forMachine,
  });
  if (!row) throw notFound();
  return machineView(row, new Date());
}

/**
 * Removes what ended or expired 90 days ago and requests that nobody answered. The audit keeps its
 * records.
 */
export async function removeOldDelegations(now = new Date()): Promise<void> {
  const old = { lt: new Date(now.getTime() - 90 * DAY) };
  await db.agentDelegation.deleteMany({
    where: {
      OR: [
        { status: "OPEN", createdAt: { lt: new Date(now.getTime() - DAY) } },
        { status: "ACTIVE", expiresAt: old },
        { status: "ENDED", endedAt: old },
      ],
    },
  });
}

let lastRemoval = 0;

/** Weldall has no scheduler, so the calls that happen anyway clean up, once an hour per process. */
async function removeOldDelegationsHourly(): Promise<void> {
  if (Date.now() - lastRemoval < HOUR) return;
  lastRemoval = Date.now();
  try {
    await removeOldDelegations();
  } catch (error) {
    logger.error(
      { event: "agent_delegation.cleanup_failed", error: errorForLog(error) },
      "Removing old agent delegations failed",
    );
  }
}
