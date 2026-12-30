import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminDelegation } from "../src/server/delegations/admin";
import type { HaltView } from "../src/server/delegations/halts";

const mocks = vi.hoisted(() => ({
  /** Answers by procedure, and what each was asked. */
  data: {} as Record<string, unknown>,
  input: {} as Record<string, unknown>,
  mutations: {} as Record<string, { onSuccess: () => unknown; onError: (error: Error) => void }>,
  mutate: vi.fn(),
  invalidate: vi.fn(),
  dialog: vi.fn(),
  pathname: "/admin/delegations",
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("next/navigation", () => ({ usePathname: () => mocks.pathname }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ name }: { name: string }) => {
    const answer = mocks.data[name];
    return answer instanceof Error
      ? { isPending: false, error: answer }
      : { isPending: answer === undefined, error: null, data: answer };
  },
  useMutation: ({ name }: { name: string }) => ({
    isPending: false,
    mutate: (input: unknown) => mocks.mutate(name, input),
  }),
  useQueryClient: () => ({ invalidateQueries: mocks.invalidate }),
}));
vi.mock("../src/trpc/react", () => {
  const query = (name: string) => ({
    queryKey: () => [name],
    queryOptions: (input: unknown) => {
      mocks.input[name] = input;
      return { name };
    },
  });
  const mutation = (name: string) => ({
    mutationOptions: (options: (typeof mocks.mutations)[string]) => {
      mocks.mutations[name] = options;
      return { name };
    },
  });
  const trpc = {
    admin: {
      auditEvents: { list: query("audit") },
      delegations: {
        list: query("list"),
        filterOptions: query("filterOptions"),
        halts: query("halts"),
        end: mutation("end"),
        halt: mutation("halt"),
        lift: mutation("lift"),
      },
    },
  };
  return { useTRPC: () => trpc };
});
vi.mock("../src/lib/auth-client", () => ({ authClient: { signOut: vi.fn() } }));
vi.mock("../src/app/providers", () => ({ useThemeMode: () => ({ mode: "light" }) }));
vi.mock("../src/app/_components/use-operation-toast", () => ({
  queueOperationSuccess: vi.fn(),
  useOperationToast: () => mocks.toast,
}));
vi.mock("../src/app/_components/herocrumbs", async (original) => ({
  ...(await original<typeof import("../src/app/_components/herocrumbs")>()),
  HerocrumbsActions: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
// Inspect the dialogs' confirmation contract without needing a browser portal.
vi.mock("@astryxdesign/core/AlertDialog", () => ({
  AlertDialog: (props: { title: string }) => {
    mocks.dialog(props);
    return null;
  },
}));

import { AdminFrame } from "../src/app/_components/admin-frame";
import { AdminPageChrome } from "../src/app/_components/herocrumbs";
import { AuditEventsTable } from "../src/app/admin/audit/audit-events-table";
import { EndDelegationDialog } from "../src/app/admin/delegations/delegations-table";
import { haltTargetOf, LiftHaltDialog } from "../src/app/admin/delegations/halts-card";
import DelegationsPage from "../src/app/admin/delegations/page";

const delegation: AdminDelegation = {
  id: "delegation-1",
  status: "ACTIVE",
  endedBy: null,
  person: { id: "alice", email: "alice@example.com" },
  service: { clientId: "agent-runner", name: "Agent runner" },
  agentId: "monday-report",
  rights: [
    { resource: { key: "goals", name: "Goals" }, scopes: ["goals:list", "goals:read"] },
    { resource: { key: "wiki", name: "Wiki" }, scopes: ["wiki:search"] },
  ],
  confirmedAt: "2027-01-04T12:00:00.000Z",
  expiresAt: "2027-04-04T12:00:00.000Z",
  endedAt: null,
  halted: null,
  canReturn: false,
};
const halt: HaltView = {
  id: "halt-1",
  target: "right",
  service: null,
  resource: { key: "goals", name: "Goals" },
  scope: "goals:read",
  createdAt: "2027-01-05T12:00:00.000Z",
  createdBy: "root@example.com",
};
const options = {
  services: [{ clientId: "agent-runner", name: "Agent runner" }],
  resources: [
    { key: "goals", name: "Goals", scopes: ["goals:list", "goals:read"] },
    { key: "wiki", name: "Wiki", scopes: ["wiki:search"] },
  ],
};

const page = (search = "", node: ReactNode = <DelegationsPage />) =>
  renderToStaticMarkup(<NuqsTestingAdapter searchParams={search}>{node}</NuqsTestingAdapter>);
const textOf = (html: string) =>
  html
    .replace(/<svg.*?<\/svg>/g, "")
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "\n")
    .replace(/\n+/g, "\n");
const date = (value: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(value));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.data = { list: { items: [delegation], total: 1 }, halts: [], filterOptions: options };
  mocks.input = {};
  mocks.pathname = "/admin/delegations";
});

