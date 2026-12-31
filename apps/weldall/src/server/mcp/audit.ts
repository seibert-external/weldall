import type { Prisma } from "@weldall/db";
import type { ConnectorActor } from "../connectors/contracts";
import { prismaAuditWriter } from "../audit/service";
import { recordedAgent } from "../connectors/audit";

export function writeMcpAudit(input: {
  tx: Prisma.TransactionClient;
  actor: ConnectorActor;
  operation: string;
  subjectId: string;
  outcome?: "success" | "failed" | "denied";
  details: {
    connectorKey: string;
    connectorId?: string;
    credentialManagerId?: string;
    connectionKey?: string;
    authorizationSource?: "owner" | "scope";
    toolName?: string;
    requestFingerprint?: string;
    errorCode?: string;
    durationMs?: number;
  };
  /** The error that refused an agent. */
  refusal?: unknown;
}) {
  const agent = recordedAgent(input.actor, input.refusal);
  return prismaAuditWriter.write(
    {
      eventType: "connector.request",
      actorType: input.actor.type ?? "user",
      actorId: input.actor.id,
      ...(input.actor.email ? { actorEmail: input.actor.email } : {}),
      ...agent.event,
      requestId: input.actor.requestId,
      ...(input.actor.correlationId ? { correlationId: input.actor.correlationId } : {}),
      subjectType: "connection",
      subjectId: input.subjectId,
      outcome: input.outcome ?? "success",
      ...(input.outcome && input.outcome !== "success"
        ? { reasonCode: "invalid_request" as const }
        : {}),
      metadata: {
        operation: input.operation,
        ...input.details,
        ...agent.metadata,
        actorType: input.actor.type ?? "user",
        actorId: input.actor.id,
        connectionId: input.subjectId,
        outcome: input.outcome ?? "success",
        ...(input.actor.clientId ? { clientId: input.actor.clientId } : {}),
        ...(input.actor.keyId ? { keyId: input.actor.keyId } : {}),
        ...(input.actor.keyThumbprint ? { keyThumbprint: input.actor.keyThumbprint } : {}),
      },
    },
    input.tx,
  );
}
