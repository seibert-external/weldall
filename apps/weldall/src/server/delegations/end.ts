import { randomUUID } from "node:crypto";
import type { AgentDelegationEnd } from "@prisma/client";
import type { Prisma } from "@weldall/db";
import { storeAuditEvent } from "../audit/store";
import { delegationAuditMetadata } from "./audit-metadata";
import { bansOf, banWords, canonicalBans } from "./bans";
import { isOver, withinDays } from "./state";

// Signing in ends delegations, and the development seed runs the same code before the SDK is
// built: import neither @weldall/sdk nor audit/service.ts here.

/** Who opened, decided or ended a delegation. A machine is recorded by its client ID. */
export interface DelegationActor {
  type: "user" | "machine";
  id: string;
  clientId?: string;
  email?: string;
  requestId: string;
  correlationId?: string;
}

/** Whoever changes something that delegations depend on, the way their records name them. */
export function endingActor(actor: {
  type?: string;
  id: string;
  email?: string | null | undefined;
  requestId: string;
  correlationId?: string;
}): DelegationActor {
  const { id, email, requestId, correlationId } = actor;
  return {
    ...(actor.type === "machine" ? { type: "machine", clientId: id } : { type: "user" }),
    id,
    ...(email ? { email } : {}),
    requestId,
    ...(correlationId ? { correlationId } : {}),
  };
}

/** What the audit records about a delegation, because it outlives the row, and what limits it. */
export const recordedDelegation = {
  machineClient: { select: { clientId: true, name: true } },
  scopes: {
    include: {
      scope: { select: { key: true } },
      resource: {
        select: { key: true, name: true, resourceIdentifier: true, delegationMaxDays: true },
      },
    },
  },
  connections: {
    include: {
      connector: {
        select: { key: true, name: true, delegationMaxDays: true, delegationExcept: true },
      },
      connection: {
        select: { id: true, name: true, accountName: true, accessMode: true, status: true },
      },
    },
  },
} satisfies Prisma.AgentDelegationInclude;
export type RecordedDelegation = Prisma.AgentDelegationGetPayload<{
  include: typeof recordedDelegation;
}>;

/** The rights of a delegation by resource, both in alphabetical order. */
export function delegatedRights({
  scopes,
}: Pick<RecordedDelegation, "scopes">): { resource: string; scopes: string[] }[] {
  const byResource = new Map<string, string[]>();
  for (const { resource, scope } of scopes)
    byResource.set(resource.resourceIdentifier, [
      ...(byResource.get(resource.resourceIdentifier) ?? []),
      scope.key,
    ]);
  return [...byResource]
    .map(([resource, keys]) => ({ resource, scopes: keys.sort() }))
    .sort((left, right) => (left.resource < right.resource ? -1 : 1));
}

/**
 * The connectors of a delegation, each with the connections chosen there that still exist, by their
 * ids, and with what the agent must not do there.
 */
export function delegatedConnections({
  connections: rows,
}: Pick<RecordedDelegation, "connections">): {
  connector: string;
  connections: string[];
  except: string[];
}[] {
  return [...new Set(rows.map(({ connector }) => connector.key))].sort().map((key) => {
    const chosen = rows.filter(({ connector }) => connector.key === key);
    return {
      connector: key,
      connections: chosen.flatMap(({ connectionId }) => connectionId ?? []).sort(),
      except: canonicalBans(chosen.flatMap(bansOf)).map(banWords),
    };
  });
}

