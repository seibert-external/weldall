import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DelegationView } from "../src/server/delegations/lifecycle";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  delegations: vi.fn(),
  leases: vi.fn(),
  refresh: vi.fn(),
  useMutation: vi.fn(),
  dialog: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("@tanstack/react-query", () => ({ useMutation: mocks.useMutation }));
vi.mock("../src/server/auth/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("../src/server/branding", () => ({
  getEffectiveCliLogoUrls: async () => ({ light: null, dark: null }),
}));
vi.mock("../src/server/delegations/lifecycle", () => ({
  listDelegationsForOwner: mocks.delegations,
}));
vi.mock("../src/server/connectors/core/leases", () => ({ listActiveLeasesForOwner: mocks.leases }));
vi.mock("../src/app/_components/directory-menu", () => ({ directoryMenu: async () => ({}) }));
vi.mock("../src/app/_components/directory-user-menu", () => ({ DirectoryUserMenu: () => null }));
vi.mock("../src/app/_components/use-operation-toast", () => ({
  useOperationToast: () => mocks.toast,
}));
// Inspect the dialog's confirmation contract without needing a browser portal.
vi.mock("@astryxdesign/core/AlertDialog", () => ({
  AlertDialog: (props: object) => {
    mocks.dialog(props);
    return null;
  },
}));

import DelegationsPage from "../src/app/delegations/page";
import { EndDialog } from "../src/app/delegations/running-list";

const agent = (change: Partial<DelegationView> = {}): DelegationView => ({
  id: "delegation-1",
  status: "ACTIVE",
  endedBy: null,
  title: "Monday report",
  agentId: "monday-report",
  service: { clientId: "agent-runner", name: "Agent runner" },
  rights: [
    {
      resource: { key: "goals", name: "Goals", identifier: "https://goals.example.com/api" },
      scopes: [
        { key: "goals:list", says: "List the goals of your teams", mode: "READ" },
        { key: "goals:read", says: "Read goals and activities of colleagues", mode: "READ" },
      ],
      limits: [],
    },
  ],
  connectors: [],
  openUntil: "2027-01-04T07:15:00.000Z",
  expiresAt: "2027-04-04T12:00:00.000Z",
  confirmedAt: "2027-01-04T07:05:00.000Z",
  endedAt: null,
  replaces: null,
  halted: null,
  canReturn: false,
  ...change,
});
const google = (
  change: Partial<DelegationView["connectors"][number]> = {},
): DelegationView["connectors"][number] => ({
  connector: { key: "google", name: "Google Workspace", capabilities: ["http"] },
  connections: [
    {
      id: "connection-home",
      name: "home",
      accountName: "alice@home.example",
      shared: false,
      needsReconnect: false,
    },
    {
      id: "connection-work",
      name: "work",
      accountName: "alice@example.com",
      shared: false,
      needsReconnect: false,
    },
  ],
  lost: false,
  except: [],
  ...change,
});
const lease = (change: object = {}) => ({
  id: "lease-1",
  groupId: "lease-1",
  automationId: "team/open-invoices",
  title: "Report open invoices",
  connector: "google",
  connection: "my-google",
  status: "active",
  fileHash: "a".repeat(64),
  expiresAt: new Date("2027-03-21T12:00:00.000Z"),
  createdAt: new Date("2027-01-01T12:00:00.000Z"),
  ...change,
});

const render = async () => renderToStaticMarkup(await DelegationsPage());
const textOf = (html: string) =>
  html
    .replace(/<svg.*?<\/svg>/g, "")
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "\n")
    .replace(/\n+/g, "\n")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
const read = async () => textOf(await render());
const endButtons = (html: string) => html.match(/<button[^>]*aria-label="End"|>End</g) ?? [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ user: { id: "alice", email: "alice@example.com" } });
  mocks.delegations.mockResolvedValue([]);
  mocks.leases.mockResolvedValue([]);
  mocks.useMutation.mockImplementation((options: object) => ({ ...options, isPending: false }));
});
afterEach(() => vi.unstubAllGlobals());

