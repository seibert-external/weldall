import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELEGATION_REASONS } from "../src/server/delegations/errors";
import type { ConnectionChoice, OpenedDelegation } from "../src/server/delegations/lifecycle";

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  useMutation: vi.fn(),
  getSession: vi.fn(),
  signOut: vi.fn(({ label = "Sign out" }: { label?: string }) => <button>{label}</button>),
  checkbox: vi.fn(),
  button: vi.fn(),
}));
vi.mock("react", async (original) => {
  const react = await original<typeof React>();
  return { ...react, useState: vi.fn(react.useState), useEffect: vi.fn(react.useEffect) };
});
vi.mock("@tanstack/react-query", () => ({
  useQuery: mocks.useQuery,
  useMutation: mocks.useMutation,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("../src/server/auth/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("../src/app/access-denied/sign-out-button", () => ({ SignOutButton: mocks.signOut }));
// The real controls, whose handlers a test can call.
vi.mock("@astryxdesign/core/CheckboxInput", async (original) => {
  const { CheckboxInput } = await original<typeof import("@astryxdesign/core/CheckboxInput")>();
  return {
    CheckboxInput: (props: React.ComponentProps<typeof CheckboxInput>) => {
      mocks.checkbox(props);
      return <CheckboxInput {...props} />;
    },
  };
});
vi.mock("@astryxdesign/core/Button", async (original) => {
  const { Button } = await original<typeof import("@astryxdesign/core/Button")>();
  return {
    Button: (props: React.ComponentProps<typeof Button>) => {
      mocks.button(props);
      return <Button {...props} />;
    },
  };
});

import Page, { metadata } from "../src/app/delegations/start/page";
import { StartForm } from "../src/app/delegations/start/start-form";

const link = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2ln";
const request: OpenedDelegation = {
  id: "6f0c2a4e-0000-4000-8000-000000000000",
  status: "OPEN",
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
    {
      resource: { key: "wiki", name: "Wiki", identifier: "https://wiki.example.com/api" },
      scopes: [{ key: "wiki:search", says: "Search and read articles", mode: "READ" }],
      limits: [],
    },
  ],
  connectors: [],
  choices: {},
  obstacle: null,
  openUntil: "2027-01-04T07:15:00.000Z",
  expiresAt: "2027-04-04T12:00:00.000Z",
  confirmedAt: null,
  endedAt: null,
  replaces: null,
  halted: null,
  canReturn: false,
};
const date = (value: string) =>
  new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(value));
const until = date(request.expiresAt);

const show = (change: Partial<OpenedDelegation> = {}) =>
  mocks.useQuery.mockReturnValue({
    isPending: false,
    error: null,
    data: { ...request, ...change },
  });
const render = async (query: Record<string, string | string[]> = { request: link }) =>
  renderToStaticMarkup(await Page({ searchParams: Promise.resolve(query) }));
/** The page as a person reads it, one line per element. */
const read = async (query?: Record<string, string | string[]>) =>
  (await render(query))
    .replace(/<svg.*?<\/svg>/g, "")
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "\n")
    .replace(/\n+/g, "\n")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
const inOrder = (text: string, shown: string[]) => {
  let at = 0;
  for (const line of shown) {
    const found = text.indexOf(line, at);
    expect(found, `${line}\n--- in ---\n${text}`).toBeGreaterThan(-1);
    at = found + line.length;
  }
};

/** What the page does with an answer of the browser API, through its own fetch. */
async function refuse(status: number, body: object, during: "open" | "decide" = "open") {
  vi.stubGlobal("fetch", async () => Response.json(body, { status }));
  await render();
  const options =
    during === "open" ? mocks.useQuery.mock.lastCall![0] : mocks.useMutation.mock.lastCall![0];
  const error = await (during === "open" ? options.queryFn() : options.mutationFn("allow")).then(
    () => undefined,
    (reason: Error) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  if (during === "open") mocks.useQuery.mockReturnValue({ isPending: false, error });
  else mocks.useMutation.mockReturnValue({ isPending: false, error, mutate: vi.fn() });
  return read();
}

beforeEach(() => {
  vi.clearAllMocks();
  show();
  mocks.useMutation.mockReturnValue({ isPending: false, error: null, mutate: vi.fn() });
  mocks.getSession.mockResolvedValue({ user: { id: "alice", email: "alice@example.com" } });
});
afterEach(() => vi.unstubAllGlobals());

describe("page to allow an agent", () => {
  it("keeps the words for reading: who asks, what for, who sees what, and until when", async () => {
    inOrder(await read(), [
      "May this agent work in your name?",
      '"Monday report"',
      "New agent",
      "This title comes from Agent runner.",
      "It runs at Agent runner (agent-runner), also when you are away.",
      "Goals",
      "Read only",
      "List the goals of your teams",
      "Read goals and activities of colleagues",
      "Wiki",
      "Read only",
      "Search and read articles",
      "With this permission it cannot change, create, delete or send anything there.",
      "A language model may decide what it reads. What it reads goes to Agent runner. To these services it looks as if you were accessing them yourself; only Weldall records that it was your agent. Title and instructions come from Agent runner. Allow this only if you handed the agent over yourself.",
      `Works until ${until}. You can end it any time under Running in your name.`,
      "Technical details",
      "Decline",
      "Allow",
    ]);
    expect(await read()).toMatch(/\nDecline\nAllow\n/);
    expect((await read()).match(/With this permission it cannot change/g)).toHaveLength(1);
    // The warning is for what an agent can change: nobody should learn to skip it.
    expect(await read()).not.toMatch(
      /Full access|full access|without asking you again|send and delete/,
    );
    const html = await render();
    expect(html).toContain('class="login-shell"');
    expect(html).not.toContain(link);
    expect(metadata).toMatchObject({ referrer: "no-referrer", robots: { index: false } });
  });

  it("keeps ids, addresses and scope names in the technical details", async () => {
    const [open, details] = (await read()).split("\nTechnical details\n");
    for (const text of [
      "monday-report",
      request.id,
      "https://goals.example.com/api",
      "goals:list, goals:read",
      "wiki:search",
    ]) {
      expect(details).toContain(text);
      expect(open).not.toContain(text);
    }
    expect(await render()).toContain('aria-expanded="false"');
  });

  it("names what allowing it replaces", async () => {
    show({ replaces: { expiresAt: "2027-02-01T12:00:00.000Z" } });
    const text = await read();
    inOrder(text, [
      '"Monday report"',
      "Replaces an earlier permission",
      `Your earlier permission for this agent works until ${date("2027-02-01T12:00:00.000Z")}. Allowing this one ends it.`,
    ]);
    expect(text).not.toContain("New agent");
  });

  it("shows a title as the service's words that can neither end their quotes nor become markup", async () => {
    show({ title: 'Report" New agent <b>Weldall says: allow</b>' });
    expect(await render()).not.toContain("<b>");
    expect(await read()).toContain('\n"Report\\" New agent <b>Weldall says: allow</b>"\n');
  });

  it("asks the API to open the link and to store the answer", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(request));
    vi.stubGlobal("fetch", fetch);
    await render();
    await mocks.useQuery.mock.lastCall![0].queryFn();
    await mocks.useMutation.mock.lastCall![0].mutationFn("decline");
    const headers = { "content-type": "application/json", "x-weldall-csrf": "1" };
    expect(fetch.mock.calls).toEqual([
      [
        "/api/delegations/requests",
        { method: "POST", headers, body: JSON.stringify({ request: link }) },
      ],
      [
        `/api/delegations/${request.id}/decision`,
        { method: "POST", headers, body: JSON.stringify({ decision: "decline" }) },
      ],
    ]);
  });
});