describe("administration of agent delegations", () => {
  it("shows person, service, agent, rights, status and dates of each", () => {
    const html = page();
    const text = textOf(html);
    for (const words of [
      "alice@example.com",
      "Agent runner",
      "monday-report",
      "Goals: goals:list, goals:read",
      "Wiki: wiki:search",
      "Active",
      date(delegation.confirmedAt!),
      date(delegation.expiresAt),
    ])
      expect(text).toContain(`\n${words}\n`);
    expect(html).toContain('href="/admin/audit?delegation=delegation-1"');
    expect(text).toContain("\nHistory\n");
    expect(text).toContain("\nEnd\n");
    expect(text).not.toMatch(/\n(Allow|Confirm|Extend)\n/);
  });

  it.each<[Partial<AdminDelegation>, string]>([
    [{ status: "OPEN", confirmedAt: null }, "Not answered yet"],
    [{ status: "ENDED", endedBy: "EXPIRED" }, "Expired"],
    [{ status: "ENDED", endedBy: "DECLINED", confirmedAt: null }, "Declined"],
    [{ status: "ENDED", endedBy: "OWNER" }, "Ended by the person"],
    [{ status: "ENDED", endedBy: "ADMIN" }, "Ended by an administrator"],
    [{ status: "ENDED", endedBy: "SERVICE" }, "Given back by the service"],
    [{ status: "ENDED", endedBy: "REPLACED" }, "Replaced by a newer one"],
    [{ status: "ENDED", endedBy: "ACCOUNT_DISABLED" }, "Account disabled"],
    [{ status: "ENDED", endedBy: "IDENTITY_CHANGED" }, "Another identity signed in"],
  ])("offers no end where nothing runs: %j", (change, words) => {
    mocks.data.list = { items: [{ ...delegation, ...change }], total: 1 };
    const text = textOf(page());
    expect(text).toContain(`\n${words}\n`);
    expect(text).toContain("\nHistory\n");
    expect(text).not.toContain("\nEnd\n");
  });

  it("offers the end of one that only a lowered maxDays stops", () => {
    const change = { status: "ENDED", endedBy: "EXPIRED", canReturn: true } as const;
    mocks.data.list = { items: [{ ...delegation, ...change }], total: 1 };
    const text = textOf(page());
    expect(text).toContain("\nExpired\nWorks again if maxDays is raised\n");
    expect(text).toContain("\nEnd\n");
  });

  it("says which active ones a halt stops", () => {
    const shown = (change: Partial<AdminDelegation>) => {
      mocks.data.list = { items: [{ ...delegation, ...change }], total: 1 };
      return textOf(page());
    };
    expect(shown({ halted: "all" })).toContain("\nActive\nHalted\n");
    expect(shown({ halted: "part" })).toContain("\nActive\nPartly halted\n");
    expect(shown({})).not.toMatch(/\n(Halted|Partly halted)\n/);
    expect(shown({ status: "ENDED", endedBy: "OWNER", halted: "all" })).not.toContain("\nHalted\n");
  });

  it("asks the server for what the address names", () => {
    page("?person=alice&service=agent-runner&resource=goals&right=goals:read&status=active&page=3");
    expect(mocks.input.list).toEqual({
      page: 3,
      pageSize: 50,
      person: "alice",
      service: "agent-runner",
      resource: "goals",
      scope: "goals:read",
      status: "ACTIVE",
    });
    page("?status=nonsense");
    expect(mocks.input.list).toEqual({ page: 1, pageSize: 50 });
  });

  it("says so when there is nothing, nothing that fits, or an error", () => {
    mocks.data.list = { items: [], total: 0 };
    expect(textOf(page())).toContain("No one has allowed an agent yet.");
    expect(textOf(page("?person=bob"))).toContain("No agent delegations match these filters.");
    mocks.data.list = undefined;
    expect(textOf(page())).toContain("Loading agent delegations…");
    mocks.data.list = new Error("Database unavailable");
    expect(textOf(page())).toContain("Could not load agent delegations\nDatabase unavailable");
  });

  it("ends exactly the chosen one after a question", () => {
    const onClose = vi.fn();
    renderToStaticMarkup(<EndDelegationDialog delegation={delegation} isOpen onClose={onClose} />);
    const dialog = mocks.dialog.mock.lastCall![0];
    expect(dialog).toMatchObject({
      isOpen: true,
      title: "End this delegation?",
      actionLabel: "End delegation",
      description:
        "The agent monday-report at Agent runner gets no further access in the name of alice@example.com. Access it already has stops within about 11 minutes. Only the person can allow it again.",
    });
    dialog.onAction();
    expect(mocks.mutate.mock.calls).toEqual([["end", { id: "delegation-1" }]]);
    mocks.mutations.end!.onError(new Error("no"));
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("halts", () => {
  it("lists what is halted, since when and by whom", () => {
    mocks.data.halts = [
      halt,
      { ...halt, id: "halt-2", target: "resource", scope: null },
      {
        ...halt,
        id: "halt-3",
        target: "service",
        service: { clientId: "agent-runner", name: "Agent runner" },
        resource: null,
        scope: null,
      },
    ];
    const text = textOf(page());
    for (const words of [
      "goals:read at Goals",
      "All rights at Goals",
      "All agents at Agent runner",
      date(halt.createdAt),
      "root@example.com",
    ])
      expect(text).toContain(`\n${words}\n`);
    expect(text.match(/\nLift(?=\n)/g)).toHaveLength(3);
  });

  it("says so when nothing is halted, and offers a halt", () => {
    const text = textOf(page());
    expect(text).toContain("Nothing is halted.");
    expect(text).toContain("\nHalt…\n");
  });

  it("lifts a halt after a question", () => {
    renderToStaticMarkup(<LiftHaltDialog halt={halt} isOpen onClose={vi.fn()} />);
    const dialog = mocks.dialog.mock.lastCall![0];
    expect(dialog).toMatchObject({
      title: "Lift this halt?",
      actionLabel: "Lift halt",
      actionVariant: "primary",
      description:
        "Agents can use goals:read at Goals again at once, as far as their delegations are still active.",
    });
    dialog.onAction();
    expect(mocks.mutate.mock.calls).toEqual([["lift", { id: "halt-1" }]]);
  });

  it("builds a target only from complete choices", () => {
    const chosen = { service: "agent-runner", resource: "goals", scope: "goals:read" };
    const nothing = { service: null, resource: null, scope: null };
    expect(haltTargetOf("service", chosen)).toEqual({ target: "service", service: "agent-runner" });
    expect(haltTargetOf("resource", chosen)).toEqual({ target: "resource", resource: "goals" });
    expect(haltTargetOf("right", chosen)).toEqual({
      target: "right",
      resource: "goals",
      scope: "goals:read",
    });
    for (const target of ["service", "resource", "right"] as const)
      expect(haltTargetOf(target, nothing)).toBeNull();
    expect(haltTargetOf("right", { ...chosen, scope: null })).toBeNull();
    expect(haltTargetOf("right", { ...chosen, resource: null })).toBeNull();
  });
});

describe("administration around delegations", () => {
  it("has a title and an entry in the sidebar", () => {
    const html = page(
      "",
      <AdminFrame>
        <AdminPageChrome>content</AdminPageChrome>
      </AdminFrame>,
    );
    expect(html).toMatch(/<h1[^>]*>Agent delegations<\/h1>/);
    expect(html).toContain('href="/admin/delegations"');
    expect(html).toMatch(/data-selected="true"[^]*?href="\/admin\/delegations"/);
  });

  it("opens the audit log with the history of one delegation", () => {
    mocks.data.audit = { items: [], total: 0 };
    const id = "6f0c2a4e-0000-4000-8000-000000000000";
    const html = page(`?delegation=${id}`, <AuditEventsTable />);
    expect(mocks.input.audit).toMatchObject({ delegationId: id });
    expect(textOf(html)).toContain(`\nDelegation ${id}\n`);
    expect(textOf(page("", <AuditEventsTable />))).not.toContain("Delegation");
    expect(mocks.input.audit).not.toHaveProperty("delegationId");
  });

  it("tells an agent from the person in whose name it acted", () => {
    const event = {
      id: "event",
      eventType: "id_jag.issued",
      occurredAt: "2027-01-04T12:00:00.000Z",
      actorId: "alice",
      actorEmail: "alice@example.com",
      outcome: "success",
      subjectId: null,
    };
    mocks.data.audit = { items: [{ ...event, actorType: "agent" }], total: 1 };
    expect(textOf(page("", <AuditEventsTable />))).toContain("\nalice@example.com\nAgent\n");
    mocks.data.audit = { items: [{ ...event, actorType: "user" }], total: 1 };
    expect(textOf(page("", <AuditEventsTable />))).not.toContain("\nAgent\n");
  });
});
