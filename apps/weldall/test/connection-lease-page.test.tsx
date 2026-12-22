import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Page from "../src/app/connections/leases/[id]/page";
import AdminPage from "../src/app/admin/connection-leases/page";
import type { ConnectorProvider } from "../src/server/connectors/provider";
import { atlassianProvider } from "../src/server/connectors/providers/atlassian";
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

type Query = Record<string, string | null>;
// Stored and described as the server does it, so the texts stay those of the provider's list.
const caller =
  ({ leases }: Pick<ConnectorProvider, "leases">) =>
  (method: string, url: string, values: object[] = [], dailyLimit = 100) => {
    const read = method === "GET";
    const stored = leases!.prepareCall({
      method,
      url,
      dailyLimit,
      ...(!read && values.length ? { bodies: values } : {}),
    });
    const call = read ? { ...stored, queries: (values.length ? values : [{}]) as Query[] } : stored;
    return { ...call, description: leases!.describeCall(call) };
  };
const google = caller(googleProvider);
const microsoft = caller(microsoftProvider);
const atlassian = caller(atlassianProvider);

const graph = "https://graph.microsoft.com/v1.0";
const chatUrl = "https://chat.googleapis.com/v1/spaces/AAAAxyz/messages";
const sheetUrl = "https://sheets.googleapis.com/v4/spreadsheets/SHEET1";
const cellsUrl = `${sheetUrl}/values/Daten!A2:B4`;
const calendarUrl = "https://www.googleapis.com/calendar/v3/calendars/team/events";
const site = "11111111-2222-3333-4444-555555555555";
const jira = `https://api.atlassian.com/ex/jira/${site}/rest/api/3`;
const pageUrl = `https://api.atlassian.com/ex/confluence/${site}/wiki/api/v2/pages/98765`;
const spSiteId =
  "contoso.sharepoint.com,2c712ad5-1b9a-4b2c-9f3e-8a6b3f0e1d2a,8e1b3c4d-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
const spList = "b2d4f6a8-1c3e-4a5b-9d7f-2e4c6a8b0d1f";
const listItemsUrl = `${graph}/sites/${encodeURIComponent(spSiteId)}/lists/${spList}/items`;

const chat = google("POST", chatUrl, [{ text: "${ .summary }" }]);
const cells = google("GET", cellsUrl);
const part = {
  connector: "Google",
  account: "anna@example.com",
  connection: "my-google",
  details: [] as object[],
  calls: [cells, chat] as object[],
};
const lease = {
  id: "lease-id",
  title: "Stand aus der Testtabelle in den Chat",
  automationId: "team/stand-in-den-chat",
  status: "pending",
  confirmed: false,
  expiresAt: "2027-03-21T07:00:00.000Z",
  parts: [part],
};
const show = (data: object = {}, names?: Record<string, string>) =>
  mocks.useQuery.mockImplementation(({ queryKey }: { queryKey: string[] }) =>
    queryKey[0] === "connection-lease"
      ? { isPending: false, error: null, data: { ...lease, ...data } }
      : { isPending: !names, error: null, data: names && { names } },
  );
const showCalls = (...calls: object[]) => show({ parts: [{ ...part, calls }] });
const render = async () =>
  renderToStaticMarkup(await Page({ params: Promise.resolve({ id: "lease-id" }) }));
/** The page as a person reads it, one line per element. */
const read = async () =>
  (await render())
    .replace(/<svg.*?<\/svg>/g, "")
    .replaceAll("(opens in new tab)", "")
    .replace(/<[^>]+>/g, "\n")
    .replace(/\n+/g, "\n")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
const split = async () => {
  const [open, details] = (await read()).split("\nTechnical details\n");
  return { open: open!, details: details! };
};
/** What stands in the open, above the collapsed part. */
const open = async () => (await split()).open;
const inOrder = (text: string, shown: string[]) => {
  let at = 0;
  for (const line of shown) {
    const found = text.indexOf(line, at);
    expect(found, line).toBeGreaterThan(-1);
    at = found + line.length;
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  show();
  mocks.useMutation.mockReturnValue({ isPending: false, error: null, mutate: vi.fn() });
});

