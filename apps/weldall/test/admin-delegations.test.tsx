import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import * as React from "react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminDelegation } from "../src/server/delegations/admin";
import type { HaltView } from "../src/server/delegations/halts";
import type { OpenForAgents } from "../src/server/delegations/open-for-agents";

const mocks = vi.hoisted(() => ({
  /** Answers by procedure, and what each was asked. */
  data: {} as Record<string, unknown>,
  input: {} as Record<string, unknown>,
  mutations: {} as Record<string, { onSuccess: () => unknown; onError: (error: Error) => void }>,
  mutate: vi.fn(),
  invalidate: vi.fn(),
  dialog: vi.fn(),
  selector: vi.fn(),
  pathname: "/admin/delegations",
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("react", async (original) => {
  const react = await original<typeof React>();
  return { ...react, useState: vi.fn(react.useState) };
});
// Its options are in a popover, which only a browser opens.
vi.mock("@astryxdesign/core/Selector", () => ({
  Selector: (props: object) => {
    mocks.selector(props);
    return null;
  },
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
        openForAgents: query("openForAgents"),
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
import { EndDelegationDialog, placeFilter } from "../src/app/admin/delegations/delegations-table";
import { HaltDialog, haltTargetOf, LiftHaltDialog } from "../src/app/admin/delegations/halts-card";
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
  connectors: [],
  access: "read",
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
  connector: null,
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
  connectors: [
    { key: "google", name: "Google Workspace" },
    { key: "goals", name: "Goals tools" },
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
const selectorNamed = (label: string) =>
  mocks.selector.mock.calls.map(([props]) => props).findLast((props) => props.label === label);
const date = (value: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(value));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.data = {
    list: { items: [delegation], total: 1 },
    halts: [],
    openForAgents: [],
    filterOptions: options,
  };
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

  it("starts with what is open, and fits all columns on a usual screen", () => {
    const html = page();
    const headings = ["Open for agents", "Agent delegation filters", "Halts"];
    const places = headings.map((heading) => html.indexOf(heading));
    expect(places).toEqual([...places].sort((left, right) => left - right));
    expect(Math.min(...places)).toBeGreaterThan(-1);
    // 1440 pixels leave 1085 for the table. Beyond them, nobody sees the button that ends one.
    const width = Number(/<table[^>]*style="[^"]*width:(\d+)px"[^>]*>/.exec(html)![1]);
    expect(width).toBeLessThanOrEqual(1_085);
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

  it("offers connectors and services in one filter, and tells equal keys apart", () => {
    page("?connector=goals");
    expect(mocks.input.list).toEqual({ page: 1, pageSize: 50, connector: "goals" });
    const filter = selectorNamed("Service");
    expect(filter.value).toBe("connector:goals");
    expect(filter.options).toEqual([
      { value: "connector:google", label: "Google Workspace (connector)" },
      { value: "connector:goals", label: "Goals tools (connector)" },
      { value: "resource:goals", label: "Goals" },
      { value: "resource:wiki", label: "Wiki" },
    ]);
    // A connector has no single rights.
    expect(selectorNamed("Right").isDisabled).toBe(true);

    page("?resource=goals&right=goals:read");
    expect(selectorNamed("Service").value).toBe("resource:goals");
    expect(selectorNamed("Right")).toMatchObject({ value: "goals:read", isDisabled: false });
    page();
    expect(selectorNamed("Service").value).toBeNull();
    expect(selectorNamed("Right").isDisabled).toBe(false);
  });

  it.each([
    ["connector:goals", { connector: "goals", resource: null, right: null, page: 1 }],
    ["resource:goals", { connector: null, resource: "goals", right: null, page: 1 }],
    [null, { connector: null, resource: null, right: null, page: 1 }],
  ])("puts the choice %s into the address", (value, address) => {
    expect(placeFilter(value)).toEqual(address);
  });

  it("shows full access, the connectors and what is forbidden there", () => {
    const full: AdminDelegation = {
      ...delegation,
      access: "full",
      connectors: [
        { key: "google", name: "Google Workspace", except: ["Send mail", "Tool delete_*"] },
        { key: "jira", name: "Jira", except: [] },
      ],
    };
    mocks.data.list = { items: [full], total: 1 };
    const text = textOf(page());
    for (const words of [
      "Full access",
      "Google Workspace: full access, except: Send mail; Tool delete_*",
      "Jira: full access",
      "Goals: goals:list, goals:read",
    ])
      expect(text).toContain(`\n${words}\n`);
    mocks.data.list = { items: [delegation], total: 1 };
    expect(textOf(page())).not.toMatch(/full access/i);
    // Nobody has it before the person answered, or once it is over.
    for (const status of ["OPEN", "ENDED"] as const) {
      mocks.data.list = { items: [{ ...full, status }], total: 1 };
      expect(textOf(page())).not.toContain("\nFull access\n");
    }
  });

  it("shows what is open for agents, and what is forbidden or halted there", () => {
    const google: OpenForAgents = {
      kind: "connector",
      key: "google",
      name: "Google Workspace",
      enabled: true,
      halted: false,
      rights: "full",
      haltedScopes: [],
      services: [{ clientId: "agent-runner", name: "Agent runner", halted: false }],
      maxDays: 90,
      except: ["Send mail", "Tool delete_*"],
      narrowedBy: [],
    };
    const goals: OpenForAgents = {
      ...google,
      kind: "resource",
      key: "goals",
      name: "Goals",
      rights: [
        { key: "goals:read", mode: "read" },
        { key: "goals:write", mode: "full" },
      ],
      maxDays: 1,
      except: [],
      narrowedBy: ["goals:own-team"],
    };
    const shown = (...rows: OpenForAgents[]) => {
      mocks.data.openForAgents = rows;
      const [, card] = textOf(page()).split("\nOpen for agents\n");
      return card!.split("\nHalts\n")[0]!;
    };
    const connector = shown(google);
    for (const words of [
      "Google Workspace",
      "google",
      "Connector",
      "Full access",
      "Send mail",
      "Tool delete_*",
      "Agent runner",
      "90 days",
    ])
      expect(connector).toContain(`\n${words}\n`);
    expect(connector).not.toMatch(/\n(Nothing|Halted|Disabled|Limited by.*)\n/);

    const resource = shown(goals);
    for (const words of [
      "Service",
      "goals:read (read)",
      "goals:write (full)",
      "Limited by goals:own-team",
      "Nothing",
      "1 day",
    ])
      expect(resource).toContain(`\n${words}\n`);
    expect(resource).not.toContain("Full access");

    const stopped = shown(
      { ...google, halted: true, enabled: false },
      {
        ...goals,
        haltedScopes: ["goals:write"],
        services: [{ clientId: "agent-runner", name: "Agent runner", halted: true }],
      },
    );
    for (const words of ["Halted", "Disabled", "Halted: goals:write", "Agent runner (halted)"])
      expect(stopped).toContain(`\n${words}\n`);
  });

  it("asks anew what is open once something is halted or lifted", async () => {
    renderToStaticMarkup(
      <>
        <HaltDialog isOpen onClose={vi.fn()} />
        <LiftHaltDialog halt={halt} isOpen onClose={vi.fn()} />
      </>,
    );
    for (const name of ["halt", "lift"]) {
      mocks.invalidate.mockClear();
      await mocks.mutations[name]!.onSuccess();
      expect(mocks.invalidate.mock.calls).toEqual([
        [{ queryKey: ["halts"] }],
        [{ queryKey: ["openForAgents"] }],
        [{ queryKey: ["list"] }],
      ]);
    }
  });

  it("says where services are opened, and when none is", () => {
    const html = page();
    expect(textOf(html)).toContain(
      "\nOpen for agents\nSet in the manifest. Agents can use nothing that is not listed here.",
    );
    expect(html).toContain('href="https://docs.weldall.ai/agent-delegations/"');
    expect(textOf(html)).toContain("\nNothing is open for agents yet.\n");
    mocks.data.openForAgents = undefined;
    expect(textOf(page())).toContain("\nLoading what is open…\n");
    mocks.data.openForAgents = new Error("Database unavailable");
    expect(textOf(page())).toContain(
      "\nCould not load what is open for agents\nDatabase unavailable\n",
    );
  });

  it("says so when there is nothing, nothing that fits, or an error", () => {
    mocks.data.list = { items: [], total: 0 };
    expect(textOf(page())).toContain("No one has allowed an agent yet.");
    for (const filter of ["person=bob", "connector=google"])
      expect(textOf(page(`?${filter}`))).toContain("No agent delegations match these filters.");
    mocks.data.list = undefined;
    expect(textOf(page())).toContain("Loading agent delegations…");
    mocks.data.list = new Error("Database unavailable");
    expect(textOf(page())).toContain("Could not load agent delegations\nDatabase unavailable");
  });

  it.each<[Partial<AdminDelegation>, string]>([
    [
      { rights: [], connectors: [{ key: "google", name: "Google Workspace", except: [] }] },
      "gets no further access in the name of alice@example.com and stops at once. Only the person can allow it again.",
    ],
    [
      { connectors: [{ key: "google", name: "Google Workspace", except: [] }] },
      "gets no further access in the name of alice@example.com. Through connectors it stops at once, at connected services within about 11 minutes. Only the person can allow it again.",
    ],
  ])("says when an agent with connectors stops: %#", (change, words) => {
    renderToStaticMarkup(
      <EndDelegationDialog delegation={{ ...delegation, ...change }} isOpen onClose={vi.fn()} />,
    );
    expect(mocks.dialog.mock.lastCall![0].description).toBe(
      `The agent monday-report at Agent runner ${words}`,
    );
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
      {
        ...halt,
        id: "halt-4",
        target: "connector",
        connector: { key: "google", name: "Google Workspace" },
        resource: null,
        scope: null,
      },
    ];
    const text = textOf(page());
    for (const words of [
      "The connector Google Workspace",
      "goals:read at Goals",
      "All rights at Goals",
      "All agents at Agent runner",
      date(halt.createdAt),
      "root@example.com",
    ])
      expect(text).toContain(`\n${words}\n`);
    expect(text.match(/\nLift(?=\n)/g)).toHaveLength(4);
  });

  it("halts a connector", () => {
    page();
    expect(selectorNamed("What to halt").options).toContainEqual({
      value: "connector",
      label: "One connector",
    });
    const nothing = { service: null, connector: null, resource: null, scope: null };
    expect(haltTargetOf("connector", { ...nothing, connector: "google" })).toEqual({
      target: "connector",
      connector: "google",
    });
    expect(haltTargetOf("connector", { ...nothing, resource: "goals" })).toBeNull();

    const connector = { key: "google", name: "Google Workspace" };
    renderToStaticMarkup(
      <LiftHaltDialog
        halt={{ ...halt, target: "connector", connector, resource: null, scope: null }}
        isOpen
        onClose={vi.fn()}
      />,
    );
    expect(mocks.dialog.mock.lastCall![0].description).toBe(
      "Agents can use the connector Google Workspace again at once, as far as their delegations are still active.",
    );
  });

  it("offers the connectors that agents can use, and says when a halt works", () => {
    vi.mocked(React.useState).mockImplementationOnce(() => ["connector", vi.fn()]);
    const text = textOf(renderToStaticMarkup(<HaltDialog isOpen onClose={vi.fn()} />));
    expect(text).toContain(
      "Agents get no new access here until you lift the halt. Calls through connectors stop at once. Access they already have at connected services stops within about 11 minutes. Nobody can allow a new agent here meanwhile.",
    );
    expect(selectorNamed("Connector").options).toEqual([
      { value: "google", label: "Google Workspace" },
      { value: "goals", label: "Goals tools" },
    ]);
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
    const chosen = {
      service: "agent-runner",
      connector: "google",
      resource: "goals",
      scope: "goals:read",
    };
    const nothing = { service: null, connector: null, resource: null, scope: null };
    expect(haltTargetOf("service", chosen)).toEqual({ target: "service", service: "agent-runner" });
    expect(haltTargetOf("resource", chosen)).toEqual({ target: "resource", resource: "goals" });
    expect(haltTargetOf("right", chosen)).toEqual({
      target: "right",
      resource: "goals",
      scope: "goals:read",
    });
    for (const target of ["service", "connector", "resource", "right"] as const)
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
