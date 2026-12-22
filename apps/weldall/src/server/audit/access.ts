import { AUDIT_SCOPE_KEY } from "@weldall/db";
import { hasEffectiveSystemScopeFor } from "../policy/resources";
import { auditRequestIdentifiers, prismaAuditWriter } from "./service";

/** Opens `/audit` and nothing else; administrators also have the log under `/admin/audit`. */
export function canViewAudit(email: string): Promise<boolean> {
  return hasEffectiveSystemScopeFor(email, AUDIT_SCOPE_KEY);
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
