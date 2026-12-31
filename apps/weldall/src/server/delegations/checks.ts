import {
  db,
  DELEGATE_SCOPE_KEY,
  DELEGATIONS_SCOPE_KEY,
  LOGIN_SCOPE_KEY,
  type Prisma,
} from "@weldall/db";
import type { AgentRightMode } from "@prisma/client";
import { getConnectorRequiredScopeKeys, connectorScopeInclude } from "../connectors/access";
import { preparePersonRights, type PersonRights } from "../policy/resources";
import type { ScopeKey } from "../policy/scope-key";
import { storedBans, type AgentBan } from "./bans";
import { limitingScopes, openScopes } from "./contracts";
import { endDelegationsOfOwner, recordedDelegation } from "./end";
import { DelegationError, ForbiddenToAgents, type DelegationReason } from "./errors";
import { statusOf } from "./state";

type Tx = Prisma.TransactionClient;

/** Some scopes at one resource, by identifier and keys. */
export interface RequestedRight {
  resource: string;
  scopes: readonly string[];
}

/** What an agent asks for: rights at resources, and connectors by their keys. */
export interface RequestedParts {
  rights: readonly RequestedRight[];
  connectors: readonly string[];
}

/**
 * Check 1: administrators let this machine run agents, and nobody stopped it, a resource, a right or
 * a connector. A halt is read without a lock: it counts for every check that starts after its commit.
 */
export async function assertAgentService(
  client: Tx,
  machineId: string,
  { rights, connectors }: RequestedParts,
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
          { connector: { key: { in: [...connectors] } } },
        ],
      },
      select: { machineClientId: true, connectorId: true, scopeId: true },
    }),
  ]);
  if (!machine?.enabled || machine.deactivatedAt) throw stopped("service_disabled");
  if (!machine.allowedScopes.length) throw stopped("scope_missing");
  if (halts.some(({ machineClientId }) => machineClientId)) throw stopped("halted_service");
  if (halts.some(({ connectorId }) => connectorId)) throw stopped("halted_connector");
  if (halts.some(({ scopeId }) => !scopeId)) throw stopped("halted_resource");
  if (halts.length) throw stopped("halted_right");
}

/** The account that a person linked last: whoever signs in with it is the person today. */
export const newestAccount = {
  accounts: {
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 1,
    select: { id: true, createdAt: true },
  },
} satisfies Prisma.UserSelect;

/** The delegation if it belongs to this machine. Another machine's looks like none at all. */
export function findDelegation(client: Tx, where: { id: string; machineClientId: string }) {
  return client.agentDelegation.findFirst({
    where,
    include: {
      ...recordedDelegation,
      owner: { select: { id: true, name: true, email: true, ...newestAccount } },
    },
  });
}
export type FoundDelegation = NonNullable<Awaited<ReturnType<typeof findDelegation>>>;

/** Check 2: the person allowed the agent, still does, and is still the same person. */
export function assertActive(row: FoundDelegation | null): asserts row is FoundDelegation {
  if (!row) throw new DelegationError("delegation_ended", "unknown");
  const { status, endedBy } = statusOf(row, new Date());
  if (status === "ENDED")
    throw new DelegationError("delegation_ended", endedBy === "EXPIRED" ? "expired" : "ended");
  if (status === "OPEN") throw new DelegationError("confirmation_required", "open");
  if (row.owner.accounts[0]?.id !== row.ownerAccountId)
    throw new DelegationError("delegation_ended", "identity_changed");
}

/** Runs the checks and ends what the person had allowed once somebody else is behind the account. */
export async function endingChangedIdentity<T>(
  row: Pick<FoundDelegation, "ownerId"> | null,
  requestId: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (row && error instanceof DelegationError && error.detail === "identity_changed")
      await db.$transaction((tx) =>
        endDelegationsOfOwner(tx, {
          ownerId: row.ownerId,
          endedBy: "IDENTITY_CHANGED",
          requestId,
        }),
      );
    throw error;
  }
}

/** What the person confirmed at one resource. */
export interface ConfirmedRights {
  /** The scopes, and what they were told about each. */
  modes: ReadonlyMap<string, AgentRightMode>;
  /** The limiting scopes of that time. */
  narrowedBy: readonly string[];
}

