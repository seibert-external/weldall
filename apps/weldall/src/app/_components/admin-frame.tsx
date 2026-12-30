"use client";

import { useState, type ReactNode, type SVGProps } from "react";
import { usePathname } from "next/navigation";
import { AppShell } from "@astryxdesign/core/AppShell";
import {
  SideNav,
  SideNavItem,
  SideNavSection,
  useSideNavCollapse,
} from "@astryxdesign/core/SideNav";
import { authClient } from "@/lib/auth-client";
import { useThemeMode } from "../providers";
import { queueOperationSuccess, useOperationToast } from "./use-operation-toast";
import { WeldallLogo, WeldallMark } from "./weldall-logo";

export function AdminFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { mode, toggleMode } = useThemeMode();
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const operationToast = useOperationToast();
  const selected = (href: string) => pathname === href || pathname.startsWith(`${href}/`);
  const logOut = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      const result = await authClient.signOut();
      if (result.error) {
        operationToast.error("Could not log out", result.error, "auth-logout");
        setIsLoggingOut(false);
        return;
      }
      queueOperationSuccess("Logged out", "auth-logout");
      window.location.assign("/login");
    } catch (error) {
      operationToast.error("Could not log out", error, "auth-logout");
      setIsLoggingOut(false);
    }
  };

  return (
    <AppShell
      height="fill"
      variant="elevated"
      contentPadding={0}
      sideNav={
        <div
          className="admin-side-nav-frame h-full shrink-0 overflow-hidden transition-[width] duration-300 ease-out"
          style={{ width: isCollapsed ? 48 : 280 }}
        >
          <SideNav
            className="relative"
            collapsible={{
              hasButton: false,
              isCollapsed,
              onCollapsedChange: setIsCollapsed,
            }}
            header={<WeldallHeader />}
            footer={
              <SideNavSection
                title="Preferences"
                isHeaderHidden
                className={isCollapsed ? undefined : "admin-footer-nav"}
              >
                <CollapseNavItem />
                <SideNavItem
                  label={mode === "dark" ? "Light mode" : "Dark mode"}
                  icon={ThemeIcon}
                  onClick={toggleMode}
                />
                <SideNavItem
                  label="Log out"
                  icon={LogoutIcon}
                  isDisabled={isLoggingOut}
                  onClick={() => void logOut()}
                />
              </SideNavSection>
            }
            style={{ width: "100%" }}
          >
            <SideNavSection
              title="Administration"
              isHeaderHidden
              className={isCollapsed ? undefined : "admin-section-nav"}
            >
              <SectionNavItem
                label="Resources"
                href="/admin/resources"
                icon={ResourceIcon}
                isSelected={selected("/admin/resources")}
              />
              <SectionNavItem
                label="Scopes"
                href="/admin/scopes"
                icon={ScopeIcon}
                isSelected={selected("/admin/scopes")}
              />
              <SectionNavItem
                label="Email assignments"
                href="/admin/assignments"
                icon={AssignmentIcon}
                isSelected={selected("/admin/assignments")}
              />
              <SectionNavItem
                label="Group providers"
                href="/admin/group-providers"
                icon={GroupIcon}
                isSelected={selected("/admin/group-providers")}
              />
              <SectionNavItem
                label="Group assignments"
                href="/admin/group-assignments"
                icon={AssignmentIcon}
                isSelected={selected("/admin/group-assignments")}
              />
              <SectionNavItem
                label="Users"
                href="/admin/users"
                icon={UserIcon}
                isSelected={selected("/admin/users")}
              />
              <SectionNavItem
                label="Machine clients"
                href="/admin/machines"
                icon={MachineIcon}
                isSelected={selected("/admin/machines")}
              />
              <SectionNavItem
                label="Skill registry"
                href="/admin/skills"
                icon={SkillIcon}
                isSelected={selected("/admin/skills")}
              />
              <SectionNavItem
                label="Shared agents"
                href="/admin/agents"
                icon={AgentIcon}
                isSelected={selected("/admin/agents")}
              />
              <SectionNavItem
                label="Apps"
                href="/admin/apps"
                icon={AppIcon}
                isSelected={selected("/admin/apps")}
              />
              <SectionNavItem
                label="Audit logs"
                href="/admin/audit"
                icon={AuditIcon}
                isSelected={selected("/admin/audit")}
              />
              <SectionNavItem
                label="Client policies"
                href="/admin/client-policies"
                icon={PolicyIcon}
                isSelected={selected("/admin/client-policies")}
              />
              <SectionNavItem
                label="CLI"
                href="/admin/cli"
                icon={CliIcon}
                isSelected={selected("/admin/cli")}
              />
              <SectionNavItem
                label="Connectors"
                href="/admin/connectors"
                icon={ResourceIcon}
                isSelected={selected("/admin/connectors")}
              />
              <SectionNavItem
                label="Managed connections"
                href="/admin/connections"
                icon={UserIcon}
                isSelected={selected("/admin/connections")}
              />
              <SectionNavItem
                label="Connection leases"
                href="/admin/connection-leases"
                icon={UserIcon}
                isSelected={selected("/admin/connection-leases")}
              />
              <SectionNavItem
                label="Agent delegations"
                href="/admin/delegations"
                icon={AgentIcon}
                isSelected={selected("/admin/delegations")}
              />
              <SectionNavItem
                label="Login providers"
                href="/admin/login-providers"
                icon={GroupIcon}
                isSelected={selected("/admin/login-providers")}
              />
            </SideNavSection>
          </SideNav>
        </div>
      }
    >
      <div className="min-h-full p-6">{children}</div>
    </AppShell>
  );
}

