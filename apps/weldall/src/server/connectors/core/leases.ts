import { randomUUID } from "node:crypto";
import { AUTOMATIONS_SCOPE_KEY, db, type Prisma } from "@weldall/db";
import { z } from "zod";
import { WELDALL_ISSUER } from "../../oauth/constants";
import { assertConnectorAccess, connectorScopeInclude } from "../access";
import { writeConnectorAuditLog, type ConnectorAuditDetails } from "../audit";
import { runConnectorTransaction } from "../configuration";
import { ConnectorError, type AuthorizedConnectorActor, type ConnectorActor } from "../contracts";
import { getConnectorProvider } from "../registry";
import { executeConnectionRequest } from "./execution";
import { checkLeaseQueries, HIDDEN_TEXT, type StoredLeaseCall } from "./lease-calls";
import { parseCanonicalHttps } from "./transport";

const day = 86_400_000;
// The person reads title and automation id as what they confirm: no hidden or reordering text.
const visibleText = z
  .string()
  .min(1)
  .max(200)
  .refine((text) => !HIDDEN_TEXT.test(text));

const leaseConnectionSchema = z
  .object({
    connector: z.string().max(120),
    connection: z.string().max(160).optional(),
    calls: z
      .array(
        z
          .object({
            method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
            url: z.string(),
            dailyLimit: z.number().int().positive().max(10_000),
            bodies: z.array(z.record(z.string(), z.unknown())).optional(),
            // Checked by checkLeaseQueries: zod's record would drop a name such as __proto__.
            queries: z.unknown().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();
const leaseFields = {
  automationId: visibleText,
  title: visibleText,
  fileHash: z.string().regex(/^[0-9a-f]{64}$/),
  days: z.number().int().positive(),
};

/** One connection's calls, or several connections' calls that the owner confirms together. */
export const leaseRequestSchema = z.union([
  z.object({ ...leaseFields, connections: z.array(leaseConnectionSchema).min(1).max(10) }).strict(),
  leaseConnectionSchema
    .extend(leaseFields)
    .strict()
    .transform(({ connector, connection, calls, ...fields }) => ({
      ...fields,
      connections: [{ connector, connection, calls }],
    })),
]);

const leaseInclude = {
  connection: {
    select: {
      name: true,
      accountName: true,
      providerSelection: true,
      providerGrant: true,
      owner: { select: { email: true } },
      connector: { select: { key: true, name: true, providerType: true } },
    },
  },
} satisfies Prisma.ConnectionLeaseInclude;
type LeaseRow = Prisma.ConnectionLeaseGetPayload<{ include: typeof leaseInclude }>;

const leaseStatus = ({ status, confirmBy, expiresAt }: LeaseRow) =>
  (status === "PENDING" && confirmBy <= new Date()) ||
  (status === "ACTIVE" && expiresAt! <= new Date())
    ? "expired"
    : status.toLowerCase();

const leaseSummary = (lease: LeaseRow) => ({
  id: lease.id,
  groupId: lease.groupId,
  automationId: lease.automationId,
  title: lease.title,
  connector: lease.connection.connector.key,
  connection: lease.connection.name,
  status: leaseStatus(lease),
  fileHash: lease.fileHash,
  expiresAt: lease.expiresAt,
  createdAt: lease.createdAt,
});

/** One instant for the page and the confirmation, independent of when either happens. */
const leaseExpiry = ({ createdAt, days }: { createdAt: Date; days: number }) =>
  new Date(createdAt.getTime() + days * day);

const notFound = () => new ConnectorError("not_found", "Connection lease not found.", 404);

/**
 * The rows of the group a lease id names: the id of any row, or the group's id, which stays valid
 * after its own row went with its connection. Ordered as the page shows them: by connector name.
 */
async function findGroup(tx: Prisma.TransactionClient, id: string) {
  const row = await tx.connectionLease.findFirst({ where: { OR: [{ id }, { groupId: id }] } });
  if (!row) return [];
  return tx.connectionLease.findMany({
    where: { groupId: row.groupId },
    include: leaseInclude,
    orderBy: [
      { connection: { connector: { name: "asc" } } },
      { connection: { connector: { key: "asc" } } },
    ],
  });
}

type LeaseRequest = z.infer<typeof leaseRequestSchema>;

/** Stores a pending lease for the one automations machine; it allows nothing until the owner confirms it. */
export async function requestLease({
  actor,
  input,
}: {
  actor: AuthorizedConnectorActor;
  input: LeaseRequest;
}) {
  const { connections } = input;
  // A group holds at most one lease at each connector.
  if (new Set(connections.map(({ connector }) => connector)).size !== connections.length)
    throw new ConnectorError("invalid_request", "A request names each connector once.");
  const machines = await db.machineAllowedScope.findMany({
    where: { scope: { key: AUTOMATIONS_SCOPE_KEY }, client: { enabled: true } },
    select: { client: { select: { id: true } } },
    take: 2,
  });
  if (machines.length !== 1)
    throw new ConnectorError(
      "leases_disabled",
      "Connection leases need exactly one enabled machine client with weldall:automations.",
      403,
    );
  // Every connection passes all checks before any row is written.
  const parts = [];
  for (const entry of connections)
    try {
      parts.push(await prepareConnection({ actor, entry }));
    } catch (error) {
      // Each entry counts its calls from 1: with several, the refusal names its connector.
      if (!(error instanceof ConnectorError) || connections.length === 1) throw error;
      throw new ConnectorError(
        error.code,
        `Connection ${entry.connector}: ${error.message}`,
        error.status,
      );
    }
  const groupId = randomUUID();
  const createdAt = new Date();
  const days = Math.min(input.days, ...parts.map(({ maxDays }) => maxDays));
  // One statement: the rows of a group are stored together or not at all.
  await db.connectionLease.createMany({
    data: parts.map(({ connectionId, calls }, index) => ({
      id: index ? randomUUID() : groupId,
      groupId,
      connectionId,
      ownerId: actor.id,
      machineClientId: machines[0]!.client.id,
      automationId: input.automationId,
      title: input.title,
      fileHash: input.fileHash,
      // The templates come from the parsed JSON request.
      calls: calls as Prisma.InputJsonValue,
      status: "PENDING",
      createdAt,
      confirmBy: new Date(createdAt.getTime() + 15 * 60_000),
      days,
    })),
  });
  return { id: groupId, confirmUrl: `${WELDALL_ISSUER}/connections/leases/${groupId}` };
}

/** Checks one connection of a request: its connector, the person's connection there and the calls. */
async function prepareConnection({
  actor,
  entry,
}: {
  actor: AuthorizedConnectorActor;
  entry: LeaseRequest["connections"][number];
}) {
  const connector = await db.connector.findUnique({
    where: { key: entry.connector },
    include: connectorScopeInclude,
  });
  if (!connector) throw new ConnectorError("not_found", "Connector not found.", 404);
  assertConnectorAccess({ connector, actor });
  const provider = getConnectorProvider(connector.providerType);
  const { leases } = provider;
  if (connector.leaseMaxDays === null || !leases)
    throw new ConnectorError(
      "leases_disabled",
      "Connection leases are not enabled for this connector.",
      403,
    );
  const connections = await db.connection.findMany({
    where: {
      ownerId: actor.id,
      connectorId: connector.id,
      accessMode: "OWNER_ONLY",
      ...(entry.connection ? { OR: [{ id: entry.connection }, { name: entry.connection }] } : {}),
    },
    select: { id: true, providerSelection: true, providerGrant: true },
    take: 2,
  });
  if (connections.length === 0)
    throw new ConnectorError("no_connection", "You have no connection at this connector.", 409);
  if (connections.length > 1)
    throw new ConnectorError(
      "connection_ambiguous",
      "You have several connections at this connector. Name one.",
      409,
    );
  const queries = entry.calls.map(({ method, queries }) => checkLeaseQueries(method, queries));
  const [connection] = connections;
  const calls = entry.calls.map((call, index) => {
    // An address the connection cannot reach fails here, with the provider's code, not in a run.
    try {
      provider.resolveUpstreamUrl({
        requestedUrl: parseCanonicalHttps(call.url),
        method: call.method,
        config: connector.providerConfig,
        selection: connection!.providerSelection,
        grant: provider.parseGrant(connection!.providerGrant),
      });
      const prepared = leases.prepareCall(call);
      return queries[index] ? { ...prepared, queries: queries[index] } : prepared;
    } catch (error) {
      if (!(error instanceof ConnectorError)) throw error;
      throw new ConnectorError(
        error.code,
        `Call ${index + 1} (${call.method} ${call.url}): ${error.message}`,
        error.status,
      );
    }
  });
  // Two equal calls after normalization are refused: only the first would be enforced.
  if (new Set(calls.map(({ method, url }) => `${method} ${url}`)).size !== calls.length)
    throw new ConnectorError("invalid_request", "Two calls are the same.");
  return { connectionId: connection!.id, calls, maxDays: connector.leaseMaxDays };
}

/** Returns what the owner confirms: per connection the stored calls after normalization, and the expiry date. */
export async function getLease({ actor, id }: { actor: ConnectorActor; id: string }) {
  const rows = await findGroup(db, id);
  const [lease] = rows;
  if (!lease || lease.ownerId !== actor.id) throw notFound();
  return {
    id: lease.groupId,
    title: lease.title,
    automationId: lease.automationId,
    parts: rows.map(({ connection, calls }) => {
      const provider = getConnectorProvider(connection.connector.providerType);
      return {
        connector: connection.connector.name,
        account: connection.accountName,
        connection: connection.name,
        // The connection's site, for providers that name one.
        details:
          provider.describeConnection({
            selection: connection.providerSelection,
            grant: connection.providerGrant,
          }).details ?? [],
        calls: (calls as StoredLeaseCall[]).map((call) => ({
          ...call,
          description: provider.leases?.describeCall(call),
        })),
      };
    }),
    // The rows of a group change together: any one's state is the group's.
    status: leaseStatus(lease),
    // Only confirming sets expiresAt, so the page can tell a declined request from a revoked lease.
    confirmed: lease.expiresAt !== null,
    expiresAt: lease.expiresAt ?? leaseExpiry(lease),
  };
}

/**
 * What the provider calls the spaces, files, pages and channels of a pending request right now, by
 * call address. Each lookup is an ordinary call by the owner through their own connection; without
 * the permission, an answer in time or a plain name, the address gets no name.
 */
export async function getLeaseNames({
  actor,
  id,
  request,
}: {
  actor: AuthorizedConnectorActor;
  id: string;
  request: Request;
}) {
  const rows = await findGroup(db, id);
  const [lease] = rows;
  if (!lease || lease.ownerId !== actor.id || leaseStatus(lease) !== "pending") throw notFound();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
  const names: Record<string, string> = {};
  await Promise.all(
    rows.map(async ({ connection, connectionId, calls }) => {
      const { leases } = getConnectorProvider(connection.connector.providerType);
      // By lookup address. One after the other, so that only the first can meet a token refresh; at
      // most ten, since they count toward the connection's requests per minute.
      const found = new Map<string, string | undefined>();
      for (const call of calls as StoredLeaseCall[]) {
        const lookup = leases?.lookupName(call);
        if (!lookup) continue;
        if (!found.has(lookup.url)) {
          if (found.size === 10) continue;
          found.set(
            lookup.url,
            await lookUpName({
              actor,
              connectorKey: connection.connector.key,
              path: lookup.path,
              request: new Request(request.url, {
                headers: {
                  "x-weldall-connection": connectionId,
                  "x-weldall-upstream-url": lookup.url,
                },
                signal,
              }),
            }),
          );
        }
        const name = found.get(lookup.url);
        if (name) names[call.url] = name;
      }
    }),
  );
  return { names };
}

async function lookUpName({
  path,
  ...call
}: Parameters<typeof executeConnectionRequest>[0] & { path: readonly string[] }) {
  try {
    call.request.signal.throwIfAborted();
    const response = await executeConnectionRequest(call);
    if (!response.ok) return undefined;
    const name = path.reduce<unknown>(
      (value, key) => (value as Record<string, unknown> | undefined)?.[key],
      await response.json(),
    );
    return visibleText.safeParse(name).data;
  } catch {
    // executeConnectionRequest has audited the refusal; the page shows the link without a name.
    return undefined;
  }
}

/** Only the owner decides, for the whole group. Confirming replaces the owner's active leases for the same automation. */
export async function decideLease({
  actor,
  id,
  confirm,
}: {
  actor: ConnectorActor;
  id: string;
  confirm: boolean;
}) {
  // Serializable: all rows of the group change, with their audit events, or none.
  return runConnectorTransaction(async (tx) => {
    const rows = await findGroup(tx, id);
    const [lease] = rows;
    if (!lease) throw notFound();
    if (lease.ownerId !== actor.id)
      throw new ConnectorError("forbidden", "Only the owner can decide on this lease.", 403);
    if (lease.status !== "PENDING")
      throw new ConnectorError("conflict", "This lease was already decided.", 409);
    const now = new Date();
    if (lease.confirmBy <= now)
      throw new ConnectorError(
        "lease_request_expired",
        "This request has expired. Request the lease again.",
        410,
      );
    if (confirm) {
      const replaced = await tx.connectionLease.updateManyAndReturn({
        where: { ownerId: lease.ownerId, automationId: lease.automationId, status: "ACTIVE" },
        data: { status: "REVOKED", revokedAt: now, revokedById: actor.id },
      });
      for (const row of replaced)
        await writeLeaseAuditLog({
          tx,
          actor,
          lease: row,
          operation: "revoke",
          details: { replacedBy: lease.groupId },
        });
    }
    await tx.connectionLease.updateMany({
      where: { groupId: lease.groupId },
      data: confirm
        ? { status: "ACTIVE", expiresAt: leaseExpiry(lease) }
        : { status: "REVOKED", revokedAt: now, revokedById: actor.id },
    });
    for (const row of rows)
      await writeLeaseAuditLog(
        confirm
          ? {
              tx,
              actor,
              lease: row,
              operation: "grant",
              // What the owner confirmed and to whom, until when: the event outlives the row.
              details: {
                fileHash: row.fileHash,
                machineClientId: row.machineClientId,
                expiresAt: leaseExpiry(row).toISOString(),
              },
            }
          : { tx, actor, lease: row, operation: "decline" },
      );
    return { status: confirm ? "active" : "revoked" };
  });
}

/** Ends a pending or active lease with its whole group. Without `admin`, only the owner's own leases are found. */
export async function revokeLease({
  actor,
  id,
  admin = false,
}: {
  actor: ConnectorActor;
  id: string;
  admin?: boolean;
}) {
  // Read committed: of two concurrent revokes the second updates nothing and writes no event.
  return db.$transaction(async (tx) => {
    const [lease] = await findGroup(tx, id);
    if (!lease || (!admin && lease.ownerId !== actor.id)) throw notFound();
    const revoked = await tx.connectionLease.updateManyAndReturn({
      where: { groupId: lease.groupId, status: { in: ["PENDING", "ACTIVE"] } },
      data: { status: "REVOKED", revokedAt: new Date(), revokedById: actor.id },
    });
    for (const row of revoked)
      await writeLeaseAuditLog({ tx, actor, lease: row, operation: "revoke" });
    return { revoked: true };
  });
}

/** The machine's confirmed leases for one automation. The proxy decides expiry by the date. */
export async function listLeasesForMachine({
  actor,
  automationId,
}: {
  actor: ConnectorActor;
  automationId: string;
}) {
  const leases = await db.connectionLease.findMany({
    // Only confirming sets expiresAt: open and declined requests are no leases for the machine.
    where: { machineClientId: actor.id, automationId, expiresAt: { not: null } },
    include: leaseInclude,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: 200,
  });
  return {
    leases: leases.map((lease) => ({
      id: lease.id,
      status: leaseStatus(lease),
      fileHash: lease.fileHash,
      expiresAt: lease.expiresAt,
      connector: lease.connection.connector.key,
      owner: lease.connection.owner.email,
      ownerId: lease.ownerId,
    })),
  };
}

function writeLeaseAuditLog({
  tx,
  actor,
  lease,
  operation,
  details,
}: {
  tx: Prisma.TransactionClient;
  actor: ConnectorActor;
  lease: { id: string; ownerId: string; automationId: string; connectionId: string };
  operation: "grant" | "decline" | "revoke";
  details?: ConnectorAuditDetails;
}) {
  return writeConnectorAuditLog({
    tx,
    actor,
    event: "lifecycle",
    subjectId: lease.id,
    operation: `lease.${operation}`,
    details: {
      ownerId: lease.ownerId,
      automationId: lease.automationId,
      connectionId: lease.connectionId,
      ...details,
    },
  });
}

/** The caller's own leases and requests, newest first. */
export async function listLeasesForOwner(actor: ConnectorActor) {
  const leases = await db.connectionLease.findMany({
    where: { ownerId: actor.id },
    include: leaseInclude,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: 200,
  });
  return { leases: leases.map(leaseSummary) };
}

const active = () => ({ status: "ACTIVE" as const, expiresAt: { gt: new Date() } });

/**
 * Every active lease of a person that has not passed its date. No limit: an automation has one
 * group of them at most, and what is cut off could not be ended.
 */
export async function listActiveLeasesForOwner(ownerId: string) {
  const leases = await db.connectionLease.findMany({
    where: { ownerId, ...active() },
    include: leaseInclude,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  return leases.map(leaseSummary);
}

/** Every active lease that has not passed its date, for administrators. */
export async function listLeasesForAdmin() {
  const leases = await db.connectionLease.findMany({
    where: active(),
    include: leaseInclude,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: 200,
  });
  return leases.map((lease) => ({
    ...leaseSummary(lease),
    connectorName: lease.connection.connector.name,
    owner: lease.connection.owner.email,
  }));
}
