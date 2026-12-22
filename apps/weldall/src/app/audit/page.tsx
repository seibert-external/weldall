import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { recordAuditViewed } from "@/server/audit/access";
import { auth } from "@/server/auth/auth";
import { getEffectiveCliLogoUrls } from "@/server/branding";
import { DirectoryHeader } from "../_components/directory-header";
import { DirectoryUserMenu } from "../_components/directory-user-menu";
import { directoryMenu } from "../_components/directory-menu";
import { AuditEventsTable } from "../admin/audit/audit-events-table";

export const dynamic = "force-dynamic";

export default async function AuditPage() {
  const requestHeaders = await headers();
  const [logoUrls, session] = await Promise.all([
    getEffectiveCliLogoUrls(),
    auth.api.getSession({ headers: requestHeaders }),
  ]);
  if (!session?.user.email) redirect("/login");

  const menu = await directoryMenu(session.user.email);
  const canRead = menu.canViewAudit || menu.isAdmin;
  if (canRead) await recordAuditViewed(session.user, requestHeaders);

  return (
    <div className="public-page">
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu email={session.user.email} {...menu} />
      </DirectoryHeader>
      <main className="public-page-main">
        {canRead ? (
          <div className="grid gap-6">
            <h1 className="m-0 text-xl font-semibold">Audit logs</h1>
            <AuditEventsTable />
          </div>
        ) : (
          <EmptyState
            description="Your verified email does not have the weldall:audit scope. Ask an administrator to assign it."
            headingLevel={1}
            title="Audit log access required"
          />
        )}
      </main>
    </div>
  );
}
