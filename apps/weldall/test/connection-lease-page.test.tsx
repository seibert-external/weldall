import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Page from "../src/app/connections/leases/[id]/page";
import AdminPage from "../src/app/admin/connection-leases/page";
import { googleProvider } from "../src/server/connectors/providers/google";
import { microsoftProvider } from "../src/server/connectors/providers/microsoft";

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

// Stored and described as the server does it.
const microsoftCall = (method: string, url: string, bodies?: unknown[]) => {
  const stored = microsoftProvider.leases!.prepareCall({
    method,
    url,
    dailyLimit: 6,
    ...(bodies ? { bodies } : {}),
  });
  return { ...stored, description: microsoftProvider.leases!.describeCall(stored) };
};
const microsoftStar =
  "* stands for any one part of the address the automation computes: a collection's name, an ID or a function such as search(q='x'), but never delta, a part that begins with $ or delta(, or a type cast such as microsoft.graph.user.";
const microsoftMail = (() => {
  const stored = microsoftProvider.leases!.prepareCall({
    method: "POST",
    url: "https://graph.microsoft.com/v1.0/me/sendMail",
    dailyLimit: 2,
    bodies: [
      {
        message: {
          subject: "${ .subject }",
          body: { contentType: "Text", content: "${ .text }" },
          toRecipients: [{ emailAddress: { address: "rechnungen-team@example.com" } }],
        },
      },
    ],
  });
  return { ...stored, description: microsoftProvider.leases!.describeCall(stored) };
})();
const lease = {
  id: "lease-id",
  title: "Offene Rechnungen täglich melden",
  automationId: "finance/offene-rechnungen",
  connector: "Microsoft 365 Automation",
  account: "anna@example.com",
  connection: "work",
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
      description: {},
    },
    microsoftMail,
  ],
};
type Part = {
  connector: string;
  account: string;
  connection: string;
  details: object[];
  calls: object[];
};
/** The page's data: a lease of one connection written flat, or a group with its parts. */
const show = (data: Partial<Part> & { parts?: Part[] } & Record<string, unknown>) => {
  const { connector, account, connection, details, calls, parts, ...rest } = data;
  mocks.useQuery.mockReturnValue({
    isPending: false,
    error: null,
    data: { ...rest, parts: parts ?? [{ connector, account, connection, details, calls }] },
  });
};
const render = async () =>
  renderToStaticMarkup(await Page({ params: Promise.resolve({ id: "lease-id" }) }));
/** The options shown: each is its own list item that begins with the quoted name. */
const options = (html: string) => html.match(/<li[^>]*>&quot;/g)?.length ?? 0;

beforeEach(() => {
  vi.clearAllMocks();
  show(lease);
  mocks.useMutation.mockReturnValue({ isPending: false, error: null, mutate: vi.fn() });
});

