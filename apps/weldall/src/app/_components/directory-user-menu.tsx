"use client";

import { useState, type ReactNode, type SVGProps } from "react";
import { usePathname } from "next/navigation";
import { Avatar } from "@astryxdesign/core/Avatar";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { authClient } from "@/lib/auth-client";
import { DirectoryPrimitiveSearch } from "./directory-primitive-search";

type SectionKey =
  | "skills"
  | "agents"
  | "apps"
  | "automations"
  | "resources"
  | "scopes"
  | "statistics"
  | "audit"
  | "administration";

export function DirectoryUserMenu({
  email,
  isAdmin,
  canViewStatistics,
  canViewAudit,
  showAgents = false,
  showApps = false,
  showAutomations = false,
}: {
  email: string;
  isAdmin: boolean;
  canViewStatistics: boolean;
  canViewAudit: boolean;
  /** A resource publishes shared agents (`agentsOffered`): the Agents tab is shown. */
  showAgents?: boolean;
  /** A resource publishes apps (`appsOffered`): the Apps tab is shown. */
  showApps?: boolean;
  /** A resource publishes automations (`automationsOffered`): the Automations tab is shown. */
  showAutomations?: boolean;
}) {
  const pathname = usePathname();
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const activeSection = getActiveSection(pathname);

  const logOut = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    await authClient.signOut();
    window.location.assign("/");
  };

  return (
    <>
      <DirectoryPrimitiveSearch />

      <nav className="directory-nav" aria-label="Browse">
        <DirectoryNavLink
          href="/skills"
          label="Skills"
          icon={<SkillIcon />}
          isActive={activeSection === "skills"}
        />
        {showAgents ? (
          <DirectoryNavLink
            href="/agents"
            label="Agents"
            icon={<AgentIcon />}
            isActive={activeSection === "agents"}
          />
        ) : null}
        {showApps ? (
          <DirectoryNavLink
            href="/apps"
            label="Apps"
            icon={<AppIcon />}
            isActive={activeSection === "apps"}
          />
        ) : null}
        {showAutomations ? (
          <DirectoryNavLink
            href="/automations"
            label="Automations"
            icon={<AutomationIcon />}
            isActive={activeSection === "automations"}
          />
        ) : null}
        <DirectoryNavLink
          href="/resources"
          label="Resources"
          icon={<ResourceIcon />}
          isActive={activeSection === "resources"}
        />
        <DirectoryNavLink
          href="/scopes"
          label="Scopes"
          icon={<ScopeIcon />}
          isActive={activeSection === "scopes"}
        />
        {canViewStatistics ? (
          <DirectoryNavLink
            href="/statistics"
            label="Statistics"
            icon={<StatisticsIcon />}
            isActive={activeSection === "statistics"}
          />
        ) : null}
        {canViewAudit ? (
          <DirectoryNavLink
            href="/audit"
            label="Audit logs"
            icon={<AuditIcon />}
            isActive={activeSection === "audit"}
          />
        ) : null}
        {isAdmin ? (
          <DirectoryNavLink
            href="/admin/resources"
            label="Administration"
            icon={<AdministrationIcon />}
            isActive={activeSection === "administration"}
          />
        ) : null}
      </nav>

      <DropdownMenu
        button={{
          isIconOnly: true,
          label: "Account",
          icon: <Avatar name={email} alt={email} size={36} />,
          variant: "ghost",
          className: "directory-avatar-trigger",
        }}
        items={[
          {
            type: "section",
            title: email,
            items: [
              {
                label: "Get started",
                icon: <StartIcon />,
                onClick: () => window.location.assign("/start"),
              },
              {
                label: "Running in your name",
                icon: <RunningIcon />,
                onClick: () => window.location.assign("/delegations"),
              },
              {
                label: "Log out",
                icon: <LogoutIcon />,
                isDisabled: isLoggingOut,
                onClick: () => void logOut(),
              },
            ],
          },
        ]}
      />
    </>
  );
}

function getActiveSection(pathname: string): SectionKey | null {
  if (pathname === "/skills" || pathname.startsWith("/skills/") || pathname.startsWith("/skill/")) {
    return "skills";
  }
  if (pathname === "/agents" || pathname.startsWith("/agents/") || pathname.startsWith("/agent/"))
    return "agents";
  if (pathname === "/apps" || pathname.startsWith("/apps/") || pathname.startsWith("/app/"))
    return "apps";
  if (pathname === "/automations" || pathname.startsWith("/automations/")) return "automations";
  if (pathname === "/resources" || pathname.startsWith("/resources/")) return "resources";
  if (pathname === "/scopes" || pathname.startsWith("/scopes/")) return "scopes";
  if (pathname === "/statistics" || pathname.startsWith("/statistics/")) return "statistics";
  if (pathname === "/audit") return "audit";
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return "administration";
  return null;
}

function DirectoryNavLink({
  href,
  label,
  icon,
  isActive,
}: {
  href: string;
  label: string;
  icon: ReactNode;
  isActive: boolean;
}) {
  return (
    <a
      href={href}
      className="directory-nav-item"
      aria-current={isActive ? "page" : undefined}
      aria-label={label}
      title={label}
    >
      {icon}
      <span>{label}</span>
    </a>
  );
}

type IconProps = SVGProps<SVGSVGElement>;

function IconBase(props: IconProps) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    />
  );
}

function ResourceIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="7" cy="7" r="3" />
      <circle cx="17" cy="17" r="3" />
      <path d="m9 9 6 6M14 6h4v4M6 14v4h4" />
    </IconBase>
  );
}

function StartIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M5 21V4M5 4h12l-2 4 2 4H5" />
    </IconBase>
  );
}

function RunningIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M10 8.5v7l5.5-3.5z" />
    </IconBase>
  );
}

function SkillIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M5 3h11a3 3 0 0 1 3 3v15H8a3 3 0 0 1-3-3z" />
      <path d="M8 7h8M8 11h8M8 15h5" />
    </IconBase>
  );
}

function ScopeIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M5 5h14v5H5z" />
      <path d="M5 14h14v5H5z" />
      <path d="M8 7.5h.01M8 16.5h.01" />
    </IconBase>
  );
}

function AgentIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 3v3" />
      <path d="M6 6h12v9H6z" />
      <path d="M9.5 10h.01M14.5 10h.01" />
      <path d="M4 19c1.5-2 4.5-3 8-3s6.5 1 8 3" />
    </IconBase>
  );
}

function AppIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 5h16v14H4z" />
      <path d="M4 9h16" />
      <path d="M7 7h.01M10 7h.01" />
    </IconBase>
  );
}

function AutomationIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9v4l2.5 2.5M9 2h6" />
    </IconBase>
  );
}

function StatisticsIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 20h16" />
      <path d="M7 16v-5M12 16V6M17 16v-8" />
    </IconBase>
  );
}

function AuditIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M5 4h14v16H5z" />
      <path d="M8 8h8M8 12h8M8 16h5" />
    </IconBase>
  );
}

function AdministrationIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 21v-8h6v8M14 21V3h6v18" />
      <path d="M2 21h20M16.5 7h1M16.5 11h1M16.5 15h1" />
    </IconBase>
  );
}

function LogoutIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M10 17l5-5-5-5M15 12H3" />
      <path d="M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" />
    </IconBase>
  );
}
