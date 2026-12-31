import { randomUUID } from "node:crypto";
import type { AgentDelegation, AgentRightMode } from "@prisma/client";
import { db, Prisma } from "@weldall/db";
import type { ConnectorCapability } from "@weldall/sdk";
import { listAccessibleConnections } from "../connectors/core/connections";
import { ConnectorError } from "../connectors/errors";
import { connectorCapabilities } from "../connectors/provider";
import { connectorProviders } from "../connectors/registry";
import type { ScopeKey } from "../policy/scope-key";
import {
  askDirectories,
  assertAgentService,
  assertOpenConnectors,
  assertOpenRights,
  assertPersonHolds,
  confirmedAt,
  newestAccount,
  type ConfirmedRights,
  type OpenConnector,
  type OpenTarget,
  type RequestedParts,
} from "./checks";
import { bansOf } from "./bans";
import { limitingScopes } from "./contracts";
import { DelegationError, type DelegationReason } from "./errors";
import {
  delegatedConnections,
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
    scopes: { key: string; says: string; mode: AgentRightMode }[];
    /**
     * What narrows access there for those who hold it, and then for their agent as well. In a request
     * that the person opened, only what they hold now, unless its `obstacle` says that it is unknown.
     */
    limits: string[];
  }[];
  connectors: {
    connector: {
      key: string;
      name: string;
      capabilities: ConnectorCapability[];
      /** An account there can have several sites, and the person may name the one to connect. */
      sites?: true;
    };
    /** What the person chose, in alphabetical order; empty until they answer. */
    connections: {
      id: string;
      name: string;
      accountName: string;
      shared: boolean;
      /** Its credentials are no longer valid, so nobody can use it until its owner renews it. */
      needsReconnect: boolean;
    }[];
    /** The person had chosen a connection that was deleted since. */
    lost: boolean;
    /** What the agent must not do there, in words such as "Send mail". */
    except: string[];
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

/** A connection that the person can choose for the agent. */
export interface ConnectionChoice {
  id: string;
  name: string;
  accountName: string;
  /** Others use it, too, and what happens there appears under its account. */
  shared: boolean;
  needsReconnect: boolean;
  /** What the provider granted, in the words of the connector. */
  covers: string[];
  /** The agent may use it already, by the delegation that this request replaces. */
  chosenBefore: boolean;
}

/** A request that the person opened. */
export interface OpenedDelegation extends DelegationView {
  /** What the person can choose at each connector, by its key. Null while there is an obstacle. */
  choices: Record<string, ConnectionChoice[]> | null;
  /**
   * Why the person cannot allow the request now, for example because of a halt or because a directory
   * gives no answer. They can still read it and decline it.
   */
  obstacle: { reason: DelegationReason; message: string } | null;
}

/** A delegation as the machine API answers it to the service that runs the agent. */
export interface MachineDelegation extends DelegationStatus {
  id: string;
  agentId: string;
  /** The address only once the person confirmed: before that, only the service has named them. */
  person: { id: string; email?: string };
  rights: { resource: string; scopes: string[] }[];
  /**
   * The key of each connector, the ids of the connections that the agent may use there, and what it
   * must not do, in words.
   */
  connectors: { connector: string; connections: string[]; except: string[] }[];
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
const connectionChanged = () =>
  new ConnectorError(
    "connection_changed",
    "One of these connections is not available any more. Open the link again and choose.",
    409,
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
          delegationNarrowedBy: true,
          scopes: { select: { scope: { select: { key: true, description: true } } } },
          agentHalts: { select: { scopeId: true } },
        },
      },
    },
  },
  connections: {
    include: {
      ...recordedDelegation.connections.include,
      connector: {
        select: {
          ...recordedDelegation.connections.include.connector.select,
          providerType: true,
          agentHalts: { select: { id: true } },
        },
      },
    },
  },
} satisfies Prisma.AgentDelegationInclude;
type ShownDelegation = Prisma.AgentDelegationGetPayload<{ include: typeof shownDelegation }>;