export function confirmedAt(
  { scopes }: Pick<FoundDelegation, "scopes">,
  resourceIdentifier: string,
): ConfirmedRights {
  const confirmed = scopes.filter(
    ({ resource }) => resource.resourceIdentifier === resourceIdentifier,
  );
  return {
    modes: new Map(confirmed.map(({ scope, mode }) => [scope.key, mode])),
    narrowedBy: confirmed.flatMap(({ narrowedBy }) => narrowedBy),
  };
}

/** What a resource opens for the agents of one service. */
export interface OpenTarget {
  id: string;
  resourceIdentifier: string;
  authorizationServer: string;
  downstreamClientId: string;
  maxDays: number;
  scopes: ReturnType<typeof openScopes>;
  /** The limiting scopes, today's and the confirmed ones: an agent gets those its person holds. */
  narrowedBy: string[];
  /** What no agent may do there. */
  except: string[];
}

const refused = (detail: string) => new DelegationError("not_delegable", detail);

/**
 * Check 3: administrators open each of the scopes today, and to this service. With what the person
 * `confirmed`, a scope is refused that is open in full by now, but was called reading to them.
 */
export async function assertOpenRights(
  client: Tx,
  input: RequestedRight & {
    machine: { clientId: string };
    confirmed?: ConfirmedRights;
  },
): Promise<OpenTarget> {
  const resource = await client.downstreamResource.findUnique({
    where: { resourceIdentifier: input.resource },
    include: { scopes: { include: { scope: { select: { key: true, description: true } } } } },
  });
  const maxDays = resource?.delegationMaxDays;
  if (!resource?.enabled || !maxDays) throw refused("closed");
  if (!resource.delegationServices.includes(input.machine.clientId))
    throw refused("service_not_allowed");
  const open = new Map(openScopes(resource).map((scope) => [scope.key, scope]));
  return {
    id: resource.id,
    resourceIdentifier: resource.resourceIdentifier,
    authorizationServer: resource.authorizationServer,
    downstreamClientId: resource.downstreamClientId,
    maxDays,
    scopes: input.scopes.map((key) => {
      const scope = open.get(key);
      if (!scope) {
        if (resource.delegationFull && resource.delegationExcept.includes(key))
          throw new ForbiddenToAgents(key);
        throw refused("closed");
      }
      if (scope.mode === "FULL" && input.confirmed?.modes.get(key) === "READ")
        throw refused("mode_changed");
      return scope;
    }),
    narrowedBy: limitingScopes(resource, input.confirmed?.narrowedBy),
    except: resource.delegationFull ? resource.delegationExcept : [],
  };
}

/**
 * Checks 1 and 3 for the limiting scopes that the person holds. The token carries them although the
 * service did not ask. A halted or forbidden one is not left out: without it the agent could do more
 * than its person, so there is no token.
 */
export async function assertLimitsUsable(
  client: Tx,
  { id, except }: Pick<OpenTarget, "id" | "except">,
  limits: readonly string[],
): Promise<void> {
  const forbidden = limits.find((key) => except.includes(key));
  if (forbidden) throw new ForbiddenToAgents(forbidden);
  if (!limits.length) return;
  const halted = await client.agentHalt.findFirst({
    where: { resourceId: id, scope: { key: { in: [...limits] } } },
    select: { id: true },
  });
  if (halted) throw new DelegationError("service_stopped", "halted_right");
}

/** What a connector opens for the agents of one service. */
export interface OpenConnector {
  id: string;
  key: string;
  name: string;
  maxDays: number;
  /** What the person must hold to use any connection there. */
  requiredScopes: string[];
  /** What no agent may do there. */
  except: AgentBan[];
}

type StoredConnector = Prisma.ConnectorGetPayload<{ include: typeof connectorScopeInclude }>;

function assertOpenConnector(
  connector: StoredConnector | undefined,
  machine: { clientId: string },
): OpenConnector {
  if (!connector?.enabled || !connector.delegationMaxDays) throw refused("closed");
  if (!connector.delegationServices.includes(machine.clientId))
    throw refused("service_not_allowed");
  return {
    id: connector.id,
    key: connector.key,
    name: connector.name,
    maxDays: connector.delegationMaxDays,
    requiredScopes: getConnectorRequiredScopeKeys(connector),
    except: storedBans(connector.delegationExcept),
  };
}

/** Check 3 for connectors: administrators open each of them today, and to this service. */
export async function assertOpenConnectors(
  client: Tx,
  input: { connectors: readonly string[]; machine: { clientId: string } },
): Promise<OpenConnector[]> {
  if (!input.connectors.length) return [];
  const connectors = await client.connector.findMany({
    where: { key: { in: [...input.connectors] } },
    include: connectorScopeInclude,
  });
  return input.connectors.map((key) =>
    assertOpenConnector(
      connectors.find((row) => row.key === key),
      input.machine,
    ),
  );
}

