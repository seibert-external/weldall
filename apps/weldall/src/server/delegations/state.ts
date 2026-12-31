import type { AgentDelegation, AgentDelegationEnd } from "@prisma/client";
import type { Prisma } from "@weldall/db";

const DAY = 86_400_000;

type Limit = { delegationMaxDays: number | null };
type Dated = Pick<AgentDelegation, "createdAt" | "expiresAt"> & {
  scopes: { resource: Limit }[];
  connections: { connector: Limit }[];
};

/** The end date, or an earlier one where `maxDays` after the creation allows less. */
export const withinDays = (
  { createdAt, expiresAt }: Pick<AgentDelegation, "createdAt" | "expiresAt">,
  maxDays: readonly number[],
): Date =>
  new Date(
    Math.min(expiresAt.getTime(), ...maxDays.map((days) => createdAt.getTime() + days * DAY)),
  );

/**
 * When a delegation stops working: on the date the person was shown, or earlier where one of its
 * resources or connectors allows less by now. What is closed has no limit; `keepLimit` stored the
 * one it had.
 */
export function validUntil({ scopes, connections, ...dates }: Dated): Date {
  const limits = [
    ...scopes.map(({ resource }) => resource),
    ...connections.map(({ connector }) => connector),
  ];
  return withinDays(
    dates,
    limits.flatMap(({ delegationMaxDays: days }) => (days === null ? [] : [days])),
  );
}

/** The state of a delegation now. Everyone uses this and never the stored status alone. */
export function statusOf(
  row: Dated & Pick<AgentDelegation, "status" | "openUntil" | "endedBy">,
  now: Date,
): { status: AgentDelegation["status"]; endedBy: AgentDelegationEnd | "EXPIRED" | null } {
  if (row.status !== "ENDED" && (row.status === "OPEN" ? row.openUntil : validUntil(row)) <= now)
    return { status: "ENDED", endedBy: "EXPIRED" };
  return { status: row.status, endedBy: row.endedBy };
}

/** Whether a delegation is over for good, unlike one that only today's `maxDays` stops. */
export function isOver(
  row: Pick<AgentDelegation, "status" | "openUntil" | "expiresAt">,
  now: Date,
): boolean {
  return row.status === "ENDED" || (row.status === "OPEN" ? row.openUntil : row.expiresAt) <= now;
}

/** Shown as expired, but it works again once `maxDays` is raised. Until then it can be ended. */
export const canReturn = (row: Parameters<typeof statusOf>[0], now: Date): boolean =>
  statusOf(row, now).status === "ENDED" && !isOver(row, now);

/** The rule of `statusOf` for queries. */
export async function statusFilters(
  client: Prisma.TransactionClient,
  now: Date,
): Promise<Record<AgentDelegation["status"], Prisma.AgentDelegationWhereInput>> {
  const open = {
    where: { delegationMaxDays: { not: null } },
    distinct: ["delegationMaxDays" as const],
    select: { delegationMaxDays: true },
  };
  const createdBefore = (days: number | null) => ({
    createdAt: { lte: new Date(now.getTime() - days! * DAY) },
  });
  const over: Prisma.AgentDelegationWhereInput[] = [
    ...(await client.downstreamResource.findMany(open)).map(({ delegationMaxDays }) => ({
      ...createdBefore(delegationMaxDays),
      scopes: { some: { resource: { delegationMaxDays } } },
    })),
    ...(await client.connector.findMany(open)).map(({ delegationMaxDays }) => ({
      ...createdBefore(delegationMaxDays),
      connections: { some: { connector: { delegationMaxDays } } },
    })),
  ];
  const OPEN = { status: "OPEN" as const, openUntil: { gt: now } };
  const ACTIVE = {
    status: "ACTIVE" as const,
    expiresAt: { gt: now },
    ...(over.length ? { NOT: { OR: over } } : {}),
  };
  return { OPEN, ACTIVE, ENDED: { NOT: { OR: [OPEN, ACTIVE] } } };
}
