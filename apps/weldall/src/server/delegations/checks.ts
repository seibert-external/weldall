import type { AgentDelegation, AgentDelegationEnd } from "@prisma/client";
import {
  db,
  DELEGATE_SCOPE_KEY,
  DELEGATIONS_SCOPE_KEY,
  LOGIN_SCOPE_KEY,
  type Prisma,
} from "@weldall/db";
import { preparePersonRights, type PersonRights } from "../policy/resources";
import { neverDelegable } from "./deny-list";
import { endDelegationsOfOwner } from "./end";
import { DelegationError, type DelegationReason } from "./errors";

type Tx = Prisma.TransactionClient;
const DAY = 86_400_000;

/** Some scopes at one resource, by identifier and keys. */
export interface RequestedRight {
  resource: string;
  scopes: readonly string[];
}

/**
 * Check 1: administrators let this machine run agents, and nobody stopped it, the resource or the
 * right. A halt is read without a lock: it counts for every check that starts after its commit.
 */
export async function assertAgentService(
  client: Tx,
  machineId: string,
  rights: readonly RequestedRight[],
): Promise<void> {
  const stopped = (detail: string) => new DelegationError("service_stopped", detail);
  const [machine, halts] = await Promise.all([
    client.machineClient.findUnique({
      where: { id: machineId },
      select: {
        enabled: true,
        deactivatedAt: true,
        allowedScopes: {
          where: { scope: { key: DELEGATIONS_SCOPE_KEY, isSystem: true } },
          select: { scopeId: true },
        },
      },
    }),
    client.agentHalt.findMany({
      where: {
        OR: [
          { machineClientId: machineId },
          ...rights.map(({ resource, scopes }) => ({
            resource: { resourceIdentifier: resource },
            OR: [{ scopeId: null }, { scope: { key: { in: [...scopes] } } }],
          })),
        ],
      },
      select: { machineClientId: true, scopeId: true },
    }),
  ]);
  if (!machine?.enabled || machine.deactivatedAt) throw stopped("service_disabled");
  if (!machine.allowedScopes.length) throw stopped("scope_missing");
  if (halts.some(({ machineClientId }) => machineClientId)) throw stopped("halted_service");
  if (halts.some(({ scopeId }) => !scopeId)) throw stopped("halted_resource");
  if (halts.length) throw stopped("halted_right");
}

/** The state of a delegation now. Everyone uses this and never the stored status alone. */
export function statusOf(
  row: Pick<AgentDelegation, "status" | "openUntil" | "expiresAt" | "endedBy">,
  now: Date,
): { status: AgentDelegation["status"]; endedBy: AgentDelegationEnd | "EXPIRED" | null } {
  if (row.status !== "ENDED" && (row.status === "OPEN" ? row.openUntil : row.expiresAt) <= now)
    return { status: "ENDED", endedBy: "EXPIRED" };
  return { status: row.status, endedBy: row.endedBy };
}

/** The account that a person linked last: whoever signs in with it is the person today. */
export const newestAccount = {
  accounts: {
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 1,
    select: { id: true },
  },
} satisfies Prisma.UserSelect;

/** What a resource opens for the agents of one service. */
export interface OpenTarget {
  id: string;
  resourceIdentifier: string;
  authorizationServer: string;
  downstreamClientId: string;
  maxDays: number;
  scopes: { id: string; key: string; says: string }[];
}

/** Check 3: administrators open each of the scopes today, to this service and for this long. */
export async function assertOpenRights(
  client: Tx,
  input: RequestedRight & { machine: { clientId: string }; confirmedAt?: Date; now: Date },
): Promise<OpenTarget> {
  const refused = (detail: string) => new DelegationError("not_delegable", detail);
  const resource = await client.downstreamResource.findUnique({
    where: { resourceIdentifier: input.resource },
    include: { scopes: { include: { scope: { select: { key: true, isSystem: true } } } } },
  });
  const maxDays = resource?.delegationMaxDays;
  if (!resource?.enabled || !maxDays) throw refused("closed");
  if (!resource.delegationServices.includes(input.machine.clientId))
    throw refused("service_not_allowed");
  if (input.confirmedAt && input.now.getTime() >= input.confirmedAt.getTime() + maxDays * DAY)
    throw refused("max_days");
  return {
    id: resource.id,
    resourceIdentifier: resource.resourceIdentifier,
    authorizationServer: resource.authorizationServer,
    downstreamClientId: resource.downstreamClientId,
    maxDays,
    scopes: input.scopes.map((key) => {
      const open = resource.scopes.find(({ scope }) => scope.key === key);
      if (!open || open.delegationSays === null) throw refused("closed");
      if (open.scope.isSystem || neverDelegable(key)) throw refused("never_delegable");
      return { id: open.scopeId, key, says: open.delegationSays };
    }),
  };
}

/** What a person must hold to have any agent act for them. */
export const PERSON_RIGHTS = [LOGIN_SCOPE_KEY, DELEGATE_SCOPE_KEY];

/** A person and what the directories said about the address they had then. */
export interface AskedPerson {
  id: string;
  email: string;
  rights: PersonRights;
}

/**
 * The part of check 4 that waits for the directories, so call it outside transactions. An account
 * that a directory reports as inactive is refused with `reason`, whatever else is assigned to the
 * address, and ends all delegations of the person.
 */
export async function askDirectories(
  { id, email }: { id: string; email: string },
  reason: DelegationReason,
  requestId: string,
): Promise<AskedPerson> {
  const rights = await preparePersonRights(email);
  if (rights.accountInactive) {
    await db.$transaction((tx) =>
      endDelegationsOfOwner(tx, { ownerId: id, endedBy: "ACCOUNT_DISABLED", requestId }),
    );
    throw new DelegationError(reason, "account_disabled");
  }
  return { id, email, rights };
}

/** Check 4: the person holds every scope now. "Nobody can tell" is not "no". */
export async function assertPersonHolds(
  client: Tx,
  person: AskedPerson,
  scopes: readonly string[],
): Promise<void> {
  const [{ uncertain, missing }, current] = await Promise.all([
    person.rights.read(client, [...PERSON_RIGHTS, ...scopes]),
    client.user.findUnique({
      where: { id: person.id },
      select: { email: true, emailVerified: true },
    }),
  ]);
  if (uncertain) throw new DelegationError("directory_unavailable", "unreachable");
  if (current?.email !== person.email)
    throw new DelegationError("directory_unavailable", "address_changed");
  if (missing.length)
    throw new DelegationError(
      "right_withdrawn",
      "missing",
      `The person does not hold ${missing.join(", ")} at the moment.`,
    );
  if (!current.emailVerified) throw new DelegationError("right_withdrawn", "unverified");
}
