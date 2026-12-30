"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { usePathname } from "next/navigation";
import { createPortal } from "react-dom";
import { Heading } from "@astryxdesign/core/Heading";

type AdminRoute =
  | "audit"
  | "cli"
  | "resources"
  | "connectors"
  | "connections"
  | "connection-leases"
  | "delegations"
  | "machines"
  | "scopes"
  | "assignments"
  | "group-assignments"
  | "group-providers"
  | "login-providers"
  | "users"
  | "skills"
  | "agents"
  | "client-policies"
  | "apps";

const adminSectionTitles: Record<AdminRoute, string> = {
  connectors: "Connectors",
  connections: "Managed connections",
  "connection-leases": "Connection leases",
  delegations: "Agent delegations",
  audit: "Audit logs",
  cli: "CLI",
  machines: "Machine clients",
  resources: "Resources",
  scopes: "Scopes",
  assignments: "Email assignments",
  "group-assignments": "Group assignments",
  "login-providers": "Login providers",
  "group-providers": "Group providers",
  users: "Users",
  skills: "Skill registry",
  agents: "Shared agents",
  "client-policies": "Client policies",
  apps: "Apps",
};

const ActionsContext = createContext<HTMLDivElement | null>(null);
const TitleContext = createContext<Dispatch<SetStateAction<string | null>>>(() => undefined);

export function AdminPageChrome({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [actionsTarget, setActionsTarget] = useState<HTMLDivElement | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const route = useMemo<AdminRoute>(() => {
    if (pathname.startsWith("/admin/connectors")) return "connectors";
    if (pathname.startsWith("/admin/connections")) return "connections";
    if (pathname.startsWith("/admin/connection-leases")) return "connection-leases";
    if (pathname.startsWith("/admin/delegations")) return "delegations";
    if (pathname.startsWith("/admin/audit")) return "audit";
    if (pathname.startsWith("/admin/client-policies")) return "client-policies";
    if (pathname.startsWith("/admin/cli")) return "cli";
    if (pathname.startsWith("/admin/machines")) return "machines";
    if (pathname.startsWith("/admin/resources")) return "resources";
    if (pathname.startsWith("/admin/assignments")) return "assignments";
    if (pathname.startsWith("/admin/group-assignments")) return "group-assignments";
    if (pathname.startsWith("/admin/group-providers")) return "group-providers";
    if (pathname.startsWith("/admin/login-providers")) return "login-providers";
    if (pathname.startsWith("/admin/users")) return "users";
    if (pathname.startsWith("/admin/skills")) return "skills";
    if (pathname.startsWith("/admin/agents")) return "agents";
    if (pathname.startsWith("/admin/apps")) return "apps";
    return "scopes";
  }, [pathname]);

  return (
    <TitleContext value={setTitle}>
      <ActionsContext value={actionsTarget}>
        <div className="-mx-6 -mt-6 flex flex-col gap-6">
          <Herocrumbs route={route} setActionsTarget={setActionsTarget} title={title} />
          <div className="flex w-full flex-col gap-6 px-6 pb-6">{children}</div>
        </div>
      </ActionsContext>
    </TitleContext>
  );
}

export function HerocrumbsActions({ children }: { children: ReactNode }) {
  const target = useContext(ActionsContext);
  return target ? createPortal(children, target) : null;
}

export function HerocrumbsTitle({ title }: { title: string }) {
  const setTitle = useContext(TitleContext);

  useEffect(() => {
    setTitle(title);
    return () => setTitle((currentTitle) => (currentTitle === title ? null : currentTitle));
  }, [setTitle, title]);

  return null;
}

function Herocrumbs({
  route,
  setActionsTarget,
  title: titleOverride,
}: {
  route: AdminRoute;
  setActionsTarget: (target: HTMLDivElement | null) => void;
  title: string | null;
}) {
  const title = titleOverride ?? adminSectionTitles[route];

  return (
    <section className="relative flex min-h-20 items-center px-6 py-4">
      {/* Actions wrap below the title when they do not fit beside it. */}
      <div className="relative flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <Heading level={1} color="inherit" className="shrink-0">
          {title}
        </Heading>
        <div
          ref={setActionsTarget}
          className="herocrumbs-actions ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2 empty:hidden"
        />
      </div>
    </section>
  );
}
