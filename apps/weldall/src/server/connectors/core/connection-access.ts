import { AUTOMATIONS_SCOPE_KEY, db, Prisma } from "@weldall/db";
import { prepareEffectiveScopesRequiringSystemScopeFor } from "../../policy/resources";
import type { AgentBan } from "../../delegations/bans";
import {
  assertDelegatedConnection,
  prepareDelegatedActor,
} from "../../delegations/connector-calls";
import { ConnectorError, type AuthorizedConnectorActor } from "../contracts";
import { canAccessConnector, connectorScopeInclude, openConnections } from "../access";

export const connectionUseInclude = {
  connector: { include: connectorScopeInclude },
  useScopes: { include: { scope: { select: { key: true } } } },
} as const;

export function connectionDenied(): never {
  throw new ConnectorError("connection_denied", "Connection is not available to this caller.", 403);
}

export function canUseConnection(
  row: {
    id: string;
    ownerId: string;
    accessMode: "OWNER_ONLY" | "SCOPED";
    key: string | null;
    useScopes: { scope: { key: string } }[];
  },
  actor: AuthorizedConnectorActor,
): boolean {
  if (actor.lease)
    return (
      row.accessMode === "OWNER_ONLY" &&
      row.id === actor.lease.connectionId &&
      row.ownerId === actor.lease.ownerId
    );
  // An agent may use what its person may, and of that only what they chose.
  if (
    actor.delegation &&
    !openConnections(actor.delegation).some(({ connectionId }) => connectionId === row.id)
  )
    return false;
  if (row.accessMode === "OWNER_ONLY")
    return (
      actor.type !== "machine" &&
      row.ownerId === actor.id &&
      row.key === null &&
      row.useScopes.length === 0
    );
  return (
    row.key !== null &&
    row.useScopes.length > 0 &&
    row.useScopes.every(({ scope }) => actor.scopeKeys.some((key) => key === scope.key))
  );
}

/** The machine as stored now: enabled, not deactivated, and still holding the token's key. */
async function liveMachine(tx: Prisma.TransactionClient, actor: AuthorizedConnectorActor) {
  const machine = await tx.machineClient.findUnique({
    where: { id: actor.delegation?.machineClientId ?? actor.id },
    include: { keys: true, allowedScopes: { include: { scope: true } } },
  });
  if (
    !machine?.enabled ||
    machine.deactivatedAt ||
    machine.clientId !== actor.clientId ||
    !machine.keys.some(
      (key) => key.kid === actor.keyId && key.thumbprint === actor.keyThumbprint && !key.revokedAt,
    )
  )
    connectionDenied();
  return machine;
}

