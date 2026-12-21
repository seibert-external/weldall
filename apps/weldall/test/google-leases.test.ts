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
    for (const option of ["USER_ENTERED", "${ .o }"])
      expect(refusal(() => prepare("POST", sheet, [{ ...values, valueInputOption: option }]))).toBe(
        'lease_call_denied 403: the body must set valueInputOption to "RAW".',
      );
    const { valueInputOption: _option, ...unset } = values;
    expect(refusal(() => prepare("POST", sheet, [unset]))).toBe(
      'lease_call_denied 403: the body must set valueInputOption to "RAW".',
    );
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

  it("holds the range fixed when data is one object or computed", () => {
    for (const data of [{ range: "${ .r }", values: "${ .v }" }, "${ .d }"])
      expect(refusal(() => prepare("POST", sheet, [{ ...values, data }]))).toBe(
        "lease_call_denied 403: data[].range must be fixed in the file, not a placeholder.",
      );
    expect(prepare("POST", sheet, [values]).bodies).toEqual([values]);
  });

  it("refuses in the run one data object where the template has a list", () => {
    const call = prepare("POST", sheet, [values]);
    const single = { ...values, data: { range: "Offboarding!F2:F200", values: [["x"]] } };
    expect(refusal(() => authorize(call, "POST", sheet, single))).toBe(
      "lease_call_denied 403: The body does not fit the confirmed template.",
    );
  });

  it("holds event attendees fixed and allows an event without attendees", () => {
    expect(
      refusal(() => prepare("POST", events, [{ ...event, attendees: [{ email: "${ .who }" }] }])),
    ).toBe("lease_call_denied 403: attendees must be fixed in the file, not a placeholder.");
    // A run must not choose whether an absence declines other meetings.
    for (const [key, value] of [
      ["eventType", { eventType: "${ .kind }" }],
      ["outOfOfficeProperties", { outOfOfficeProperties: { autoDeclineMode: "${ .mode }" } }],
      ["focusTimeProperties", { focusTimeProperties: { autoDeclineMode: "${ .mode }" } }],
    ] as const)
      expect(refusal(() => prepare("POST", events, [{ ...event, ...value }]))).toBe(
        `lease_call_denied 403: the body does not take ${key}.`,
      );
    const { attendees: _attendees, ...alone } = event;
    expect(prepare("POST", events, [alone]).bodies).toEqual([alone]);
  });

  it("takes only the listed keys for an event, in any spelling", () => {
    for (const key of ["eventType", "event_type", "outOfOfficeProperties"])
      expect(refusal(() => prepare("POST", events, [{ ...event, [key]: "default" }]))).toBe(
        `lease_call_denied 403: the body does not take ${key}.`,
      );
    const full = { ...event, description: "${ .notes }", attendees: [{ email: "hr@example.com" }] };
    expect(prepare("POST", events, [full]).bodies).toEqual([full]);
  });

  // A stored template meets the entry's rule as it is today, at every run.
  const rerun = (template: Record<string, unknown>, url: string) =>
    refusal(() =>
      authorize({ method: "POST", url, dailyLimit: 10, bodies: [template] }, "POST", url, template),
    );

  it("refuses in the run a stored guest with a name", () => {
    const named = { ...event, attendees: [{ email: "hr@example.com", displayName: "HR" }] };
    expect(rerun(named, events)).toBe(
      "lease_call_denied 403: The confirmed template no longer fits the list.",
    );
  });

  it("refuses in the run a stored sheet template without RAW", () => {
    const { valueInputOption: _option, ...unset } = values;
    expect(rerun(unset, sheet)).toBe(
      "lease_call_denied 403: The confirmed template no longer fits the list.",
    );
  });

  it("invites only guests with one plain address", () => {
    const guests = (attendees: unknown) =>
      refusal(() => prepare("POST", events, [{ ...event, attendees }]));
    // A Cyrillic а in place of the Latin a.
    expect(guests([{ email: "hr@ex\u0430mple.com" }])).toBe(
      "lease_call_denied 403: each attendees[].email must be one plain ASCII mail address.",
    );
    expect(guests([{ optional: true }])).toBe(
      "lease_call_denied 403: each attendees[].email must be one plain ASCII mail address.",
    );
    expect(guests([{ email: "hr@example.com", resource: true }])).toBe(
      'lease_call_denied 403: an attendee does not take "resource".',
    );
    // A name can read like another address next to the real one.
    expect(guests([{ email: "hr@example.com", displayName: "ceo@example.com" }])).toBe(
      'lease_call_denied 403: an attendee does not take "displayName".',
    );
    expect(guests([{ email: "hr@example.com", optional: true }])).toBe("no error");
  });

  it("deletes only an event with a plain id", () => {
    const call = prepare("DELETE", `${events}/*`);
    expect(refusal(() => authorize(call, "DELETE", `${events}/a.b`))).toBe(
      "lease_call_denied 403: The address does not fit the confirmed call.",
    );
  });

  it("needs a body for a write that takes one", () => {
    expect(refusal(() => prepare("POST", chat))).toBe(
      "lease_call_denied 403: the call needs a body.",
    );
    expect(prepare("DELETE", `${events}/*`).bodies).toBeUndefined();
    expect(prepare("POST", trash("*")).bodies).toBeUndefined();
  });

  it("refuses in the run a stored write without a body template", () => {
    expect(
      refusal(() => authorize({ method: "POST", url: chat, dailyLimit: 10 }, "POST", chat)),
    ).toBe("lease_call_denied 403: The confirmed template no longer fits the list.");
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
});