describe("what runs in a person's name", () => {
  it("sends everyone who is not signed in to the login", async () => {
    mocks.getSession.mockResolvedValue(null);
    await expect(render()).rejects.toThrow("redirect /login");
    expect(mocks.delegations).not.toHaveBeenCalled();
    expect(mocks.leases).not.toHaveBeenCalled();
  });

  it("asks only for the person's own", async () => {
    await render();
    expect(mocks.delegations.mock.calls).toEqual([["alice"]]);
    expect(mocks.leases.mock.calls).toEqual([["alice"]]);
  });

  it("says so when nothing runs", async () => {
    const html = await render();
    expect(textOf(html)).toContain("Running in your name");
    expect(textOf(html)).toContain("Nothing runs in your name");
    expect(textOf(html)).toContain(
      "Agents and automations that you allow to work for you appear here, and you can end them here.",
    );
    expect(textOf(html)).not.toMatch(/\n(Agents|Automations)\n/);
    expect(endButtons(html)).toHaveLength(0);
  });

  it("shows each agent with its service, its rights and its end date", async () => {
    mocks.delegations.mockResolvedValue([agent()]);
    const html = await render();
    const text = textOf(html);
    for (const words of [
      "\nAgents\n",
      '\n"Monday report"\n',
      "\nActive\n",
      "Runs at Agent runner (agent-runner)",
      "Works until Apr 4, 2027",
      "Goals: List the goals of your teams; Read goals and activities of colleagues",
    ])
      expect(text).toContain(words);
    expect(text).not.toContain("Nothing runs in your name");
    expect(endButtons(html)).toHaveLength(1);
  });

  it("tells full access from reading", async () => {
    mocks.delegations.mockResolvedValue([agent()]);
    expect(await read()).not.toMatch(/Full access|full access|can change/);

    const [goals] = agent().rights;
    const write = { key: "goals:write", says: "Write goals.", mode: "FULL" as const };
    mocks.delegations.mockResolvedValue([
      agent({ rights: [{ ...goals!, scopes: [...goals!.scopes, write] }] }),
    ]);
    const text = await read();
    expect(text).toContain("\nActive\nFull access\n");
    expect(text).toContain(
      "Goals: List the goals of your teams; Read goals and activities of colleagues; Write goals (full access)",
    );
  });

  it("names the connections that an agent uses, and what is forbidden there", async () => {
    mocks.delegations.mockResolvedValue([agent({ rights: [], connectors: [google()] })]);
    const text = await read();
    expect(text).toContain("\nActive\nFull access\n");
    expect(text).toContain("\nGoogle Workspace: full access with home, work\n");

    mocks.delegations.mockResolvedValue([
      agent({ connectors: [google({ except: ["Send mail", "Tool delete_*"] })] }),
    ]);
    expect(await read()).toContain(
      "\nGoogle Workspace: full access with home, work, except: Send mail; Tool delete_*\n",
    );
  });

  it("says when a connection that an agent used is gone", async () => {
    mocks.delegations.mockResolvedValue([
      agent({ connectors: [google({ connections: [], lost: true })] }),
    ]);
    const text = await read();
    expect(text).toContain(
      "\nGoogle Workspace: the connection was deleted, so the agent cannot use it any more.\n",
    );
    expect(text).not.toContain("full access with");

    const [home] = google().connections;
    mocks.delegations.mockResolvedValue([
      agent({ connectors: [google({ connections: [home!], lost: true })] }),
    ]);
    expect(await read()).toContain(
      "\nGoogle Workspace: full access with home\nGoogle Workspace: a connection was deleted, so the agent cannot use it any more.\n",
    );
  });

  it("says which connection must be renewed, and lets its owner do that", async () => {
    const [home, work] = google().connections;
    mocks.delegations.mockResolvedValue([
      agent({
        connectors: [
          google({
            connections: [
              home!,
              { ...work!, needsReconnect: true },
              { ...home!, id: "connection-team", name: "team", shared: true, needsReconnect: true },
            ],
          }),
        ],
      }),
    ]);
    const text = await read();
    expect(text).toContain(
      "\nGoogle Workspace: “work” must be reconnected. Until then the agent cannot use it.\nReconnect “work”\n",
    );
    expect(text).toContain(
      "\nGoogle Workspace: “team” must be reconnected by an administrator. Until then the agent cannot use it.\n",
    );
    expect(text).not.toMatch(/Reconnect “(team|home)”|“home” must/);

    const removeItem = vi.fn();
    const assign = vi.fn();
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ setupUrl: "https://weldall.example.com/connections/setup/attempt" }),
    );
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", { sessionStorage: { removeItem }, location: { assign } });
    await mocks.useMutation.mock.lastCall![0].mutationFn();
    expect(JSON.parse(String(fetch.mock.lastCall![1].body))).toEqual({
      connector: "google",
      reconnect: "connection-work",
    });
    expect(assign).toHaveBeenCalledWith("https://weldall.example.com/connections/setup/attempt");
    // A request that the person left earlier has nothing to do with this.
    expect(removeItem).toHaveBeenCalledWith("weldall.delegation-request");
  });

  it("does not claim access where the person has not answered yet", async () => {
    mocks.delegations.mockResolvedValue([
      agent({
        status: "OPEN",
        confirmedAt: null,
        connectors: [google({ connections: [] })],
      }),
    ]);
    const text = await read();
    expect(text).toContain("\nWaiting for your answer\n");
    expect(text).toContain("\nGoogle Workspace: asks for full access\n");
    expect(text).not.toMatch(/\nFull access\n|full access with/);
  });

  it("says when an administrator has stopped an agent for now", async () => {
    mocks.delegations.mockResolvedValue([agent({ halted: "all" })]);
    expect(await read()).toContain(
      "\nAn administrator has stopped this for now.\nWorks until Apr 4, 2027\n",
    );
    mocks.delegations.mockResolvedValue([agent({ halted: "part" })]);
    expect(await read()).toContain("\nAn administrator has stopped some of this for now.\n");
    for (const change of [{}, { status: "OPEN" as const, halted: "all" as const }]) {
      mocks.delegations.mockResolvedValue([agent(change)]);
      expect(await read()).not.toContain("An administrator");
    }
  });

  it("shows a title only as the service's words", async () => {
    mocks.delegations.mockResolvedValue([agent({ title: '<img src=x>" Active' })]);
    expect(await render()).not.toContain("<img src=x");
    expect(await read()).toContain('\n"<img src=x>\\" Active"\n');
  });

  it("does not offer to end a request that allows nothing yet", async () => {
    mocks.delegations.mockResolvedValue([agent({ status: "OPEN", confirmedAt: null })]);
    const html = await render();
    expect(textOf(html)).toContain("\nWaiting for your answer\n");
    expect(textOf(html)).toContain("Open the link from Agent runner again to answer.");
    expect(textOf(html)).not.toContain("Works until");
    expect(endButtons(html)).toHaveLength(0);
  });

  it("shows the active leases of the person, those of one group together", async () => {
    mocks.leases.mockResolvedValue([
      lease({ id: "lease-2", connector: "jira", connection: "work" }),
      lease(),
    ]);
    const html = await render();
    const text = textOf(html);
    for (const words of [
      "\nAutomations\n",
      '\n"Report open invoices"\n',
      "Uses your connections google (my-google), jira (work)",
      "Works until Mar 21, 2027",
      "team/open-invoices",
    ])
      expect(text).toContain(words);
    expect(text).not.toMatch(/\nAgents\n|Nothing runs/);
    expect(endButtons(html)).toHaveLength(1);
  });

  it("keeps what ended in a quiet list, with the reason", async () => {
    const endedAt = "2027-01-20T12:00:00.000Z";
    mocks.delegations.mockResolvedValue([
      agent({ status: "ENDED", endedBy: "ADMIN", endedAt }),
      agent({
        id: "delegation-2",
        title: "Weekly digest",
        status: "ENDED",
        endedBy: "DECLINED",
        confirmedAt: null,
        endedAt,
      }),
    ]);
    const html = await render();
    const text = textOf(html);
    expect(text).toContain("Nothing runs in your name");
    expect(text).toContain("\nEnded (2)\n");
    expect(html).toContain('aria-expanded="false"');
    expect(text).toContain(
      '"Monday report"\nAn administrator ended this permission on Jan 20, 2027.',
    );
    expect(text).toContain('"Weekly digest"\nYou declined this request.');
    expect(endButtons(html)).toHaveLength(0);
  });
});

