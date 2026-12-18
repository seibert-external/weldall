import { describe, expect, it } from "vitest";
import { fitsLeaseBody, type StoredLeaseCall } from "../src/server/connectors/core/lease-calls";
import { leaseRules, type LeaseWrite } from "../src/server/connectors/core/lease-policy";
import { ConnectorError } from "../src/server/connectors/errors";

const chat = { text: "${ .msg }" };
const sheet = {
  valueInputOption: "RAW",
  data: [{ range: "Offboarding!F2:F200", values: "${ .flags }" }],
};
const sheetBody = (values: unknown) => ({
  valueInputOption: "RAW",
  data: [{ range: "Offboarding!F2:F200", values }],
});
const sheetLists = ["data[].values"];

describe("fitsLeaseBody", () => {
  it("fills a free place with text, a number or a truth value", () => {
    for (const text of ["hi", 5, true]) expect(fitsLeaseBody([chat], { text })).toBe(true);
  });

  it.each([
    ["null", { text: null }],
    ["an object", { text: { a: 1 } }],
    ["a list", { text: ["a"] }],
    ["cardsV2", { text: "hi", cardsV2: [] }],
    ["{}", {}],
    ["__proto__", JSON.parse('{"__proto__":{"x":1},"text":"a"}')],
    ["[]", []],
    ['"hi"', "hi"],
  ])("refuses %s", (_name, body) => {
    expect(fitsLeaseBody([chat], body)).toBe(false);
  });

  it("refuses a number JSON cannot write back, alone or in a list", () => {
    expect(fitsLeaseBody([chat], JSON.parse('{"text":1e400}'))).toBe(false);
    expect(fitsLeaseBody([sheet], sheetBody(JSON.parse("[[1e400]]")), sheetLists)).toBe(false);
  });

  it("lets a free place hold a list of two levels only where lists names it", () => {
    for (const values of [[["TRUE"], ["FALSE"]], [[1, true, "x"]], "x"])
      expect(fitsLeaseBody([sheet], sheetBody(values), sheetLists)).toBe(true);
    for (const values of [[[["x"]]], [[{ a: 1 }]], [[null]]])
      expect(fitsLeaseBody([sheet], sheetBody(values), sheetLists)).toBe(false);
    expect(fitsLeaseBody([sheet], sheetBody([["x"]]))).toBe(false);
  });

  it("keeps fixed values and the length of a list", () => {
    expect(
      fitsLeaseBody([sheet], { ...sheetBody("x"), valueInputOption: "USER_ENTERED" }, sheetLists),
    ).toBe(false);
    expect(
      fitsLeaseBody(
        [sheet],
        { valueInputOption: "RAW", data: [{ range: "Andere!A1", values: "x" }] },
        sheetLists,
      ),
    ).toBe(false);
    const entry = { range: "Offboarding!F2:F200", values: "x" };
    expect(
      fitsLeaseBody([sheet], { valueInputOption: "RAW", data: [entry, entry] }, sheetLists),
    ).toBe(false);
  });

  it("fits when one of several templates fits, never without a template", () => {
    expect(fitsLeaseBody([sheet, chat], { text: "hi" })).toBe(true);
    expect(fitsLeaseBody([], { text: "hi" })).toBe(false);
  });
});

