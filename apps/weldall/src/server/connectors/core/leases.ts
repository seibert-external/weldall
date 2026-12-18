import { randomUUID } from "node:crypto";
import { AUTOMATIONS_SCOPE_KEY, db, type Prisma } from "@weldall/db";
import { z } from "zod";
import { WELDALL_ISSUER } from "../../oauth/constants";
import { assertConnectorAccess, connectorScopeInclude } from "../access";
import { writeConnectorAuditLog, type ConnectorAuditDetails } from "../audit";
import { runConnectorTransaction } from "../configuration";
import { ConnectorError, type AuthorizedConnectorActor, type ConnectorActor } from "../contracts";
import { getConnectorProvider } from "../registry";
import { checkLeaseQueries, HIDDEN_TEXT, type StoredLeaseCall } from "./lease-calls";
import { parseCanonicalHttps } from "./transport";

const day = 86_400_000;
// The person reads title and automation id as what they confirm: no hidden or reordering text.
const visibleText = z
  .string()
  .min(1)
  .max(200)
  .refine((text) => !HIDDEN_TEXT.test(text));

export const leaseRequestSchema = z
  .object({
    connector: z.string().max(120),
    connection: z.string().max(160).optional(),
    automationId: visibleText,
    title: visibleText,
    fileHash: z.string().regex(/^[0-9a-f]{64}$/),
    days: z.number().int().positive(),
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

/** Stores a pending lease for the one automations machine; it allows nothing until the owner confirms it. */
export async function requestLease({
  actor,
  input,
}: {
  actor: AuthorizedConnectorActor;
  input: z.infer<typeof leaseRequestSchema>;
}) {
  const connector = await db.connector.findUnique({
    where: { key: input.connector },
    include: connectorScopeInclude,
  });
  if (!connector) throw new ConnectorError("not_found", "Connector not found.", 404);
  assertConnectorAccess({ connector, actor });
  const provider = getConnectorProvider(connector.providerType);
  const { leases } = provider;
  const machines = await db.machineAllowedScope.findMany({
    where: { scope: { key: AUTOMATIONS_SCOPE_KEY }, client: { enabled: true } },
    select: { client: { select: { id: true } } },
    take: 2,
  });
  if (connector.leaseMaxDays === null || !leases)
    throw new ConnectorError(
      "leases_disabled",
      "Connection leases are not enabled for this connector.",
      403,
    );
  if (machines.length !== 1)
    throw new ConnectorError(
      "leases_disabled",
      "Connection leases need exactly one enabled machine client with weldall:automations.",
      403,
    );
  const connections = await db.connection.findMany({
    where: {
      ownerId: actor.id,
      connectorId: connector.id,
      accessMode: "OWNER_ONLY",
      ...(input.connection ? { OR: [{ id: input.connection }, { name: input.connection }] } : {}),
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
  const queries = input.calls.map(({ method, queries }) => checkLeaseQueries(method, queries));
  const [connection] = connections;
  const calls = input.calls.map((call, index) => {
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
  const createdAt = new Date();
  const lease = await db.connectionLease.create({
    data: {
      id: randomUUID(),
      connectionId: connection!.id,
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
      days: Math.min(input.days, connector.leaseMaxDays),
    },
  });
  return { id: lease.id, confirmUrl: `${WELDALL_ISSUER}/connections/leases/${lease.id}` };
}

/**
 * Which site or tenant, for providers whose connection names one. A stored grant or selection the
 * provider cannot read (its schema refuses it, or the provider calls it a mismatch) loses only these
 * lines, not the page that decides the lease; any other error surfaces.
 */
function connectionDetails(
  provider: ReturnType<typeof getConnectorProvider>,
  connection: { providerSelection: unknown; providerGrant: unknown },
) {
  try {
    return (
      provider.describeConnection({
        selection: connection.providerSelection,
        grant: connection.providerGrant,
      }).details ?? []
    );
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof ConnectorError) return [];
    throw error;
  }
}

/** Returns what the owner confirms: the stored calls after normalization and the expiry date. */
export async function getLease({ actor, id }: { actor: ConnectorActor; id: string }) {
  const lease = await db.connectionLease.findUnique({ where: { id }, include: leaseInclude });
  if (!lease || lease.ownerId !== actor.id) throw notFound();
  const { connection } = lease;
  const provider = getConnectorProvider(connection.connector.providerType);
  return {
    id: lease.id,
    title: lease.title,
    automationId: lease.automationId,
    connector: connection.connector.name,
    account: connection.accountName,
    details: connectionDetails(provider, connection),
    // A provider without describeCall leaves description out, and the page reads it in Microsoft's terms.
    calls: (lease.calls as StoredLeaseCall[]).map((call) => ({
      ...call,
      description: provider.leases?.describeCall?.(call),
    })),
    status: leaseStatus(lease),
    // Only confirming sets expiresAt, so the page can tell a declined request from a revoked lease.
    confirmed: lease.expiresAt !== null,
    expiresAt: lease.expiresAt ?? leaseExpiry(lease),
  };
}

/** Only the owner decides. Confirming replaces the owner's active lease for the same automation. */
export async function decideLease({
  actor,
  id,
  confirm,
}: {
  actor: ConnectorActor;
  id: string;
  confirm: boolean;
}) {
  return runConnectorTransaction(async (tx) => {
    const lease = await tx.connectionLease.findUnique({ where: { id } });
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
          details: { replacedBy: id },
        });
    }
    await tx.connectionLease.update({
      where: { id },
      data: confirm
        ? { status: "ACTIVE", expiresAt: leaseExpiry(lease) }
        : { status: "REVOKED", revokedAt: now, revokedById: actor.id },
    });
    await writeLeaseAuditLog(
      confirm
        ? {
            tx,
            actor,
            lease,
            operation: "grant",
            // What the owner confirmed and to whom, until when: the event outlives the row.
            details: {
              fileHash: lease.fileHash,
              machineClientId: lease.machineClientId,
              expiresAt: leaseExpiry(lease).toISOString(),
            },
          }
        : { tx, actor, lease, operation: "decline" },
    );
    return { status: confirm ? "active" : "revoked" };
  });
}

/** Ends a pending or active lease. Without `admin`, only the owner's own leases are found. */
export async function revokeLease({
  actor,
  id,
  admin = false,
}: {
  actor: ConnectorActor;
  id: string;
  admin?: boolean;
}) {
  const where = { id, ...(admin ? {} : { ownerId: actor.id }) };
  // Read committed: of two concurrent revokes the second updates nothing and writes no event.
  return db.$transaction(async (tx) => {
    const lease = await tx.connectionLease.findFirst({ where });
    if (!lease) throw notFound();
    const { count } = await tx.connectionLease.updateMany({
      where: { ...where, status: { in: ["PENDING", "ACTIVE"] } },
      data: { status: "REVOKED", revokedAt: new Date(), revokedById: actor.id },
    });
    if (count) await writeLeaseAuditLog({ tx, actor, lease, operation: "revoke" });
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
    orderBy: { createdAt: "desc" },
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
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return { leases: leases.map(leaseSummary) };
}

/** Every active lease that has not passed its date, for administrators. */
export async function listLeasesForAdmin() {
  const leases = await db.connectionLease.findMany({
    where: { status: "ACTIVE", expiresAt: { gt: new Date() } },
    include: leaseInclude,
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return leases.map((lease) => ({
    ...leaseSummary(lease),
    connectorName: lease.connection.connector.name,
    owner: lease.connection.owner.email,
  }));
}
