import { describe, expect, it } from "vitest";
import {
  InstallationEnvironmentError,
  readInstallationEnvironment,
} from "../src/server/auth/installation-environment";
import { readInstallationConnectors } from "../src/server/connectors/installation";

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
      },
    });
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
  describe("WELDALL_INSTALL_CONNECTORS", () => {
    const google = {
      key: "google",
      name: "Google",
      type: "google",
      enabled: true,
      envelopeProvider: "LOCAL_ENV",
      requiredScopes: ["weldall:login"],
      provider: {
        clientId: "central.apps.googleusercontent.com",
        allowedScopes: [
          "https://www.googleapis.com/auth/drive.readonly",
          "https://www.googleapis.com/auth/gmail.readonly",
        ],
        defaultScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      },
      secrets: { clientSecret: "central-secret-value" },
    };
    it("parses connectors with their write-only secrets", () => {
      const { secrets, ...config } = google;
      expect(
        readInstallationConnectors({ WELDALL_INSTALL_CONNECTORS: JSON.stringify([google]) }),
      ).toEqual([{ config, secrets }]);
    });
    it.each([
      ["malformed JSON", "[{"],
      ["a missing secret", JSON.stringify([{ ...google, secrets: undefined }])],
      ["an unknown field", JSON.stringify([{ ...google, extra: true }])],
      ["an unknown provider", JSON.stringify([{ ...google, type: "other" }])],
      ["a duplicate key", JSON.stringify([google, google])],
      [
        "a scope outside the catalog",
        JSON.stringify([
          { ...google, provider: { ...google.provider, allowedScopes: ["https://evil"] } },
        ]),
      ],
    ])("names the variable for %s and never its value", (_case, value) => {
      let error: InstallationEnvironmentError | undefined;
      try {
        readInstallationConnectors({ WELDALL_INSTALL_CONNECTORS: value });
      } catch (caught) {
        error = caught as InstallationEnvironmentError;
      }
      expect(error).toBeInstanceOf(InstallationEnvironmentError);
      expect(error!.message).not.toMatch(/central|super-secret/);
      expect(error!.variables).toEqual(["WELDALL_INSTALL_CONNECTORS"]);
      expect(error.message).not.toMatch(/central|super-secret/);
    });
    it("only seeds together with the installation", () => {
      expect(failure({ WELDALL_INSTALL_CONNECTORS: JSON.stringify([google]) }).variables).toContain(
        "WELDALL_INSTALL_ADMIN_EMAIL",
      );
    });
  });
});
