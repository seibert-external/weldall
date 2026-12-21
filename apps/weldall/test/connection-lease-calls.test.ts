import { describe, expect, it } from "vitest";
import {
  isPlainAddress,
  matchLeaseCall,
  type StoredLeaseCall,
} from "../src/server/connectors/core/lease-calls";

const graph = "https://graph.microsoft.com/v1.0";
const sendMail = `${graph}/me/sendMail`;
const get = (url: string): StoredLeaseCall => ({
  method: "GET",
  url,
  dailyLimit: 6,
  queries: [{}],
});
const match = (call: StoredLeaseCall, method: string, url: string) =>
  matchLeaseCall([call], method, new URL(url));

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

describe("isPlainAddress", () => {
  it("takes one dot-atom address at an ordinary domain", () => {
    for (const address of ["first.last+tag@example.co.uk", "a!#$%&'*/=?^_`{|}~-@x-y.example"])
      expect(isPlainAddress(address)).toBe(true);
  });

  it("refuses comments, quotes, colons, backslashes and other forms", () => {
    for (const address of [
      "team@example.com(CEO)",
      "alice(comment)@example.com",
      "a:b@example.com",
      "alice@example.com:123",
      '"alice smith"@example.com',
      "alice\\x@example.com",
      ".alice@example.com",
      "alice..b@example.com",
      "alice@localhost",
      "alice@[192.0.2.1]",
      "a@example.com, b@example.com",
      // The Kelvin sign in place of K.
      "\u212Aasse@example.com",
    ])
      expect(isPlainAddress(address)).toBe(false);
  });
});