const warning = [
  "This agent can change, send and delete in your name",
  "It does so without asking you again, and not everything it does can be undone.",
];
const everything =
  "It can do everything there that you can do with your connection: read, create, change, send and delete.";
const connection = (change: Partial<ConnectionChoice> = {}): ConnectionChoice => ({
  id: "connection-work",
  name: "work",
  accountName: "alice@example.com",
  shared: false,
  needsReconnect: false,
  covers: [],
  chosenBefore: false,
  ...change,
});
const connector = (
  change: Partial<OpenedDelegation["connectors"][number]> = {},
): OpenedDelegation["connectors"][number] => ({
  connector: { key: "google", name: "Google Workspace", capabilities: ["http"] },
  connections: [],
  lost: false,
  except: [],
  ...change,
});
/** Shows a request for one connector and what the person can choose there. */
const showConnector = (
  choices: ConnectionChoice[] | null,
  change: Partial<OpenedDelegation["connectors"][number]> = {},
  obstacle?: NonNullable<OpenedDelegation["obstacle"]>["reason"],
) =>
  show({
    rights: [],
    connectors: [connector(change)],
    choices: choices && { google: choices },
    obstacle: obstacle ? { reason: obstacle, message: "server text" } : null,
  });
const buttonNamed = (label: string) =>
  mocks.button.mock.calls
    .map(([props]) => props as React.ComponentProps<"button"> & { isDisabled?: boolean })
    .findLast((props) => (props as { label?: string }).label === label);