/** Records what happened to a delegation. The title stays out: it can reveal private matters. */
export function storeDelegationEvent(
  tx: Prisma.TransactionClient,
  input: {
    event: "granted" | "declined" | "ended";
    row: RecordedDelegation;
    actor: DelegationActor;
    endedBy?: AgentDelegationEnd;
    replacedBy?: string;
  },
): Promise<void> {
  const { row, actor, event, endedBy, replacedBy } = input;
  const connectors = delegatedConnections(row).map(({ except, ...chosen }) => ({
    ...chosen,
    ...(except.length ? { except } : {}),
  }));
  return storeAuditEvent(tx, {
    eventType: `agent_delegation.${event}`,
    actorType: actor.type,
    actorId: actor.clientId ?? actor.id,
    ...(actor.email ? { actorEmail: actor.email.trim().toLowerCase() } : {}),
    ...(actor.clientId ? { clientId: actor.clientId } : {}),
    requestId: actor.requestId,
    ...(actor.correlationId ? { correlationId: actor.correlationId } : {}),
    outcome: "success",
    subjectType: "agent_delegation",
    subjectId: row.id,
    delegationId: row.id,
    metadata: delegationAuditMetadata.parse({
      machineClientId: row.machineClient.clientId,
      agentId: row.agentId,
      definitionHash: row.definitionHash,
      rights: delegatedRights(row),
      ...(connectors.length ? { connectors } : {}),
      expiresAt: row.expiresAt.toISOString(),
      ...(endedBy === undefined ? {} : { endedBy }),
      ...(replacedBy === undefined ? {} : { replacedBy }),
    }),
  });
}

/**
 * Ends one delegation, or declines its request. It waits for a token that is being issued; once it
 * commits, there is no further one. Returns false when the delegation had ended before.
 */
export async function endDelegationRow(
  tx: Prisma.TransactionClient,
  input: {
    row: RecordedDelegation;
    actor: DelegationActor;
    endedBy: AgentDelegationEnd;
    replacedBy?: string;
    now: Date;
  },
): Promise<boolean> {
  const { row, endedBy, now } = input;
  const { count } = await tx.agentDelegation.updateMany({
    where: { id: row.id, status: { not: "ENDED" } },
    data: { status: "ENDED", endedAt: now, endedBy },
  });
  if (!count) return false;
  await storeDelegationEvent(tx, {
    ...input,
    event: endedBy === "DECLINED" ? "declined" : "ended",
  });
  return true;
}

/**
 * Ends all delegations and open requests of a person, because nobody can say any more that the
 * person who allowed them is the one behind the account. With `directoryIds` only the delegations
 * that remember one of these group providers. Returns how many it ended.
 */
