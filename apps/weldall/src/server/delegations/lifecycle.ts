import { randomUUID } from "node:crypto";
import type { AgentDelegation } from "@prisma/client";
import { db, Prisma } from "@weldall/db";
import { ConnectorError } from "../connectors/errors";
import {
  askDirectories,
  assertAgentService,
  assertOpenRights,
  assertPersonHolds,
  confirmedModes,
  newestAccount,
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
import { canReturn, isOver, statusFilters, statusOf, validUntil } from "./state";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const OPEN_FOR = 15 * MINUTE;
const LIST_LIMIT = 200;

type DelegationStatus = ReturnType<typeof statusOf>;
export type PersonActor = DelegationActor & {
  email: string;
  /** When the session began with which they act. */
  signedInAt: Date;
};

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
  /** An administrator's halt stops all of it or some of its rights at the moment. */
  halted: "all" | "part" | null;
  /** Expired only because of a lowered `maxDays`: it works again once that is raised, unless ended. */
  canReturn: boolean;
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

/** What people and administrators are shown: also what is halted. */
export const shownDelegation = {
  machineClient: {
    select: { ...recordedDelegation.machineClient.select, agentHalts: { select: { id: true } } },
  },
  scopes: {
    include: {
      ...recordedDelegation.scopes.include,
      resource: {
        select: {
          ...recordedDelegation.scopes.include.resource.select,
          agentHalts: { select: { scopeId: true } },
        },
      },
    },
  },
} satisfies Prisma.AgentDelegationInclude;
type ShownDelegation = Prisma.AgentDelegationGetPayload<{ include: typeof shownDelegation }>;

/** How much of a delegation is halted now, by the same rule as check 1. */
export function haltOf({
  machineClient,
  scopes,
}: Pick<ShownDelegation, "machineClient" | "scopes">): DelegationView["halted"] {
  const halted = scopes.filter(({ scopeId, resource }) =>
    resource.agentHalts.some((halt) => halt.scopeId === null || halt.scopeId === scopeId),
  );
  if (machineClient.agentHalts.length || (halted.length && halted.length === scopes.length))
    return "all";
  return halted.length ? "part" : null;
}

async function viewOf(
  client: Prisma.TransactionClient,
  row: ShownDelegation,
  now: Date,
): Promise<DelegationView> {
  const state = statusOf(row, now);
  const earlier =
    state.status === "OPEN"
      ? await client.agentDelegation.findFirst({
          where: activeForAgent(row),
          include: recordedDelegation,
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
    service: { clientId: row.machineClient.clientId, name: row.machineClient.name },
    rights: [...rights.values()]
      .map(({ resource, scopes }) => ({
        resource,
        scopes: scopes.sort((left, right) => byText(left.key, right.key)),
      }))
      .sort((left, right) => byText(left.resource.name, right.resource.name)),
    openUntil: row.openUntil.toISOString(),
    expiresAt: validUntil(row).toISOString(),
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    replaces:
      earlier && statusOf(earlier, now).status === "ACTIVE"
        ? { expiresAt: validUntil(earlier).toISOString() }
        : null,
    halted: haltOf(row),
    canReturn: canReturn(row, now),
  };
}

/**
 * The account that stands behind the actor's session. A session from before the newest account was
 * linked may belong to whoever had the address earlier: what they allow would run with the rights
 * of the person who has it now.
 */
async function signedInAccount(
  client: Prisma.TransactionClient,
  actor: PersonActor,
): Promise<string> {
  const person = await client.user.findUnique({ where: { id: actor.id }, select: newestAccount });
  const account = person?.accounts[0];
  if (!account || actor.signedInAt < account.createdAt)
    throw new ConnectorError("sign_in_again", "Sign in to Weldall again to continue.", 401);
  return account.id;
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
  await signedInAccount(db, actor);

  const findOpened = async () => {
    const row = await db.agentDelegation.findUnique({
      where: {
        machineClientId_requestJti: { machineClientId: machine.id, requestJti: claims.jti },
      },
      include: shownDelegation,
    });
    if (row && row.ownerId !== actor.id)
      throw new ConnectorError("invalid_request", "The service used the id of this link before.");
    return row && viewOf(db, row, new Date());
  };
  const opened = await findOpened();
  if (opened) return opened;
  if (expired) throw requestExpired();

  await assertAgentService(db, machine.id, { rights: claims.rights, connectors: [] });
  const createdAt = new Date();
  const targets = await Promise.all(
    claims.rights.map((right) => assertOpenRights(db, { ...right, machine })),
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
            scopes.map(({ id: scopeId, says, mode }) => ({ resourceId, scopeId, says, mode })),
          ),
        },
      },
      include: shownDelegation,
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

function assertUndecided(row: RecordedDelegation, now: Date): void {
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
  const request = await db.agentDelegation.findFirst({
    where: { id, ownerId: actor.id },
    include: recordedDelegation,
  });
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
      tx.agentDelegation.findUniqueOrThrow({ where: { id }, include: shownDelegation });
    const row = await find();
    const now = new Date();
    assertUndecided(row, now);
    if (!person) {
      await endDelegationRow(tx, { row, actor, endedBy: "DECLINED", now });
      return viewOf(tx, await find(), now);
    }

    const ownerAccountId = await signedInAccount(tx, actor);
    const rights = delegatedRights(row);
    await assertAgentService(tx, row.machineClientId, { rights, connectors: [] });
    for (const right of rights)
      await assertOpenRights(tx, {
        ...right,
        machine: row.machineClient,
        confirmed: confirmedModes(row, right.resource),
      });
    await assertPersonHolds(
      tx,
      person,
      rights.flatMap(({ scopes }) => scopes),
    );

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
      data: {
        status: "ACTIVE",
        confirmedAt: now,
        ownerAccountId,
        directoryIds: [...person.rights.directories].flatMap(([directory, isActive]) =>
          isActive ? [directory] : [],
        ),
      },
    });
    await storeDelegationEvent(tx, { event: "granted", row, actor });
    return viewOf(tx, await find(), now);
  });
}