const chatUrl = "https://chat.googleapis.com/v1/spaces/{fixed}/messages";
const sheetUrl = "https://sheets.googleapis.com/v4/spreadsheets/{fixed}/values:batchUpdate";
const eventUrl = "https://www.googleapis.com/calendar/v3/calendars/{fixed}/events";
const jira = "https://api.atlassian.com/ex/jira/c1/rest/api/3";
const jiraId = /^([A-Z][A-Z0-9_]*-[1-9][0-9]*|[1-9][0-9]*)$/;
const writes: LeaseWrite[] = [
  { method: "POST", url: chatUrl, mentions: true, about: "Everyone in the space." },
  {
    method: "POST",
    url: sheetUrl,
    required: { valueInputOption: "RAW" },
    fixed: ["data[].range"],
    lists: ["data[].values"],
    about: "Everyone with access to the spreadsheet.",
  },
  { method: "POST", url: eventUrl, fixed: ["attendees"], about: "The calendar's readers." },
  {
    method: "POST",
    url: "https://api.atlassian.com/ex/jira/{fixed}/rest/api/3/issue/{id}/comment",
    ids: jiraId,
    fixed: ["visibility", "update"],
    mentions: true,
    about: "Everyone who sees the issue.",
    any: "any issue the person can see",
    link: (url) => url,
  },
  {
    method: "DELETE",
    url: "https://www.googleapis.com/calendar/v3/calendars/{fixed}/events/{id}",
    ids: /^[A-Za-z0-9_-]{1,1024}$/,
    about: "The calendar's readers.",
  },
];
const hasMention = (value: unknown) => JSON.stringify(value).includes("<users/");
const rules = leaseRules({ writes, hasMention });

const call = (method: string, url: string, bodies?: unknown[]) => ({
  method,
  url,
  dailyLimit: 10,
  ...(bodies ? { bodies } : {}),
});
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (!(error instanceof ConnectorError)) throw error;
    return `${error.code} ${error.status}: ${error.message}`;
  }
  return "no error";
};
const space = "https://chat.googleapis.com/v1/spaces/AAAA/messages";
const sheetAt = "https://sheets.googleapis.com/v4/spreadsheets/S1/values:batchUpdate";
const event = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

describe("leaseRules prepareCall", () => {
  it("wants the space fixed and stores a chat message with its mention rule", () => {
    expect(
      refusal(() => rules.prepareCall(call("POST", chatUrl.replace("{fixed}", "*"), [chat]))),
    ).toMatch(/^lease_call_denied 403: the space must be fixed/);
    expect(rules.prepareCall(call("POST", space, [{ text: "${ .m }" }]))).toEqual({
      method: "POST",
      url: space,
      dailyLimit: 10,
      bodies: [{ text: "${ .m }" }],
      mentions: true,
    });
  });

  it("holds a spreadsheet write to RAW and a fixed range", () => {
    const data = [{ range: "Offboarding!F2:F200", values: "${ .flags }" }];
    for (const body of [
      { data },
      { valueInputOption: "${ .o }", data },
      { valueInputOption: "RAW", data: [{ range: "${ .r }", values: "${ .flags }" }] },
    ])
      expect(refusal(() => rules.prepareCall(call("POST", sheetAt, [body])))).toMatch(
        /^lease_call_denied 403: /,
      );
    expect(rules.prepareCall(call("POST", sheetAt, [sheet]))).toEqual({
      method: "POST",
      url: sheetAt,
      dailyLimit: 10,
      bodies: [sheet],
      lists: ["data[].values"],
    });
  });

  it("holds the attendees of an event fixed", () => {
    expect(
      refusal(() =>
        rules.prepareCall(call("POST", event, [{ attendees: [{ email: "${ .x }" }] }])),
      ),
    ).toMatch(/^lease_call_denied 403: /);
    const fixed = { summary: "${ .s }", attendees: [{ email: "a@example.com" }] };
    expect(rules.prepareCall(call("POST", event, [fixed]))).toEqual({
      method: "POST",
      url: event,
      dailyLimit: 10,
      bodies: [fixed],
    });
  });

  it("refuses what is not on the list", () => {
    expect(
      refusal(() =>
        rules.prepareCall(
          call("POST", "https://sheets.googleapis.com/v4/spreadsheets/X:batchUpdate", [sheet]),
        ),
      ),
    ).toMatch(/^lease_call_denied 403: .*not on the list of writes/);
    expect(refusal(() => rules.prepareCall(call("PATCH", space, [chat])))).toMatch(
      /^lease_call_denied 403: /,
    );
    expect(refusal(() => rules.prepareCall(call("GET", `${jira}/myself?expand=groups`)))).toMatch(
      /^lease_call_denied 403: /,
    );
    expect(rules.prepareCall(call("GET", `${jira}/issue/*`))).toEqual({
      method: "GET",
      url: `${jira}/issue/*`,
      dailyLimit: 10,
    });
  });

  it("stores the rule for the issue a comment goes to, and refuses a fixed non-issue", () => {
    const comment = { body: "${ .text }" };
    for (const issue of ["*", "ABC-*"])
      expect(rules.prepareCall(call("POST", `${jira}/issue/${issue}/comment`, [comment]))).toEqual({
        method: "POST",
        url: `${jira}/issue/${issue}/comment`,
        dailyLimit: 10,
        bodies: [comment],
        ids: jiraId.source,
        mentions: true,
      });
    expect(
      refusal(() => rules.prepareCall(call("POST", `${jira}/issue/bulk/comment`, [comment]))),
    ).toMatch(/^lease_call_denied 403: /);
  });

  it("describes a call from its entry", () => {
    const url = `${jira}/issue/*/comment`;
    expect(rules.describeCall!(rules.prepareCall(call("POST", url)))).toEqual({
      about: "Everyone who sees the issue.",
      any: "any issue the person can see",
      link: url,
    });
  });
});

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (body: Uint8Array | undefined) => body && new TextDecoder().decode(body);
const authorize = (
  stored: StoredLeaseCall,
  method: string,
  url: string,
  body?: Uint8Array,
  use = rules,
) => use.authorizeRequest({ call: stored, method, body, upstreamUrl: new URL(url) });