export async function endDelegationsOfOwner(
  tx: Prisma.TransactionClient,
  input: {
    ownerId: string;
    endedBy: "ACCOUNT_DISABLED" | "IDENTITY_CHANGED";
    requestId?: string;
    directoryIds?: string[];
  },
): Promise<number> {
  // Everyone locks several delegations in the order of their ids, so that nobody waits in a circle.
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "AgentDelegation"
    WHERE "ownerId" = ${input.ownerId} AND "status" <> 'ENDED'
    ORDER BY "id" FOR NO KEY UPDATE`;
  const now = new Date();
  const rows = await tx.agentDelegation.findMany({
    where: {
      id: { in: locked.map(({ id }) => id) },
      ...(input.directoryIds ? { directoryIds: { hasSome: input.directoryIds } } : {}),
    },
    include: recordedDelegation,
    orderBy: { id: "asc" },
  });
  const actor: DelegationActor = {
    type: "machine",
    id: "weldall",
    requestId: input.requestId ?? randomUUID(),
  };
  return endRunning(tx, { rows, actor, endedBy: input.endedBy, now });
}

/**
 * Ends those that are not over, also what only a lowered `maxDays` stops: it could come back. What
 * has expired stays: its record must not name another end.
 */
async function endRunning(
  tx: Prisma.TransactionClient,
  input: {
    rows: RecordedDelegation[];
    actor: DelegationActor;
    endedBy: AgentDelegationEnd;
    now: Date;
  },
): Promise<number> {
  const { rows, ...end } = input;
  const running = rows.filter((row) => !isOver(row, end.now));
  for (const row of running) await endDelegationRow(tx, { ...end, row });
  return running.length;
}

/** A machine, a resource, a scope or a connector, by its id. */
export type DelegationPart =
  | { machineClientId: string }
  | { resourceId: string }
  | { scopeId: string }
  | { connectorId: string };
type DeletedPart = DelegationPart | { connectionIds: string[] };

/** Whether an agent could still use something once this is deleted. */
function hasPartsLeft(
  { status, scopes, connections }: RecordedDelegation,
  deleted: DeletedPart,
): boolean {
  if ("machineClientId" in deleted) return false;
  return (
    scopes.some(
      ({ resourceId, scopeId }) =>
        !("resourceId" in deleted && deleted.resourceId === resourceId) &&
        !("scopeId" in deleted && deleted.scopeId === scopeId),
    ) ||
    connections.some(
      ({ connectorId, connectionId }) =>
        // Nobody has chosen yet while the request is open. Later, a row without one lost it.
        (connectionId !== null || status === "OPEN") &&
        !("connectorId" in deleted && deleted.connectorId === connectorId) &&
        !("connectionIds" in deleted && deleted.connectionIds.includes(connectionId ?? "")),
    )
  );
}

/**
 * Ends the delegations that have nothing left once this machine, resource, scope, connector or these
 * connections are deleted, and keeps the limits of the others. Call it before the deletion: the rows
 * go or become empty with it, and without a record the history would show a permission that never
 * ended.
 */
export async function endDelegationsWithout(
  tx: Prisma.TransactionClient,
  part: DeletedPart,
  actor: DelegationActor,
  endedBy: "ADMIN" | "OWNER" = "ADMIN",
): Promise<number> {
  const touched: Prisma.AgentDelegationWhereInput =
    "machineClientId" in part
      ? part
      : "connectionIds" in part
        ? { connections: { some: { connectionId: { in: part.connectionIds } } } }
        : "connectorId" in part
          ? { connections: { some: part } }
          : { scopes: { some: part } };
  const rows = await tx.agentDelegation.findMany({
    where: { ...touched, status: { not: "ENDED" } },
    include: recordedDelegation,
    orderBy: { id: "asc" },
  });
  const ended = await endRunning(tx, {
    rows: rows.filter((row) => !hasPartsLeft(row, part)),
    actor,
    endedBy,
    now: new Date(),
  });
  // A connection sets no limit of its own, and the row of its connector stays.
  if ("machineClientId" in part || "connectionIds" in part) return ended;
  if ("connectorId" in part) {
    const { delegationMaxDays } = await tx.connector.findUniqueOrThrow({
      where: { id: part.connectorId },
      select: { delegationMaxDays: true },
    });
    await keepLimit(tx, delegationMaxDays, touched);
    return ended;
  }
  const resources = await tx.downstreamResource.findMany({
    where: { agentDelegations: { some: part } },
    select: { id: true, delegationMaxDays: true },
    orderBy: { id: "asc" },
  });
  for (const { id: resourceId, delegationMaxDays } of resources)
    await keepLimit(tx, delegationMaxDays, {
      scopes: {
        some: { resourceId },
        ...("scopeId" in part ? { none: { resourceId, NOT: part } } : {}),
      },
    });
  return ended;
}

/**
 * Stores the end date that a resource or a connector sets, for the delegations that lose it because
 * it is closed or deleted, or with the scope that is deleted. The limit goes with it, and what is
 * stricter in one place must not let an agent run longer elsewhere, or again.
 */
export async function keepLimit(
  tx: Prisma.TransactionClient,
  maxDays: number | null,
  delegations: Prisma.AgentDelegationWhereInput,
): Promise<void> {
  if (maxDays === null) return;
  const rows = await tx.agentDelegation.findMany({
    where: { ...delegations, status: { not: "ENDED" } },
    select: { id: true, createdAt: true, expiresAt: true },
    orderBy: { id: "asc" },
  });
  for (const { id, ...dates } of rows) {
    const expiresAt = withinDays(dates, [maxDays]);
    if (expiresAt < dates.expiresAt)
      await tx.agentDelegation.updateMany({
        where: { id, status: { not: "ENDED" } },
        data: { expiresAt },
      });
  }
}
