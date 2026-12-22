import { describe, expect, it } from "vitest";
import { fitsLeaseBody, type StoredLeaseCall } from "../src/server/connectors/core/lease-calls";
import {
  leaseRules,
  type LeaseRead,
  type LeaseWrite,
} from "../src/server/connectors/core/lease-policy";
import type { ConnectorProvider } from "../src/server/connectors/provider";
import { atlassianProvider } from "../src/server/connectors/providers/atlassian";
import {
  atlassianLeaseReads,
  atlassianLeaseWrites,
} from "../src/server/connectors/providers/atlassian/leases";
import { googleProvider } from "../src/server/connectors/providers/google";
import {
  googleLeaseReads,
  googleLeaseWrites,
} from "../src/server/connectors/providers/google/leases";
import { microsoftProvider } from "../src/server/connectors/providers/microsoft";
import {
  microsoftLeaseReads,
  microsoftLeaseWrites,
} from "../src/server/connectors/providers/microsoft/leases";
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
const example = "https://api.example.com/v1";
// Google's list has no `{id}` that takes a fixed prefix such as `ABC-*`.
const comment: LeaseWrite = {
  method: "POST",
  url: `${example}/items/{id}/comments`,
  ids: /^([A-Z][A-Z0-9_]*-[1-9][0-9]*|[1-9][0-9]*)$/,
  keys: ["body"],
  action: "Comment on items",
  about: "Everyone who sees the item.",
  places: ["Item"],
  target: "Item",
  any: "any item the person can see",
  link: (url) => url,
};
const writes = [...googleLeaseWrites, comment];
const rules = leaseRules(writes);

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
const events = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

