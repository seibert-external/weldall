import { describe, expect, it } from "vitest";
import { signedInPath } from "../src/lib/login-return";
import { safeReturnTo } from "../src/server/auth/login-service";

const after = (search: string) => signedInPath(new URLSearchParams(search));

describe("return after login", () => {
  it("leads from the login page back to the same connection setup", () => {
    const login = "/login?setup=cm4-a_1";
    expect(safeReturnTo(login)).toBe(login);
    expect(after(login.split("?")[1]!)).toBe("/connections/setup/cm4-a_1");
  });

  it.each(["https://evil.example", "//evil.example", "../../admin", "a/b", "a?b", ""])(
    "goes home for the setup id %j",
    (id) => expect(after(new URLSearchParams({ setup: id }).toString())).toBe("/"),
  );

  it("leads from the login page back to the same request of an agent service", () => {
    const request = `${"eyJ-_a".repeat(990)}.${"b".repeat(20)}.${"c".repeat(30)}`;
    const login = `/login?delegation=${request}`;
    expect(safeReturnTo(login)).toBe(login);
    expect(after(login.split("?")[1]!)).toBe(`/delegations/start?request=${request}`);
  });

  it.each([
    "https://evil.example",
    "//evil.example",
    "../../admin",
    "a.b",
    "a.b.c.d",
    "a.b.c&setup=x",
    "a.b.c#x",
    "a.b.c\n",
    "a.b.%2f",
    "",
  ])("goes home for the agent request %j", (request) =>
    expect(after(new URLSearchParams({ delegation: request }).toString())).toBe("/"),
  );

  it("goes home for an agent request longer than any that Weldall opens", () => {
    expect(after(`delegation=a.b.${"c".repeat(5_996)}`)).toMatch(/^\/delegations\/start\?/);
    expect(after(`delegation=a.b.${"c".repeat(5_997)}`)).toBe("/");
  });

  it("keeps OAuth requests and the plain login as they were", () => {
    expect(after("client_id=weldall-cli&state=s")).toBe(
      "/api/auth/oauth2/authorize?client_id=weldall-cli&state=s",
    );
    expect(after("")).toBe("/");
  });
});