describe("connection lease confirmation page", () => {
  it("says what a read call, a mail and * allow, each only when the lease has one", async () => {
    const read =
      "A read call is held to its address and the options listed under it. The automation can read exactly what these calls return";
    const html = await render();
    expect(html).toContain(read);
    expect(html).toContain(microsoftMail.description.about!);
    expect(html).not.toContain("* stands for");
    const only = (calls: object[]) => show({ ...lease, calls });
    only([{ ...microsoftCall("GET", `${lease.calls[0]!.url}/*`), queries: [{}] }]);
    const starred = (await render()).replaceAll("&#x27;", "'");
    expect(starred).toContain(microsoftStar);
    expect(starred).not.toContain(microsoftMail.description.about!);
    only([microsoftMail]);
    expect(await render()).not.toContain(read);
  });
  it("lists the options of each read call and says that a free one can carry any value", async () => {
    const free = "An option listed with any value can carry any value or be left out.";
    const html = await render();
    expect(html).toContain("Without options");
    expect(html).toContain(">&quot;$top&quot; = &quot;50&quot;<");
    expect(html).toContain(">&quot;$skiptoken&quot;: any value, chosen at every run<");
    expect(options(html)).toBe(2);
    expect(html).toContain(free);
    expect(html).not.toContain("nothing next to it");
    show({ ...lease, calls: [{ ...lease.calls[0]!, queries: [{}, { $top: "50" }] }] });
    const fixed = await render();
    expect(fixed).not.toContain(free);
    expect(fixed).toContain("exactly what these calls return and nothing next to it.");
  });
  it("shows a value that reads like a second option as one option, quoted", async () => {
    show({
      ...lease,
      calls: [{ ...lease.calls[0]!, queries: [{ x: "1; $select = subject", y: "a\u202eb" }] }],
    });
    const html = await render();
    expect(html).toContain(">&quot;x&quot; = &quot;1; $select = subject&quot;<");
    expect(html).toContain(">&quot;y&quot; = &quot;a\\u202eb&quot;<");
    expect(options(html)).toBe(2);
  });

  it("keeps the spaces of a fixed option value", async () => {
    show({ ...lease, calls: [{ ...lease.calls[0]!, queries: [{ plan: "Plan  A" }] }] });
    expect(await render()).toMatch(
      /<li[^>]*whitespace-pre-wrap[^>]*>&quot;plan&quot; = &quot;Plan {2}A&quot;</,
    );
  });

  it("shows the automation id quoted, a trailing space inside the quotes", async () => {
    show({ ...lease, automationId: "finance/mail " });
    expect(await render()).toMatch(
      /whitespace-pre-wrap[^>]*>&quot;finance\/mail &quot; · lease-id</,
    );
  });

  it("names the connection beside account and connector", async () => {
    expect(await render()).toContain(
      "your account anna@example.com at Microsoft 365 Automation, connection work, for these calls",
    );
  });

  it("says that confirming again replaces earlier leases of this automation", async () => {
    expect(await render()).toContain(
      "If you confirmed this automation before, confirming again replaces those leases.",
    );
  });

  it("marks several sets of options on one read as alternatives, one set as it is", async () => {
    const html = await render();
    expect(html).toContain(">Either<");
    expect(html).toContain(">or<");
    expect(html).toMatch(/<ul[^>]*list-disc/);
    show({ ...lease, calls: [{ ...lease.calls[0]!, queries: [{ $top: "50" }] }] });
    const one = await render();
    expect(one).not.toContain(">Either<");
    expect(one).not.toContain(">or<");
  });

  it("shows title, ID, account, every call with its daily limit, the mail and expiry", async () => {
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
      microsoftMail.description.about!,
      "&quot;address&quot;: &quot;rechnungen-team@example.com&quot;",
      "Confirm a connection lease",
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(lease.expiresAt)),
      "Decline",
      "Confirm",
    ])
      expect(html).toContain(text);
    expect(html).not.toContain("Sends exactly this content.");
    expect(html).not.toContain("of your connections");
    expect(html).not.toContain("connections,");
    expect(html).not.toContain("<h2");
  });

  it.each([
    ["a confirmed lease", "active", true, "You confirmed this lease. It expires on"],
    ["a declined request or one an admin revoked", "revoked", false, "This request was declined."],
    ["a revoked lease that had been active", "revoked", true, "This lease was revoked."],
  ])("reads %s once decided, below the automation", async (_label, status, confirmed, sentence) => {
    show({ ...lease, status, confirmed });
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
    const showCalls = (...calls: object[]) => show({ ...google, calls });
    // The page as a person reads it: text without markup.
    const read = async () =>
      (await render())
        .replace(/<[^>]+>/g, "")
        .replaceAll("&quot;", '"')
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&#x27;", "'")
        .replaceAll("&amp;", "&");
    const computed =
      "Each place marked <computed> is filled in at every run, with any text, number or yes/no, where the field allows it. Everything else is sent exactly as shown.";

    it("marks computed places and shows fixed text quoted, with hidden characters escaped", async () => {
      showCalls(
        call("POST", sheetUrl, [
          {
            valueInputOption: "RAW",
            data: [{ range: "Offboarding!A1", majorDimension: "${ .dim }", values: "${ .rows }" }],
          },
        ]),
        {
          ...chat,
          bodies: [{ text: "<computed>" }, { "a\u202eb": "a\u202eb" }, { text: "a\u034fb" }],
        },
      );
      const text = await read();
      for (const shown of [
        '"range": "Offboarding!A1"',
        '"majorDimension": <computed>',
        '"values": <computed list>',
        '"text": "<computed>"',
        '"a\\u202eb": "a\\u202eb"',
        '"text": "a\\u034fb"',
      ])
        expect(text).toContain(shown);
      expect(text).not.toContain("${");
    });

    it("escapes in fixed text the characters it accepts but that render as nothing", async () => {
      show({
        ...google,
        calls: [
          {
            ...chat,
            bodies: [{ text: "https://example.com/pay\u200droll" }, { text: "a\u00adb" }],
          },
          { ...call("GET", sheetUrl.replace(":batchUpdate", "")), queries: [{ q: "x\ufe0fy" }] },
        ],
      });
      const text = await read();
      for (const shown of [
        '"text": "https://example.com/pay\\u200droll"',
        '"text": "a\\u00adb"',
        '"q" = "x\\ufe0fy"',
      ])
        expect(text).toContain(shown);
    });

    it("leads each write with what it does, then address, limit, link and what * stands for", async () => {
      show(google);
      const text = await read();
      const about = text.indexOf(chat.description.about!);
      expect(about).toBeGreaterThan(-1);
      expect(about).toBeLessThan(text.indexOf(`POST ${chatUrl}`));
      expect(text.indexOf(`POST ${chatUrl}`)).toBeLessThan(text.indexOf("Up to 100 calls per day"));
      for (const shown of [
        sheet.description.about!,
        remove.description.about!,
        "https://docs.google.com/spreadsheets/d/SHEET1",
        "https://chat.google.com/room/AAAAxyz",
        "* stands for any event in this calendar.",
      ])
        expect(text).toContain(shown);
      const general =
        "* stands for one part of the address, such as an ID: any one the automation computes.";
      expect(text).not.toContain(general);
      expect(text).not.toContain("Microsoft");
      showCalls(remove, {
        ...call("GET", `${sheetUrl.split("/values")[0]}/values/*`),
        queries: [{}],
      });
      expect(await read()).toContain(general);
    });

    it.each([
      ["no computed place", [chatUrl, [{ text: "Fertig" }]], "Sends exactly this content."],
      [
        "computed places",
        [chatUrl, [{ text: "${ .summary }" }]],
        `Sends this content. ${computed}`,
      ],
      [
        "a list place",
        [sheetUrl, sheet.bodies],
        "Sends this content. Each place marked <computed> or <computed list> is filled in at every run, with any text, number or yes/no, where the field allows it. Everything else is sent exactly as shown. A computed list holds any number of rows of such values.",
      ],
      [
        "two templates",
        [chatUrl, [{ text: "${ .summary }" }, { text: "Fertig" }]],
        `Sends one of these contents. ${computed}`,
      ],
    ] as const)("says what a body with %s sends", async (_label, [url, bodies], sentence) => {
      showCalls(call("POST", url, [...bodies!]));
      expect(await read()).toContain(sentence);
    });

    const jiraUrl =
      "https://api.atlassian.com/ex/jira/11111111-2222-3333-4444-555555555555/rest/api/3/search/jql";
    const jiraRead = {
      method: "GET",
      url: jiraUrl,
      dailyLimit: 300,
      queries: [{ jql: "project = OPS", fields: "summary" }],
      description: {},
    };
    const jira = {
      connector: "Jira and Confluence",
      account: "anna@example.com",
      connection: "my-jira",
      details: [{ label: "Site", value: "Example (11111111-2222)" }],
      calls: [jiraRead],
    };
    const space = {
      ...google,
      account: "anna.chat@example.com",
      connection: "my-chat",
      calls: [chat],
    };
    const until = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
      new Date(lease.expiresAt),
    );
    const readNote = "A read call is held to its address";
    const inOrder = (text: string, shown: string[]) => {
      const at = shown.map((part) => text.indexOf(part));
      expect(at).not.toContain(-1);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    };

    it("shows a group as one section per connection, each with its heading and notes, and counts the calls", async () => {
      show({ ...lease, parts: [jira, space] });
      const text = await read();
      inOrder(text, [
        "Confirm a connection lease",
        lease.title,
        "This automation uses 2 of your connections for 1 read call and 1 write call, each up to the daily limit shown with it. Confirm allows all of them together; Decline allows none of them.",
        "Jira and Confluence",
        `The automation may use your account anna@example.com at Jira and Confluence, connection my-jira, for these calls until ${until}.`,
        "Site: Example (11111111-2222)",
        `GET ${jiraUrl}`,
        '"jql" = "project = OPS"',
        '"fields" = "summary"',
        readNote,
        "Google Automation",
        `The automation may use your account anna.chat@example.com at Google Automation, connection my-chat, for these calls until ${until}.`,
        chat.description.about!,
        `POST ${chatUrl}`,
        "2 connections, 1 read call, 1 write call.",
      ]);
      // The read note belongs to Jira's section, not after the last one.
      expect(text.lastIndexOf(readNote)).toBeLessThan(text.indexOf("Google Automation"));
      // The sentence on replacing stands once, for the whole group.
      expect(text.split("confirming again replaces those leases.")).toHaveLength(2);
      const html = await render();
      expect(html.match(/<h2/g)).toHaveLength(2);
      expect(html.match(/<button/g)).toHaveLength(2);
      expect(text.lastIndexOf("Decline")).toBeGreaterThan(
        text.indexOf("2 connections, 1 read call, 1 write call."),
      );
    });

    it.each([
      [
        "no writes",
        [jira, { ...jira, connector: "Jira Second", calls: [{ ...jiraRead, url: `${jiraUrl}x` }] }],
        "for 2 read calls and no write calls, each up to the daily limit shown with it.",
        "2 connections, 2 read calls, no write calls.",
      ],
      [
        "no reads",
        [space, { ...space, connector: "Google Second", calls: [sheet, remove] }],
        "for no read calls and 3 write calls, each up to the daily limit shown with it.",
        "2 connections, no read calls, 3 write calls.",
      ],
    ])("counts a group with %s", async (_label, parts, sentence, short) => {
      show({ ...lease, parts });
      const text = await read();
      expect(text).toContain(`This automation uses 2 of your connections ${sentence}`);
      expect(text).toContain(short);
    });

    it("gives each section of a group its own note on *", async () => {
      const microsoft = {
        connector: "Microsoft 365 Automation",
        account: "anna@example.com",
        details: [],
        calls: [{ ...microsoftCall("GET", `${lease.calls[0]!.url}/*`), queries: [{}] }],
      };
      const events = {
        ...space,
        calls: [{ ...call("GET", `${sheetUrl.split("/values")[0]}/values/*`), queries: [{}] }],
      };
      show({ ...lease, parts: [events, microsoft] });
      const text = await read();
      const general =
        "* stands for one part of the address, such as an ID: any one the automation computes.";
      const heading = text.indexOf("Microsoft 365 Automation");
      expect(text.indexOf(general)).toBeLessThan(heading);
      expect(text.split(general)).toHaveLength(2);
      expect(text.indexOf(microsoftStar)).toBeGreaterThan(heading);
    });

    it("shows a Microsoft event with its sentence and the guests in the template", async () => {
      const leases = microsoftProvider.leases!;
      const stored = leases.prepareCall({
        method: "POST",
        url: "https://graph.microsoft.com/v1.0/me/events",
        dailyLimit: 2,
        bodies: [
          {
            subject: "${ .title }",
            attendees: [{ emailAddress: { address: "team@example.com" }, type: "required" }],
          },
        ],
      });
      show({ ...lease, calls: [{ ...stored, description: leases.describeCall(stored) }] });
      const text = await read();
      inOrder(text, [
        "The event is created in your calendar; people with access to your calendar may see it.",
        "POST https://graph.microsoft.com/v1.0/me/events",
        `Sends this content. ${computed}`,
        '"subject": <computed>',
        '"address": "team@example.com"',
        '"type": "required"',
      ]);
    });

    it("shows a Teams channel and a chat with their sentences, each with its link", async () => {
      const graph = "https://graph.microsoft.com/v1.0";
      const post = [{ body: { contentType: "text", content: "${ .text }" } }];
      const channel = microsoftCall(
        "POST",
        `${graph}/teams/fbe2bf47-16c8-47cf-b4a5-4b9b187c508b/channels/19%3Aabc%40thread.tacv2/messages`,
        post,
      );
      const chat = microsoftCall("POST", `${graph}/chats/19%3Adef%40thread.v2/messages`, post);
      show({ ...lease, calls: [channel, chat] });
      const text = await read();
      inOrder(text, [
        "Everyone in the channel sees the message, also who joins later; it is posted under your name. A channel can be shared with people outside your organization. Apps and workflows that read this channel receive it too. The message is text with line breaks at most: the automation cannot add formatting, a link or image tag, a mention or an attachment.",
        `POST ${channel.url}`,
        "https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/channel?groupId=fbe2bf47-16c8-47cf-b4a5-4b9b187c508b",
        '"contentType": "text"',
        "Everyone in this chat gets the message from you, and people added later may see it; a chat with one person is a direct message to them. A chat can include people outside your organization. Apps and workflows that read this chat receive it too. The message is text with line breaks at most: the automation cannot add formatting, a link or image tag, a mention or an attachment.",
        `POST ${chat.url}`,
        "https://teams.microsoft.com/l/chat/19:def@thread.v2/conversations",
      ]);
      expect(text.match(/https:\/\/teams\.microsoft\.com/g)).toHaveLength(2);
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