/** How much of a delegation is halted now, by the same rule as check 1. */
export function haltOf({
  status,
  machineClient,
  scopes,
  connections,
}: Pick<
  ShownDelegation,
  "status" | "machineClient" | "scopes" | "connections"
>): DelegationView["halted"] {
  const halted = [
    ...scopes.map(({ scopeId, resource }) =>
      resource.agentHalts.some((halt) => halt.scopeId === null || halt.scopeId === scopeId),
    ),
    // A deleted connection is no part that could still work.
    ...connections
      .filter(({ connectionId }) => connectionId || status === "OPEN")
      .map(({ connector }) => connector.agentHalts.length > 0),
  ];
  if (machineClient.agentHalts.length || (halted.length && halted.every(Boolean))) return "all";
  return halted.includes(true) ? "part" : null;
}

/** The connectors of a delegation with the connections that were chosen there. */
function shownConnectors({
  status,
  connections: rows,
}: ShownDelegation): DelegationView["connectors"] {
  const connectors = new Map<string, DelegationView["connectors"][number]>();
  const excepted = new Map(
    delegatedConnections({ connections: rows }).map(({ connector, except }) => [connector, except]),
  );
  for (const { connectorId, connector, connection } of rows) {
    const { key, name, providerType } = connector;
    // Not getConnectorProvider: what people allowed stays visible without a supported provider.
    const provider = connectorProviders.find(({ type }) => type === providerType);
    const shown = connectors.get(connectorId) ?? {
      connector: {
        key,
        name,
        capabilities: provider ? connectorCapabilities(provider) : [],
        ...(provider?.sites ? { sites: provider.sites } : {}),
      },
      connections: [],
      lost: false,
      except: excepted.get(key)!,
    };
    if (connection)
      shown.connections.push({
        id: connection.id,
        name: connection.name,
        accountName: connection.accountName,
        shared: connection.accessMode === "SCOPED",
        needsReconnect: connection.status === "RECONNECT_REQUIRED",
      });
    else if (status === "ACTIVE") shown.lost = true;
    connectors.set(connectorId, shown);
  }
  for (const { connections } of connectors.values())
    connections.sort((left, right) => byText(left.name, right.name) || byText(left.id, right.id));
  return [...connectors.values()].sort((left, right) =>
    byText(left.connector.name, right.connector.name),
  );
}

