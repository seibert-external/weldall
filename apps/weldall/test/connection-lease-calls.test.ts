import { describe, expect, it } from "vitest";
import { ConnectorError } from "../src/server/connectors/errors";
import { microsoftProvider } from "../src/server/connectors/providers/microsoft";

const graph = "https://graph.microsoft.com/v1.0";
const sendMail = `${graph}/me/sendMail`;
const { prepareCall } = microsoftProvider.leases!;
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
const mailTemplate = (message: object) => ({ message, saveToSentItems: true });
const to = (address: string) => [{ emailAddress: { address, name: "Finance" } }];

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
