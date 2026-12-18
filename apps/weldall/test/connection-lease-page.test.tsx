import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Page from "../src/app/connections/leases/[id]/page";
import AdminPage from "../src/app/admin/connection-leases/page";
import { googleProvider } from "../src/server/connectors/providers/google";

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  useMutation: vi.fn(),
  useQueryClient: vi.fn(),
}));
vi.mock("@tanstack/react-query", () => mocks);
vi.mock("../src/trpc/react", () => ({
  useTRPC: () => ({
    admin: {
      managed: {
        leases: { queryOptions: () => ({}), queryKey: () => [] },
        revokeLease: { mutationOptions: (options: object) => options },
      },
    },
  }),
}));
vi.mock("../src/app/_components/use-operation-toast", () => ({
  useOperationToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

const lease = {
  id: "lease-id",
  title: "Offene Rechnungen täglich melden",
  automationId: "finance/offene-rechnungen",
  connector: "Microsoft 365 Automation",
  account: "anna@example.com",
  status: "pending",
  confirmed: false,
  expiresAt: "2027-03-12T07:00:00.000Z",
  details: [],
  calls: [
    {
      method: "GET",
      url: "https://graph.microsoft.com/v1.0/sites/root/lists/Rechnungen/items",
      dailyLimit: 6,
      queries: [{}, { $top: "50", $skiptoken: null }],
    },
    {
      method: "POST",
      url: "https://graph.microsoft.com/v1.0/me/sendMail",
      dailyLimit: 2,
      recipients: ["rechnungen-team@example.com"],
    },
  ],
};
const render = async () =>
  renderToStaticMarkup(await Page({ params: Promise.resolve({ id: "lease-id" }) }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.useQuery.mockReturnValue({ isPending: false, error: null, data: lease });
  mocks.useMutation.mockReturnValue({ isPending: false, error: null, mutate: vi.fn() });
});

describe("connection lease confirmation page", () => {
  it("says what a read call, a mail and * allow, each only when the lease has one", async () => {
    const read =
      "A read call is held to its address and the options listed under it. The automation can read exactly what these calls return";
    const mail = "Subject and text of a mail are whatever the automation sends.";
    const star =
      "* stands for one part of the address, such as an ID. It never stands for delta or for a part that begins with delta(, $, graph. or microsoft.graph.; other names Microsoft reads as a function can stand there.";
    const html = await render();
    expect(html).toContain(read);
    expect(html).toContain(mail);
    expect(html).not.toContain(star);
    const only = (calls: typeof lease.calls) =>
      mocks.useQuery.mockReturnValue({ isPending: false, error: null, data: { ...lease, calls } });
    only([{ ...lease.calls[0]!, url: `${lease.calls[0]!.url}/*` }]);
    expect(await render()).toContain(star);
    expect(await render()).not.toContain(mail);
    only([lease.calls[1]!]);
    expect(await render()).not.toContain(read);
  });
  it("lists the options of each read call and says that a free one can carry any value", async () => {
    const free = "An option listed with any value can carry any value or be left out.";
    const html = await render();
    expect(html).toContain("Without options");
    expect(html).toContain("Options: $top = 50; $skiptoken: any value, chosen at every run");
    expect(html).toContain(free);
    expect(html).not.toContain("nothing next to it");
    mocks.useQuery.mockReturnValue({
      isPending: false,
      error: null,
      data: { ...lease, calls: [{ ...lease.calls[0]!, queries: [{}, { $top: "50" }] }] },
    });
    const fixed = await render();
    expect(fixed).not.toContain(free);
    expect(fixed).toContain("exactly what these calls return and nothing next to it.");
  });
  it("shows title, ID, account, every call with its daily limit, recipients and expiry", async () => {
    const html = await render();
    expect(html).toContain('class="login-panel setup-panel"');
    for (const text of [
      lease.title,
      lease.automationId,
      lease.id,
      lease.account,
      lease.connector,
      "GET https://graph.microsoft.com/v1.0/sites/root/lists/Rechnungen/items",
      "Up to 6 calls per day",
      "POST https://graph.microsoft.com/v1.0/me/sendMail",
      "Up to 2 calls per day",
      "Mail only to rechnungen-team@example.com",
      "Confirm a connection lease",
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(lease.expiresAt)),
      "Decline",
      "Confirm",
    ])
      expect(html).toContain(text);
    expect(html).not.toContain("Sends exactly this content.");
  });

  it.each([
    ["a confirmed lease", "active", true, "You confirmed this lease. It expires on"],
    ["a declined request or one an admin revoked", "revoked", false, "This request was declined."],
    ["a revoked lease that had been active", "revoked", true, "This lease was revoked."],
  ])("reads %s once decided, below the automation", async (_label, status, confirmed, sentence) => {
    mocks.useQuery.mockReturnValue({
      isPending: false,
      error: null,
      data: { ...lease, status, confirmed },
    });
    const html = await render();
    expect(html).toContain(sentence);
    expect(html).toContain(lease.title);
    expect(html).toContain(lease.automationId);
    expect(html).not.toContain("Decline");
    for (const other of ["You confirmed", "was declined", "was revoked"].filter(
      (text) => !sentence.includes(text),
    ))
      expect(html).not.toContain(other);
  });

  describe("for a provider with a list of writes", () => {
    const leases = googleProvider.leases!;
    // Stored and described as the server does it, so the texts stay those of Google's list.
    const call = (method: string, url: string, bodies?: unknown[], dailyLimit = 100) => {
      const stored = leases.prepareCall({ method, url, dailyLimit, ...(bodies ? { bodies } : {}) });
      return { ...stored, description: leases.describeCall!(stored) };
    };
    const chatUrl = "https://chat.googleapis.com/v1/spaces/AAAAxyz/messages";
    const sheetUrl = "https://sheets.googleapis.com/v4/spreadsheets/SHEET1/values:batchUpdate";
    const events = "https://www.googleapis.com/calendar/v3/calendars/team/events";
    const chat = call("POST", chatUrl, [{ text: "${ .summary }" }]);
    const sheet = call("POST", sheetUrl, [
      { valueInputOption: "RAW", data: [{ range: "Offboarding!A1", values: "${ .rows }" }] },
    ]);
    const remove = call("DELETE", `${events}/*`, undefined, 10);
    const google = {
      ...lease,
      connector: "Google Automation",
      details: [],
      calls: [chat, sheet, remove],
    };
    const show = (data: object) =>
      mocks.useQuery.mockReturnValue({ isPending: false, error: null, data });
    const showCalls = (...calls: object[]) => show({ ...google, calls });
    const escaped = (text: string) =>
      text.replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const marker = (text: string) =>
      new RegExp(
        `<span[^>]*aria-label="${text === "<computed>" ? "computed" : "computed list"} at every run"[^>]*>${escaped(text)}</span>`,
      );
    const computed =
      "Each place marked <computed> is filled in at every run, with any text, number or yes/no. Everything else is sent exactly as shown.";
    const listed =
      "Each place marked <computed> or <computed list> is filled in at every run, with any text, number or yes/no. Everything else is sent exactly as shown. A computed list holds any number of rows of such values.";

    it("shows each body template with its computed places, what it does and where it goes", async () => {
      show(google);
      const html = await render();
      expect(html).toMatch(marker("<computed>"));
      expect(html).toMatch(marker("<computed list>"));
      expect(html).toContain(escaped('"range": "Offboarding!A1"'));
      expect(html).toContain(escaped('"valueInputOption": "RAW"'));
      expect(html).not.toContain("${");
      for (const text of [
        chat.description.about!,
        sheet.description.about!,
        remove.description.about!,
        "Mentions are refused.",
        "* stands for any event in this calendar.",
      ])
        expect(html).toContain(escaped(text));
      expect(html).toContain('href="https://docs.google.com/spreadsheets/d/SHEET1"');
      expect(html).toContain('href="https://chat.google.com/room/AAAAxyz"');
      expect(html).not.toContain("Microsoft");
      expect(html).not.toContain("Mail only to");
    });

    it("leads a described call with what it does, its address muted below", async () => {
      show(google);
      const html = await render();
      const about = html.indexOf(escaped(chat.description.about!));
      const address = html.indexOf(`POST ${chatUrl}`);
      expect(about).toBeGreaterThan(-1);
      expect(about).toBeLessThan(address);
      expect(address).toBeLessThan(html.indexOf("Up to 100 calls per day"));
      expect(html).toMatch(
        new RegExp(`data-color="primary">${escaped(chat.description.about!)}</span>`),
      );
      expect(html).toMatch(new RegExp(`data-color="secondary">POST ${chatUrl}</span>`));
    });

    it("keeps the order of a call without a description", async () => {
      show(lease);
      const html = await render();
      const address = html.indexOf("POST https://graph.microsoft.com/v1.0/me/sendMail");
      expect(address).toBeLessThan(html.indexOf("Up to 2 calls per day"));
      expect(html).toMatch(
        /data-color="primary">POST https:\/\/graph\.microsoft\.com\/v1\.0\/me\/sendMail<\/span>/,
      );
    });

    it.each([
      ["no computed place", [{ text: "Fertig" }], "Sends exactly this content."],
      ["computed places", [{ text: "${ .summary }" }], `Sends this content. ${computed}`],
      [
        "two templates",
        [{ text: "${ .summary }" }, { text: "Fertig" }],
        `Sends one of these contents. ${computed}`,
      ],
      [
        "two fixed templates",
        [{ text: "Fertig" }, { text: "Los" }],
        "Sends exactly one of these contents.",
      ],
    ])("says what a body with %s sends", async (_label, bodies, sentence) => {
      showCalls(call("POST", chatUrl, bodies));
      const html = await render();
      expect(html).toContain(`>${escaped(sentence)}<`);
      expect(html.includes(">Either<") && html.includes(">or<")).toBe(bodies.length > 1);
    });

    it("says that a computed list holds any number of rows", async () => {
      showCalls(sheet);
      expect(await render()).toContain(`>${escaped(`Sends this content. ${listed}`)}<`);
    });

    it("marks a computed place beside a list place as one value", async () => {
      showCalls(
        call("POST", sheetUrl, [
          {
            valueInputOption: "RAW",
            data: [{ range: "Offboarding!A1", majorDimension: "${ .dim }", values: "${ .rows }" }],
          },
        ]),
      );
      const html = await render();
      expect(html).toMatch(
        new RegExp(`${escaped('"majorDimension": ')}<span[^>]*>${escaped("<computed>")}</span>`),
      );
      expect(html).toMatch(
        new RegExp(`${escaped('"values": ')}<span[^>]*>${escaped("<computed list>")}</span>`),
      );
    });

    it("shows a fixed text that reads <computed> as quoted text, without the marker's label", async () => {
      const fixed = { ...chat, bodies: [{ text: "<computed>" }] };
      showCalls(fixed);
      const html = await render();
      expect(html).toContain(escaped('"text": "<computed>"'));
      expect(html).not.toContain("aria-label");
      expect(html).toContain(">Sends exactly this content.<");
    });

    it.each([
      ["a value", { text: "a‮b" }, '"text": "a\\u202eb"'],
      ["a key", { "a‮b": "x" }, '"a\\u202eb": "x"'],
    ])(
      "escapes characters in %s that would hide or reorder the file's text",
      async (_l, body, text) => {
        showCalls({ ...chat, bodies: [body] });
        expect(await render()).toContain(escaped(text));
      },
    );

    it("counts one call per day in the singular", async () => {
      showCalls(call("POST", chatUrl, [{ text: "${ .summary }" }], 1));
      const html = await render();
      expect(html).toContain("Up to 1 call per day");
      expect(html).not.toContain("1 calls");
    });

    it("explains * in general only for a call without a sentence of its own", async () => {
      const general =
        "* stands for one part of the address, such as an ID: any one the automation computes.";
      show(google);
      expect(await render()).not.toContain(general);
      const read = { ...call("GET", `${sheetUrl.split("/values")[0]}/values/*`), queries: [{}] };
      showCalls(remove, read);
      const html = await render();
      expect(html).toContain(general);
      expect(html).not.toContain("Microsoft");
    });

    it("names the connection's details under the account", async () => {
      show({
        ...google,
        connector: "Jira and Confluence",
        details: [
          { label: "Site", value: "Example (11111111-2222)" },
          { label: "Site URL", value: "https://example.atlassian.net" },
        ],
      });
      const html = await render();
      expect(html).toContain("Site: Example (11111111-2222)");
      expect(html).toContain("Site URL: https://example.atlassian.net");
    });
  });

  it("reads declined right after the owner declines", async () => {
    mocks.useMutation.mockReturnValue({
      isPending: false,
      error: null,
      mutate: vi.fn(),
      data: { status: "revoked" },
    });
    expect(await render()).toContain("This request was declined.");
  });
});

describe("admin connection leases page", () => {
  it("shows the error state when the list cannot load", () => {
    mocks.useQuery.mockReturnValue({ data: undefined, error: { message: "Forbidden" } });
    const html = renderToStaticMarkup(<AdminPage />);
    expect(html).toContain("Could not load leases");
    expect(html).toContain("Forbidden");
    expect(html).not.toContain("Loading leases");
  });

  it("puts the automation id under its title and names the connector", () => {
    mocks.useQuery.mockReturnValue({
      error: null,
      data: [
        {
          id: "lease-id",
          title: lease.title,
          automationId: lease.automationId,
          owner: "anna@example.com",
          connector: "microsoft-365-automation",
          connectorName: lease.connector,
          connection: "work",
          expiresAt: lease.expiresAt,
        },
      ],
    });
    const html = renderToStaticMarkup(<AdminPage />);
    expect(html).toMatch(new RegExp(`<span>${lease.title}</span><[^>]+>${lease.automationId}`));
    expect(html).toContain(lease.connector);
    expect(html).not.toContain("microsoft-365-automation");
    expect(html).toContain("Revoke");
    expect(html).toContain("The 200 newest active leases are listed.");
  });
});