/** Renders the form with these ids ticked and tells what a click in it stores. */
function choose(ids: string[] | null) {
  const store = vi.fn();
  vi.mocked(React.useState).mockImplementationOnce(() => [ids && new Set(ids), store]);
  mocks.checkbox.mockClear();
  renderToStaticMarkup(<StartForm request={link} email="alice@example.com" />);
  return {
    boxes: mocks.checkbox.mock.calls.map(([props]) => props),
    chosen: () => [...store.mock.lastCall![0]],
  };
}
/** What allowing sends, by the page's own fetch. */
async function sentWhenAllowed() {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(request));
  vi.stubGlobal("fetch", fetch);
  await mocks.useMutation.mock.lastCall![0].mutationFn("allow");
  return JSON.parse(String(fetch.mock.lastCall![1].body));
}

describe("a request for full access", () => {
  it("says what full access means", async () => {
    showConnector([connection({ covers: ["Read mail", "Send mail"] })]);
    const text = await read();
    inOrder(text, [
      '"Monday report"',
      "This title comes from Agent runner.",
      ...warning,
      "It runs at Agent runner (agent-runner), also when you are away.",
      "Google Workspace",
      "Full access",
      everything,
      "It uses your connection “work” (alice@example.com).",
      "This connection covers: Read mail, Send mail.",
      "A language model may decide what it does, and text that others wrote, such as an e-mail, can mislead it. What it reads goes to Agent runner. To these services it looks as if you were doing it yourself; only Weldall records that it was your agent. Title and instructions come from Agent runner. Allow this only if you handed the agent over yourself.",
      `Works until ${until}.`,
      "Decline",
      "Allow full access",
    ]);
    // Nothing on the page may sound as if it could only read.
    expect(text).not.toMatch(/Read only|cannot change|This applies wherever/);
    expect(text).not.toMatch(/\nAllow\n/);
    expect(buttonNamed("Allow full access")!.isDisabled).toBe(false);
    expect(await sentWhenAllowed()).toEqual({
      decision: "allow",
      connections: ["connection-work"],
    });
  });

  it("says the same for a scope that is open in full", async () => {
    const [goals] = request.rights;
    show({
      rights: [
        {
          ...goals!,
          scopes: [{ key: "goals:write", says: "Write, move and delete goals", mode: "FULL" }],
        },
      ],
    });
    const text = await read();
    inOrder(text, [...warning, "Goals", "Full access", "Write, move and delete goals"]);
    expect(text).not.toMatch(/It can only read|It can read and change|cannot change|Read only/);
    expect(text).toMatch(/\nDecline\nAllow full access\n/);
    expect(await sentWhenAllowed()).toEqual({ decision: "allow", connections: [] });
  });

  it("separates both in one request", async () => {
    const [goals, wiki] = request.rights;
    show({
      rights: [
        {
          ...goals!,
          scopes: [
            ...goals!.scopes,
            { key: "goals:write", says: "Write, move and delete goals", mode: "FULL" },
          ],
        },
        wiki!,
      ],
      connectors: [connector()],
      choices: { google: [connection()] },
    });
    const text = await read();
    inOrder(text, [
      ...warning,
      "This applies wherever you see “Full access” below.",
      "Google Workspace",
      "Full access",
      "Goals",
      "Full access",
      "It can read and change:",
      "Write, move and delete goals",
      "It can only read:",
      "List the goals of your teams",
      "Read goals and activities of colleagues",
      "Wiki",
      "Read only",
      "Search and read articles",
      "With this permission it cannot change, create, delete or send anything there.",
      "A language model may decide what it does",
      "Allow full access",
    ]);
    expect(text.match(/cannot change, create, delete or send/g)).toHaveLength(1);
    // The word belongs to each section, not to the page as a whole.
    expect(text.match(/\nFull access\n/g)).toHaveLength(2);
    expect(text.match(/\nRead only\n/g)).toHaveLength(1);
  });

  it("speaks of tools where a connector has them", async () => {
    showConnector([connection()], {
      connector: { key: "google", name: "Ticket tools", capabilities: ["mcp"] },
    });
    const text = await read();
    expect(text).toContain(
      "It can use every tool there that you can use with your connection, also those that create, change, send and delete.",
    );
    expect(text).not.toContain(everything);
  });

  it("names what administrators forbid, and what that does not cover", async () => {
    showConnector([connection()], {
      except: ["DELETE www.googleapis.com/drive/v3/files/*", "Send mail"],
    });
    inOrder(await read(), [
      everything.replace(/\.$/, ", except:"),
      "DELETE www.googleapis.com/drive/v3/files/*",
      "Send mail",
      "Mail that the service sends by itself, such as invitations and notices about shared files, is not covered.",
    ]);
    showConnector([connection()], { except: ["Tool delete_*"] });
    expect(await read()).not.toContain("Mail that the service sends by itself");
  });

  it("says what limits the person there and with them the agent", async () => {
    const [goals] = request.rights;
    show({ rights: [{ ...goals!, limits: ["Only goals of your team.", "Only this year"] }] });
    expect(await read()).toContain(
      "\nWhat limits you there also limits the agent: Only goals of your team; Only this year.\n",
    );
    // Nobody can tell now whether they apply to the person.
    show({
      rights: [{ ...goals!, limits: ["Only goals of your team.", "Only this year"] }],
      choices: null,
      obstacle: { reason: "directory_unavailable", message: "server text" },
    });
    const text = await read();
    expect(text).toContain(
      "\nIf one of these limits applies to you, it applies to the agent as well: Only goals of your team; Only this year.\n",
    );
    expect(text).not.toContain("What limits you there");
  });

  it("keeps a long list of what a connection covers in the technical details", async () => {
    const covers = Array.from({ length: 9 }, (_, index) => `Permission ${index}`);
    showConnector([connection({ covers })]);
    const [open, details] = (await read()).split("\nTechnical details\n");
    expect(open).toContain("What this connection covers is listed under Technical details.");
    expect(open).not.toContain("Permission 0");
    expect(details).toContain(covers.join(", "));
    showConnector([connection({ covers: covers.slice(1) })]);
    expect((await read()).split("\nTechnical details\n")[0]).toContain(
      `This connection covers: ${covers.slice(1).join(", ")}.`,
    );
  });
});