/** With `held`, the limits are only those that the person holds. */
async function viewOf(
  client: Prisma.TransactionClient,
  row: ShownDelegation,
  now: Date,
  held?: readonly string[],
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
  for (const { resourceId, resource, scope, says, mode } of row.scopes) {
    const { key, name, resourceIdentifier: identifier } = resource;
    const limiting = limitingScopes(resource, confirmedAt(row, identifier).narrowedBy);
    const right = rights.get(resourceId) ?? {
      resource: { key, name, identifier },
      scopes: [],
      limits: resource.scopes
        .filter(({ scope: { key } }) => limiting.includes(key) && (!held || held.includes(key)))
        .map(({ scope }) => scope.description)
        .sort(),
    };
    right.scopes.push({ key: scope.key, says, mode });
    rights.set(resourceId, right);
  }
  return {
    id: row.id,
    ...state,
    title: row.title,
    agentId: row.agentId,
    service: { clientId: row.machineClient.clientId, name: row.machineClient.name },
    rights: [...rights.values()]
      .map(({ scopes, ...right }) => ({
        ...right,
        scopes: scopes.sort((left, right) => byText(left.key, right.key)),
      }))
      .sort((left, right) => byText(left.resource.name, right.resource.name)),
    connectors: shownConnectors(row),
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

/** Checks 1 and 3 for all that an agent asks for. */
async function assertPartsOpen(
  client: Prisma.TransactionClient,
  input: RequestedParts & {
    machine: { id: string; clientId: string };
    confirmed?: (resource: string) => ConfirmedRights;
  },
): Promise<{ targets: OpenTarget[]; connectors: OpenConnector[] }> {
  const { machine, rights, confirmed } = input;
  await assertAgentService(client, machine.id, input);
  const targets: OpenTarget[] = [];
  for (const right of rights)
    targets.push(
      await assertOpenRights(client, {
        ...right,
        machine,
        ...(confirmed ? { confirmed: confirmed(right.resource) } : {}),
      }),
    );
  return { targets, connectors: await assertOpenConnectors(client, input) };
}

/** What the person must hold for all of it: the scopes, and what the connectors require. */
const requiredScopesOf = (rights: RequestedParts["rights"], connectors: OpenConnector[]) => [
  ...rights.flatMap(({ scopes }) => scopes),
  ...connectors.flatMap(({ requiredScopes }) => requiredScopes),
];

/**
 * What the person can choose from at each connector: the connections that they could use themselves
 * now, own and shared ones, by the function that answers their CLI.
 */
async function choicesOf(
  client: Prisma.TransactionClient,
  person: { id: string; email: string; requestId: string; scopeKeys: ScopeKey[] },
  connectorKeys: string[],
): Promise<Map<string, Omit<ConnectionChoice, "chosenBefore">[]>> {
  const choices = new Map<string, Omit<ConnectionChoice, "chosenBefore">[]>();
  for (const key of connectorKeys) {
    const connections = await listAccessibleConnections({ ...person, type: "user" }, key, client);
    choices.set(
      key,
      connections
        .filter(({ status }) => ["READY", "REFRESHING", "RECONNECT_REQUIRED"].includes(status))
        .map(({ id, name, accountName, accessMode, status, grantedScopes, scopeLabels }) => ({
          id,
          name,
          accountName,
          shared: accessMode === "SCOPED",
          needsReconnect: status === "RECONNECT_REQUIRED",
          covers: grantedScopes.map(
            (scope) => (scopeLabels as Record<string, string>)[scope] ?? scope,
          ),
        }))
        .sort((left, right) => byText(left.name, right.name) || byText(left.id, right.id)),
    );
  }
  return choices;
}

/** What the person holds, if they could allow the stored request now. */
async function heldForAllowing(actor: PersonActor, row: ShownDelegation): Promise<ScopeKey[]> {
  const { machineClientId: id, machineClient } = row;
  const rights = delegatedRights(row);
  const { connectors } = await assertPartsOpen(db, {
    machine: { id, clientId: machineClient.clientId },
    rights,
    connectors: delegatedConnections(row).map(({ connector }) => connector),
    confirmed: (resource) => confirmedAt(row, resource),
  });
  const person = await askDirectories(actor, "right_withdrawn", actor.requestId);
  return (await assertPersonHolds(db, person, requiredScopesOf(rights, connectors))).scopeKeys;
}

/** The view of a request the person opened. While it is open, with what they can choose from now. */
async function openedView(
  actor: PersonActor,
  row: ShownDelegation,
  scopeKeys?: ScopeKey[],
): Promise<OpenedDelegation> {
  const now = new Date();
  if (statusOf(row, now).status !== "OPEN")
    return { ...(await viewOf(db, row, now)), choices: {}, obstacle: null };
  if (!scopeKeys) {
    try {
      scopeKeys = await heldForAllowing(actor, row);
    } catch (error) {
      if (!(error instanceof DelegationError)) throw error;
      const { delegationReason: reason, message } = error;
      // Read again: the check ends the request of an account that a directory disabled.
      const current = await db.agentDelegation.findUniqueOrThrow({
        where: { id: row.id },
        include: shownDelegation,
      });
      const view = await viewOf(db, current, now);
      return { ...view, choices: null, obstacle: { reason, message } };
    }
  }
  const view = await viewOf(db, row, now, scopeKeys);
  const earlier = view.replaces
    ? await db.agentDelegationConnection.findMany({
        where: { delegation: activeForAgent(row), connectionId: { not: null } },
        select: { connectionId: true },
      })
    : [];
  const chosen = new Set(earlier.map(({ connectionId }) => connectionId));
  const { id, email, requestId } = actor;
  const keys = view.connectors.map(({ connector }) => connector.key);
  const choices = await choicesOf(db, { id, email, requestId, scopeKeys }, keys);
  return {
    ...view,
    choices: Object.fromEntries(
      [...choices].map(([key, connections]) => [
        key,
        connections.map((choice) => ({ ...choice, chosenBefore: chosen.has(choice.id) })),
      ]),
    ),
    obstacle: null,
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
): Promise<OpenedDelegation> {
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
    return row && openedView(actor, row);
  };
  const opened = await findOpened();
  if (opened) return opened;
  if (expired) throw requestExpired();

  const createdAt = new Date();
  const { targets, connectors } = await assertPartsOpen(db, { ...claims, machine });
  const person = await askDirectories(actor, "right_withdrawn", actor.requestId);
  const { scopeKeys } = await assertPersonHolds(
    db,
    person,
    requiredScopesOf(claims.rights, connectors),
  );

  // Fixed now, so that the person confirms the date they were shown.
  const days = Math.min(claims.days, ...[...targets, ...connectors].map(({ maxDays }) => maxDays));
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
          create: targets.flatMap(({ id: resourceId, scopes, narrowedBy }) =>
            scopes.map(({ id: scopeId, says, mode }) => ({
              resourceId,
              scopeId,
              says,
              mode,
              narrowedBy,
            })),
          ),
        },
        connections: {
          create: connectors.map(({ id: connectorId, except }) => ({
            id: randomUUID(),
            connectorId,
            except,
          })),
        },
      },
      include: shownDelegation,
    });
    return await openedView(actor, row, scopeKeys);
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
 * Binds the delegation to the connections that the person chose on the page. Only what they could
 * use themselves now is accepted, at the connectors that the stored request names, and each of
 * these needs one. What is forbidden there is stored with it: what the page said and what is by now.
 */
