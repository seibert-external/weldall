import { isAdminEmail } from "@/server/admin/service";
import { agentsOffered } from "@/server/agents/service";
import { appsOffered } from "@/server/apps/service";
import { automationsOffered } from "@/server/automations/service";
import { canViewStatistics } from "@/server/statistics/access";

/** The props of `DirectoryUserMenu` besides the email, loaded at the same time. */
export async function directoryMenu(email: string) {
  const [isAdmin, canSeeStatistics, showAgents, showApps, showAutomations] = await Promise.all([
    isAdminEmail(email),
    canViewStatistics(email),
    agentsOffered(),
    appsOffered(),
    automationsOffered(),
  ]);
  return { isAdmin, canViewStatistics: canSeeStatistics, showAgents, showApps, showAutomations };
}
