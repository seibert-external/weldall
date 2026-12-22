import { afterCommit, type Prisma } from "@weldall/db";
import type {
  AuditActorType,
  AuditEventDto,
  AuditEventType,
  AuditOutcome,
  AuditReasonCode,
} from "../../lib/audit";

/** Off by default: the lines carry the email addresses that the service log masks. */
export function auditStdoutEnabled(value = process.env.WELDALL_AUDIT_STDOUT): boolean {
  const normalized = value?.trim() ?? "";
  if (normalized !== "" && normalized !== "true")
    throw new Error(
      `Invalid WELDALL_AUDIT_STDOUT ${JSON.stringify(value)}, only "true" is allowed`,
    );
  return normalized === "true";
}

/** Creates every audit record, so that none can miss its line on standard output. */
export async function storeAuditEvent(
  client: Prisma.TransactionClient,
  data: Prisma.AuditEventUncheckedCreateInput,
): Promise<void> {
  const event = await client.auditEvent.create({ data });
  if (!auditStdoutEnabled()) return;
  const line = JSON.stringify({
    event: "audit.recorded",
    service: "weldall",
    ...serializeAuditEvent(event),
  });
  // Not through the logger: it masks email addresses, and LOG_LEVEL could drop the line.
  afterCommit(client, () => void process.stdout.write(`${line}\n`));
}

export function serializeAuditEvent(event: {
  id: string;
  schemaVersion: number;
  eventType: string;
  occurredAt: Date;
  actorType: string;
  actorId: string;
  actorEmail: string | null;
  clientId: string | null;
  requestId: string;
  correlationId: string | null;
  outcome: string;
  reasonCode: string | null;
  subjectType: string | null;
  subjectId: string | null;
  metadata: Prisma.JsonValue;
}): AuditEventDto {
  return {
    ...event,
    eventType: event.eventType as AuditEventType,
    occurredAt: event.occurredAt.toISOString(),
    actorType: event.actorType as AuditActorType,
    outcome: event.outcome as AuditOutcome,
    reasonCode: event.reasonCode as AuditReasonCode | null,
  };
}
