import { describe, expect, it } from "vitest";
import {
  InstallationEnvironmentError,
  readInstallationEnvironment,
} from "../src/server/auth/installation-environment";

const complete = {
  WELDALL_INSTALL_ADMIN_EMAIL: " Admin@Example.com ",
  WELDALL_INSTALL_OIDC_ISSUER:
    "https://login.microsoftonline.com/0b5e7c3a-1d2f-4e6a-9b8c-7d6e5f4a3b2c/v2.0",
  WELDALL_INSTALL_OIDC_CLIENT_ID: "client",
  WELDALL_INSTALL_OIDC_CLIENT_SECRET: "super-secret-value",
};
function failure(env: NodeJS.ProcessEnv) {
  try {
    readInstallationEnvironment(env);
  } catch (error) {
    expect(error).toBeInstanceOf(InstallationEnvironmentError);
    return error as InstallationEnvironmentError;
  }
  throw new Error("expected failure");
}

describe("readInstallationEnvironment", () => {
  it("does nothing when no variable is set", () => {
    expect(
      readInstallationEnvironment({ WELDALL_INSTALL_OIDC_CLIENT_SECRET: " " }),
    ).toBeUndefined();
  });
  it("builds the provider with the /setup defaults", () => {
    expect(
      readInstallationEnvironment({
        ...complete,
        WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS: "example.com, Example.org",
      }),
    ).toEqual({
      adminEmail: "admin@example.com",
      config: {
        name: "login.microsoftonline.com",
        buttonLabel: "Continue with SSO",
        buttonColor: "#2563eb",
        sortOrder: 0,
        issuer: complete.WELDALL_INSTALL_OIDC_ISSUER,
        clientId: "client",
        clientSecret: "super-secret-value",
        tokenEndpointAuthMethod: "client_secret_basic",
        scopes: ["openid", "profile", "email"],
        allowedEmailDomains: ["example.com", "example.org"],
        requireLoginPermission: false,
      },
    });
  });
  it.each([
    ["true", true],
    ["false", false],
    [" ", false],
  ])("reads the login permission rule from %j", (value, expected) => {
    const environment = { ...complete, WELDALL_INSTALL_OIDC_REQUIRE_LOGIN_PERMISSION: value };
    expect(readInstallationEnvironment(environment)?.config.requireLoginPermission).toBe(expected);
  });
  it.each(["1", "yes", "TRUE"])("rejects %j as login permission rule", (value) => {
    expect(
      failure({ ...complete, WELDALL_INSTALL_OIDC_REQUIRE_LOGIN_PERMISSION: value }).variables,
    ).toEqual(["WELDALL_INSTALL_OIDC_REQUIRE_LOGIN_PERMISSION"]);
  });
  it("names every missing or invalid variable and never its value", () => {
    const error = failure({
      WELDALL_INSTALL_ADMIN_EMAIL: "not-an-email",
      WELDALL_INSTALL_OIDC_ISSUER: "http://id.example.com",
      WELDALL_INSTALL_OIDC_CLIENT_SECRET: "super-secret-value",
      WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS: "*.example.com",
    });
    expect(error.variables).toEqual([
      "WELDALL_INSTALL_ADMIN_EMAIL",
      "WELDALL_INSTALL_OIDC_ISSUER",
      "WELDALL_INSTALL_OIDC_CLIENT_ID",
      "WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS",
    ]);
    expect(error.message).not.toMatch(/super-secret-value|not-an-email|example\.com/);
  });
  it("rejects an admin email outside the allowed domains", () => {
    expect(
      failure({ ...complete, WELDALL_INSTALL_OIDC_ALLOWED_EMAIL_DOMAINS: "example.org" }).variables,
    ).toEqual(["WELDALL_INSTALL_ADMIN_EMAIL"]);
  });
  it.each([
    "https://login.microsoftonline.com/common/v2.0",
    "https://login.microsoftonline.com/organizations/v2.0",
    "https://login.microsoftonline.com/consumers/v2.0",
    "https://login.microsoftonline.com/0b5e7c3a-1d2f-4e6a-9b8c-7d6e5f4a3b2c/",
  ])("rejects the Entra issuer %s that is not tenant-bound v2.0", (issuer) => {
    expect(failure({ ...complete, WELDALL_INSTALL_OIDC_ISSUER: issuer }).variables).toEqual([
      "WELDALL_INSTALL_OIDC_ISSUER",
    ]);
  });
});