/** Preparation performs remote I/O without holding a transaction or a database connection. */
async function prepareConnectorActor(actor: AuthorizedConnectorActor) {
  const { lease, delegation } = actor;
  if (delegation) {
    const readAgent = await prepareDelegatedActor({ ...actor, delegation });
    return async (tx: Prisma.TransactionClient): Promise<AuthorizedConnectorActor> => {
      const live = await readAgent(tx);
      await liveMachine(tx, actor);
      return live;
    };
  }
  if (lease) {
    const readOwner = await prepareConnectorActor({
      id: lease.ownerId,
      requestId: actor.requestId,
      scopeKeys: [],
    });
    return async (tx: Prisma.TransactionClient): Promise<AuthorizedConnectorActor> => {
      const machine = await liveMachine(tx, actor);
      if (!machine.allowedScopes.some(({ scope }) => scope.key === AUTOMATIONS_SCOPE_KEY))
        connectionDenied();
      const row = await tx.connectionLease.findUnique({
        where: { id: lease.id },
        include: { connection: { select: { connector: { select: { leaseMaxDays: true } } } } },
      });
      if (row?.machineClientId !== machine.id) connectionDenied();
      if (row.status === "ACTIVE" && row.expiresAt! <= new Date())
        throw new ConnectorError("lease_expired", "The connection lease has expired.", 403);
      if (row.status !== "ACTIVE")
        throw new ConnectorError("lease_revoked", "The connection lease was revoked.", 403);
      if (row.fileHash !== lease.presentedFileHash)
        throw new ConnectorError(
          "lease_hash_mismatch",
          "The automation file differs from the one the owner confirmed.",
          409,
        );
      if (row.connection.connector.leaseMaxDays === null)
        throw new ConnectorError(
          "leases_disabled",
          "Connection leases are not enabled for this connector.",
          403,
        );
      return { ...actor, scopeKeys: (await readOwner(tx)).scopeKeys };
    };
  }
  if (actor.type === "machine")
    return async (tx: Prisma.TransactionClient): Promise<AuthorizedConnectorActor> => {
      const machine = await liveMachine(tx, actor);
      // Token scopes remain an upper bound on current database assignments.
      const scopeKeys = actor.scopeKeys.filter((key) =>
        machine.allowedScopes.some(({ scope }) => scope.key === key),
      );
      if (!scopeKeys.some((key) => key === "weldall:mcp")) connectionDenied();
      return { ...actor, scopeKeys };
    };
  const user = await db.user.findUnique({ where: { id: actor.id }, select: { email: true } });
  if (!user) connectionDenied();
  const readScopes = await prepareEffectiveScopesRequiringSystemScopeFor({
    email: user.email,
    requiredSystemScope: "weldall:login",
  });
  return async (tx: Prisma.TransactionClient): Promise<AuthorizedConnectorActor> => {
    const current = await tx.user.findUnique({ where: { id: actor.id }, select: { email: true } });
    if (!current || current.email !== user.email) connectionDenied();
    const scopeKeys = await readScopes(tx);
    if (!scopeKeys) connectionDenied();
    return { ...actor, scopeKeys };
  };
}

export async function liveConnectorActor(actor: AuthorizedConnectorActor) {
  const readActor = await prepareConnectorActor(actor);
  return db.$transaction(readActor, {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

/** Prepare outside a transaction; every resolution still reads its live grants and connection state. */
export async function prepareConnectionAccess(actor: AuthorizedConnectorActor) {
  const readActor = await prepareConnectorActor(actor);
  return async (tx: Prisma.TransactionClient, selector: string) => {
    if (!selector || selector.length > 160) connectionDenied();
    const live = await readActor(tx);
    // Resolve IDs globally first: an inaccessible ID must not fall through to a shadowing name/key.
    const row =
      (await tx.connection.findUnique({
        where: { id: selector },
        include: connectionUseInclude,
      })) ??
      (actor.type !== "machine"
        ? await tx.connection.findFirst({
            where: { ownerId: actor.id, name: selector, accessMode: "OWNER_ONLY" },
            include: connectionUseInclude,
          })
        : null) ??
      (await tx.connection.findUnique({ where: { key: selector }, include: connectionUseInclude }));
    const bans: AgentBan[] = live.delegation
      ? assertDelegatedConnection({ ...live, delegation: live.delegation }, row)
      : [];
    if (!row) connectionDenied();
    const usable =
      canUseConnection(row, live) &&
      row.enabled &&
      row.connector.enabled &&
      canAccessConnector({ connector: row.connector, actor: live });
    if (usable && (actor.lease || actor.delegation) && row.status === "RECONNECT_REQUIRED")
      throw new ConnectorError("reconnect_required", "Reconnect this connection.", 409);
    if (!usable || !row.credentialId || !["READY", "REFRESHING"].includes(row.status))
      connectionDenied();
    return {
      row,
      authorizationSource: row.accessMode === "SCOPED" ? ("scope" as const) : ("owner" as const),
      /** What administrators forbid agents there. Empty for everyone else. */
      bans,
    };
  };
}

/** Fresh standalone resolution, including group membership lookup, e.g. before a later MCP dispatch. */
export async function resolveUsableConnection({
  actor,
  selector,
}: {
  actor: AuthorizedConnectorActor;
  selector: string;
}) {
  const resolve = await prepareConnectionAccess(actor);
  return db.$transaction((tx) => resolve(tx, selector), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}
