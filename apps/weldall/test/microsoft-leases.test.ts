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
const send = (call: StoredLeaseCall, body: unknown, url = call.url) =>
  rules().authorizeRequest({
    call,
    method: call.method,
    body:
      body === undefined
        ? undefined
        : new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)),
    upstreamUrl: new URL(url),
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

  it("stores the templates as confirmed, recipients as written", () => {
    const template = withMessage({ toRecipients: to("Finance@Example.com") });
    expect(prepare("POST", sendMail, [template])).toEqual({
      method: "POST",
      url: sendMail,
      dailyLimit: 10,
      bodies: [template],
    });
  });

  it("stores a recipient with ${ in its middle as the fixed text it is", () => {
    const literal = withMessage({ toRecipients: to("x${a}@example.com") });
    const call = prepare("POST", sendMail, [literal]);
    expect(forwarded(send(call, literal))).toEqual(literal);
    expect(
      refusal(() => send(call, withMessage({ toRecipients: to("xb@example.com") }, literal))),
    ).toBe(misfit);
  });

  it("describes each write with its sentence and a read with nothing", () => {
    const described = (method: string, url: string, bodies?: unknown[]) =>
      rules().describeCall(prepare(method, url, bodies));
    expect(described("POST", sendMail, [mail]).about).toBe(
      "The recipients below get the mail from you; a copy lies in your sent items.",
    );
    expect(described("POST", events, [event]).about).toBe(
      "The event stands in your calendar. The guests below are invited by mail at once.",
    );
    expect(described("GET", `${graph}/me/messages/*`)).toEqual({});
  });

  it("lets every GET through, as written, without a query in its address", () => {
    const urls = [
      `${graph}/me`,
      `${graph}/me/messages`,
      `${graph}/me/messages/*`,
      `${graph}/me/mailFolders/*/messages`,
      `${graph}/drives/*/items/*:/content`,
      `${graph}/planner/plans/*/tasks`,
    ];
    for (const url of urls)
      expect(prepare("GET", url)).toEqual({ method: "GET", url, dailyLimit: 10 });
    for (const url of [`${graph}/me/messages?$filter=isRead%20eq%20false`, `${graph}/me?`])
      expect(refusal(() => prepare("GET", url))).toBe(
        "lease_call_denied 403: a call names its options as queries, not in the address.",
      );
    const read: StoredLeaseCall = { method: "GET", url: `${graph}/me`, dailyLimit: 1 };
    expect(send(read, undefined)).toBeUndefined();
  });

  it.each([
    ["POST", `${graph}/me/messages/*/send`],
    ["POST", `${graph}/me/messages/*/reply`],
    ["POST", `${graph}/me/calendar/events`],
    ["POST", `${graph}/me/calendars/AAMk/events`],
    ["POST", `${graph}/users/someone@example.com/sendMail`],
    ["POST", `${graph}/users/someone@example.com/events`],
    ["POST", `${graph}/sites/*/lists/*/items`],
    ["POST", `${graph}/teams/T/channels/C/messages`],
    ["PUT", `${graph}/me/drive/items/*:/content`],
    ["POST", `${graph}/me/sendmail`],
    ["POST", `${graph}/me/Events`],
    ["post", sendMail],
    ["PUT", sendMail],
    ["DELETE", `${events}/AAMk`],
    ["HEAD", `${graph}/me`],
  ])("refuses %s %s, which is not on the list", (method, url) => {
    expect(refusal(() => prepare(method, url, [mail]))).toBe(notListed);
  });

  it("refuses a write with a query in its address", () => {
    expect(refusal(() => prepare("POST", `${sendMail}?x=1`, [mail]))).toBe(
      "lease_call_denied 403: a call names its options as queries, not in the address.",
    );
  });

  describe("mail", () => {
    it("needs a template that names at least one recipient", () => {
      expect(refusal(() => prepare("POST", sendMail))).toBe(
        "lease_call_denied 403: the call needs a body.",
      );
      expect(refusal(() => prepare("POST", sendMail, []))).toBe(
        "lease_call_denied 403: the call needs a body.",
      );
      for (const message of [{ subject: "x" }, { toRecipients: [] }, { ccRecipients: [] }])
        expect(refusal(() => prepare("POST", sendMail, [{ message }]))).toBe(
          "lease_call_denied 403: a mail names at least one recipient.",
        );
      // Any one of the three lists is enough.
      for (const key of ["toRecipients", "ccRecipients", "bccRecipients"])
        expect(
          refusal(() => prepare("POST", sendMail, [{ message: { [key]: to("a@example.com") } }])),
        ).toBe("no error");
    });

    it("refuses a computed recipient when the lease is requested", () => {
      for (const [key, message] of [
        ["message.toRecipients", { toRecipients: "${ .to }" }],
        ["message.toRecipients", { toRecipients: to("${ .owner }") }],
        ["message.ccRecipients", { ccRecipients: [{ emailAddress: "${ .who }" }] }],
        ["message.bccRecipients", { bccRecipients: [{ emailAddress: { address: " ${ .a } " } }] }],
      ] as const)
        expect(refusal(() => prepare("POST", sendMail, [withMessage(message)]))).toBe(
          computed(key),
        );
      expect(refusal(() => prepare("POST", sendMail, [{ message: "${ .mail }" }]))).toBe(
        computed("message.toRecipients"),
      );
    });

    it("refuses a recipient that is not one plain ASCII address", () => {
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
        "Kasse@example.com",
        "hr@exаmple.com",
      ])
        expect(
          refusal(() => prepare("POST", sendMail, [withMessage({ toRecipients: to(address) })])),
        ).toBe(
          "lease_call_denied 403: each toRecipients[] is an emailAddress with one plain ASCII address and nothing else.",
        );
    });

    it("refuses a display name beside an address", () => {
      // The page shows each recipient as text: a name can read like another address.
      const named = [{ emailAddress: { address: "finance@example.com", name: "ceo@example.com" } }];
      for (const key of ["toRecipients", "ccRecipients", "bccRecipients"])
        expect(refusal(() => prepare("POST", sendMail, [withMessage({ [key]: named })]))).toBe(
          `lease_call_denied 403: each ${key}[] is an emailAddress with one plain ASCII address and nothing else.`,
        );
      const beside = [{ emailAddress: { address: "finance@example.com" }, type: "x" }];
      expect(
        refusal(() => prepare("POST", sendMail, [withMessage({ toRecipients: beside })])),
      ).toBe(
        "lease_call_denied 403: each toRecipients[] is an emailAddress with one plain ASCII address and nothing else.",
      );
    });

    it("refuses a recipient list that is no list", () => {
      expect(
        refusal(() =>
          prepare("POST", sendMail, [withMessage({ toRecipients: to("a@example.com")[0] })]),
        ),
      ).toBe("lease_call_denied 403: toRecipients is a list.");
    });

    it("keeps the copy in Sent Items: saveToSentItems may only be true or left out", () => {
      for (const value of [false, "${ .save }", "true"])
        expect(
          refusal(() => prepare("POST", sendMail, [{ ...mail, saveToSentItems: value }])),
        ).toBe("lease_call_denied 403: saveToSentItems may only be true.");
      const { saveToSentItems: _save, ...unset } = mail;
      expect(prepare("POST", sendMail, [unset]).bodies).toEqual([unset]);
      const call = prepare("POST", sendMail, [mail]);
      expect(refusal(() => send(call, { ...filled, saveToSentItems: false }))).toBe(misfit);
    });

    it("takes only the listed members of a message and of its body", () => {
      for (const key of [
        "from",
        "sender",
        "replyTo",
        "attachments",
        "internetMessageHeaders",
        "isReadReceiptRequested",
        "flag",
        "ToRecipients",
      ])
        expect(refusal(() => prepare("POST", sendMail, [withMessage({ [key]: "x" })]))).toBe(
          `lease_call_denied 403: message does not take ${JSON.stringify(key)}.`,
        );
      for (const body of [{ contentType: "Text", content: "x", extra: "y" }, "${ .body }", ["x"]])
        expect(refusal(() => prepare("POST", sendMail, [withMessage({ body })]))).toBe(
          "lease_call_denied 403: message.body takes only contentType and content.",
        );
      expect(refusal(() => prepare("POST", sendMail, [{ ...mail, Message: {} }]))).toBe(
        "lease_call_denied 403: the body does not take Message.",
      );
      expect(refusal(() => prepare("POST", sendMail, [{ message: [] }]))).toBe(
        "lease_call_denied 403: message is a map.",
      );
    });

    it("lets subject, text, content type and importance be computed", () => {
      const open = withMessage({
        body: { contentType: "${ .type }", content: "${ .text }" },
        importance: "${ .importance }",
      });
      const call = prepare("POST", sendMail, [open]);
      const run = withMessage(
        { subject: "x", body: { contentType: "HTML", content: "<b>x</b>" }, importance: "high" },
        open,
      );
      expect(forwarded(send(call, run))).toEqual(run);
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
      ["another recipient in its place", { toRecipients: to("attacker@example.com") }],
      ["a second recipient", { toRecipients: to("finance@example.com", "attacker@example.com") }],
      ["the recipient in other case", { toRecipients: to("Finance@example.com") }],
      [
        "the recipient with a name",
        { toRecipients: [{ emailAddress: { address: "finance@example.com", name: "F" } }] },
      ],
      ["a Kelvin sign that lowercases onto k", { toRecipients: to("Kinance@example.com") }],
      [
        "the recipient moved to bcc",
        { toRecipients: undefined, bccRecipients: to("finance@example.com") },
      ],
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
      expect(run("a@example.com")).toBe("no error");
      expect(run("b@example.com")).toBe("no error");
      expect(run("a@example.com", "b@example.com")).toBe(misfit);
    });

    it("needs a UTF-8 JSON body that is the mail", () => {
      const call = prepare("POST", sendMail, [mail]);
      for (const body of [
        "message=1",
        `${JSON.stringify(filled)} trailing`,
        "[]",
        JSON.stringify({ Message: filled.message, saveToSentItems: true }),
        '{"message":{"__proto__":{"from":{"emailAddress":{"address":"ceo@example.com"}}},"toRecipients":[]}}',
      ])
        expect(refusal(() => send(call, body))).toBe(misfit);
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

    it("forwards the checked value as compact JSON", () => {
      const call = prepare("POST", sendMail, [mail]);
      const sent = send(
        call,
        '{"message":{"subject":"Rechnungen","body":{"contentType":"Text","content":"3 offen"},' +
          '"toRecipients":[{"emailAddress":{"address":"finance@example.com"}}]},  "saveToSentItems":true}',
      );
      const value = forwarded(sent);
      expect(value).toEqual(
        withMessage(
          { subject: "Rechnungen", body: { contentType: "Text", content: "3 offen" } },
          filled,
        ),
      );
      expect(new TextDecoder().decode(sent)).toBe(JSON.stringify(value));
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

    it("refuses in the run a stored mail template with a display name", () => {
      const named = withMessage({
        toRecipients: [{ emailAddress: { address: "finance@example.com", name: "Finance" } }],
      });
      const call: StoredLeaseCall = {
        method: "POST",
        url: sendMail,
        dailyLimit: 2,
        bodies: [named],
      };
      expect(refusal(() => send(call, named))).toBe(stale);
    });
  });

  describe("event", () => {
    it("allows an event without guests and one with an optional guest", () => {
      const { attendees: _attendees, ...alone } = event;
      expect(prepare("POST", events, [alone]).bodies).toEqual([alone]);
      const optional = {
        ...event,
        attendees: [{ emailAddress: { address: "team@example.com" }, type: "optional" }],
      };
      expect(
        forwarded(
          send(prepare("POST", events, [optional]), { ...planned, attendees: optional.attendees }),
        ),
      ).toEqual({
        ...planned,
        attendees: optional.attendees,
      });
      const untyped = { ...event, attendees: to("team@example.com") };
      expect(prepare("POST", events, [untyped]).bodies).toEqual([untyped]);
    });

    it("takes only the listed keys", () => {
      for (const key of [
        "isOnlineMeeting",
        "onlineMeetingProvider",
        "recurrence",
        "locations",
        "organizer",
        "hideAttendees",
        "responseRequested",
        "allowNewTimeProposals",
        "categories",
        "transactionId",
        "Attendees",
      ])
        expect(refusal(() => prepare("POST", events, [{ ...event, [key]: true }]))).toBe(
          `lease_call_denied 403: the body does not take ${key}.`,
        );
      const full = {
        ...event,
        body: { contentType: "HTML", content: "${ .notes }" },
        isAllDay: false,
        showAs: "busy",
        sensitivity: "${ .sensitivity }",
        isReminderOn: true,
        reminderMinutesBeforeStart: 15,
      };
      expect(prepare("POST", events, [full]).bodies).toEqual([full]);
    });

    it("holds the guests fixed", () => {
      for (const attendees of [
        "${ .guests }",
        [{ emailAddress: { address: "${ .who }" }, type: "required" }],
        [{ emailAddress: { address: "team@example.com" }, type: "${ .type }" }],
      ])
        expect(refusal(() => prepare("POST", events, [{ ...event, attendees }]))).toBe(
          computed("attendees"),
        );
    });

    it("invites only guests with one plain address, required or optional, and no room", () => {
      const guests = (attendees: unknown) =>
        refusal(() => prepare("POST", events, [{ ...event, attendees }]));
      const rule =
        "lease_call_denied 403: each attendees[] is an emailAddress with one plain ASCII address and at most type, required or optional.";
      for (const attendees of [
        [{ emailAddress: { address: "room@example.com" }, type: "resource" }],
        [{ emailAddress: { address: "team@example.com" }, type: "Required" }],
        [{ emailAddress: { address: "team@example.com", name: "ceo@example.com" } }],
        [{ emailAddress: { address: "team@exаmple.com" } }],
        [{ emailAddress: { address: "team@example.com" }, status: { response: "accepted" } }],
        [{ type: "required" }],
        ["team@example.com"],
      ])
        expect(guests(attendees)).toBe(rule);
      expect(guests(to("team@example.com")[0])).toBe("lease_call_denied 403: attendees is a list.");
    });

    it("lets the place be computed but holds it to its display name", () => {
      for (const location of [
        { displayName: "Raum Elbe", locationEmailAddress: "room@example.com" },
        { displayName: "x", address: { street: "${ .street }" } },
        "${ .place }",
      ])
        expect(refusal(() => prepare("POST", events, [{ ...event, location }]))).toBe(
          "lease_call_denied 403: location takes only displayName.",
        );
      const call = prepare("POST", events, [event]);
      expect(
        refusal(() =>
          send(call, {
            ...planned,
            location: { displayName: "x", locationEmailAddress: "room@example.com" },
          }),
        ),
      ).toBe(misfit);
    });

    it("holds the event text to contentType and content", () => {
      expect(
        refusal(() =>
          prepare("POST", events, [
            { ...event, body: { contentType: "Text", content: "x", y: 1 } },
          ]),
        ),
      ).toBe("lease_call_denied 403: body takes only contentType and content.");
    });

    it.each([
      [
        "a room as a guest",
        { attendees: [{ emailAddress: { address: "room@example.com" }, type: "resource" }] },
      ],
      ["a second guest", { attendees: [...event.attendees, ...to("x@example.com")] }],
      ["an online meeting", { isOnlineMeeting: true }],
      ["an online meeting provider", { onlineMeetingProvider: "teamsForBusiness" }],
      [
        "a room address at the place",
        { location: { displayName: "x", locationEmailAddress: "room@example.com" } },
      ],
    ])("refuses a run that adds %s", (_label, change) => {
      const call = prepare("POST", events, [event]);
      expect(refusal(() => send(call, { ...planned, ...change }))).toBe(misfit);
    });

    it("refuses in the run a stored room guest", () => {
      const room = {
        ...event,
        attendees: [{ emailAddress: { address: "room@example.com" }, type: "resource" }],
      };
      const call: StoredLeaseCall = { method: "POST", url: events, dailyLimit: 2, bodies: [room] };
      expect(refusal(() => send(call, room))).toBe(stale);
    });
  });
});