/**
 * Checks 1 and 3 for each connector on its own, by its id, so that one which is halted or closed
 * does not stop the others. Null: agents of this service may use it now.
 */
export async function refusalsAtConnectors(
  client: Tx,
  input: { connectorIds: readonly string[]; machine: { clientId: string } },
): Promise<Map<string, DelegationError | null>> {
  const ids = [...new Set(input.connectorIds)];
  if (!ids.length) return new Map();
  const [halts, connectors] = await Promise.all([
    client.agentHalt.findMany({
      where: { connectorId: { in: ids } },
      select: { connectorId: true },
    }),
    client.connector.findMany({ where: { id: { in: ids } }, include: connectorScopeInclude }),
  ]);
  return new Map(
    ids.map((id) => {
      if (halts.some(({ connectorId }) => connectorId === id))
        return [id, new DelegationError("service_stopped", "halted_connector")];
      try {
        assertOpenConnector(
          connectors.find((row) => row.id === id),
          input.machine,
        );
        return [id, null];
      } catch (error) {
        if (error instanceof DelegationError) return [id, error];
        throw error;
      }
    }),
  );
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
 * that a directory reports as disabled is refused with `reason`, whatever else is assigned to the
 * address, and ends all delegations of the person. So does an account that is gone from one of the
 * directories that a delegation remembers, for the delegations that remember it.
 */
export async function askDirectories(
  { id, email }: { id: string; email: string },
  reason: DelegationReason,
  requestId: string,
  remembered: readonly string[] = [],
): Promise<AskedPerson> {
  const rights = await preparePersonRights(email);
  const directoryIds = remembered.filter(
    (directory) => rights.directories.get(directory) === false,
  );
  if (rights.accountInactive || directoryIds.length) {
    await db.$transaction((tx) =>
      endDelegationsOfOwner(tx, {
        ownerId: id,
        endedBy: "ACCOUNT_DISABLED",
        requestId,
        ...(rights.accountInactive ? {} : { directoryIds }),
      }),
    );
    throw new DelegationError(
      reason,
      rights.accountInactive ? "account_disabled" : "account_removed",
    );
  }
  return { id, email, rights };
}

/**
 * Lets delegations remember the group provider that takes the place of another one, for example
 * under a new key in the manifest. Otherwise nobody would notice when the account is removed.
 */
export async function replaceRememberedDirectory(tx: Tx, from: string, to: string): Promise<void> {
  const rows = await tx.agentDelegation.findMany({
    where: { status: { not: "ENDED" }, directoryIds: { has: from } },
    select: { id: true, directoryIds: true },
    orderBy: { id: "asc" },
  });
  for (const { id, directoryIds } of rows)
    await tx.agentDelegation.update({
      where: { id },
      data: {
        directoryIds: directoryIds.map((directory) => (directory === from ? to : directory)),
      },
    });
}

export function assertNothingMissing(missing: readonly string[]): void {
  if (missing.length)
    throw new DelegationError(
      "right_withdrawn",
      "missing",
      `The person does not hold ${missing.join(", ")} at the moment.`,
    );
}

/**
 * Check 4: the person holds every scope now. "Nobody can tell" is not "no". Returns all that they
 * hold, and which of the `narrowing` scopes: an agent never sees more than its person.
 */
export async function assertPersonHolds(
  client: Tx,
  person: AskedPerson,
  scopes: readonly string[],
  narrowing: readonly string[] = [],
): Promise<{ scopeKeys: ScopeKey[]; narrowing: string[] }> {
  const [{ uncertain, missing, scopes: scopeKeys }, current] = await Promise.all([
    person.rights.read(client, [...PERSON_RIGHTS, ...scopes]),
    client.user.findUnique({
      where: { id: person.id },
      select: { email: true, emailVerified: true },
    }),
  ]);
  if (uncertain) throw new DelegationError("directory_unavailable", "unreachable");
  if (current?.email !== person.email)
    throw new DelegationError("directory_unavailable", "address_changed");
  assertNothingMissing(missing);
  if (!current.emailVerified) throw new DelegationError("right_withdrawn", "unverified");
  const held = new Set<string>(scopeKeys);
  return { scopeKeys, narrowing: narrowing.filter((key) => held.has(key)) };
}
