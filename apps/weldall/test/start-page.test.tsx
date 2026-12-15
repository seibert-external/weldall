import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  redirect: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("../src/server/auth/auth", () => ({
  auth: {
    api: { getSession: async () => ({ user: { id: "u1", email: "holder@example.com" } }) },
  },
}));
vi.mock("../src/server/auth/login-service", () => ({ installationCompleted: async () => true }));
vi.mock("../src/server/branding", () => ({
  getEffectiveCliLogoUrls: async () => ({ light: null, dark: null }),
}));
vi.mock("../src/server/onboarding/state", () => ({ onboardingState: async () => mocks.state }));
vi.mock("../src/app/_components/directory-menu", () => ({
  directoryMenu: async () => ({ isAdmin: false, canViewStatistics: false }),
}));
vi.mock("../src/app/_components/directory-user-menu", () => ({ DirectoryUserMenu: () => null }));

import Home from "../src/app/page";
import StartPage from "../src/app/start/page";

const consentUrl = "https://login.microsoftonline.com/common/adminconsent?client_id=abc";
const base = {
  isAdmin: false,
  connectors: [],
  missingProviders: [],
  clientSignedIn: false,
  done: false,
};

describe("start page", () => {
  beforeEach(() => {
    mocks.redirect.mockReset();
    mocks.redirect.mockImplementation((to: string) => {
      throw new Error(`redirect ${to}`);
    });
  });

  it("offers an administrator the admin consent link for a Microsoft connector not in use", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      connectors: [
        {
          key: "ms",
          name: "Microsoft 365",
          type: "microsoft",
          enabled: true,
          inUse: false,
          connectedByMe: false,
          adminConsentUrl: consentUrl,
        },
      ],
      missingProviders: [{ type: "google", callbackUrl: "https://w.example.com/cb/google" }],
    };
    const html = renderToStaticMarkup(await StartPage());
    expect(html).toContain("Connect your systems");
    expect(html).toContain("Grant admin consent");
    expect(html).toContain(consentUrl.replace(/&/g, "&amp;"));
    expect(html).toContain("Connect another system");
    expect(html).toContain("https://w.example.com/cb/google");
  });

  it("shows the Atlassian allowlist origin with the admin link", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      connectors: [
        {
          key: "at",
          name: "Atlassian",
          type: "atlassian-mcp",
          enabled: true,
          inUse: false,
          connectedByMe: false,
          allowlistOrigin: "https://w.example.com",
        },
      ],
    };
    const html = renderToStaticMarkup(await StartPage());
    expect(html).toContain("Allow this Weldall in Atlassian");
    expect(html).toContain("<code>https://w.example.com</code>");
    expect(html).toContain('href="https://admin.atlassian.com"');
  });

  it("lists every missing provider by its friendly label for an admin with no connectors", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      missingProviders: [
        { type: "atlassian-mcp", callbackUrl: "https://w.example.com/cb/atlassian-mcp" },
        { type: "microsoft", callbackUrl: "https://w.example.com/cb/microsoft" },
        { type: "google", callbackUrl: "https://w.example.com/cb/google" },
      ],
    };
    const html = renderToStaticMarkup(await StartPage());
    expect(html).toContain("Connect another system");
    for (const label of ["Atlassian (Rovo MCP)", "Microsoft 365", "Google Workspace"]) {
      expect(html).toContain(`<strong>${label}</strong>`);
    }
    expect(html).not.toContain("<strong>atlassian-mcp</strong>");
    expect(html).not.toContain("Connect your accounts");
  });

  it("shows an admin with only a disabled connector no connector rows and no accounts step", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      connectors: [
        {
          key: "ms",
          name: "Hidden Microsoft",
          type: "microsoft",
          enabled: false,
          inUse: false,
          connectedByMe: false,
          adminConsentUrl: consentUrl,
        },
      ],
    };
    const html = renderToStaticMarkup(await StartPage());
    expect(html).not.toContain("Hidden Microsoft");
    expect(html).not.toContain("Grant admin consent");
    expect(html).not.toContain("Connect your accounts");
  });

  it("hides every admin row from a non-admin", async () => {
    mocks.state = {
      ...base,
      connectors: [
        { key: "ms", name: "Microsoft 365", type: "microsoft", enabled: true, connectedByMe: true },
      ],
    };
    const html = renderToStaticMarkup(await StartPage());
    expect(html).not.toContain("Connect your systems");
    expect(html).not.toContain("login.microsoftonline.com");
    expect(html).not.toContain("Connect another system");
    expect(html).toContain("What is on my calendar this week?");
  });

  it("tells non-admins their admin is connecting the systems when none is enabled", async () => {
    mocks.state = base;
    expect(renderToStaticMarkup(await StartPage())).toContain(
      "Your admin is connecting your company&#x27;s systems.",
    );
  });

  it("says the admin provides the app without a download URL, and links it with one", async () => {
    mocks.state = base;
    expect(renderToStaticMarkup(await StartPage())).toContain(
      "Your admin provides the Weldall app.",
    );
    mocks.state = { ...base, downloadUrl: "https://dl.example.com/app" };
    const html = renderToStaticMarkup(await StartPage());
    expect(html).toContain('href="https://dl.example.com/app"');
    expect(html).not.toContain("Your admin provides the Weldall app.");
  });
});

describe("home redirect", () => {
  beforeEach(() => {
    mocks.redirect.mockReset();
    mocks.redirect.mockImplementation((to: string) => {
      throw new Error(`redirect ${to}`);
    });
  });

  it.each([
    [true, "/skills"],
    [false, "/start"],
  ])("done=%s goes to %s", async (done, target) => {
    mocks.state = { ...base, done };
    await expect(Home()).rejects.toThrow("redirect");
    expect(mocks.redirect).toHaveBeenCalledWith(target);
  });
});
