import { db, Prisma } from "@weldall/db";
import type { AgentBan } from "../../delegations/bans";
import { ForbiddenToAgents } from "../../delegations/errors";
import { ConnectorError, type AuthorizedConnectorActor } from "../contracts";
import { assertConnectorAccess } from "../access";
import { runConnectorTransaction } from "../configuration";
import { getConnectorProvider } from "../registry";
import type { ConnectorProvider, ProviderGrant } from "../provider";
import { isSerializationFailure, retrySerializationFailure } from "../../serialization";
import { findBan, type AgentCall } from "./agent-bans";
import { accessCredentials } from "./connections";
import { prepareConnectionAccess, resolveUsableConnection } from "./connection-access";

/**
 * Calls through one connection at the same time change its row, and only one of them commits at
 * first. Nothing has left for the provider yet, so the others try again, and whoever never gets its
 * turn hears that it may.
 */
const runContendedTransaction: typeof runConnectorTransaction = async (operation) => {
  try {
    return await retrySerializationFailure(() => runConnectorTransaction(operation), 10);
  } catch (error) {
    if (!isSerializationFailure(error)) throw error;
    throw new ConnectorError(
      "rate_limit",
      "Too many calls use this connection at the same time. This one was not sent. Retry it.",
      429,
      1,
    );
  }
};

type Access = Awaited<ReturnType<typeof resolveUsableConnection>>;
type Row = Access["row"];
export interface AuthorizedConnectionUse {
  row: Row;
  credentials: object;
  grant: ProviderGrant;
  provider: ConnectorProvider;
  authorizationSource: "owner" | "scope";
  credentialManagerId: string;
  actor: AuthorizedConnectorActor;
  /** What administrators forbid agents there. Empty for everyone else. */
  bans: readonly AgentBan[];
  /** For a leased actor, the index of the lease call that preflight matched. */
  leaseCallIndex?: number;
  signal: AbortSignal;
  /** Fresh state checks before dispatch/return. Shared discovery supplies its own lifetime signal. */
  assertCurrent(signal?: AbortSignal): Promise<void>;
}

