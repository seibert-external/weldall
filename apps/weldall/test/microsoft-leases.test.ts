import { describe, expect, it } from "vitest";
import type { StoredLeaseCall } from "../src/server/connectors/core/lease-calls";
import { ConnectorError } from "../src/server/connectors/errors";
import { microsoftProvider } from "../src/server/connectors/providers/microsoft";

const rules = () => microsoftProvider.leases!;
const graph = "https://graph.microsoft.com/v1.0";
const sendMail = `${graph}/me/sendMail`;
const events = `${graph}/me/events`;

const prepare = (method: string, url: string, bodies?: unknown[]) =>
  rules().prepareCall({ method, url, dailyLimit: 10, ...(bodies ? { bodies } : {}) });
const send = (call: StoredLeaseCall, body: unknown) =>
  rules().authorizeRequest({
    call,
    method: call.method,
    body: body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body)),
    upstreamUrl: new URL(call.url),
  });
const forwarded = (body: Uint8Array | undefined) =>
  body && JSON.parse(new TextDecoder().decode(body));
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (!(error instanceof ConnectorError)) throw error;
    return `${error.code} ${error.status}: ${error.message}`;
  }
  return "no error";
};
const misfit = "lease_call_denied 403: The body does not fit the confirmed template.";
const stale = "lease_call_denied 403: The confirmed template no longer fits the list.";
const notListed = "lease_call_denied 403: the call is not on the list of writes.";
const computed = (path: string) =>
  `lease_call_denied 403: ${path} must be fixed in the file, not a placeholder.`;
const recipientRule = (key: string) =>
  `lease_call_denied 403: each ${key}[] is an emailAddress with one plain ASCII address and nothing else.`;
const guestRule =
  "lease_call_denied 403: each attendees[] is an emailAddress with one plain ASCII address and at most type, required or optional.";

const to = (...addresses: string[]) => addresses.map((address) => ({ emailAddress: { address } }));
const mail = {
  message: {
    subject: "${ .subject }",
    body: { contentType: "Text", content: "${ .text }" },
    toRecipients: to("finance@example.com"),
  },
  saveToSentItems: true,
};
const filled = {
  ...mail,
  message: {
    ...mail.message,
    subject: "3 offene Rechnungen",
    body: { contentType: "Text", content: "R-1\nR-2\nR-3" },
  },
};
const withMessage = (message: object, base: { message: object } = mail) => ({
  ...base,
  message: { ...base.message, ...message },
});
const event = {
  subject: "${ .title }",
  start: { dateTime: "${ .start }", timeZone: "Europe/Berlin" },
  end: { dateTime: "${ .end }", timeZone: "Europe/Berlin" },
  location: { displayName: "${ .place }" },
  attendees: [{ emailAddress: { address: "team@example.com" }, type: "required" }],
};
const planned = {
  ...event,
  subject: "Review",
  start: { dateTime: "2026-12-18T10:00:00", timeZone: "Europe/Berlin" },
  end: { dateTime: "2026-12-18T11:00:00", timeZone: "Europe/Berlin" },
  location: { displayName: "Raum Elbe" },
};

