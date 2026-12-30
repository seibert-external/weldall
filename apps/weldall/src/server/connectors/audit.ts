import { createHmac } from "node:crypto";
import type { Prisma } from "@weldall/db";
import { ConnectorError } from "./errors";
import { prismaAuditWriter } from "../audit/service";
import { recordedRefusal } from "../delegations/errors";
import type { ConnectorActor } from "./contracts";

/** Domain-separated keyed fingerprints support correlation without persisting provider URLs. */
export function fingerprintConnectorRequest({
  method,
  requestedUrl,
}: {
  method: string;
  requestedUrl: Pick<URL, "href">;
}) {
  const encoded = process.env.WELDALL_CREDENTIAL_ENCRYPTION_KEY ?? "";
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded)
    throw new ConnectorError("audit_unavailable", "Connector audit key is unavailable.", 503);
  try {
    const auditKey = createHmac("sha256", key)
      .update("weldall:connector-request-audit:v1")
      .digest();
    try {
      return createHmac("sha256", auditKey).update(`${method}\n${requestedUrl.href}`).digest("hex");
    } finally {
      auditKey.fill(0);
    }
  } finally {
    key.fill(0);
  }
}

export interface ConnectorAuditDetails {
  connectorKey?: string;
  connectorId?: string;
  accountId?: string;
  durationMs?: number;
  status?: number;
  provider?: string;
  method?: string;
  requestFingerprint?: string;
  ownerId?: string;
  authorizationSource?: "lease";
  leaseId?: string;
  automationId?: string;
  leaseError?: string;
  errorCode?: string;
  connectionId?: string;
  fileHash?: string;
  machineClientId?: string;
  expiresAt?: string;
  replacedBy?: string;
  /** How agents may use the connector from now on, null when it was closed for them. */
  openedForAgents?: { maxDays: number; agentServices: string[]; except?: string[] } | null;
}

interface WriteConnectorAuditLogInput {
  tx: Prisma.TransactionClient;
  actor: ConnectorActor;
  event: "configuration" | "lifecycle" | "request";
  subjectId: string;
  operation: string;
  outcome?: "success" | "failed" | "denied";
  details?: ConnectorAuditDetails;
  /** The error that refused an agent. */
  refusal?: unknown;
}

/** What marks a record as an agent's: its service, its delegation, and the run with its instructions. */
export function recordedAgent({ delegation, clientId }: ConnectorActor, refusal?: unknown) {
  if (!delegation) return { event: {}, metadata: {} };
  const { id, runId, agentId, definitionHash, definitionChanged } = delegation;
  return {
    event: { ...(clientId ? { clientId } : {}), delegationId: id, runId },
    metadata: {
      delegation: {
        agentId,
        definitionHash,
        ...(definitionChanged ? { definitionChanged } : {}),
        ...recordedRefusal(refusal),
      },
    },
  };
}

/**
 * Writes the canonical audit record for managed-connector configuration, lifecycle, and proxy
 * activity so every admin or owner operation appears in Weldall's shared audit stream.
 */
export function writeConnectorAuditLog({
  tx,
  actor,
  event,
  subjectId,
  operation,
  outcome = "success",
  details = {},
  refusal,
}: WriteConnectorAuditLogInput) {
  const agent = recordedAgent(actor, refusal);
  return prismaAuditWriter.write(
    {
      eventType: `connector.${event}`,
      actorType: actor.type ?? "user",
      actorId: actor.id,
      ...(actor.email ? { actorEmail: actor.email } : {}),
      ...agent.event,
      requestId: actor.requestId,
      ...(actor.correlationId ? { correlationId: actor.correlationId } : {}),
      subjectType:
        event === "configuration"
          ? "connector"
          : operation.startsWith("authorization.")
            ? "connection_authorization"
            : operation.startsWith("lease.")
              ? "connection_lease"
              : "connection",
      subjectId,
      outcome,
      ...(outcome !== "success" ? { reasonCode: "invalid_request" as const } : {}),
      metadata: { operation, ...details, ...agent.metadata },
    },
    tx,
  );
}