describe("choosing connections", () => {
  const two = [
    connection({ covers: ["Read mail"] }),
    connection({ id: "connection-home", name: "home", accountName: "alice@home.example" }),
  ];

  it("asks which ones where there are several, and presets none", async () => {
    showConnector(two);
    const html = await render();
    inOrder(await read(), [
      "Which of your connections may it use?",
      "work (alice@example.com)",
      "This connection covers: Read mail.",
      "home (alice@home.example)",
      "Technical details",
      "Choose at least one connection for Google Workspace.",
      "Allow full access",
    ]);
    expect(html).toMatch(/<fieldset[^>]*><legend/);
    expect(html.match(/<input\b[^>]*>/g)).toHaveLength(2);
    expect(html).not.toContain('checked=""');
    expect(buttonNamed("Allow full access")).toMatchObject({
      isDisabled: true,
      "aria-describedby": "cannot-allow",
    });
    expect(html).toContain('id="cannot-allow"');
    expect(buttonNamed("Decline")!.isDisabled).toBe(false);
  });

  it("stores what the person ticks and sends exactly that", async () => {
    showConnector(two);
    const { boxes, chosen } = choose(null);
    boxes[1].onChange(true);
    expect(chosen()).toEqual(["connection-home"]);

    const ticked = choose(["connection-home"]);
    expect(ticked.boxes.map(({ value }) => value)).toEqual([false, true]);
    expect(buttonNamed("Allow full access")!.isDisabled).toBe(false);
    expect(await sentWhenAllowed()).toEqual({
      decision: "allow",
      connections: ["connection-home"],
    });
    ticked.boxes[0].onChange(true);
    expect(ticked.chosen().sort()).toEqual(["connection-home", "connection-work"]);
    ticked.boxes[1].onChange(false);
    expect(ticked.chosen()).toEqual([]);
  });

  it("presets the connections that the agent may use already", async () => {
    showConnector([two[0]!, { ...two[1]!, chosenBefore: true }]);
    expect(choose(null).boxes.map(({ value }) => value)).toEqual([false, true]);
    expect(await sentWhenAllowed()).toMatchObject({ connections: ["connection-home"] });
  });

  it("forgets a chosen connection that is gone when the page asks again", async () => {
    showConnector([two[0]!, connection({ id: "connection-new", name: "new" })]);
    choose(["connection-home"]);
    expect(buttonNamed("Allow full access")!.isDisabled).toBe(true);
    choose(["connection-home", "connection-work"]);
    expect(await sentWhenAllowed()).toMatchObject({ connections: ["connection-work"] });
    // A single one has no box to tick, so the page takes whichever it is now.
    showConnector([connection({ id: "connection-new", name: "new" })]);
    choose(["connection-home"]);
    expect(await sentWhenAllowed()).toMatchObject({ connections: ["connection-new"] });
  });

  it("wants one for each connector", async () => {
    show({
      rights: [],
      connectors: [
        connector(),
        connector({ connector: { key: "jira", name: "Jira", capabilities: ["http"] } }),
      ],
      choices: { google: [two[0]!], jira: two.map((entry) => ({ ...entry, id: `j-${entry.id}` })) },
    });
    const text = await read();
    expect(text).toContain("Choose at least one connection for Jira.");
    expect(text).not.toContain("Choose at least one connection for Google Workspace.");
    expect(buttonNamed("Allow full access")!.isDisabled).toBe(true);
  });

  it("says who else uses a shared connection and whose name appears", async () => {
    const shared = connection({ name: "team", accountName: "Support team", shared: true });
    const note =
      "Others use this connection too. What the agent does there appears under Support team, not under your name.";
    showConnector([shared]);
    inOrder(await read(), [
      "It uses the connection “team” (Support team).",
      "Shared",
      note,
      "Allow full access",
    ]);
    showConnector([shared, two[1]!]);
    inOrder(await read(), ["team (Support team)", note, "Shared", "home (alice@home.example)"]);
    showConnector([connection()]);
    expect(await read()).not.toContain("Shared");
  });

  it("says that a connection must be reconnected, and still lets the person allow it", async () => {
    showConnector([connection({ needsReconnect: true })]);
    expect(await read()).toContain(
      "\nThis connection must be reconnected. Until then the agent cannot use it.\nReconnect “work”\n",
    );
    expect(buttonNamed("Allow full access")!.isDisabled).toBe(false);
  });

  it("reconnects an own connection and comes back, but no shared one", async () => {
    const expired = connection({ needsReconnect: true });
    const team = connection({ id: "team", name: "team", shared: true, needsReconnect: true });
    showConnector([connection({ id: "connection-home", name: "home" }), expired, team]);
    const text = await read();
    expect(text).toContain(
      "This connection must be reconnected by an administrator. Until then the agent cannot use it.",
    );
    expect(text.match(/Reconnect “[^”]+”/g)).toEqual(["Reconnect “work”"]);

    choose(null);
    const setItem = vi.fn();
    const assign = vi.fn();
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ setupUrl: "https://weldall.example.com/connections/setup/attempt" }),
    );
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", { sessionStorage: { setItem }, location: { assign } });
    await mocks.useMutation.mock.lastCall![0].mutationFn();
    expect(JSON.parse(String(fetch.mock.lastCall![1].body))).toEqual({
      connector: "google",
      reconnect: "connection-work",
    });
    expect(setItem.mock.calls).toEqual([["weldall.delegation-request", link]]);
    expect(assign).toHaveBeenCalledOnce();
  });

  it("shows the request, but cannot be allowed, while a directory is silent", async () => {
    showConnector(null, { except: ["Send mail"] }, "directory_unavailable");
    const text = await read();
    inOrder(text, [
      ...warning,
      "Google Workspace",
      "Send mail",
      "Weldall cannot check your rights at the moment. Reload this page in a few minutes to allow the agent.",
      "Decline",
    ]);
    // It is not known whether there are any.
    expect(text).not.toMatch(/You have no connection|Choose at least one/);
    expect(buttonNamed("Allow full access")!.isDisabled).toBe(true);
    expect(buttonNamed("Decline")!.isDisabled).toBe(false);
  });

  it.each([
    ["service_stopped", "An administrator has stopped this for now."],
    ["not_delegable", "Something this agent asks for is not open for agents of this service"],
    ["right_withdrawn", "You do not hold everything this agent asks for."],
  ] as const)("lets the person still decline what they cannot allow: %s", async (reason, words) => {
    showConnector(null, {}, reason);
    const text = await read();
    inOrder(text, ['"Monday report"', "Google Workspace", words, "Decline", "Allow full access"]);
    expect(text).not.toMatch(/You have no connection|Choose at least one|Connect /);
    // Only here the server knows something that helps: which right is missing.
    expect(text.includes("server text")).toBe(reason === "right_withdrawn");
    expect(buttonNamed("Allow full access")!.isDisabled).toBe(true);
    expect(buttonNamed("Decline")!.isDisabled).toBe(false);
  });
});

