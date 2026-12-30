import type { AgentDelegation, AgentDelegationEnd } from "@prisma/client";
import type { Prisma } from "@weldall/db";

const DAY = 86_400_000;

type Dated = Pick<AgentDelegation, "createdAt" | "expiresAt"> & {
  scopes: { resource: { delegationMaxDays: number | null } }[];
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
 * resources allows less by now. A closed resource has no limit; `keepLimit` stored the one it had.
 */
export function validUntil({ scopes, ...dates }: Dated): Date {
  return withinDays(
    dates,
    scopes.flatMap(({ resource: { delegationMaxDays: days } }) => (days === null ? [] : [days])),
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
  const limits = await client.downstreamResource.findMany({
    where: { delegationMaxDays: { not: null } },
    distinct: ["delegationMaxDays"],
    select: { delegationMaxDays: true },
  });
  const over = limits.map(({ delegationMaxDays }) => ({
    createdAt: { lte: new Date(now.getTime() - delegationMaxDays! * DAY) },
    scopes: { some: { resource: { delegationMaxDays } } },
  }));
  const OPEN = { status: "OPEN" as const, openUntil: { gt: now } };
  const ACTIVE = {
    status: "ACTIVE" as const,
    expiresAt: { gt: now },
    ...(over.length ? { NOT: { OR: over } } : {}),
  };
  return { OPEN, ACTIVE, ENDED: { NOT: { OR: [OPEN, ACTIVE] } } };
}