/**
 * Ends a delegation or an open request for its owner, an administrator or the service that runs
 * the agent. Ending what is over changes nothing and records nothing. What only a lowered `maxDays`
 * stops is not over: whoever ends it must not see it run again later.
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
      tx.agentDelegation.findFirst({ where: { id, ...own }, include: shownDelegation });
    const row = await find();
    if (!row) throw notFound();
    const now = new Date();
    if (isOver(row, now)) return viewOf(tx, row, now);
    await endDelegationRow(tx, { row, actor, endedBy: by, now });
    return viewOf(tx, (await find())!, now);
  });
}

/**
 * The newest delegations, those of the first filter before those of the next, from one state of
 * the database: nothing is listed twice or left out because it ends meanwhile.
 */
function listInOrder<T extends Prisma.AgentDelegationInclude, View>(input: {
  where: Prisma.AgentDelegationWhereInput;
  order: (filters: Awaited<ReturnType<typeof statusFilters>>) => Prisma.AgentDelegationWhereInput[];
  include: T;
  limit: number;
  view: (
    tx: Prisma.TransactionClient,
    row: Prisma.AgentDelegationGetPayload<{ include: T }>,
    now: Date,
  ) => View | Promise<View>;
}): Promise<View[]> {
  return db.$transaction(
    async (tx) => {
      const now = new Date();
      const views: View[] = [];
      for (const filter of input.order(await statusFilters(tx, now))) {
        const rows = await tx.agentDelegation.findMany({
          where: { AND: [input.where, filter] },
          include: input.include,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          take: input.limit - views.length,
        });
        for (const row of rows)
          views.push(
            await input.view(tx, row as Prisma.AgentDelegationGetPayload<{ include: T }>, now),
          );
      }
      return views;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** The person's own delegations: open and active ones first, then those that ended. */
export function listDelegationsForOwner(ownerId: string): Promise<DelegationView[]> {
  return listInOrder({
    where: { ownerId },
    order: ({ OPEN, ACTIVE, ENDED }) => [{ OR: [OPEN, ACTIVE] }, ENDED],
    include: shownDelegation,
    limit: LIST_LIMIT,
    view: viewOf,
  });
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
    expiresAt: validUntil(row).toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}

export interface MachineDelegationFilter {
  agentId?: string | undefined;
  personId?: string | undefined;
}

/**
 * The delegations that people gave to the agents of one service: active ones first, then open
 * requests, then what ended. `truncated` says that there are more than the list holds.
 */
export async function listDelegationsForMachine(
  machineId: string,
  { agentId, personId }: MachineDelegationFilter = {},
): Promise<{ delegations: MachineDelegation[]; truncated: boolean }> {
  const delegations = await listInOrder({
    where: {
      machineClientId: machineId,
      ...(agentId === undefined ? {} : { agentId }),
      ...(personId === undefined ? {} : { ownerId: personId }),
    },
    order: ({ OPEN, ACTIVE, ENDED }) => [ACTIVE, OPEN, ENDED],
    include: forMachine,
    limit: LIST_LIMIT + 1,
    view: (_tx, row, now) => machineView(row, now),
  });
  return {
    delegations: delegations.slice(0, LIST_LIMIT),
    truncated: delegations.length > LIST_LIMIT,
  };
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