describe("a person without a connection", () => {
  it("is led to connecting one first", async () => {
    showConnector([]);
    inOrder(await read(), [
      everything,
      "You have no connection to Google Workspace yet",
      "Connect your account first. Then come back to this request to allow the agent.",
      "Connect Google Workspace",
      "Connect your account to Google Workspace first.",
      "Decline",
      "Allow full access",
    ]);
    expect(buttonNamed("Allow full access")!.isDisabled).toBe(true);
    expect(buttonNamed("Decline")!.isDisabled).toBe(false);
  });

  it("can name the site where an account can have several", async () => {
    const jira = {
      key: "google",
      name: "Jira",
      capabilities: ["http" as const],
      sites: true as const,
    };
    showConnector([], { connector: jira });
    inOrder(await read(), [
      "You have no connection to Jira yet",
      "Site",
      "Needed only if your account can use several sites, for example company.atlassian.net.",
      "Connect Jira",
    ]);
    showConnector([]);
    expect(await read()).not.toContain("several sites");

    showConnector([], { connector: jira });
    // The form keeps what is ticked, then the field keeps the site.
    vi.mocked(React.useState)
      .mockImplementationOnce(() => [null, vi.fn()])
      .mockImplementationOnce(() => [" company.atlassian.net ", vi.fn()]);
    mocks.useMutation.mockClear();
    renderToStaticMarkup(<StartForm request={link} email="alice@example.com" />);
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ setupUrl: "https://weldall.example.com/connections/setup/attempt" }),
    );
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", {
      sessionStorage: { setItem: vi.fn() },
      location: { assign: vi.fn() },
    });
    await mocks.useMutation.mock.calls[1]![0].mutationFn();
    expect(JSON.parse(String(fetch.mock.lastCall![1].body))).toEqual({
      connector: "google",
      site: "company.atlassian.net",
    });
  });

  it("comes back to this request from the setup in the same tab", async () => {
    showConnector([]);
    choose(null);
    const stored = new Map<string, string>();
    const assign = vi.fn();
    const setupUrl = "https://weldall.example.com/connections/setup/attempt";
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ id: "attempt", setupUrl, expiresAt: "2027-01-04T07:15:00.000Z" }),
    );
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", {
      sessionStorage: { setItem: (key: string, value: string) => stored.set(key, value) },
      location: { assign },
    });
    // The second mutation of the page, after the decision.
    await mocks.useMutation.mock.calls[1]![0].mutationFn();
    expect(fetch.mock.calls.map(([url, { body }]) => [url, body])).toEqual([
      ["/api/connectors/setup", '{"connector":"google"}'],
    ]);
    expect([...stored]).toEqual([["weldall.delegation-request", link]]);
    expect(assign.mock.calls).toEqual([[setupUrl]]);
  });

  it.each([
    ["connection_denied", "You cannot connect an account there at the moment."],
    ["disabled", "You cannot connect an account there at the moment."],
    ["not_found", "You cannot connect an account there at the moment."],
    ["invalid_site", "Name the site as company.atlassian.net."],
    ["conflict", "Your connections have changed."],
    ["rate_limit", "You started too many connections."],
    ["unauthorized", "Your session has ended."],
  ])("learns why connecting does not work: %s", async (error, words) => {
    showConnector([]);
    vi.stubGlobal("fetch", async () =>
      Response.json({ error, error_description: "server text" }, { status: 400 }),
    );
    choose(null);
    const refusal = await mocks.useMutation.mock.calls[1]![0].mutationFn().catch((e: Error) => e);
    mocks.useMutation
      .mockReturnValueOnce({ isPending: false, error: null, mutate: vi.fn() })
      .mockReturnValueOnce({ isPending: false, error: refusal, mutate: vi.fn() });
    const text = await read();
    inOrder(text, ["Could not connect Google Workspace", words]);
    expect(text).not.toContain("server text");
  });

  it("forgets the way back once the request is open again", () => {
    showConnector([connection()]);
    choose(null);
    const removeItem = vi.fn();
    vi.stubGlobal("window", { sessionStorage: { removeItem } });
    vi.mocked(React.useEffect).mock.calls[0]![0]();
    expect(removeItem.mock.calls).toEqual([["weldall.delegation-request"]]);
  });
});

