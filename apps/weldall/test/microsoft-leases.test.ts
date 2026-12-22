import { describe, expect, it } from "vitest";
import { matchLeaseCall, type StoredLeaseCall } from "../src/server/connectors/core/lease-calls";
import { parseCanonicalHttps } from "../src/server/connectors/core/transport";
import { ConnectorError } from "../src/server/connectors/errors";
import { microsoftProvider } from "../src/server/connectors/providers/microsoft";

const rules = () => microsoftProvider.leases!;
const graph = "https://graph.microsoft.com/v1.0";
const sendMail = `${graph}/me/sendMail`;
const events = `${graph}/me/events`;
// The ids as the automation format writes them: encoded once.
const team = "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b";
const channelId = encodeURIComponent("19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2");
const chatId = encodeURIComponent("19:2da4c29f6d7041eca70b638b43d45437@thread.v2");
const channel = `${graph}/teams/${team}/channels/${channelId}/messages`;
const chat = `${graph}/chats/${chatId}/messages`;
// A site id as Graph returns it, encoded once as the automation format writes it.
const spSiteId =
  "contoso.sharepoint.com,2c712ad5-1b9a-4b2c-9f3e-8a6b3f0e1d2a,8e1b3c4d-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
const spSite = encodeURIComponent(spSiteId);
const spList = "b2d4f6a8-1c3e-4a5b-9d7f-2e4c6a8b0d1f";
const listItems = `${graph}/sites/${spSite}/lists/${spList}/items`;
const driveId = "b!kFjS0r8x2Ey0bC5mN7pQ1wZ3vY4uT6sR8qP0oN2mL4kJ6hG8fD0sA2";
const workbookId = "01ABCDEF2GHIJKLMNOPQRSTUVWXYZ234";
const rowsAdd = (table = "Tabelle1") =>
  `${graph}/drives/${driveId}/items/${workbookId}/workbook/tables/${table}/rows/add`;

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
      `The mail is sent from you to the recipients shown here; a copy is kept in your sent items. ${behind}`,
    );
    expect(described("POST", events, [event]).about).toBe(
      `The event is created in your calendar; people with access to your calendar may see it. Guests named here are invited by mail at once. ${behind}`,
    );
    // A * in a Graph address can select a function as well as an ID.
    expect(described("GET", `${graph}/me/drive/root/*`)).toEqual({
      any: "any one part of the address the automation computes: a collection's name, an ID or a function such as search(q='x'), but never delta, a part that begins with $ or delta(, or a type cast such as microsoft.graph.user",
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
  describe("Teams message", () => {
    const post = { body: { contentType: "text", content: "${ .text }" } };
    const posted = {
      body: { contentType: "text", content: '3 offene Tickets\n<at id="0">x</at>' },
    };
    const bodyRule = "lease_call_denied 403: body holds exactly contentType and content.";
    const typeRule =
      'lease_call_denied 403: body.contentType is "text" or "html", written in the file.';
    const htmlRule =
      "lease_call_denied 403: with html, body.content holds no < other than in <br> and no & other than in &lt; &gt; &amp; &quot; &apos; &#39;; escape computed text, as jq's @html does.";
    const lines = { body: { contentType: "html", content: "${ .text }" } };
    const listed = { body: { contentType: "html", content: "R-1 &lt;offen&gt;<br>R-2 &amp; R-3" } };

    it("passes a plain text message to a channel and to a chat", () => {
      for (const url of [channel, chat])
        expect(forwarded(send(prepare("POST", url, [post]), posted))).toEqual(posted);
    });

    it("passes an html message with line breaks to a channel and to a chat", () => {
      for (const url of [channel, chat])
        expect(forwarded(send(prepare("POST", url, [lines]), listed))).toEqual(listed);
    });

    it("holds the content type to text or html, as Graph spells them and written in the file", () => {
      for (const contentType of ["HTML", "${ .type }"])
        expect(
          refusal(() => prepare("POST", chat, [{ body: { ...post.body, contentType } }])),
        ).toBe(typeRule);
      const call = prepare("POST", chat, [post]);
      expect(refusal(() => send(call, { body: { ...posted.body, contentType: "html" } }))).toBe(
        misfit,
      );
    });

    it("takes an expression that joins escaped lines with <br>", () => {
      const joined = {
        body: { contentType: "html", content: '${ [.items[] | @html] | join("<br>") }' },
      };
      expect(prepare("POST", chat, [joined]).bodies).toEqual([joined]);
    });

    it.each([
      '<a href="https://example.com">x</a>',
      '<at id="0">x</at>',
      "a<br/>b",
      "a<BR>b",
      "a < b",
      "${<a href=x>y</a>}",
    ])("refuses %s in an html message at run", (content) => {
      const call = prepare("POST", chat, [lines]);
      expect(refusal(() => send(call, { body: { contentType: "html", content } }))).toBe(htmlRule);
    });

    it("passes the references jq's @html writes, both spellings of the apostrophe", () => {
      const call = prepare("POST", chat, [lines]);
      const sent = {
        body: {
          contentType: "html",
          content: "a &lt;b&gt; &amp; &quot;c&quot; &apos;d&apos; &#39;e&#39;<br>f",
        },
      };
      expect(forwarded(send(call, sent))).toEqual(sent);
    });

    it.each([
      "&#78;&#79;&#84; approved",
      "&#x4E;",
      "&#x27;",
      "&APOS;",
      "AT&T",
      "&nbsp;",
      "&rlm;",
      "&LT;",
      "a &amp b",
      "a & b",
    ])("refuses %s in an html message at run", (content) => {
      const call = prepare("POST", chat, [lines]);
      expect(refusal(() => send(call, { body: { contentType: "html", content } }))).toBe(htmlRule);
    });

    it("refuses a < or & in an html template's expression", () => {
      for (const content of ['${ if .n < 3 then "few" else "many" end }', '${ .a + "&" + .b }'])
        expect(
          refusal(() => prepare("POST", chat, [{ body: { contentType: "html", content } }])),
        ).toBe(htmlRule);
    });

    it("keeps a < in a text message", () => {
      const call = prepare("POST", chat, [post]);
      const sent = { body: { contentType: "text", content: "a < b <b>x</b>" } };
      expect(forwarded(send(call, sent))).toEqual(sent);
    });

    it("needs a body with exactly a content type and a content", () => {
      for (const template of [
        {},
        { body: "${ .body }" },
        { body: { contentType: "text" } },
        { body: { ...post.body, extra: "x" } },
      ])
        expect(refusal(() => prepare("POST", chat, [template]))).toBe(bodyRule);
    });

    it("holds the content to a text in a template and in a run", () => {
      expect(
        refusal(() => prepare("POST", chat, [{ body: { contentType: "text", content: 5 } }])),
      ).toBe("lease_call_denied 403: body.content is a text.");
      const call = prepare("POST", chat, [post]);
      for (const content of [42, true])
        expect(refusal(() => send(call, { body: { ...posted.body, content } }))).toBe(
          "lease_call_denied 403: body.content is a text.",
        );
    });

    it.each(["mentions", "attachments", "hostedContents", "importance", "subject", "replyToId"])(
      "takes no %s beside the body",
      (key) => {
        expect(refusal(() => prepare("POST", channel, [{ ...post, [key]: "x" }]))).toBe(
          `lease_call_denied 403: the body does not take ${key}.`,
        );
      },
    );

    it.each([
      ["a * for the team", `${graph}/teams/*/channels/${channelId}/messages`],
      ["a * for the channel", `${graph}/teams/${team}/channels/*/messages`],
      ["a * for the chat", `${graph}/chats/*/messages`],
      ["a reply", `${channel}/AAMkAD/replies`],
      ["a message to oneself", `${graph}/me/chats/${chatId}/messages`],
    ])("refuses %s", (_label, url) => {
      expect(refusal(() => prepare("POST", url, [post]))).toBe(notListed);
    });

    it("refuses an expression in the address", () => {
      expect(
        refusal(() => prepare("POST", `${graph}/chats/` + "${ .chat }" + "/messages", [post])),
      ).toBe("invalid_target 400: Invalid provider URL.");
    });

    it("holds a run to the confirmed team, channel and chat", () => {
      const calls = [prepare("POST", channel, [post]), prepare("POST", chat, [post])];
      const match = (url: string) => matchLeaseCall(calls, "POST", new URL(url));
      expect(match(channel)).toBe(0);
      expect(match(chat)).toBe(1);
      for (const url of [
        channel.replace(team, "00000000-16c8-47cf-b4a5-4b9b187c508b"),
        channel.replace(channelId, encodeURIComponent("19:other@thread.tacv2")),
        chat.replace(chatId, encodeURIComponent("19:other@thread.v2")),
        `${channel}/AAMkAD/replies`,
      ])
        expect(match(url)).toBe(-1);
    });

    it("says who gets the message and links the channel and the chat", () => {
      expect(rules().describeCall(prepare("POST", channel, [post]))).toMatchObject({
        about:
          "Everyone in the channel sees the message, also who joins later. A channel can be shared with people outside your organization. Apps and workflows that read this channel receive it too. The message is text with line breaks at most: the automation cannot add formatting, a link or image tag, a mention or an attachment.",
        link: `https://teams.microsoft.com/l/channel/19%3A4a95f7d8db4c4e7fae857bcebe0623e6%40thread.tacv2/channel?groupId=${team}`,
      });
      expect(rules().describeCall(prepare("POST", chat, [post]))).toMatchObject({
        about:
          "Everyone in this chat gets the message from you, and people added later may see it; a chat with one person is a direct message to them. A chat can include people outside your organization. Apps and workflows that read this chat receive it too. The message is text with line breaks at most: the automation cannot add formatting, a link or image tag, a mention or an attachment.",
        link: "https://teams.microsoft.com/l/chat/19:2da4c29f6d7041eca70b638b43d45437@thread.v2/conversations",
      });
    });

    it("links a chat id written out or with other characters in the link's own encoding", () => {
      const link = (id: string) =>
        rules().describeCall(prepare("POST", `${graph}/chats/${id}/messages`, [post])).link;
      expect(link("19:2da4c29f@thread.v2")).toBe(
        "https://teams.microsoft.com/l/chat/19:2da4c29f@thread.v2/conversations",
      );
      expect(link("19%3Aa%3Fb%23c%26d@thread.v2")).toBe(
        "https://teams.microsoft.com/l/chat/19:a%3Fb%23c%26d@thread.v2/conversations",
      );
    });

    it("links a channel with its ids encoded, so no character in them moves the link", () => {
      const link = (teamId: string, id: string) =>
        rules().describeCall(
          prepare("POST", `${graph}/teams/${teamId}/channels/${id}/messages`, [post]),
        ).link;
      expect(link("t%3Fx%23y%26groupId%3Dz", "19:a%3Fb%23c%26d@thread.tacv2")).toBe(
        "https://teams.microsoft.com/l/channel/19%3Aa%3Fb%23c%26d%40thread.tacv2/channel?groupId=t%3Fx%23y%26groupId%3Dz",
      );
      // A slash cannot stand in an id: encoded it is refused, written out it is another address.
      expect(refusal(() => link(team, "19%2Fa@thread.tacv2"))).toBe(
        "invalid_target 400: Invalid provider URL.",
      );
      expect(refusal(() => link(team, "19/a@thread.tacv2"))).toBe(notListed);
    });
  });

  describe("SharePoint list entry, added", () => {
    const entry = { fields: { Title: "${ .title }", Anzahl: "${ .count }", Status: "offen" } };
    const added = { fields: { Title: "R-1", Anzahl: 3, Status: "offen" } };
    const fieldsRule = "lease_call_denied 403: the body needs fields, a map of columns.";

    it("passes an entry with computed values when requested and in the run", () => {
      expect(forwarded(send(prepare("POST", listItems, [entry]), added))).toEqual(added);
    });

    it("takes the site id with its commas written out or encoded once, and shows the commas", () => {
      const written = `${graph}/sites/${spSiteId}/lists/${spList}/items`;
      for (const url of [listItems, written])
        expect(rules().describeCall(prepare("POST", url, [entry]))).toMatchObject({
          action: "Add entries to a SharePoint list",
          about:
            "Each entry is added under your name. Everyone who can see the list sees it; alerts and flows on the list may notify people.",
          places: [
            { label: "Site", value: spSiteId, target: false },
            { label: "List", value: spList, target: true },
          ],
        });
    });

    // The run's address is matched against the confirmed one segment by segment as written, by
    // matchLeaseCall; authorizeRequest only checks the places that hold a *.
    it("matches the site id as written: a run in the other spelling finds no confirmed call", () => {
      const written = `${graph}/sites/${spSiteId}/lists/${spList}/items`;
      const matches = (confirmed: string, run: string) =>
        matchLeaseCall([prepare("POST", confirmed, [entry])], "POST", new URL(run));
      expect(matches(listItems, listItems)).toBe(0);
      expect(matches(written, written)).toBe(0);
      expect(matches(listItems, written)).toBe(-1);
      expect(matches(written, listItems)).toBe(-1);
    });

    it("looks up the list's name", () => {
      expect(rules().lookupName(prepare("POST", listItems, [entry]))).toEqual({
        url: `${graph}/sites/${spSite}/lists/${spList}`,
        path: ["displayName"],
      });
    });

    it.each(["AssignedToLookupId", "assignedtolookupid", "AssignedToLookupID", "ProjektLookupId"])(
      "holds the column %s fixed, in the file and as a list",
      (column) => {
        for (const value of ["${ .who }", ["${ .who }"]])
          expect(
            refusal(() =>
              prepare("POST", listItems, [{ fields: { Title: "x", [column]: value } }]),
            ),
          ).toBe(computed(`fields.${column}`));
        expect(
          prepare("POST", listItems, [{ fields: { Title: "x", [column]: 12 } }]).bodies,
        ).toHaveLength(1);
      },
    );

    it("needs fields as a map written in the file", () => {
      for (const template of [{}, { fields: "${ .fields }" }, { fields: [] }, { fields: null }])
        expect(refusal(() => prepare("POST", listItems, [template]))).toBe(fieldsRule);
    });

    it("takes nothing beside fields", () => {
      expect(refusal(() => prepare("POST", listItems, [{ ...entry, id: "7" }]))).toBe(
        "lease_call_denied 403: the body does not take id.",
      );
    });

    it("refuses a run that sends another column", () => {
      const call = prepare("POST", listItems, [entry]);
      expect(
        refusal(() => send(call, { fields: { ...added.fields, AssignedToLookupId: 5 } })),
      ).toBe(misfit);
    });
  });

  describe("SharePoint list entry, changed", () => {
    const anyEntry = `${listItems}/*/fields`;
    const entryAt = (id: string) => `${listItems}/${id}/fields`;
    const change = { Status: "erledigt", Bemerkung: "${ .note }" };
    const changed = { Status: "erledigt", Bemerkung: "am 22.12. erledigt" };
    const sendTo = (call: StoredLeaseCall, url: string, body: unknown) =>
      rules().authorizeRequest({
        call,
        method: call.method,
        body: new TextEncoder().encode(JSON.stringify(body)),
        upstreamUrl: new URL(url),
      });
    const address = "lease_call_denied 403: The address does not fit the confirmed call.";

    it("passes a change of the named columns at a computed entry", () => {
      const call = prepare("PATCH", anyEntry, [change]);
      expect(forwarded(sendTo(call, entryAt("7"), changed))).toEqual(changed);
      expect(forwarded(sendTo(call, entryAt("1234567890"), changed))).toEqual(changed);
    });

    it("says which entries and which list, and looks up the list's name", () => {
      const call = prepare("PATCH", anyEntry, [change]);
      expect(rules().describeCall(call)).toMatchObject({
        action: "Change entries in a SharePoint list",
        about:
          "Only the fields shown here change, under your name; the entry's other fields stay as they are. Everyone who can see the list sees the change; alerts and flows on the list may notify people.",
        any: "any entry in this list",
        places: [
          { label: "Site", value: spSiteId, target: false },
          { label: "List", value: spList, target: true },
          { label: "Entry", value: "*", target: false },
        ],
      });
      expect(rules().lookupName(call)).toEqual({
        url: `${graph}/sites/${spSite}/lists/${spList}`,
        path: ["displayName"],
      });
    });

    it.each(["0", "007", "7a", "12345678901"])("refuses the entry %s", (id) => {
      expect(refusal(() => prepare("PATCH", entryAt(id), [change]))).toBe(notListed);
      expect(
        refusal(() => sendTo(prepare("PATCH", anyEntry, [change]), entryAt(id), changed)),
      ).toBe(address);
    });

    it.each(["AssignedToLookupId", "assignedtolookupid", "AssignedToLookupID"])(
      "holds the column %s fixed",
      (column) => {
        for (const value of ["${ .who }", ["${ .who }"]])
          expect(refusal(() => prepare("PATCH", anyEntry, [{ ...change, [column]: value }]))).toBe(
            computed(column),
          );
        expect(prepare("PATCH", anyEntry, [{ ...change, [column]: 12 }]).bodies).toHaveLength(1);
      },
    );

    it("needs a body and holds a run to the confirmed columns", () => {
      expect(refusal(() => prepare("PATCH", anyEntry))).toBe(
        "lease_call_denied 403: the call needs a body.",
      );
      const call = prepare("PATCH", anyEntry, [change]);
      for (const body of [{ Status: "erledigt" }, { ...changed, Titel: "x" }])
        expect(refusal(() => sendTo(call, entryAt("7"), body))).toBe(misfit);
    });

    // The item place of a change, as a real call spells it. Each form is refused at one of two
    // stages: the address check throws, or the call list finds no match.
    it.each([
      ["1/2", "matchLeaseCall", `${listItems}/1/2/fields`],
      ["1%2f2", "parseCanonicalHttps", `${listItems}/1%2f2/fields`],
      ["..", "parseCanonicalHttps", `${listItems}/../fields`],
      ["7?x=1", "matchLeaseCall", `${listItems}/7?x=1/fields`],
      ["7#x", "parseCanonicalHttps", `${listItems}/7#x/fields`],
      ["7/fields/versions", "matchLeaseCall", `${listItems}/7/fields/versions`],
      ["an empty place", "matchLeaseCall", `${listItems}//fields`],
      ["no /fields", "matchLeaseCall", `${listItems}/7`],
    ])("stops the item place %s at %s", (_form, stage, raw) => {
      const call = prepare("PATCH", anyEntry, [change]);
      let url: URL | undefined;
      try {
        url = parseCanonicalHttps(raw);
      } catch {
        expect(stage).toBe("parseCanonicalHttps");
      }
      if (url) {
        expect(stage).toBe("matchLeaseCall");
        expect(matchLeaseCall([call], "PATCH", url)).toBe(-1);
      }
    });

    it("passes a plain item place through both stages and the rule", () => {
      const call = prepare("PATCH", anyEntry, [change]);
      const url = parseCanonicalHttps(entryAt("7"));
      expect(matchLeaseCall([call], "PATCH", url)).toBe(0);
      expect(forwarded(sendTo(call, url.href, changed))).toEqual(changed);
    });

    it("keeps the site and the list fixed and refuses deleting an entry", () => {
      for (const url of [
        `${graph}/sites/*/lists/${spList}/items/*/fields`,
        `${graph}/sites/${spSite}/lists/*/items/*/fields`,
      ])
        expect(refusal(() => prepare("PATCH", url, [change]))).toBe(notListed);
      expect(refusal(() => prepare("DELETE", `${listItems}/7`))).toBe(notListed);
    });
  });

  describe("Excel rows", () => {
    const rows = { values: "${ .rows }" };
    const formulaRule =
      "lease_call_denied 403: a text in values must not start with =, + or -: Excel reads it as a formula.";

    it("passes rows computed as a whole, with negative numbers", () => {
      const sent = {
        values: [
          ["R-1", 3, true],
          ["R-2", -5, false],
        ],
      };
      expect(forwarded(send(prepare("POST", rowsAdd(), [rows]), sent))).toEqual(sent);
    });

    it("passes fixed rows with computed cells", () => {
      const template = { values: [["${ .title }", 1]] };
      const sent = { values: [["R-1", 1]] };
      expect(forwarded(send(prepare("POST", rowsAdd(), [template]), sent))).toEqual(sent);
    });

    it("says where the rows go, looks up the workbook's name and shows a table's name decoded", () => {
      const call = prepare("POST", rowsAdd("Tabelle%201"), [rows]);
      expect(rules().describeCall(call)).toMatchObject({
        action: "Add rows to a table in an Excel workbook",
        about:
          "Rows are added at the end of this table. Everyone who can open the workbook sees them; formulas and charts that use the table update. A text that starts with =, + or - is refused, so the automation writes values, never a formula.",
        lists: ["values"],
        places: [
          { label: "Drive ID", value: driveId, target: false },
          { label: "Workbook", value: workbookId, target: true },
          { label: "Table", value: "Tabelle 1", target: false },
        ],
      });
      expect(rules().lookupName(call)).toEqual({
        url: `${graph}/drives/${driveId}/items/${workbookId}`,
        path: ["name"],
      });
    });

    it("takes values only, and needs them", () => {
      expect(refusal(() => prepare("POST", rowsAdd(), [{ ...rows, index: 0 }]))).toBe(
        "lease_call_denied 403: the body does not take index.",
      );
      expect(refusal(() => prepare("POST", rowsAdd(), [{}]))).toBe(
        "lease_call_denied 403: the body needs values, a list of rows.",
      );
    });

    it.each(["=SUM(A1:A2)", "+49 170 1234567", "-5", "=", "-"])(
      "refuses the text %j in the file and in a run",
      (cell) => {
        expect(refusal(() => prepare("POST", rowsAdd(), [{ values: [[cell]] }]))).toBe(formulaRule);
        const call = prepare("POST", rowsAdd(), [rows]);
        expect(refusal(() => send(call, { values: [["ok", cell]] }))).toBe(formulaRule);
      },
    );

    it("keeps drive, workbook and table fixed", () => {
      for (const url of [
        `${graph}/drives/*/items/${workbookId}/workbook/tables/Tabelle1/rows/add`,
        `${graph}/drives/${driveId}/items/*/workbook/tables/Tabelle1/rows/add`,
        rowsAdd("*"),
        `${graph}/me/drive/items/${workbookId}/workbook/tables/Tabelle1/rows/add`,
        `${graph}/drives/${driveId}/items/${workbookId}/workbook/tables/Tabelle1/rows/itemAt(index=0)`,
      ])
        expect(refusal(() => prepare("POST", url, [rows]))).toBe(notListed);
    });
  });
});
