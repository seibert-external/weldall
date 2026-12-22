import { headers } from "next/headers";
import { isAdminEmail } from "@/server/admin/service";
import { recordAuditViewed } from "@/server/audit/access";
import { auth } from "@/server/auth/auth";
import { AuditEventsTable } from "./audit-events-table";

export default async function AuditPage() {
  const requestHeaders = await headers();
  const session = await auth.api.getSession({ headers: requestHeaders });
  // Next.js renders the page beside the layout that turns away everyone else.
  if (!session || !(await isAdminEmail(session.user.email))) return null;
  await recordAuditViewed(session.user, requestHeaders);
  return <AuditEventsTable />;
}