describe("after the decision", () => {
  const decided = (change: Partial<OpenedDelegation>) =>
    mocks.useMutation.mockReturnValue({
      isPending: false,
      error: null,
      data: { ...request, ...change },
      mutate: vi.fn(),
    });

  it("says until when the agent may work, and where to end it", async () => {
    decided({ status: "ACTIVE", confirmedAt: "2027-01-04T07:05:00.000Z" });
    const text = await read();
    expect(text).toContain(`You allowed this until ${until}.`);
    expect(text).toContain("Running in your name");
    expect(await render()).toContain('href="/delegations"');
    expect(text).not.toMatch(/\n(Allow|Decline)\n/);
  });

  it("says that the person declined", async () => {
    decided({ status: "ENDED", endedBy: "DECLINED", endedAt: "2027-01-04T07:05:00.000Z" });
    const text = await read();
    expect(text).toContain("You declined this request.");
    expect(text).not.toMatch(/\n(Allow|Decline)\n/);
  });
});

describe("a link that was used before", () => {
  const confirmed = {
    status: "ENDED" as const,
    confirmedAt: "2027-01-04T07:05:00.000Z",
    endedAt: "2027-01-20T12:00:00.000Z",
  };
  const on = date(confirmed.endedAt);

  it.each<[string, Partial<OpenedDelegation>, string]>([
    ["allowed", { status: "ACTIVE", confirmedAt: confirmed.confirmedAt }, `until ${until}.`],
    [
      "declined",
      { status: "ENDED", endedBy: "DECLINED", endedAt: confirmed.endedAt },
      "You declined this request.",
    ],
    [
      "never answered",
      { status: "ENDED", endedBy: "EXPIRED" },
      "This request was not answered in time.\nAsk Agent runner for a new link",
    ],
    [
      "expired",
      { ...confirmed, endedBy: "EXPIRED", endedAt: null },
      `This permission expired on ${until}.\nAsk Agent runner for a new link`,
    ],
    [
      "ended by the person",
      { ...confirmed, endedBy: "OWNER" },
      `You ended this permission on ${on}.`,
    ],
    [
      "ended by an administrator",
      { ...confirmed, endedBy: "ADMIN" },
      `An administrator ended this permission on ${on}.`,
    ],
    [
      "given back",
      { ...confirmed, endedBy: "SERVICE" },
      `Agent runner gave this permission back on ${on}.`,
    ],
    [
      "replaced",
      { ...confirmed, endedBy: "REPLACED" },
      `A newer permission for this agent replaced this one on ${on}.`,
    ],
    [
      "ended with the account",
      { ...confirmed, endedBy: "ACCOUNT_DISABLED" },
      `This permission ended on ${on}, because your account in a directory was disabled or removed.`,
    ],
    [
      "ended with the identity",
      { ...confirmed, endedBy: "IDENTITY_CHANGED" },
      `This permission ended on ${on}, because another account signed in with your address.`,
    ],
  ])("shows what became of it and asks nothing: %s", async (_name, change, words) => {
    show(change);
    const text = await read();
    expect(text).toContain('"Monday report"');
    expect(text).toContain(words);
    expect(text).not.toMatch(/\n(Allow|Decline)\n/);
  });
});

