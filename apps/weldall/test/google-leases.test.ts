import { describe, expect, it } from "vitest";
import type { StoredLeaseCall } from "../src/server/connectors/core/lease-calls";
import { ConnectorError } from "../src/server/connectors/errors";
import { googleProvider } from "../src/server/connectors/providers/google";

const rules = () => googleProvider.leases!;
const chat = "https://chat.googleapis.com/v1/spaces/AAAA/messages";
const sheet = "https://sheets.googleapis.com/v4/spreadsheets/SHEET1/values:batchUpdate";
const events = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const trash = (id: string) => `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}/trash`;

const prepare = (method: string, url: string, bodies?: unknown[]) =>
  rules().prepareCall({ method, url, dailyLimit: 10, ...(bodies ? { bodies } : {}) });
const authorize = (call: StoredLeaseCall, method: string, url: string, body?: unknown) =>
  rules().authorizeRequest({
    call,
    method,
    body: body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body)),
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

const message = { text: "${ .text }" };
const values = {
  valueInputOption: "RAW",
  data: [{ range: "Offboarding!F2:F200", values: "${ .flags }" }],
};
const event = {
  summary: "${ .title }",
  start: { dateTime: "${ .start }" },
  end: { dateTime: "${ .end }" },
  attendees: [{ email: "team@example.com" }],
};

