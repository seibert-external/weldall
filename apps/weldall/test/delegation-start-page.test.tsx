import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELEGATION_REASONS } from "../src/server/delegations/errors";
import type { DelegationView } from "../src/server/delegations/lifecycle";

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  useMutation: vi.fn(),
  getSession: vi.fn(),
  signOut: vi.fn(({ label = "Sign out" }: { label?: string }) => <button>{label}</button>),
}));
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

import Page, { metadata } from "../src/app/delegations/start/page";

const link = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2ln";
const request: DelegationView = {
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
        { key: "goals:list", says: "List the goals of your teams" },
        { key: "goals:read", says: "Read goals and activities of colleagues" },
      ],
    },
    {
      resource: { key: "wiki", name: "Wiki", identifier: "https://wiki.example.com/api" },
      scopes: [{ key: "wiki:search", says: "Search and read articles" }],
    },
  ],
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

const show = (change: Partial<DelegationView> = {}) =>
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
  it("says who asks, what the agent may do, who sees what, and until when", async () => {
    inOrder(await read(), [
      "May this agent work in your name?",
      '"Monday report"',
      "New agent",
      "This title comes from Agent runner.",
      "It runs at Agent runner (agent-runner), also when you are away.",
      "Goals",
      "List the goals of your teams",
      "Read goals and activities of colleagues",
      "Wiki",
      "Search and read articles",
      "With this permission it cannot change, create, delete or send anything there.",
      "A language model may decide what it reads. What it reads goes to Agent runner. To these services it looks as if you were accessing them yourself; only Weldall records that it was your agent. Title and instructions come from Agent runner. Allow this only if you handed the agent over yourself.",
      `Works until ${until}. You can end it any time under Running in your name.`,
      "Technical details",
      "Decline",
      "Allow",
    ]);
    expect(await read()).toMatch(/\nDecline\nAllow\n/);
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

describe("after the decision", () => {
  const decided = (change: Partial<DelegationView>) =>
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

  it.each<[string, Partial<DelegationView>, string]>([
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
    ["service_stopped", 409, "An administrator has stopped this for now."],
    ["not_delegable", 409, "is not open for agents of this service"],
    ["right_withdrawn", 409, "You do not hold everything this agent asks for."],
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
        await refuse(409, { error: reason, error_description: "server text" }),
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
    ["service_stopped", 409, "An administrator has stopped this for now."],
    ["right_withdrawn", 409, "You do not hold everything this agent asks for."],
    ["not_found", 404, "There is no such request for the person signed in here."],
  ])("keeps the question when the decision is refused: %s", async (error, status, words) => {
    const text = await refuse(status, { error, error_description: "server text" }, "decide");
    inOrder(text, ["May this agent work in your name?", "Cannot continue", words, "Allow"]);
  });
});