describe("page to allow an automation", () => {
  it("says what the automation can do, where, for how long, and what it replaces", async () => {
    show({}, { [cellsUrl]: "Testtabelle", [chatUrl]: "Automation test" });
    const until = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
      new Date(lease.expiresAt),
    );
    inOrder(await read(), [
      "Allow this automation to use your Google account?",
      '"Stand aus der Testtabelle in den Chat"',
      "Account\nanna@example.com\nConnection\nmy-google\n",
      "It will be able to:",
      'Read cells in Google Sheets\nSpreadsheet\n"Testtabelle"\nCells\n"Daten!A2:B4"\nUp to 100 times a day',
      'Post messages under your name in Google Chat\nSpace\n"Automation test"\nText\nwritten by the automation at each run\nEveryone in this Chat space sees the message.',
      "Up to 100 times a day",
      "It can use this connection for nothing else.",
      `Works until ${until}. You can stop it any time with the Weldall CLI, or ask an administrator.`,
      'If you allowed the automation "team/stand-in-den-chat" before, this replaces that permission.',
      "Technical details",
      "Cancel",
      "Allow",
    ]);
    const html = await render();
    expect(html).toContain('href="https://docs.google.com/spreadsheets/d/SHEET1"');
    expect(html).toContain('href="https://chat.google.com/room/AAAAxyz"');
    expect(html).not.toContain("<h2");
  });

  it("keeps address, template and ids in the technical details, and never says lease above", async () => {
    const { open, details } = await split();
    for (const text of [
      `GET ${cellsUrl}`,
      `POST ${chatUrl}`,
      '"text": "${ .summary }"',
      "lease-id",
    ]) {
      expect(details).toContain(text);
      expect(open).not.toContain(text);
    }
    expect(open).not.toMatch(/lease/i);
    expect(await render()).toContain('aria-expanded="false"');
  });

  it("shows every recipient of a mail in the open, each on its own row", async () => {
    showCalls(
      microsoft("POST", `${graph}/me/sendMail`, [
        {
          message: {
            subject: "Offene Rechnungen",
            body: { contentType: "Text", content: "${ .text }" },
            toRecipients: [
              { emailAddress: { address: "team@example.com" } },
              { emailAddress: { address: "lead@example.com" } },
            ],
            ccRecipients: [{ emailAddress: { address: "copy@example.com" } }],
            bccRecipients: [{ emailAddress: { address: "hidden@example.com" } }],
          },
          saveToSentItems: true,
        },
      ]),
    );
    const text = await open();
    for (const row of [
      'Subject\n"Offene Rechnungen"',
      "Formatting details are under Technical details.",
      "Text\nwritten by the automation at each run",
      'To 1\n"team@example.com"',
      'To 2\n"lead@example.com"',
      'Cc\n"copy@example.com"',
      'Bcc, hidden from the others\n"hidden@example.com"',
      "Copy in your sent items\ntrue",
      "The mail is sent from you to the recipients shown here",
    ])
      expect(text).toContain(`\n${row}`);
  });

  it("puts recipients first, however the database ordered the keys", async () => {
    showCalls(
      microsoft("POST", `${graph}/me/sendMail`, [
        {
          message: {
            body: { content: "Fertig", contentType: "Text" },
            subject: "Stand",
            ccRecipients: [{ emailAddress: { address: "copy@example.com" } }],
            toRecipients: [{ emailAddress: { address: "team@example.com" } }],
          },
        },
      ]),
    );
    inOrder(await open(), ["\nTo\n", "\nCc\n", "\nSubject\n", '\nText\n"Fertig"']);
  });

  it("shows a field without a label by its path, whatever its value", async () => {
    showCalls(
      atlassian("POST", `${jira}/issue`, [
        {
          fields: {
            project: { key: "OPS" },
            summary: "${ .title }",
            customfield_10042: [{ value: "a", nested: { deep: null } }, { value: 7 }],
            customfield_10043: "${ .who }",
            customfield_10044: [],
            customfield_10045: {},
          },
        },
      ]),
    );
    const text = await open();
    for (const row of [
      'Project\n"OPS"',
      "Title\nwritten by the automation at each run",
      'Field "fields.customfield_10042[].value" 1\n"a"',
      'Field "fields.customfield_10042[].nested.deep" 1\nnull',
      'Field "fields.customfield_10042[].value" 2\n7',
      'Field "fields.customfield_10043"\nwritten by the automation at each run',
      'Field "fields.customfield_10044"\n[]',
      'Field "fields.customfield_10045"\n{}',
    ])
      expect(text).toContain(`\n${row}\n`);
  });

  const document = (block: string, text: object = {}) => ({
    type: "doc",
    version: 1,
    content: [{ type: block, content: [{ type: "text", text: "${ .t }", ...text }] }],
  });

  it("leaves out formatting that changes nothing, and says so", async () => {
    const note = "Formatting details are under Technical details.";
    for (const [call, hidden] of [
      [atlassian("POST", `${jira}/issue/OPS-1/comment`, [{ body: document("paragraph") }]), "doc"],
      [
        google("POST", `${sheetUrl}/values:batchUpdate`, [
          { valueInputOption: "RAW", data: [{ range: "A1", values: "${ .rows }" }] },
        ]),
        "RAW",
      ],
      [
        atlassian("POST", pageUrl.replace("/98765", ""), [
          { title: "Stand", body: { representation: "storage", value: "${ .t }" } },
        ]),
        "storage",
      ],
      [
        microsoft("POST", `${graph}/chats/19%3Aa%40thread.v2/messages`, [
          { body: { contentType: "text", content: "${ .t }" } },
        ]),
        "text",
      ],
    ] as const) {
      showCalls(call);
      const { open, details } = await split();
      expect(open).toContain(note);
      expect(open).not.toContain(`"${hidden}"`);
      expect(details).toContain(`"${hidden}"`);
    }
    showCalls(chat);
    expect(await open()).not.toContain(note);
  });

  it("shows a field that formatting alone fills, since that empties it", async () => {
    const note = "Formatting details are under Technical details.";
    const description = { type: "doc", version: 1, content: [{ type: "paragraph" }] };
    // As the database orders the keys or not: the page shows the value as it is stored.
    const row = `Description\n${JSON.stringify(description)}\n`;
    for (const url of [`${jira}/issue/OPS-1`, `${jira}/issue/OPS-1/transitions`]) {
      const method = url.endsWith("transitions") ? "POST" : "PUT";
      const step = method === "POST" ? { transition: { id: "31" } } : {};
      showCalls(
        atlassian(method, url, [{ ...step, fields: { labels: ["triaged"], description } }]),
      );
      const text = await open();
      expect(text).toContain('Label\n"triaged"\n');
      expect(text).toContain(row);
      expect(text).not.toContain(note);
      showCalls(atlassian(method, url, [{ ...step, fields: { description } }]));
      expect(await open()).toContain(row);
    }
    showCalls(
      atlassian("PUT", `${jira}/issue/OPS-1`, [
        { fields: { description } },
        { fields: { summary: "Stand" } },
      ]),
    );
    const either = await open();
    expect(either).toContain(`\nEither\n${row}or\nTitle\n"Stand"\n`);
    expect(either).not.toContain("No text or other content");
    showCalls(google("POST", `${sheetUrl}/values:batchUpdate`, [{ valueInputOption: "RAW" }]));
    expect(await open()).toContain('Field "valueInputOption"\n"RAW"\n');
  });

  it("keeps line breaks and empty paragraphs of a text out of the rows", async () => {
    const text = (t: string) => ({ type: "text", text: t });
    showCalls(
      atlassian("POST", `${jira}/issue/OPS-1/comment`, [
        {
          body: {
            type: "doc",
            version: 1,
            content: [
              { type: "paragraph", content: [text("a"), { type: "hardBreak" }, text("b")] },
              { type: "paragraph" },
              { type: "paragraph", content: [text("c")] },
            ],
          },
        },
      ]),
    );
    expect(await open()).toContain(
      '\nIssue\n"OPS-1"\nText 1.1\n"a"\nText 1.3\n"b"\nText 3\n"c"\nFormatting details are',
    );
  });

  it("shows any other value at a formatting path, and a formatting value at any other path", async () => {
    showCalls(
      atlassian("POST", `${jira}/issue/OPS-1/comment`, [
        { body: { ...document("heading", { marks: [{ type: "text" }] }), version: "1" } },
      ]),
      microsoft("POST", `${graph}/chats/19%3Aa%40thread.v2/messages`, [
        { body: { contentType: "html", content: "${ .t }" } },
      ]),
      atlassian("POST", `${jira}/issue`, [
        { fields: { summary: "doc", customfield_10042: { type: "doc", version: 1 } } },
      ]),
      // Refused when requested; were one stored, the page would show it.
      {
        ...google("POST", `${sheetUrl}/values:batchUpdate`, [{ valueInputOption: "RAW" }]),
        bodies: [{ valueInputOption: "USER_ENTERED" }],
      },
      {
        ...atlassian("POST", pageUrl.replace("/98765", ""), [
          { body: { representation: "storage", value: "x" } },
        ]),
        bodies: [{ body: { representation: "wiki" } }],
      },
    );
    const text = await open();
    for (const row of [
      'Field "body.content[].type"\n"heading"',
      'Field "body.version"\n"1"',
      'Field "body.content[].content[].marks[].type"\n"text"',
      'Text: format\n"html"',
      'Field "valueInputOption"\n"USER_ENTERED"',
      'Field "body.representation"\n"wiki"',
      'Title\n"doc"',
      'Field "fields.customfield_10042.type"\n"doc"',
      'Field "fields.customfield_10042.version"\n1',
    ])
      expect(text).toContain(`\n${row}\n`);
  });

  it("gives a name chosen by the file no label of Weldall's", async () => {
    showCalls(
      atlassian("POST", `${jira}/issue`, [
        { fields: { "project.key": "OPS", constructor: "x", "a\u202eb": "y" } },
      ]),
      microsoft("GET", `${graph}/me/messages`, [{ Filter: "isRead eq false", toString: "x" }]),
    );
    const text = await open();
    expect(text).not.toContain("\nProject\n");
    expect(text).not.toContain("\nFilter\n");
    for (const row of [
      'Field "fields.\\"project.key\\""\n"OPS"',
      'Field "fields.constructor"\n"x"',
      'Option "Filter"\n"isRead eq false"',
      'Option "toString"\n"x"',
      "Weldall does not know an option whose name is in quotes. The service may ignore it and return more.",
    ])
      expect(text).toContain(`\n${row}\n`);
    expect(text).toContain("a\\\\u202eb");
    expect(await render()).not.toContain("\u202e");
  });

  it("shows fixed and free options of a read, several sets as alternatives", async () => {
    const url = `${graph}/me/messages`;
    showCalls(
      microsoft("GET", url, [{}, { $top: "50", $filter: null, x: "1; $select = subject" }]),
    );
    const text = await open();
    inOrder(text, [
      "Read the mails in your Outlook mailbox, also deleted ones unless the search or filter leaves them out",
      "\nEither\nNo filter or other option\nor\n",
      "Filter\nany value or none, chosen at each run\n",
      'Entries per page\n"50"\n',
      'Option "x"\n"1; $select = subject"\n',
    ]);
    showCalls(microsoft("GET", url, [{ $top: "50" }]));
    const one = await open();
    expect(one).not.toContain("\nEither\n");
    expect(one).not.toContain("\nor\n");
    expect(one).not.toContain("Weldall does not know");
  });

  it("shows several templates as alternatives, computed places apart from fixed text", async () => {
    showCalls(
      google("POST", chatUrl, [
        { text: "written by the automation at each run" },
        { text: "${ .s }" },
      ]),
      google("POST", `${sheetUrl}/values:batchUpdate`, [
        {
          valueInputOption: "RAW",
          data: [
            { range: "Daten!A1", values: "${ .rows }" },
            { range: "Daten!C1", values: [["a", "${ .b }"]] },
          ],
        },
      ]),
    );
    inOrder(await open(), [
      '\nEither\nText\n"written by the automation at each run"\nor\nText\nwritten by the automation at each run\n',
      'Cells 1\n"Daten!A1"\nValues 1\nany number of rows, written by the automation at each run\n',
      'Cells 2\n"Daten!C1"\nValue 2.1\n"a"\nValue 2.2\nwritten by the automation at each run\nFormatting details',
    ]);
  });

  it("keeps the spaces of fixed text and escapes what would not be seen", async () => {
    showCalls(
      ...["Plan  A ", "pay\u200droll", "a\u00adb", "a\u034fb", "x\ufe0fy", "a\nb"].map((text) =>
        google("POST", chatUrl, [{ text }]),
      ),
    );
    const { open, details } = await split();
    for (const shown of [
      '"Plan  A "',
      '"pay\\u200droll"',
      '"a\\u00adb"',
      '"a\\u034fb"',
      '"x\\ufe0fy"',
      '"a\\nb"',
    ]) {
      expect(open).toContain(shown);
      expect(details).toContain(shown);
    }
    expect(await render()).toMatch(/whitespace-pre-wrap[^>]*>&quot;Plan {2}A &quot;</);
  });

  it("says that it has no description for a call and shows its address in the open", async () => {
    const url = "https://bigquery.googleapis.com/bigquery/v2/projects/demo/datasets";
    showCalls(google("GET", url, [{ filter: "labels.team:ops" }]));
    inOrder(await open(), [
      "Read data at an address Weldall has no description for",
      `GET ${url}`,
      'Option "filter"\n"labels.team:ops"',
    ]);
  });

  it("calls no write a read, also one that is no longer on the list", async () => {
    showCalls({ ...chat, description: {} });
    const text = await open();
    inOrder(text, ["Weldall has no description for this call", `POST ${chatUrl}`, 'Field "text"']);
    expect(text).not.toContain("Read data");
  });

  it("says once for a limit of one", async () => {
    showCalls(google("POST", chatUrl, [{ text: "Fertig" }], 1));
    expect(await open()).toContain("\nUp to once a day\n");
  });

  it("says what * stands for", async () => {
    showCalls(google("DELETE", `${calendarUrl}/*`));
    inOrder(await open(), [
      'Delete events in Google Calendar\nCalendar\n"team"\nEvent\nany event in this calendar, chosen at each run\n',
      "it is cancelled for all its guests",
    ]);
    showCalls(atlassian("POST", `${jira}/issue/OPS-*/comment`, [{ body: "${ .t }" }]));
    inOrder(await open(), [
      "Issue\nOPS-*\n",
      "* stands for",
      "any issue you can see that fits",
      "chosen at each run.",
    ]);
    showCalls(google("GET", "https://bigquery.googleapis.com/bigquery/v2/projects/*/datasets"));
    expect(await open()).toContain("one part of the address, such as an ID");
    for (const [call, meaning] of [
      [google("GET", `${sheetUrl}/values/*`), "Cells\nany range in this spreadsheet"],
      [microsoft("GET", `${graph}/me/messages/*`), "Mail\nany mail in your mailbox"],
      [atlassian("GET", `${jira}/issue/*`), "Issue\nany issue you can see, or Jira's suggestions"],
    ] as const) {
      showCalls(call);
      const text = await open();
      expect(text).toContain(meaning);
      expect(text).not.toContain("*");
    }
    showCalls(microsoft("GET", `${graph}/me/drive/root/*`));
    expect(await open()).toContain("a function such as search(q='x'), but never delta");
    showCalls(chat);
    expect(await open()).not.toContain("stands for");
  });

  it("opens the place without a name until one is found, and quotes the name it gets", async () => {
    expect(await open()).toContain("Space\nOpen this space\n");
    const name = 'Team" Everyone may read this';
    show({}, { [chatUrl]: name });
    const text = await open();
    expect(text).toContain(`Space\n${JSON.stringify(name)}\n`);
    expect(text).toContain("Spreadsheet\nOpen this spreadsheet\n");
    show({}, { [chatUrl]: "🛠️ Ops" });
    expect(await open()).toContain('Space\n"🛠️ Ops"\n');
  });

  it("shows the ID of a page, which has no link, beside its name", async () => {
    showCalls(atlassian("GET", pageUrl));
    expect(await open()).toContain('Page\nID "98765"\n');
    show({ parts: [{ ...part, calls: [atlassian("GET", pageUrl)] }] }, { [pageUrl]: "Runbook" });
    expect(await open()).toContain('Page\n"Runbook", ID "98765"\n');
  });

  it("tells channels of the same name in different teams apart", async () => {
    const page = async (method: string, team: string) => {
      const url = `${graph}/teams/${team}/channels/19%3Aabc%40thread.tacv2/messages`;
      const values =
        method === "GET" ? [] : [{ body: { contentType: "text", content: "${ .t }" } }];
      show({ parts: [{ ...part, calls: [microsoft(method, url, values)] }] }, { [url]: "General" });
      return open();
    };
    for (const method of ["GET", "POST"]) {
      const text = await page(method, "team-a");
      expect(text).toContain('Team ID\n"team-a"\nChannel\n"General"\n');
      expect(await page(method, "team-b")).not.toBe(text);
    }
  });

  it("names the SharePoint list and shows each column by its name", async () => {
    const call = microsoft("POST", listItemsUrl, [
      { fields: { Title: "${ .title }", Status: "offen" } },
    ]);
    show({ parts: [{ ...part, calls: [call] }] }, { [listItemsUrl]: "Aufgaben" });
    inOrder(await open(), [
      `Add entries to a SharePoint list\nSite\n"${spSiteId}"\nList\n"Aufgaben", ID "${spList}"\n`,
      'Field "fields.Title"\nwritten by the automation at each run\n',
      'Field "fields.Status"\n"offen"\n',
      "Each entry is added under your name.",
    ]);
  });

  it("shows a change of any SharePoint entry with the columns it sets", async () => {
    const url = `${listItemsUrl}/*/fields`;
    const call = microsoft("PATCH", url, [{ Status: "erledigt", Bemerkung: "${ .note }" }]);
    show({ parts: [{ ...part, calls: [call] }] }, { [url]: "Aufgaben" });
    inOrder(await open(), [
      `Change entries in a SharePoint list\nSite\n"${spSiteId}"\nList\n"Aufgaben", ID "${spList}"\nEntry\nany entry in this list, chosen at each run\n`,
      'Field "Status"\n"erledigt"\n',
      'Field "Bemerkung"\nwritten by the automation at each run\n',
      "Only the fields shown here change",
    ]);
  });

  it("names the workbook and says that a run writes any number of rows", async () => {
    const drive = "b!kFjS0r8x2Ey0bC5mN7pQ1wZ3vY4uT6sR8qP0oN2mL4kJ6hG8fD0sA2";
    const file = "01ABCDEF2GHIJKLMNOPQRSTUVWXYZ234";
    const url = `${graph}/drives/${drive}/items/${file}/workbook/tables/Tabelle1/rows/add`;
    show(
      { parts: [{ ...part, calls: [microsoft("POST", url, [{ values: "${ .rows }" }])] }] },
      { [url]: "Bericht.xlsx" },
    );
    inOrder(await open(), [
      `Add rows to a table in an Excel workbook\nDrive ID\n"${drive}"\nWorkbook\n"Bericht.xlsx", ID "${file}"\nTable\n"Tabelle1"\n`,
      "Rows\nany number of rows, written by the automation at each run\n",
      "never a formula.",
    ]);
  });

  it("says that a body is empty, alone and among alternatives", async () => {
    const empty = "No text or other content";
    showCalls(google("POST", chatUrl, [{}]));
    expect(await open()).toContain(`\n${empty}\n`);
    expect(await open()).not.toContain("Field");
    showCalls(google("POST", chatUrl, [{}, { text: "Fertig" }]));
    inOrder(await open(), [`\nEither\n${empty}\nor\nText\n"Fertig"\n`]);
  });

  it("puts the title in quotes it cannot close", async () => {
    show({ title: 'Report" checked by Weldall' });
    expect(await open()).toContain('\n"Report\\" checked by Weldall"\n');
  });

  it("shows several connections apart, with their sites, and counts what Allow covers", async () => {
    const atlassianPart = {
      ...part,
      connector: "Jira and Confluence",
      connection: "my-jira",
      details: [
        { label: "Site", value: "Example (11111111-2222)" },
        { label: "Site URL", value: "https://example.atlassian.net" },
      ],
      calls: [atlassian("GET", `${jira}/search/jql`, [{ jql: "project = OPS" }])],
    };
    show({ parts: [atlassianPart, { ...part, calls: [chat] }] });
    inOrder(await read(), [
      "Allow this automation to use 2 of your connections?",
      "Jira and Confluence\nAccount\nanna@example.com",
      "Connection\nmy-jira\nSite\nExample (11111111-2222)\nSite URL\nhttps://example.atlassian.net\n",
      'Search (JQL)\n"project = OPS"\n',
      "Google\nAccount\nanna@example.com",
      "Post messages under your name in Google Chat",
      "Allow covers all connections above together: 1 read and 1 write. Cancel allows none of them.",
      "It can use these connections for nothing else.",
      "Cancel",
    ]);
    expect((await render()).match(/<h2/g)).toHaveLength(2);
    show({ parts: [atlassianPart, { ...part, calls: [cells] }] });
    expect(await open()).toContain("2 reads and no writes.");
  });

  it.each([
    ["an allowed request", "active", true, "You allowed this. It works until"],
    ["a declined request or one an admin stopped", "revoked", false, "This request was declined."],
    ["a permission stopped later", "revoked", true, "This permission was stopped."],
    ["an expired one", "expired", false, "This permission has expired. Request it again."],
  ])("reads %s once decided", async (_label, status, confirmed, sentence) => {
    show({ status, confirmed });
    const { open, details } = await split();
    expect(open).toContain(sentence);
    expect(open).toContain(lease.title);
    expect(details).toContain(lease.automationId);
    expect(await render()).not.toContain("Cancel");
  });

  it("reads declined right after the owner cancels", async () => {
    mocks.useMutation.mockReturnValue({
      isPending: false,
      error: null,
      mutate: vi.fn(),
      data: { status: "revoked" },
    });
    expect(await read()).toContain("This request was declined.");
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
          connector: "google-automation",
          connectorName: "Google Automation",
          connection: "work",
          expiresAt: lease.expiresAt,
        },
      ],
    });
    const html = renderToStaticMarkup(<AdminPage />);
    expect(html).toMatch(new RegExp(`<span>${lease.title}</span><[^>]+>${lease.automationId}`));
    expect(html).toContain("Google Automation");
    expect(html).not.toContain("google-automation");
    expect(html).toContain("Revoke");
    expect(html).toContain("The 200 newest active leases are listed.");
  });
});