describe("Google lease list", () => {
  it("allows each write once with a fitting template and body", () => {
    expect(
      forwarded(authorize(prepare("POST", chat, [message]), "POST", chat, { text: "Hi" })),
    ).toEqual({ text: "Hi" });
    const rows = { ...values, data: [{ ...values.data[0], values: [["TRUE"], ["FALSE"]] }] };
    expect(forwarded(authorize(prepare("POST", sheet, [values]), "POST", sheet, rows))).toEqual(
      rows,
    );
    const filled = {
      ...event,
      summary: "Review",
      start: { dateTime: "2026-12-18T10:00:00Z" },
      end: { dateTime: "2026-12-18T11:00:00Z" },
    };
    expect(forwarded(authorize(prepare("POST", events, [event]), "POST", events, filled))).toEqual(
      filled,
    );
    expect(
      authorize(prepare("DELETE", `${events}/*`), "DELETE", `${events}/abc123_x-y`),
    ).toBeUndefined();
    expect(authorize(prepare("POST", trash("*")), "POST", trash("18c9f0a1b2"))).toBeUndefined();
  });

  it("refuses a mention filled into a chat message", () => {
    const call = prepare("POST", chat, [message]);
    for (const text of [
      "<users/all>",
      "Bitte <users/123> ansehen",
      "<USERS/all>",
      '<chat-user data-user="users/123">x</chat-user>',
    ])
      expect(refusal(() => authorize(call, "POST", chat, { text }))).toBe(
        "lease_call_denied 403: The body holds a mention.",
      );
  });

  it("refuses a mention in the chat template when the lease is requested", () => {
    for (const text of ["<users/all>", '${ "<users/" + .id + ">" }'])
      expect(refusal(() => prepare("POST", chat, [{ text }]))).toBe(
        "lease_call_denied 403: The body holds a mention.",
      );
  });

  it("takes only text in a chat message", () => {
    expect(refusal(() => prepare("POST", chat, [{ ...message, thread: { name: "x" } }]))).toBe(
      "lease_call_denied 403: the body does not take thread.",
    );
  });

  it("allows markup that names no one", () => {
    const call = prepare("POST", chat, [message]);
    expect(forwarded(authorize(call, "POST", chat, { text: "Hallo <b>Team</b>" }))).toEqual({
      text: "Hallo <b>Team</b>",
    });
  });

  it("holds spreadsheet values to RAW", () => {
    expect(
      refusal(() => prepare("POST", sheet, [{ ...values, valueInputOption: "USER_ENTERED" }])),
    ).toBe('lease_call_denied 403: the body must set valueInputOption to "RAW".');
  });

  it("refuses a second spelling of a spreadsheet option", () => {
    expect(
      refusal(() => prepare("POST", sheet, [{ ...values, value_input_option: "${ .o }" }])),
    ).toBe("lease_call_denied 403: the body does not take value_input_option.");
  });

  it("holds the spreadsheet range fixed", () => {
    expect(
      refusal(() =>
        prepare("POST", sheet, [{ ...values, data: [{ range: "${ .r }", values: "${ .v }" }] }]),
      ),
    ).toBe("lease_call_denied 403: data[].range must be fixed in the file, not a placeholder.");
  });

  it("holds event attendees and type fixed and allows an event without attendees", () => {
    expect(
      refusal(() => prepare("POST", events, [{ ...event, attendees: [{ email: "${ .who }" }] }])),
    ).toBe("lease_call_denied 403: attendees must be fixed in the file, not a placeholder.");
    expect(refusal(() => prepare("POST", events, [{ ...event, eventType: "${ .kind }" }]))).toBe(
      "lease_call_denied 403: eventType must be fixed in the file, not a placeholder.",
    );
    // A run must not choose whether an absence declines other meetings.
    for (const [path, value] of [
      ["outOfOfficeProperties", { outOfOfficeProperties: { autoDeclineMode: "${ .mode }" } }],
      ["focusTimeProperties", { focusTimeProperties: { autoDeclineMode: "${ .mode }" } }],
    ] as const)
      expect(refusal(() => prepare("POST", events, [{ ...event, ...value }]))).toBe(
        `lease_call_denied 403: ${path} must be fixed in the file, not a placeholder.`,
      );
    const { attendees: _attendees, ...alone } = event;
    expect(prepare("POST", events, [alone]).bodies).toEqual([alone]);
  });

  it("deletes only an event with a plain id", () => {
    const call = prepare("DELETE", `${events}/*`);
    expect(refusal(() => authorize(call, "DELETE", `${events}/a.b`))).toBe(
      "lease_call_denied 403: The address does not fit the confirmed call.",
    );
  });

  it("refuses a body template for the trash", () => {
    expect(refusal(() => prepare("POST", trash("*"), [{}]))).toBe(
      "lease_call_denied 403: the call takes no body.",
    );
  });

  it("moves any mail of a plain id to the trash, without a body", () => {
    const call = prepare("POST", trash("*"));
    expect(call).toEqual({
      method: "POST",
      url: trash("*"),
      dailyLimit: 10,
      ids: "^[A-Za-z0-9]{1,64}$",
    });
    expect(authorize(call, "POST", trash("18c9f0a1b2"))).toBeUndefined();
    expect(refusal(() => authorize(call, "POST", trash("a-b")))).toBe(
      "lease_call_denied 403: The address does not fit the confirmed call.",
    );
    expect(refusal(() => authorize(call, "POST", trash("18c9f0a1b2"), {}))).toBe(
      "lease_call_denied 403: The body does not fit the confirmed template.",
    );
  });

  it.each([
    ["POST", "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"],
    ["POST", "https://sheets.googleapis.com/v4/spreadsheets/SHEET1/values:batchClear"],
    ["POST", "https://www.googleapis.com/calendar/v3/calendars/primary/acl"],
    ["POST", "https://www.googleapis.com/drive/v3/files"],
    ["POST", "https://docs.googleapis.com/v1/documents"],
    ["PUT", chat],
  ])("refuses %s %s, which is not on the list", (method, url) => {
    expect(refusal(() => prepare(method, url, [message]))).toBe(
      "lease_call_denied 403: the call is not on the list of writes.",
    );
  });

  it("describes who sees a write, what * means and where the target is", () => {
    const shown = (call: StoredLeaseCall) => rules().describeCall!(call);
    expect(shown(prepare("POST", chat, [message]))).toEqual({
      about: "Everyone in this Chat space sees the message, posted under your name.",
      link: "https://chat.google.com/room/AAAA",
    });
    expect(shown(prepare("POST", sheet, [values])).link).toBe(
      "https://docs.google.com/spreadsheets/d/SHEET1",
    );
    expect(shown(prepare("POST", sheet, [values])).about).toBe(
      "Everyone with access to the spreadsheet sees the values, changed under your name. The run fills the range shown below. A range of one cell, or one without an end, grows from there: the run can overwrite everything below and to the right of it.",
    );
    expect(shown(prepare("POST", events, [event]))).toEqual({
      about:
        "Everyone who can see this calendar sees the event. Guests listed below are invited, and Google may mail guests outside Google.",
    });
    expect(shown(prepare("DELETE", `${events}/*`)).any).toBe("any event in this calendar");
    expect(shown(prepare("POST", trash("*"))).any).toBe("any mail you can open");
  });
});
