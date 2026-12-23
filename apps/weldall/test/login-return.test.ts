import { describe, expect, it } from "vitest";
import { setupLoginPath, signedInPath } from "../src/lib/login-return";
import { safeReturnTo } from "../src/server/auth/login-service";

const after = (search: string) => signedInPath(new URLSearchParams(search));

describe("return after login", () => {
  it("leads from the login page back to the same connection setup", () => {
    const login = setupLoginPath("cm4-a_1");
    expect(safeReturnTo(login)).toBe(login);
    expect(after(login.split("?")[1]!)).toBe("/connections/setup/cm4-a_1");
  });

  it.each(["https://evil.example", "//evil.example", "../../admin", "a/b", "a?b", ""])(
    "goes home for the setup id %j",
    (id) => expect(after(new URLSearchParams({ setup: id }).toString())).toBe("/"),
  );

  it("keeps OAuth requests and the plain login as they were", () => {
    expect(after("client_id=weldall-cli&state=s")).toBe(
      "/api/auth/oauth2/authorize?client_id=weldall-cli&state=s",
    );
    expect(after("")).toBe("/");
  });
});