describe("Microsoft 365 lease list", () => {
  it("passes a plain mail and a plain event when requested and in the run", () => {
    expect(forwarded(send(prepare("POST", sendMail, [mail]), filled))).toEqual(filled);
    expect(forwarded(send(prepare("POST", events, [event]), planned))).toEqual(planned);
  });

  it("describes each write with its sentence and what * stands for in a read", () => {
    const described = (method: string, url: string, bodies?: unknown[]) =>
      rules().describeCall(prepare(method, url, bodies));
    const behind =
      "An address can stand for a group or a room; this page cannot show who is behind it.";
    expect(described("POST", sendMail, [mail]).about).toBe(
      `The mail is sent from you to the recipients below; a copy lies in your sent items. ${behind}`,
    );
    expect(described("POST", events, [event]).about).toBe(
      `The event is created in your calendar; people with access to your calendar may see it. Guests named below are invited by mail at once. ${behind}`,
    );
    // A * in a Graph address can select a function as well as an ID.
    expect(described("GET", `${graph}/me/drive/root/*`)).toEqual({
      any: "one part of the address the automation computes: an ID, or a function such as search(q='x'), but never delta, a part that begins with $ or delta(, or a type cast such as microsoft.graph.user",
    });
  });

  it("lets every GET through, as written, without a query in its address", () => {
    for (const url of [`${graph}/me/messages/*`, `${graph}/drives/*/items/*:/content`])
      expect(prepare("GET", url)).toEqual({ method: "GET", url, dailyLimit: 10 });
    expect(refusal(() => prepare("GET", `${graph}/me/messages?$top=5`))).toBe(
      "lease_call_denied 403: a call names its options as queries, not in the address.",
    );
    const read: StoredLeaseCall = { method: "GET", url: `${graph}/me`, dailyLimit: 1 };
    expect(send(read, undefined)).toBeUndefined();
  });

  it.each([
    ["POST", `${graph}/users/someone@example.com/sendMail`],
    ["POST", `${graph}/sites/*/lists/*/items`],
    ["PUT", sendMail],
    ["POST", `${graph}/me/sendmail`],
    ["DELETE", `${events}/AAMk`],
  ])("refuses %s %s, which is not on the list", (method, url) => {
    expect(refusal(() => prepare(method, url, [mail]))).toBe(notListed);
  });

  describe("mail", () => {
    it("needs a template that names at least one recipient", () => {
      expect(refusal(() => prepare("POST", sendMail))).toBe(
        "lease_call_denied 403: the call needs a body.",
      );
      for (const message of [{ subject: "x" }, { toRecipients: [] }])
        expect(refusal(() => prepare("POST", sendMail, [{ message }]))).toBe(
          "lease_call_denied 403: a mail names at least one recipient.",
        );
      expect(
        refusal(() =>
          prepare("POST", sendMail, [{ message: { bccRecipients: to("a@example.com") } }]),
        ),
      ).toBe("no error");
    });

    it("refuses a computed recipient when the lease is requested", () => {
      expect(
        refusal(() => prepare("POST", sendMail, [withMessage({ toRecipients: "${ .to }" })])),
      ).toBe(computed("message.toRecipients"));
      expect(
        refusal(() =>
          prepare("POST", sendMail, [withMessage({ ccRecipients: to("${ .owner }") })]),
        ),
      ).toBe(computed("message.ccRecipients"));
    });

    it("refuses a recipient that is not one plain ASCII address, or no list", () => {
      for (const address of [
        "a@example.com, b@evil.example",
        "finance@example.com <attacker@evil.example>",
        "finance",
        // The Kelvin sign in place of K.
        "Kasse@example.com",
      ])
        expect(
          refusal(() => prepare("POST", sendMail, [withMessage({ toRecipients: to(address) })])),
        ).toBe(recipientRule("toRecipients"));
      expect(
        refusal(() =>
          prepare("POST", sendMail, [withMessage({ toRecipients: to("a@example.com")[0] })]),
        ),
      ).toBe(recipientRule("toRecipients"));
    });

    it("refuses a display name beside an address", () => {
      // The page shows each recipient as text: a name can read like another address.
      const named = [{ emailAddress: { address: "finance@example.com", name: "ceo@example.com" } }];
      expect(refusal(() => prepare("POST", sendMail, [withMessage({ ccRecipients: named })]))).toBe(
        recipientRule("ccRecipients"),
      );
    });

    it("keeps the copy in Sent Items: saveToSentItems may only be true or left out", () => {
      for (const value of [false, "${ .save }"])
        expect(
          refusal(() => prepare("POST", sendMail, [{ ...mail, saveToSentItems: value }])),
        ).toBe("lease_call_denied 403: saveToSentItems may only be true.");
      const { saveToSentItems: _save, ...unset } = mail;
      expect(prepare("POST", sendMail, [unset]).bodies).toEqual([unset]);
      const call = prepare("POST", sendMail, [mail]);
      expect(refusal(() => send(call, { ...filled, saveToSentItems: false }))).toBe(misfit);
    });

    it("takes only the listed members of a message and of its body", () => {
      const only =
        "lease_call_denied 403: message holds only subject, body, importance, toRecipients, ccRecipients, bccRecipients.";
      for (const key of ["from", "replyTo", "attachments"])
        expect(refusal(() => prepare("POST", sendMail, [withMessage({ [key]: "x" })]))).toBe(only);
      expect(refusal(() => prepare("POST", sendMail, [{ message: [] }]))).toBe(only);
      expect(refusal(() => prepare("POST", sendMail, [{ saveToSentItems: true }]))).toBe(
        "lease_call_denied 403: a mail needs a message.",
      );
    });

    it("holds subject, importance and text to texts, the text with its content type", () => {
      const refused = (message: object) =>
        refusal(() => prepare("POST", sendMail, [withMessage(message)]));
      expect(refused({ subject: false })).toBe("lease_call_denied 403: message.subject is a text.");
      expect(refused({ importance: [] })).toBe(
        "lease_call_denied 403: message.importance is a text.",
      );
      for (const body of [
        {},
        { contentType: "Text" },
        { contentType: "Text", content: { bccRecipients: [] } },
        { contentType: "Text", content: "x", extra: "y" },
      ])
        expect(refused({ body })).toBe(
          "lease_call_denied 403: message.body holds contentType and content, each a text.",
        );
      expect(refused({ subject: "Rechnungen", importance: "high" })).toBe("no error");
    });

    it("refuses a run that fills the subject with something other than a text", () => {
      const call = prepare("POST", sendMail, [mail]);
      for (const subject of [42, false])
        expect(refusal(() => send(call, withMessage({ subject }, filled)))).toBe(
          "lease_call_denied 403: message.subject is a text.",
        );
    });

    it("lets subject, text, content type and importance be computed", () => {
      const open = withMessage({
        body: { contentType: "${ .type }", content: "${ .text }" },
        importance: "${ .importance }",
      });
      const run = withMessage(
        { subject: "x", body: { contentType: "HTML", content: "<b>x</b>" }, importance: "high" },
        open,
      );
      expect(forwarded(send(prepare("POST", sendMail, [open]), run))).toEqual(run);
    });

    it.each([
      ["message.from", { from: to("ceo@example.com")[0] }],
      ["message.replyTo", { replyTo: to("attacker@example.com") }],
      [
        "message.attachments",
        {
          attachments: [
            { "@odata.type": "#microsoft.graph.fileAttachment", name: "a", contentBytes: "AA==" },
          ],
        },
      ],
      ["a recipient not in the template", { ccRecipients: to("attacker@example.com") }],
    ])("refuses a run that adds %s", (_label, change) => {
      const call = prepare("POST", sendMail, [mail]);
      expect(refusal(() => send(call, withMessage(change, filled)))).toBe(misfit);
    });

    it("refuses a run that mixes the recipients of two templates", () => {
      const call = prepare("POST", sendMail, [
        withMessage({ toRecipients: to("a@example.com") }),
        withMessage({ toRecipients: to("b@example.com") }),
      ]);
      const run = (...addresses: string[]) =>
        refusal(() => send(call, withMessage({ toRecipients: to(...addresses) }, filled)));
      expect(run("b@example.com")).toBe("no error");
      expect(run("a@example.com", "b@example.com")).toBe(misfit);
    });

    it("needs a UTF-8 JSON body", () => {
      const call = prepare("POST", sendMail, [mail]);
      expect(refusal(() => send(call, undefined))).toBe(misfit);
      expect(
        refusal(() =>
          rules().authorizeRequest({
            call,
            method: "POST",
            body: new Uint8Array([0x7b, 0xff, 0x7d]),
            upstreamUrl: new URL(sendMail),
          }),
        ),
      ).toBe(misfit);
    });

    it("refuses in the run a stored mail of the old form, with recipients and no templates", () => {
      const old = {
        method: "POST",
        url: sendMail,
        dailyLimit: 2,
        recipients: ["finance@example.com"],
      } as StoredLeaseCall;
      expect(refusal(() => send(old, filled))).toBe(stale);
    });
  });

  describe("event", () => {
    it("allows an event without guests and guests without type or optional", () => {
      const { attendees: _attendees, ...alone } = event;
      for (const template of [
        alone,
        { ...event, attendees: to("team@example.com") },
        { ...event, attendees: [{ ...to("team@example.com")[0], type: "optional" }] },
      ])
        expect(prepare("POST", events, [template]).bodies).toEqual([template]);
    });

    it("takes only the listed keys", () => {
      for (const key of ["isOnlineMeeting", "onlineMeetingProvider", "recurrence"])
        expect(refusal(() => prepare("POST", events, [{ ...event, [key]: true }]))).toBe(
          `lease_call_denied 403: the body does not take ${key}.`,
        );
    });

    it("holds the guests fixed", () => {
      for (const attendees of [
        "${ .guests }",
        [{ emailAddress: { address: "team@example.com" }, type: "${ .type }" }],
      ])
        expect(refusal(() => prepare("POST", events, [{ ...event, attendees }]))).toBe(
          computed("attendees"),
        );
    });

    it("invites only guests with one plain address, required or optional, and no room", () => {
      for (const attendees of [
        [{ emailAddress: { address: "room@example.com" }, type: "resource" }],
        [{ emailAddress: { address: "team@example.com", name: "ceo@example.com" } }],
        // A Cyrillic a in place of the Latin a.
        [{ emailAddress: { address: "team@exаmple.com" } }],
        to("team@example.com")[0],
      ])
        expect(refusal(() => prepare("POST", events, [{ ...event, attendees }]))).toBe(guestRule);
    });

    it("lets the place be computed but holds it to its display name, a text", () => {
      for (const location of [
        { displayName: "Raum Elbe", locationEmailAddress: "room@example.com" },
        { displayName: { locationEmailAddress: "room@example.com" } },
        "${ .place }",
      ])
        expect(refusal(() => prepare("POST", events, [{ ...event, location }]))).toBe(
          "lease_call_denied 403: location holds only displayName, a text.",
        );
    });

    it("holds subject, text, start and end to texts", () => {
      const refused = (change: object) =>
        refusal(() => prepare("POST", events, [{ ...event, ...change }]));
      expect(refused({ subject: 5 })).toBe("lease_call_denied 403: subject is a text.");
      for (const body of [{ contentType: "Text" }, { contentType: "Text", content: "x", y: 1 }])
        expect(refused({ body })).toBe(
          "lease_call_denied 403: body holds contentType and content, each a text.",
        );
      expect(refused({ start: { dateTime: "${ .start }", timeZone: "UTC", attendees: [] } })).toBe(
        "lease_call_denied 403: start holds only dateTime and timeZone, each a text.",
      );
      expect(refused({ end: { dateTime: { x: 1 } } })).toBe(
        "lease_call_denied 403: end holds only dateTime and timeZone, each a text.",
      );
      expect(refused({ body: { contentType: "HTML", content: "${ .notes }" } })).toBe("no error");
    });

    it.each([
      [
        "a room as a guest",
        { attendees: [{ emailAddress: { address: "room@example.com" }, type: "resource" }] },
      ],
      ["an online meeting", { isOnlineMeeting: true, onlineMeetingProvider: "teamsForBusiness" }],
    ])("refuses a run that adds %s", (_label, change) => {
      const call = prepare("POST", events, [event]);
      expect(refusal(() => send(call, { ...planned, ...change }))).toBe(misfit);
    });
  });
});