async function storeChosenConnections(
  tx: Prisma.TransactionClient,
  row: RecordedDelegation,
  choices: Awaited<ReturnType<typeof choicesOf>>,
  chosen: ReadonlySet<string>,
): Promise<void> {
  const rows = [...new Map(row.connections.map((entry) => [entry.connector.key, entry])).values()];
  const data = rows.flatMap((entry) => {
    const { connectorId, connector } = entry;
    const ids = (choices.get(connector.key) ?? []).flatMap(({ id }) =>
      chosen.has(id) ? [id] : [],
    );
    return ids.map((connectionId) => ({
      id: randomUUID(),
      delegationId: row.id,
      connectorId,
      connectionId,
      except: bansOf(entry),
    }));
  });
  if (data.length !== chosen.size) throw connectionChanged();
  if (rows.some(({ connectorId }) => !data.some((entry) => entry.connectorId === connectorId)))
    throw new ConnectorError(
      "connection_required",
      "Choose a connection for every connector.",
      409,
    );
  await tx.agentDelegationConnection.deleteMany({ where: { delegationId: row.id } });
  await tx.agentDelegationConnection.createMany({ data }).catch((error: unknown) => {
    // Deleted since it was listed.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003")
      throw connectionChanged();
    throw error;
  });
}

/**
 * The person's answer. Allowing checks everything again and replaces the active delegation of the
 * same agent, if there is one. `connections` are the ids that the person chose for the connectors.
 * Administrators cannot answer for anyone.
 */
export async function decideDelegation(
  actor: PersonActor,
  id: string,
  allow: boolean,
  connections: readonly string[] = [],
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
    const keys = delegatedConnections(row).map(({ connector }) => connector);
    const { targets, connectors } = await assertPartsOpen(tx, {
      machine: { id: row.machineClientId, clientId: row.machineClient.clientId },
      rights,
      connectors: keys,
      confirmed: (resource) => confirmedAt(row, resource),
    });
    const { scopeKeys } = await assertPersonHolds(tx, person, requiredScopesOf(rights, connectors));
    const { email, requestId } = actor;
    const choices = await choicesOf(tx, { id: actor.id, email, requestId, scopeKeys }, keys);
    await storeChosenConnections(tx, row, choices, new Set(connections));
    for (const { id: resourceId, narrowedBy } of targets)
      await tx.agentDelegationScope.updateMany({
        where: { delegationId: id, resourceId },
        data: { narrowedBy },
      });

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
    const granted = await find();
    await storeDelegationEvent(tx, { event: "granted", row: granted, actor });
    return viewOf(tx, granted, now);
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
    connectors: delegatedConnections(row),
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
