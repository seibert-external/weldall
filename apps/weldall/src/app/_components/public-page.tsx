import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { isAdminEmail } from "@/server/admin/service";
import { auth } from "@/server/auth/auth";
import { getEffectiveCliLogoUrls } from "@/server/branding";
import { agentsOffered } from "@/server/agents/service";
import { appsOffered } from "@/server/apps/service";
import { canViewAudit } from "@/server/audit/access";
import { canViewStatistics } from "@/server/statistics/access";
import { DirectoryHeader } from "./directory-header";
import { DirectoryUserMenu } from "./directory-user-menu";

/**
 * Shared shell for public (non-admin) pages: the directory header with
 * browse nav + account menu, plus a main slot for page content.
 */
export async function PublicPage({ children }: { children?: React.ReactNode }) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user.email) redirect("/login");
  const [logoUrls, isAdmin, canSeeStatistics, canSeeAudit, showAgents, showApps] =
    await Promise.all([
      getEffectiveCliLogoUrls(),
      isAdminEmail(session.user.email),
      canViewStatistics(session.user.email),
      canViewAudit(session.user.email),
      agentsOffered(),
      appsOffered(),
    ]);

  return (
    <div className="public-page">
      <DirectoryHeader logoUrls={logoUrls}>
        <DirectoryUserMenu
          email={session.user.email}
          isAdmin={isAdmin}
          canViewStatistics={canSeeStatistics}
          canViewAudit={canSeeAudit}
          showAgents={showAgents}
          showApps={showApps}
        />
      </DirectoryHeader>
      <main className="public-page-main">{children}</main>
    </div>
  );
}