describe("leaseRules prepareCall", () => {
  it("wants the space fixed and stores a chat message", () => {
    expect(
      refusal(() => rules.prepareCall(call("POST", chatUrl.replace("{fixed}", "*"), [chat]))),
    ).toBe("lease_call_denied 403: the call is not on the list of writes.");
    expect(rules.prepareCall(call("POST", space, [{ text: "${ .m }" }]))).toEqual({
      method: "POST",
      url: space,
      dailyLimit: 10,
      bodies: [{ text: "${ .m }" }],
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
    expect(refusal(() => rules.prepareCall(call("GET", `${example}/me?expand=groups`)))).toMatch(
      /^lease_call_denied 403: /,
    );
    expect(rules.prepareCall(call("GET", `${example}/items/*`))).toEqual({
      method: "GET",
      url: `${example}/items/*`,
      dailyLimit: 10,
    });
  });

  it("takes * for the item a comment goes to, and refuses a fixed non-item", () => {
    const body = { body: "${ .text }" };
    for (const item of ["*", "ABC-*"])
      expect(rules.prepareCall(call("POST", `${example}/items/${item}/comments`, [body]))).toEqual({
        method: "POST",
        url: `${example}/items/${item}/comments`,
        dailyLimit: 10,
        bodies: [body],
      });
    expect(
      refusal(() => rules.prepareCall(call("POST", `${example}/items/bulk/comments`, [body]))),
    ).toMatch(/^lease_call_denied 403: /);
  });

  it("describes a call from its entry", () => {
    const url = `${example}/items/*/comments`;
    expect(
      rules.describeCall!(rules.prepareCall(call("POST", url, [{ body: "${ .t }" }]))),
    ).toEqual({
      action: "Comment on items",
      about: "Everyone who sees the item.",
      places: [{ label: "Item", value: "*", target: true }],
      any: "any item the person can see",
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

describe("the descriptions of every provider", () => {
  const entries: (LeaseWrite | LeaseRead)[] = [
    ...googleLeaseWrites,
    ...googleLeaseReads,
    ...atlassianLeaseWrites,
    ...atlassianLeaseReads,
    ...microsoftLeaseWrites,
    ...microsoftLeaseReads,
  ];

  it.each(entries)("label every place of $url, or show it elsewhere", (entry) => {
    const places = entry.places ?? [];
    expect(entry.action).toMatch(/^[A-Z]/);
    expect(places).toHaveLength(entry.url.match(/\{(fixed|id)\}/g)?.length ?? 0);
    // Only the site, which stands under the account.
    places.forEach((label, index) => {
      if (!label)
        expect(entry.url.split(/\{(?:fixed|id)\}/)[index]).toMatch(/\/ex\/(jira|confluence)\/$/);
    });
    // The page shows these words where a whole place is computed.
    if (entry.url.includes("{id}")) expect(entry.any).toMatch(/^any /);
    if (entry.target) expect(places).toContain(entry.target);
    expect(Boolean(entry.link ?? entry.name)).toBe(Boolean(entry.target));
  });

  const leasesOf = (provider: Pick<ConnectorProvider, "leases">) => provider.leases!;
  const read = (url: string) => ({ method: "GET", url, dailyLimit: 1 });

  it("describe a read at its exact address only, and show a place decoded once", () => {
    const sheet = "https://sheets.googleapis.com/v4/spreadsheets/S1/values";
    expect(
      leasesOf(googleProvider).describeCall(read(`${sheet}/Offene%20Punkte!A%2A`)),
    ).toMatchObject({
      action: "Read cells in Google Sheets",
      link: "https://docs.google.com/spreadsheets/d/S1",
      places: [
        { label: "Spreadsheet", value: "S1", target: true },
        // Decoded, the fixed star would read as a place the automation computes.
        { label: "Cells", value: "Offene%20Punkte!A%2A", target: false },
      ],
    });
    expect(
      leasesOf(googleProvider).describeCall(read(`${sheet}/Offene%20Punkte!A1`)).places![1]!.value,
    ).toBe("Offene Punkte!A1");
    for (const [provider, url] of [
      [googleProvider, `${sheet}:batchGet`],
      [googleProvider, "https://www.googleapis.com/drive/v3/files/generateIds"],
      [microsoftProvider, "https://graph.microsoft.com/v1.0/me/messages/delta"],
      [atlassianProvider, "https://api.atlassian.com/ex/jira/site/rest/api/3/issue/picker"],
    ] as const)
      expect(leasesOf(provider).describeCall(read(url)).action).toBeUndefined();
  });

  it.each([
    [
      atlassianProvider,
      "https://api.atlassian.com/ex/confluence/site/wiki/api/v2/pages/7",
      "https://api.atlassian.com/ex/confluence/site/wiki/api/v2/pages/7",
      "title",
    ],
    [
      microsoftProvider,
      "https://graph.microsoft.com/v1.0/teams/t/channels/19%3Aa@thread.tacv2/messages",
      "https://graph.microsoft.com/v1.0/teams/t/channels/19%3Aa@thread.tacv2",
      "displayName",
    ],
  ])("look up the name of %#", (provider, url, address, path) => {
    const lookup = leasesOf(provider).lookupName(read(url));
    expect({ ...lookup, path: lookup?.path.join(".") }).toEqual({ url: address, path });
  });

  it("look up no other name", () => {
    expect(leasesOf(googleProvider).lookupName(read(events))).toBeUndefined();
    expect(
      leasesOf(microsoftProvider).lookupName(read("https://graph.microsoft.com/v1.0/me")),
    ).toBeUndefined();
  });
});

describe("leaseRules authorizeRequest", () => {
  const message = () => rules.prepareCall(call("POST", space, [{ text: "${ .m }" }]));

  it("allows a comment only on an item key or number", () => {
    const stored = rules.prepareCall(
      call("POST", `${example}/items/*/comments`, [{ body: "${ .t }" }]),
    );
    const body = bytes('{"body":"hi"}');
    for (const item of ["ABC-12", "10001"])
      expect(text(authorize(stored, "POST", `${example}/items/${item}/comments`, body))).toBe(
        '{"body":"hi"}',
      );
    expect(refusal(() => authorize(stored, "POST", `${example}/items/bulk/comments`, body))).toBe(
      "lease_call_denied 403: The address does not fit the confirmed call.",
    );
  });

  it("forwards the parsed body, not the bytes it got", () => {
    expect(text(authorize(message(), "POST", space, bytes('{"text":"a","text":"b"}')))).toBe(
      '{"text":"b"}',
    );
    const at = `${example}/items/1/comments`;
    const limit = rules.prepareCall(call("POST", at, [{ body: 50 }]));
    expect(text(authorize(limit, "POST", at, bytes('{"body":5e1}')))).toBe('{"body":50}');
    expect(refusal(() => authorize(message(), "POST", space, new Uint8Array([0xff])))).toBe(
      "lease_call_denied 403: The body does not fit the confirmed template.",
    );
  });

  it("forwards no body for a DELETE", () => {
    const url = `${events}/*`;
    const remove = rules.prepareCall(call("DELETE", url));
    const at = url.replace("*", "abc123");
    expect(authorize(remove, "DELETE", at)).toBeUndefined();
    expect(refusal(() => authorize(remove, "DELETE", at, bytes("{}")))).toBe(
      "lease_call_denied 403: The body does not fit the confirmed template.",
    );
  });

  it("refuses a stored * where the entry now wants a fixed segment", () => {
    const remove = rules.prepareCall(call("DELETE", `${events}/*`));
    const stricter = leaseRules(
      writes.map((write) =>
        write.method === "DELETE" ? { ...write, url: write.url.replace("{id}", "{fixed}") } : write,
      ),
    );
    expect(
      refusal(() => authorize(remove, "DELETE", `${events}/abc123`, undefined, stricter)),
    ).toBe("lease_call_denied 403: The lease allows a write that is no longer on the list.");
  });

  it("refuses a write taken off the list", () => {
    const shorter = leaseRules(writes.filter((write) => write.url !== chatUrl));
    expect(refusal(() => authorize(message(), "POST", space, bytes('{"text":"a"}'), shorter))).toBe(
      "lease_call_denied 403: The lease allows a write that is no longer on the list.",
    );
  });

  it("refuses in the run a stored template with a key the entry no longer lists", () => {
    const wider = leaseRules(
      writes.map((write) =>
        write.url === chatUrl ? { ...write, keys: ["text", "cardsV2"] } : write,
      ),
    );
    const stored = wider.prepareCall(call("POST", space, [{ ...chat, cardsV2: "${ .c }" }]));
    expect(
      refusal(() => authorize(stored, "POST", space, bytes('{"text":"a","cardsV2":"b"}'))),
    ).toBe("lease_call_denied 403: The confirmed template no longer fits the list.");
  });
});

describe("keys the file names", () => {
  const fieldsWrite: LeaseWrite = {
    method: "PATCH",
    url: `${example}/lists/{fixed}/items/{id}/fields`,
    ids: /^[1-9][0-9]{0,9}$/,
    keys: "named in the file",
    action: "Change entries",
    about: "Everyone who sees the list.",
    places: ["List", "Entry"],
    any: "any entry in this list",
  };
  const named = leaseRules([fieldsWrite]);
  const at = `${example}/lists/L1/items/*/fields`;
  const entry = `${example}/lists/L1/items/7/fields`;
  const template = { Status: "${ .status }", file: "fest" };

  it("takes every top-level key a template names, not only those spelled in the form's text", () => {
    expect(named.prepareCall(call("PATCH", at, [template]))).toEqual({
      method: "PATCH",
      url: at,
      dailyLimit: 10,
      bodies: [template],
    });
  });

  it("needs a body", () => {
    expect(refusal(() => named.prepareCall(call("PATCH", at)))).toBe(
      "lease_call_denied 403: the call needs a body.",
    );
  });

  it("holds a run to exactly the keys of the confirmed template", () => {
    const stored = named.prepareCall(call("PATCH", at, [template]));
    expect(
      text(authorize(stored, "PATCH", entry, bytes('{"Status":"erledigt","file":"fest"}'), named)),
    ).toBe('{"Status":"erledigt","file":"fest"}');
    for (const body of ['{"Status":"erledigt"}', '{"Status":"x","file":"fest","Owner":"y"}'])
      expect(refusal(() => authorize(stored, "PATCH", entry, bytes(body), named))).toBe(
        "lease_call_denied 403: The body does not fit the confirmed template.",
      );
  });

  it("matches the method PATCH only", () => {
    expect(refusal(() => named.prepareCall(call("POST", at, [template])))).toBe(
      "lease_call_denied 403: the call is not on the list of writes.",
    );
  });

  it("refuses in the run a stored template once the entry lists its keys again", () => {
    const stored = named.prepareCall(call("PATCH", at, [template]));
    const listed = leaseRules([{ ...fieldsWrite, keys: ["Status"] }]);
    expect(
      refusal(() =>
        authorize(stored, "PATCH", entry, bytes('{"Status":"x","file":"fest"}'), listed),
      ),
    ).toBe("lease_call_denied 403: The confirmed template no longer fits the list.");
  });
});
