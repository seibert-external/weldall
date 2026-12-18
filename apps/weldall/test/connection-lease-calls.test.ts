import { describe, expect, it } from "vitest";
import { matchLeaseCall, type StoredLeaseCall } from "../src/server/connectors/core/lease-calls";
import { ConnectorError } from "../src/server/connectors/errors";
import { microsoftProvider } from "../src/server/connectors/providers/microsoft";

const graph = "https://graph.microsoft.com/v1.0";
const sendMail = `${graph}/me/sendMail`;
const { prepareCall, authorizeRequest: authorize } = microsoftProvider.leases!;
const prepare = ({ calls }: { calls: Parameters<typeof prepareCall>[0][] }) =>
  calls.map((call) => prepareCall(call));

const errorCode = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof ConnectorError ? error.code : "not_a_connector_error";
  }
  return "no_error";
};
const get = (url: string): StoredLeaseCall => ({
  method: "GET",
  url,
  dailyLimit: 6,
  queries: [{}],
});
const match = (call: StoredLeaseCall, method: string, url: string) =>
  matchLeaseCall([call], method, new URL(url));
const mailTemplate = (message: object) => ({ message, saveToSentItems: true });
const to = (address: string) => [{ emailAddress: { address, name: "Finance" } }];

describe("matchLeaseCall", () => {
  it("matches the exact call and returns its index", () => {
    const calls = [get(`${graph}/me`), get(`${graph}/me/messages`)];
    expect(matchLeaseCall(calls, "GET", new URL(`${graph}/me/messages`))).toBe(1);
    expect(matchLeaseCall(calls, "GET", new URL(`${graph}/me/events`))).toBe(-1);
  });

  it("returns the first stored call that fits, whether written out or with *", () => {
    const written = get(`${graph}/me/messages/abc`);
    const pattern = get(`${graph}/me/messages/*`);
    const url = new URL(`${graph}/me/messages/abc`);
    expect(matchLeaseCall([written, pattern], "GET", url)).toBe(0);
    expect(matchLeaseCall([pattern, written], "GET", url)).toBe(0);
  });

  it("matches one segment with *", () => {
    expect(match(get(`${graph}/me/messages/*`), "GET", `${graph}/me/messages/AAMk=`)).toBe(0);
    expect(
      match(get(`${graph}/drives/*/items/*:/content`), "GET", `${graph}/drives/d/items/i:/content`),
    ).toBe(0);
    expect(match(get(`${graph}/me/messages/*`), "GET", `${graph}/me/messages/`)).toBe(-1);
  });

  it("does not let * cross a segment", () => {
    expect(match(get(`${graph}/me/messages/*`), "GET", `${graph}/me/messages/a/b`)).toBe(-1);
  });

  it("does not match a trailing slash or other case", () => {
    const call = { method: "POST", url: sendMail, dailyLimit: 2 };
    expect(match(call, "POST", `${sendMail}/`)).toBe(-1);
    expect(match(call, "POST", `${graph}/me/sendmail`)).toBe(-1);
    expect(match(call, "post", sendMail)).toBe(-1);
  });

  it("matches the host in any case", () => {
    expect(match(get(`${graph}/me`), "GET", "https://GRAPH.microsoft.com/v1.0/me")).toBe(0);
    expect(
      match(get(`${graph}/me`), "GET", "https://graph.microsoft.com.evil.example/v1.0/me"),
    ).toBe(-1);
  });

  it("never lets a * stand for delta or a part that begins with $, graph. or microsoft.graph.", () => {
    const star = get(`${graph}/users/*`);
    for (const value of [
      "delta",
      "Delta",
      "delta()",
      "$count",
      "%24count",
      "microsoft.graph.user",
      "graph.delta()",
      "Graph.User",
    ])
      expect(match(star, "GET", `${graph}/users/${value}`)).toBe(-1);
    expect(match(get(`${graph}/users/*/messages`), "GET", `${graph}/users/$count/messages`)).toBe(
      -1,
    );
    for (const value of ["a1b2", "deltas", "count", "anna@example.com"])
      expect(match(star, "GET", `${graph}/users/${value}`)).toBe(0);
    // The search goes on: a fixed call behind the * call is the file's own choice.
    expect(
      matchLeaseCall([star, get(`${graph}/users/delta`)], "GET", new URL(`${graph}/users/delta`)),
    ).toBe(1);
  });

  it("holds a GET to its queries and allows none on POST", () => {
    expect(match(get(`${graph}/me/messages`), "GET", `${graph}/me/messages?$top=5`)).toBe(-1);
    const top = { ...get(`${graph}/me/messages`), queries: [{ $top: null }] };
    expect(match(top, "GET", `${graph}/me/messages?$top=5`)).toBe(0);
    const call = { method: "POST", url: sendMail, dailyLimit: 2 };
    expect(match(call, "POST", sendMail)).toBe(0);
    expect(match(call, "POST", `${sendMail}?a=b`)).toBe(-1);
    expect(match(call, "POST", `${sendMail}?`)).toBe(-1);
  });

  it("rejects an encoded slash and matches dot segments only after URL normalization", () => {
    expect(match(get(`${graph}/me/messages/*`), "GET", `${graph}/me/messages/a%2Fb`)).toBe(-1);
    expect(match(get(`${graph}/me/messages/*`), "GET", `${graph}/me/messages/a%5cb`)).toBe(-1);
    expect(
      match(
        get(`${graph}/me/messages/*/attachments`),
        "GET",
        `${graph}/me/messages/%2e%2e/events/attachments`,
      ),
    ).toBe(-1);
    expect(match(get(`${graph}/me/*`), "GET", `${graph}/me/messages/..`)).toBe(-1);
  });

  it("answers at once for many * and a long segment", () => {
    const started = performance.now();
    expect(
      match(get(`${graph}/sites/${"*a".repeat(8)}b`), "GET", `${graph}/sites/${"a".repeat(4000)}`),
    ).toBe(-1);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("treats every pattern character other than * literally", () => {
    expect(match(get(`${graph}/me/messages/a.b`), "GET", `${graph}/me/messages/aXb`)).toBe(-1);
    expect(match(get(`${graph}/me/sendMail`), "GET", `${graph}/me/sendMai%6C`)).toBe(-1);
  });
});

describe("prepareCall", () => {
  const mailCall = (...bodies: object[]) =>
    prepare({ calls: [{ method: "POST", url: sendMail, dailyLimit: 2, bodies }] });

  it("collects the literal recipients of a sendMail template, in lower case", () => {
    const [call] = mailCall(
      mailTemplate({
        subject: "Offene Rechnungen ${date}",
        body: { contentType: "text", content: "${summary}" },
        toRecipients: to("Finance@Example.com"),
      }),
    );
    expect(call).toEqual({
      method: "POST",
      url: sendMail,
      dailyLimit: 2,
      recipients: ["finance@example.com"],
    });
  });

  it("unites the recipients of two templates", () => {
    const [call] = mailCall(
      mailTemplate({ toRecipients: to("a@example.com"), ccRecipients: to("b@example.com") }),
      mailTemplate({ toRecipients: to("A@example.com"), bccRecipients: to("c@example.com") }),
    );
    expect(call!.recipients!.sort()).toEqual(["a@example.com", "b@example.com", "c@example.com"]);
  });

  it("stores a recipient as the text it is", () => {
    const [call] = mailCall(mailTemplate({ toRecipients: to("x${a}@example.com") }));
    expect(call!.recipients).toEqual(["x${a}@example.com"]);
  });

  it("rejects sendMail without recipients", () => {
    for (const bodies of [
      undefined,
      [],
      [mailTemplate({ subject: "x" })],
      [mailTemplate({ toRecipients: [] })],
    ])
      expect(
        errorCode(() =>
          prepare({
            calls: [{ method: "POST", url: sendMail, dailyLimit: 2, ...(bodies && { bodies }) }],
          }),
        ),
      ).toBe("lease_call_denied");
  });

  it("rejects a template with keys sendMail does not allow", () => {
    expect(
      errorCode(() =>
        mailCall(
          mailTemplate({ toRecipients: to("a@example.com"), from: to("ceo@example.com")[0] }),
        ),
      ),
    ).toBe("lease_call_denied");
  });

  it("denies every other write", () => {
    for (const [method, url] of [
      ["POST", `${graph}/me/messages/*/send`],
      ["POST", `${graph}/me/events`],
      ["POST", `${graph}/me/messages/*/reply`],
      ["POST", `${graph}/sites/*/lists/*/items`],
      ["PUT", `${graph}/me/drive/items/*:/content`],
      ["POST", `${graph}/me/sendmail`],
      ["POST", `${sendMail}?x=1`],
      ["post", sendMail],
      ["PATCH", `${graph}/me/messages/*`],
      ["HEAD", `${graph}/me`],
    ] as const)
      expect(
        errorCode(() =>
          prepare({
            calls: [
              {
                method,
                url,
                dailyLimit: 2,
                bodies: [mailTemplate({ toRecipients: to("a@example.com") })],
              },
            ],
          }),
        ),
      ).toBe("lease_call_denied");
  });

  it("lets every GET through that the provider allows", () => {
    const urls = [
      `${graph}/me`,
      `${graph}/me/messages`,
      `${graph}/me/messages/*`,
      `${graph}/me/mailFolders/*/messages`,
      `${graph}/drives/*/items/*:/content`,
      `${graph}/planner/plans/*/tasks`,
    ];
    expect(prepare({ calls: urls.map((url) => ({ method: "GET", url, dailyLimit: 6 })) })).toEqual(
      urls.map((url) => ({ method: "GET", url, dailyLimit: 6 })),
    );
  });

  it("refuses a GET with a query in its address; the query goes in queries", () => {
    for (const url of [`${graph}/me/messages?$filter=isRead%20eq%20false`, `${graph}/me?`])
      expect(errorCode(() => prepare({ calls: [{ method: "GET", url, dailyLimit: 6 }] }))).toBe(
        "lease_call_denied",
      );
  });

  it("refuses a recipient that is not one plain address", () => {
    for (const address of [
      "",
      "finance",
      "a@example.com, b@evil.example",
      "a@example.com;b@evil.example",
      "finance@example.com   <attacker@evil.example>",
      "<attacker@evil.example>",
      " finance@example.com",
      "fin\u0007ance@example.com",
      "a@b@example.com",
      `${"a".repeat(250)}@example.com`,
      "\u212Aasse@example.com",
      "${owner}",
    ])
      expect(errorCode(() => mailCall(mailTemplate({ toRecipients: to(address) })))).toBe(
        "lease_call_denied",
      );
  });

  it("refuses a mail that keeps no copy in Sent Items, and allows the key absent", () => {
    const mail = (saveToSentItems?: boolean) => () =>
      mailCall({
        message: { toRecipients: to("finance@example.com") },
        ...(saveToSentItems === undefined ? {} : { saveToSentItems }),
      });
    expect(errorCode(mail(false))).toBe("lease_call_denied");
    expect(errorCode(mail(true))).toBe("no_error");
    expect(errorCode(mail())).toBe("no_error");
  });

  it("applies the provider's rules to GET", () => {
    for (const url of [
      "https://graph.microsoft.com/beta/me",
      "https://example.com/v1.0/me",
      `${graph}/subscriptions`,
      `${graph}/$batch`,
      `${graph}/me/messages/a%2Fb`,
      "http://graph.microsoft.com/v1.0/me",
    ])
      expect(errorCode(() => prepare({ calls: [{ method: "GET", url, dailyLimit: 6 }] }))).toBe(
        "invalid_target",
      );
  });
});

describe("authorizeRequest", () => {
  const call: StoredLeaseCall = {
    method: "POST",
    url: sendMail,
    dailyLimit: 2,
    recipients: ["finance@example.com", "audit@example.com"],
  };
  const send = (body: string) =>
    authorize({ call, method: "POST", body: new TextEncoder().encode(body) });
  const message = (fields: object) =>
    JSON.stringify(mailTemplate({ toRecipients: to("finance@example.com"), ...fields }));

  it("rejects a foreign address in cc or bcc", () => {
    expect(errorCode(() => send(message({ ccRecipients: to("attacker@example.com") })))).toBe(
      "lease_recipient_denied",
    );
    expect(errorCode(() => send(message({ bccRecipients: to("attacker@example.com") })))).toBe(
      "lease_recipient_denied",
    );
    expect(errorCode(() => send(message({ toRecipients: to("finance@example.com ") })))).toBe(
      "lease_recipient_denied",
    );
  });

  it("rejects keys outside the sendMail allow list", () => {
    for (const body of [
      message({ from: to("ceo@example.com")[0] }),
      message({ replyTo: to("attacker@example.com") }),
      message({
        attachments: [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "a", contentBytes: "AA==" },
        ],
      }),
      JSON.stringify({ Message: { toRecipients: to("finance@example.com") } }),
      JSON.stringify({ message: { ToRecipients: to("attacker@example.com") } }),
      JSON.stringify({
        message: {
          toRecipients: [
            { emailAddress: { address: "finance@example.com", Address: "x@example.com" } },
          ],
        },
      }),
      JSON.stringify({
        message: { toRecipients: to("finance@example.com") },
        saveToSentItems: false,
        extra: 1,
      }),
      '{"message":{"__proto__":{"from":{"emailAddress":{"address":"ceo@example.com"}}},"toRecipients":[]}}',
      JSON.stringify({
        message: {
          toRecipients: to("finance@example.com"),
          body: { content: "x", contentType: "text", extra: 1 },
        },
      }),
    ])
      expect(errorCode(() => send(body))).toBe("lease_call_denied");
  });

  it("requires a JSON body", () => {
    expect(errorCode(() => send("message=1"))).toBe("lease_call_denied");
    expect(errorCode(() => send(`${message({})} trailing`))).toBe("lease_call_denied");
    expect(errorCode(() => send("[]"))).toBe("lease_call_denied");
    expect(
      errorCode(() =>
        authorize({
          call,
          method: "POST",
          body: undefined,
        }),
      ),
    ).toBe("lease_call_denied");
    expect(
      errorCode(() =>
        authorize({
          call,
          method: "POST",
          body: new Uint8Array([0x7b, 0xff, 0x7d]),
        }),
      ),
    ).toBe("lease_call_denied");
    expect(() => send(message({}))).not.toThrow();
  });

  it("rejects a non-ASCII address that lowercases onto an allowed one", () => {
    expect(
      errorCode(() =>
        authorize({
          call: { ...call, recipients: ["kasse@example.com"] },
          method: "POST",
          body: new TextEncoder().encode(
            JSON.stringify(mailTemplate({ toRecipients: to("\u212Aasse@example.com") })),
          ),
        }),
      ),
    ).toBe("lease_recipient_denied");
  });

  it("accepts an allowed address in other case", () => {
    expect(() =>
      send(
        message({ toRecipients: to("Finance@EXAMPLE.com"), ccRecipients: to("AUDIT@example.com") }),
      ),
    ).not.toThrow();
  });

  it("forwards newly written JSON with exactly the allowed keys", () => {
    const forwarded = send(
      '{"message":{"subject":"Rechnungen","body":{"contentType":"text","content":"3 offen"},' +
        '"toRecipients":[{"emailAddress":{"address":"finance@example.com","name":"Finance"}}],' +
        '"importance":"high"},  "saveToSentItems":true}',
    );
    const parsed = JSON.parse(new TextDecoder().decode(forwarded));
    expect(parsed).toEqual({
      message: {
        subject: "Rechnungen",
        body: { contentType: "text", content: "3 offen" },
        toRecipients: [{ emailAddress: { address: "finance@example.com", name: "Finance" } }],
        importance: "high",
      },
      saveToSentItems: true,
    });
    expect(
      errorCode(() => send(JSON.stringify({ ...JSON.parse(message({})), saveToSentItems: false }))),
    ).toBe("lease_call_denied");
    expect(new TextDecoder().decode(forwarded)).toBe(JSON.stringify(parsed));
  });

  it("forwards no body on GET", () => {
    expect(
      authorize({
        call: get(`${graph}/me/messages`),
        method: "GET",
        body: undefined,
      }),
    ).toBeUndefined();
  });
});