/** The sole credential-use seam shared by HTTP proxy and MCP. */
export async function authorizeConnectionUse<T>(input: {
  actor: AuthorizedConnectorActor;
  selector: string;
  connectorKey: string;
  signal: AbortSignal;
  /**
   * The caller dispatches once, within this HTTP request (the proxy). assertCurrent then rereads
   * the connection with this request's membership and keeps the grant checked here.
   */
  sameRequest?: boolean;
  /**
   * What is about to happen at the provider, for the bans on agents. Asked for after preflight and
   * again before each dispatch, so it names the address or tool that is really sent.
   */
  call?: () => AgentCall;
  /** For a leased actor, returns the index of the lease call the request matched. */
  preflight?: (row: Row, provider: ConnectorProvider) => void | number | Promise<void | number>;
  run: (context: AuthorizedConnectionUse) => Promise<T>;
}): Promise<T> {
  const { actor, signal } = input;
  if (!input.selector || input.selector.length > 160)
    throw new ConnectorError(
      "connection_denied",
      "Connection is not available to this caller.",
      403,
    );
  signal.throwIfAborted();
  // One membership lookup for the whole use; each transaction still reads live grants and state.
  const resolve = await prepareConnectionAccess(actor);
  const readCurrent = (selector: string) =>
    db.$transaction((tx) => resolve(tx, selector), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
  const { row: initial, authorizationSource, bans } = await readCurrent(input.selector);
  const provider = getConnectorProvider(initial.connector.providerType);
  const authorize = (row: Row, allowRefreshing = false) => {
    assertConnectorAccess({ connector: row.connector, actor });
    if (
      !row.enabled ||
      !row.credentialId ||
      !row.connector.enabled ||
      (row.status !== "READY" && row.status !== "REFRESHING") ||
      row.connector.key !== input.connectorKey
    )
      throw new ConnectorError(
        "connection_denied",
        "Connection is not available to this caller.",
        403,
      );
    // Another call's refresh ends by itself; the caller may repeat a read.
    if (row.status === "REFRESHING" && !allowRefreshing)
      throw new ConnectorError(
        "connection_unavailable",
        "Connection is not ready. Retry after an in-progress refresh or reconnect.",
        409,
      );
    provider.validateSetupInput({
      config: row.connector.providerConfig,
      value: row.providerSelection,
    });
  };
  const assertNotForbidden = (current: readonly AgentBan[]) => {
    const ban = current.length && input.call ? findBan(provider, current, input.call()) : null;
    if (ban !== null) throw new ForbiddenToAgents(ban);
  };
  authorize(initial, true);
  const leaseCallIndex = (await input.preflight?.(initial, provider)) ?? undefined;
  assertNotForbidden(bans);
  signal.throwIfAborted();
  await runContendedTransaction(async (tx) => {
    signal.throwIfAborted();
    const { row } = await resolve(tx, initial.id);
    authorize(row, true);
    const reset = row.rateWindow.getTime() <= Date.now() - 60_000;
    if (!reset && row.rateCount >= 60)
      throw new ConnectorError(
        "rate_limit",
        "Weldall connection request limit exceeded. Retry next minute.",
        429,
        Math.max(1, Math.ceil((row.rateWindow.getTime() + 60_000 - Date.now()) / 1000)),
      );
    await tx.connection.update({
      where: { id: row.id, version: row.version },
      data: {
        rateWindow: reset ? new Date() : row.rateWindow,
        rateCount: reset ? 1 : { increment: 1 },
      },
    });
    if (actor.lease) {
      const key = {
        leaseId: actor.lease.id,
        callIndex: leaseCallIndex!,
        day: new Date(new Date().toISOString().slice(0, 10)),
      };
      const { count } = await tx.connectionLeaseUsage.upsert({
        where: { leaseId_callIndex_day: key },
        create: { ...key, count: 1 },
        update: { count: { increment: 1 } },
      });
      if (!(count <= actor.lease.calls[key.callIndex]!.dailyLimit))
        throw new ConnectorError(
          "lease_limit_reached",
          "The daily limit of this connection lease is reached. Retry tomorrow.",
          429,
        );
    }
  });
  const { credentials, row } = await accessCredentials({ actor, selector: initial.id, resolve });
  authorize(row);
  let grant: ProviderGrant;
  try {
    grant = await provider.ensureGrantCurrent({
      config: row.connector.providerConfig,
      selection: row.providerSelection,
      credentials,
      previousGrant: provider.parseGrant(row.providerGrant),
    });
  } catch (error) {
    if (error instanceof ConnectorError && error.code === "grant_mismatch")
      await db.connection.updateMany({
        where: { id: initial.id, version: row.version, status: "READY" },
        data: { status: "RECONNECT_REQUIRED", version: { increment: 1 } },
      });
    throw error;
  }
  const check = ({ row: current, bans }: Access, dispatchSignal = signal) => {
    dispatchSignal.throwIfAborted();
    authorize(current);
    assertNotForbidden(bans);
    if (current.version !== row.version || current.connector.version !== row.connector.version)
      throw new ConnectorError(
        "conflict",
        "Connection changed before dispatch. Reload its state.",
        409,
      );
  };
  await runContendedTransaction(async (tx) => {
    check(await resolve(tx, initial.id));
    await tx.connection.update({
      where: { id: row.id, version: row.version },
      data: {
        providerGrant: JSON.parse(JSON.stringify(grant)) as Prisma.InputJsonObject,
        lastUsedAt: new Date(),
        requestCount: { increment: 1 },
      },
    });
  });
  return input.run({
    row,
    credentials,
    grant,
    provider,
    bans,
    authorizationSource,
    credentialManagerId: row.ownerId,
    actor,
    ...(leaseCallIndex !== undefined && { leaseCallIndex }),
    signal,
    assertCurrent: async (dispatchSignal = signal) => {
      if (input.sameRequest) {
        check(await readCurrent(row.id), dispatchSignal);
        return;
      }
      check(await resolveUsableConnection({ selector: row.id, actor }), dispatchSignal);
      await provider.ensureGrantCurrent({
        config: row.connector.providerConfig,
        selection: row.providerSelection,
        credentials,
        previousGrant: grant,
      });
    },
  });
}
