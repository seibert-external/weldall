import { AUDIT_SCOPE_KEY, db } from "@weldall/db";
import { AdminDomainError, isAdminEmail } from "../admin/service";
import { hasEffectiveSystemScopeFor } from "../policy/resources";
import { auditRequestIdentifiers, prismaAuditWriter } from "./service";

/** Opens `/audit` and nothing else; administrators also have the log under `/admin/audit`. */
export function canViewAudit(email: string): Promise<boolean> {
  return hasEffectiveSystemScopeFor(email, AUDIT_SCOPE_KEY);
}

/** Lets `weldall:audit` and `weldall:administer` read audit records. */
export async function requireAuditReader(userId: string): Promise<void> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true },
  });
  if (
    !user?.emailVerified ||
    !((await isAdminEmail(user.email)) || (await canViewAudit(user.email)))
  )
    throw new AdminDomainError("FORBIDDEN", "Audit log access is required.");
}

/** Called when a page with the whole log opens; its queries repeat on every filter change. */
export async function recordAuditViewed(
  user: { id: string; email: string },
  headers: Pick<Headers, "get">,
): Promise<void> {
  await prismaAuditWriter.write({
    eventType: "audit.viewed",
    actorType: "user",
    actorId: user.id,
    actorEmail: user.email,
    ...auditRequestIdentifiers({ headers }),
    outcome: "success",
    metadata: {},
  });
}
