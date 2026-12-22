import { db } from "@weldall/db";
import type { AuditReasonCode } from "../../lib/audit";
import { errorForLog, logger } from "../observability/logger";
import { auditRequestIdentifiers, prismaAuditWriter, type AuditWriter } from "./service";

/** A Weldall user, or the person a verified ID token names when Weldall refuses them. */
type LoginActor = { userId: string } | { subject: string; email?: string };

/**
 * Records a sign-in or its refusal. Never throws: if a sign-in needed its audit record, a failing
 * audit store would lock out the administrators who have to repair it.
 */
export async function auditLogin(
  input: {
    request: Request;
    actor: LoginActor;
    /** The sign-in came through this provider in the browser. */
    providerId?: string;
    /** The sign-in came through this OAuth client. */
    clientId?: string;
    denied?: { reasonCode: AuditReasonCode; errorCode: string };
  },
  writer: AuditWriter = prismaAuditWriter,
): Promise<void> {
  const { request, actor, providerId, clientId, denied } = input;
  try {
    const { id, email } =
      "userId" in actor
        ? await db.user.findUniqueOrThrow({
            where: { id: actor.userId },
            select: { id: true, email: true },
          })
        : { id: actor.subject, email: actor.email };
    await writer.write({
      eventType: denied ? "login.denied" : "login.succeeded",
      actorType: "user",
      actorId: id,
      ...(email ? { actorEmail: email } : {}),
      ...(clientId ? { clientId } : {}),
      ...auditRequestIdentifiers(request),
      outcome: denied ? "denied" : "success",
      ...(denied ? { reasonCode: denied.reasonCode } : {}),
      ...(providerId ? { subjectType: "login-provider", subjectId: providerId } : {}),
      metadata: denied ? { errorCode: denied.errorCode } : {},
    });
  } catch (error) {
    logger.error(
      { event: "audit.login.write_failed", error: errorForLog(error) },
      "Login audit write failed",
    );
  }
}