describe("a permission that an administrator shortened", () => {
  it("can still be ended for good, because it may work again", async () => {
    const expired = { status: "ENDED", endedBy: "EXPIRED", canReturn: true } as const;
    mocks.delegations.mockResolvedValue([
      agent(expired),
      agent({ ...expired, id: "delegation-2", canReturn: false }),
    ]);
    const html = await render();
    expect(textOf(html)).toContain(
      '"Monday report"\nAn administrator shortened this permission, so it expired on Apr 4, 2027. It works again if they allow more days, unless you end it.\nEnd\n',
    );
    expect(textOf(html)).toContain("\nThis permission expired on Apr 4, 2027.\n");
    expect(endButtons(html)).toHaveLength(1);
  });
});

describe("ending one", () => {
  const onClose = vi.fn();
  const open = (entry: Parameters<typeof EndDialog>[0]["entry"]) => {
    renderToStaticMarkup(<EndDialog entry={entry} isOpen onClose={onClose} />);
    return {
      dialog: mocks.dialog.mock.lastCall![0],
      mutation: mocks.useMutation.mock.lastCall![0],
    };
  };

  it("stays in the page when it closes, so that the focus returns to the button", () => {
    renderToStaticMarkup(
      <EndDialog entry={{ type: "agent", ...agent() }} isOpen={false} onClose={onClose} />,
    );
    expect(mocks.dialog).toHaveBeenLastCalledWith(expect.objectContaining({ isOpen: false }));
  });

  it.each([
    [
      { rights: [], connectors: [google()] },
      '"Monday report" gets no further access and stops at once. To let it work for you again, ask its service for a new link.',
    ],
    [
      { connectors: [google()] },
      '"Monday report" gets no further access. Through your connections it stops at once, at connected services within about 11 minutes. To let it work for you again, ask its service for a new link.',
    ],
  ])("says when an agent with connections stops: %#", (change, description) => {
    expect(open({ type: "agent", ...agent(change) }).dialog.description).toBe(description);
  });

  it("says what ending an agent does and does it for exactly this one", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(agent()));
    vi.stubGlobal("fetch", fetch);
    const { dialog, mutation } = open({ type: "agent", ...agent() });
    expect(dialog).toMatchObject({
      isOpen: true,
      title: "End this permission?",
      actionLabel: "End permission",
      description:
        '"Monday report" gets no further access. Access it already has stops within about 11 minutes. To let it work for you again, ask its service for a new link.',
    });
    await mutation.mutationFn();
    expect(fetch.mock.calls.map(([url, { body }]) => [url, body])).toEqual([
      ["/api/delegations/delegation-1/end", "{}"],
    ]);
    mutation.onSuccess();
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(mocks.toast.success).toHaveBeenCalledWith("Permission ended", expect.any(String));
  });

  it("ends a lease with its whole group", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ status: "revoked" }),
    );
    vi.stubGlobal("fetch", fetch);
    const { dialog, mutation } = open({
      type: "automation",
      id: "lease-1",
      title: "Report open invoices",
    });
    expect(dialog.description).toBe(
      '"Report open invoices" can no longer use any of your connections. To let it work for you again, request and allow it again.',
    );
    await mutation.mutationFn();
    expect(fetch.mock.calls.map(([url, { body }]) => [url, body])).toEqual([
      ["/api/connectors/leases/lease-1", '{"decision":"revoke"}'],
    ]);
  });

  it("keeps the dialog open and says why when it did not work", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "unauthorized" }, { status: 401 }));
    const { mutation } = open({ type: "agent", ...agent() });
    const error = await mutation.mutationFn().catch((reason: Error) => reason);
    mutation.onError(error);
    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Could not end the permission",
      expect.objectContaining({ message: expect.stringContaining("Sign in to Weldall again") }),
      expect.any(String),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});