describe("leaseRules keys", () => {
  const keyed = leaseRules({
    writes: writes.map((write) =>
      write.url === chatUrl
        ? { ...write, keys: ["text"] }
        : write.url === eventUrl
          ? { ...write, keys: [] }
          : write,
    ),
    hasMention,
  });

  it("refuses a template with a top-level key the entry does not list, naming it", () => {
    expect(refusal(() => keyed.prepareCall(call("POST", space, [{ ...chat, cardsV2: [] }])))).toBe(
      "lease_call_denied 403: the body does not take cardsV2.",
    );
    expect(keyed.prepareCall(call("POST", space, [chat])).bodies).toEqual([chat]);
  });

  it("takes no body where keys is empty", () => {
    for (const body of [{}, { summary: "x" }])
      expect(refusal(() => keyed.prepareCall(call("POST", event, [body])))).toBe(
        "lease_call_denied 403: the call takes no body.",
      );
    expect(keyed.prepareCall(call("POST", event))).toEqual({
      method: "POST",
      url: event,
      dailyLimit: 10,
    });
  });

  it("refuses in the run a stored template with a key the entry no longer lists", () => {
    const stored = rules.prepareCall(call("POST", space, [{ ...chat, cardsV2: "${ .c }" }]));
    expect(
      refusal(() =>
        keyed.authorizeRequest({
          call: stored,
          method: "POST",
          body: new TextEncoder().encode('{"text":"a","cardsV2":"b"}'),
          upstreamUrl: new URL(space),
        }),
      ),
    ).toBe("lease_call_denied 403: The confirmed template no longer fits the list.");
  });

  it("leaves an entry without keys as it was", () => {
    const body = { ...chat, cardsV2: "${ .c }" };
    expect(rules.prepareCall(call("POST", space, [body])).bodies).toEqual([body]);
  });
});