function CollapseNavItem() {
  const { isCollapsed, toggle } = useSideNavCollapse();

  return (
    // SideNavItem drops className on buttons, so the wrapper carries the mobile-menu hook.
    <div className="admin-collapse-nav-item">
      <SideNavItem
        label={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
        icon={isCollapsed ? ExpandSidebarIcon : CollapseSidebarIcon}
        onClick={toggle}
      />
    </div>
  );
}

function SectionNavItem({
  label,
  href,
  icon,
  isSelected,
}: {
  label: string;
  href: string;
  icon: (props: IconProps) => ReactNode;
  isSelected: boolean;
}) {
  return (
    <div className="admin-section-nav-item" data-selected={isSelected || undefined}>
      <SideNavItem label={label} href={href} icon={icon} isSelected={isSelected} />
    </div>
  );
}

function WeldallHeader() {
  const { isCollapsed } = useSideNavCollapse();
  return (
    <a href="/" aria-label="Open skill directory" className="block text-inherit no-underline">
      {isCollapsed ? (
        <div className="flex h-8 items-center justify-center">
          <WeldallMark className="h-auto w-8" />
        </div>
      ) : (
        <div className="admin-brand relative -m-2 flex h-20 w-[calc(100%+1rem)] items-center justify-start overflow-hidden pl-4">
          <WeldallLogo className="relative h-5 w-auto" />
        </div>
      )}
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

function AuditIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M5 4h14v16H5z" />
      <path d="M8 8h8M8 12h8M8 16h5" />
    </IconBase>
  );
}

function PolicyIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 3 5 6v5c0 4.5 3 8.2 7 10 4-1.8 7-5.5 7-10V6z" />
      <path d="m9 12 2 2 4-4" />
    </IconBase>
  );
}

function CliIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 5h16v14H4z" />
      <path d="m7 9 3 3-3 3M12 15h5" />
    </IconBase>
  );
}

function MachineIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="4" y="6" width="16" height="12" rx="2" />
      <path d="M8 10h.01M12 10h4M8 14h8M12 3v3" />
    </IconBase>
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

function ScopeIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M5 5h14v5H5z" />
      <path d="M5 14h14v5H5z" />
      <path d="M8 7.5h.01M8 16.5h.01" />
    </IconBase>
  );
}

function AssignmentIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M15 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1" />
      <circle cx="8.5" cy="7" r="3" />
      <path d="M15 8h7M18.5 4.5v7" />
    </IconBase>
  );
}

function GroupIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="8" cy="8" r="3" />
      <circle cx="17" cy="9" r="2.5" />
      <path d="M2 20a6 6 0 0 1 12 0M13 20a5 5 0 0 1 9 0" />
    </IconBase>
  );
}

function UserIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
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

function AgentIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 3v3M6 6h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z" />
      <path d="M9 12h.01M15 12h.01M9 16h6" />
    </IconBase>
  );
}

function AppIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
      <path d="M4 9h16M8 6.5h.01M11 6.5h.01" />
    </IconBase>
  );
}

function CollapseSidebarIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 4h16v16H4zM9 4v16" />
      <path d="m16 9-3 3 3 3" />
    </IconBase>
  );
}

function ExpandSidebarIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 4h16v16H4zM9 4v16" />
      <path d="m13 9 3 3-3 3" />
    </IconBase>
  );
}

function ThemeIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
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
