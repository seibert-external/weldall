import { randomUUID } from "node:crypto";
import type { AgentDelegationEnd } from "@prisma/client";
import type { Prisma } from "@weldall/db";
import { storeAuditEvent } from "../audit/store";
import { delegationAuditMetadata } from "./audit-metadata";
import { statusOf } from "./state";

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

/** Ends those that still run. What has expired stays: its record must not name another end. */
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
  const running = rows.filter((row) => statusOf(row, end.now).status !== "ENDED");
  for (const row of running) await endDelegationRow(tx, { ...end, row });
  return running.length;
}

/** A machine, a resource or a scope, by its id. */
export type DelegationPart =
  { machineClientId: string } | { resourceId: string } | { scopeId: string };

/**
 * Ends the delegations that have no right left once this machine, resource or scope is deleted.
 * Call it before the deletion: the rows go or become empty with it, and without a record the
 * history would show a permission that never ended.
 */
export async function endDelegationsWithout(
  tx: Prisma.TransactionClient,
  part: DelegationPart,
  actor: DelegationActor,
): Promise<number> {
  const rows = await tx.agentDelegation.findMany({
    where: {
      status: { not: "ENDED" },
      ...("machineClientId" in part ? part : { scopes: { some: part, every: part } }),
    },
    include: recordedDelegation,
    orderBy: { id: "asc" },
  });
  return endRunning(tx, { rows, actor, endedBy: "ADMIN", now: new Date() });
}