describe("leaseRules authorizeRequest", () => {
  const message = () => rules.prepareCall(call("POST", space, [{ text: "${ .m }" }]));

  it("allows a comment only on an issue key or number", () => {
    const comment = rules.prepareCall(
      call("POST", `${jira}/issue/*/comment`, [{ body: "${ .t }" }]),
    );
    const body = bytes('{"body":"hi"}');
    for (const issue of ["ABC-12", "10001"])
      expect(text(authorize(comment, "POST", `${jira}/issue/${issue}/comment`, body))).toBe(
        '{"body":"hi"}',
      );
    expect(refusal(() => authorize(comment, "POST", `${jira}/issue/bulk/comment`, body))).toBe(
      "lease_call_denied 403: The address does not fit the confirmed call.",
    );
  });

  it("forwards the parsed body, not the bytes it got", () => {
    expect(text(authorize(message(), "POST", space, bytes('{"text":"a","text":"b"}')))).toBe(
      '{"text":"b"}',
    );
    const limit = rules.prepareCall(call("POST", space, [{ limit: 50 }]));
    expect(text(authorize(limit, "POST", space, bytes('{"limit":5e1}')))).toBe('{"limit":50}');
    expect(refusal(() => authorize(message(), "POST", space, new Uint8Array([0xff])))).toBe(
      "lease_call_denied 403: The body does not fit the confirmed template.",
    );
  });

  it("forwards no body for a DELETE", () => {
    const url = "https://www.googleapis.com/calendar/v3/calendars/primary/events/*";
    const remove = rules.prepareCall(call("DELETE", url));
    const at = url.replace("*", "abc123");
    expect(authorize(remove, "DELETE", at)).toBeUndefined();
    expect(refusal(() => authorize(remove, "DELETE", at, bytes("{}")))).toBe(
      "lease_call_denied 403: The body does not fit the confirmed template.",
    );
  });

  it("refuses a stored * where the entry now wants a fixed segment", () => {
    const remove = rules.prepareCall(
      call("DELETE", "https://www.googleapis.com/calendar/v3/calendars/primary/events/*"),
    );
    const stricter = leaseRules({
      writes: writes.map((write) =>
        write.method === "DELETE" ? { ...write, url: write.url.replace("{id}", "{fixed}") } : write,
      ),
      hasMention,
    });
    const at = "https://www.googleapis.com/calendar/v3/calendars/primary/events/abc123";
    expect(refusal(() => authorize(remove, "DELETE", at, undefined, stricter))).toBe(
      "lease_call_denied 403: The lease allows a write that is no longer on the list.",
    );
  });

  it("refuses a write taken off the list", () => {
    const shorter = leaseRules({ writes: writes.slice(1), hasMention });
    expect(refusal(() => authorize(message(), "POST", space, bytes('{"text":"a"}'), shorter))).toBe(
      "lease_call_denied 403: The lease allows a write that is no longer on the list.",
    );
  });

  it("refuses a list where the entry no longer names lists", () => {
    const values = rules.prepareCall(call("POST", sheetAt, [sheet]));
    const withoutLists = leaseRules({
      writes: writes.map(({ lists: _lists, ...write }) => write),
      hasMention,
    });
    expect(
      refusal(() =>
        authorize(values, "POST", sheetAt, bytes(JSON.stringify(sheetBody([["x"]]))), withoutLists),
      ),
    ).toBe("lease_call_denied 403: The body does not fit the confirmed template.");
  });

  it("refuses a mention when only the stored call names mentions", () => {
    const withoutMentions = leaseRules({
      writes: writes.map(({ mentions: _mentions, ...write }) => write),
      hasMention,
    });
    expect(
      refusal(() =>
        authorize(message(), "POST", space, bytes('{"text":"<users/all>"}'), withoutMentions),
      ),
    ).toBe("lease_call_denied 403: The body holds a mention.");
  });

  it("refuses a stored template that the entry has since made stricter", () => {
    const loose: StoredLeaseCall = {
      method: "POST",
      url: sheetAt,
      dailyLimit: 10,
      bodies: [{ ...sheet, valueInputOption: "${ .o }" }],
      lists: ["data[].values"],
    };
    expect(
      refusal(() => authorize(loose, "POST", sheetAt, bytes(JSON.stringify(sheetBody("x"))))),
    ).toBe("lease_call_denied 403: The confirmed template no longer fits the list.");
  });
});