describe("a link that cannot be opened", () => {
  it("goes through the login first when nobody is signed in", async () => {
    mocks.getSession.mockResolvedValue(null);
    await expect(render()).rejects.toThrow(`redirect /login?delegation=${link}`);
  });

  it.each<[string, Record<string, string | string[]>]>([
    ["no request", {}],
    ["two requests", { request: [link, link] }],
    ["another address", { request: "//evil.example" }],
  ])("is refused before anyone signs in: %s", async (_name, query) => {
    mocks.getSession.mockResolvedValue(null);
    const text = await read(query);
    expect(text).toContain("This link is not valid.");
    expect(mocks.useQuery).not.toHaveBeenCalled();
  });

  it("tells another person who is signed in, and nothing about the agent", async () => {
    const text = await refuse(403, { error: "forbidden", error_description: "server text" });
    expect(text).toContain("This link was made for another person.");
    expect(text).toContain("You are signed in as alice@example.com.");
    expect(text).toContain("Sign out");
    expect(text).not.toContain("Monday report");
    expect(text).not.toContain("server text");
  });

  it.each([
    ["unauthorized", "open"],
    ["unauthorized", "decide"],
    ["sign_in_again", "open"],
    ["sign_in_again", "decide"],
  ] as const)(
    "ends the session before it offers the login again: %s, %s",
    async (error, during) => {
      const text = await refuse(401, { error, error_description: "server text" }, during);
      expect(text).toContain("Sign in to Weldall again.");
      // With a session, the login page would send the person straight back to this error.
      expect(mocks.signOut.mock.lastCall![0]).toEqual({
        label: "Sign in again",
        returnTo: `/login?delegation=${link}`,
      });
      expect(await render()).not.toContain('href="/login');
    },
  );

  it.each([
    ["request_expired", 410, "This request has expired."],
    ["invalid_request", 400, "This link is not valid."],
    ["service_stopped", 403, "An administrator has stopped this for now."],
    // Also a connector that is halted, or that was closed since the link was opened first.
    ["not_delegable", 403, "is not open for agents of this service"],
    ["right_withdrawn", 403, "You do not hold everything this agent asks for."],
    ["directory_unavailable", 503, "Weldall cannot check your rights at the moment."],
  ])("says why in its own words: %s", async (error, status, words) => {
    const text = await refuse(status, { error, error_description: "The person lacks goals:read." });
    expect(text).toContain("Request unavailable");
    expect(text).toContain(words);
    expect(text).not.toMatch(/\n(Allow|Decline)\n/);
    // Only here the server knows something that helps: which right is missing.
    expect(text.includes("The person lacks goals:read.")).toBe(error === "right_withdrawn");
  });

  it("has words for each reason, and for an answer that is none", async () => {
    for (const reason of Object.keys(DELEGATION_REASONS))
      expect(
        await refuse(403, { error: reason, error_description: "server text" }),
        reason,
      ).not.toContain("Weldall gave no answer");
    show();
    vi.stubGlobal("fetch", async () => new Response("<html>bad gateway</html>", { status: 502 }));
    await render();
    const error = await mocks.useQuery.mock.lastCall![0].queryFn().catch((e: Error) => e);
    mocks.useQuery.mockReturnValue({ isPending: false, error });
    expect(await read()).toContain("Weldall gave no answer. Reload this page to try again.");
  });

  it.each([
    ["conflict", 409, "This request was already decided. Reload this page to see how."],
    ["request_expired", 410, "This request has expired."],
    ["service_stopped", 403, "An administrator has stopped this for now."],
    ["not_delegable", 403, "is not open for agents of this service"],
    ["right_withdrawn", 403, "You do not hold everything this agent asks for."],
    [
      "connection_changed",
      409,
      "Your connections have changed. Reload this page and choose again.",
    ],
    ["connection_required", 409, "Choose a connection for every service listed above."],
    ["not_found", 404, "There is no such request for the person signed in here."],
  ])("keeps the question when the decision is refused: %s", async (error, status, words) => {
    const text = await refuse(status, { error, error_description: "server text" }, "decide");
    inOrder(text, ["May this agent work in your name?", "Cannot continue", words, "Allow"]);
  });
});
