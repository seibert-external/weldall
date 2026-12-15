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

import { WELDALL_ISSUER } from "../src/server/oauth/constants";
import Home from "../src/app/page";
import StartPage from "../src/app/start/page";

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

  const ms = {
    key: "ms",
    name: "Microsoft 365",
    type: "microsoft",
    enabled: true,
    usable: true,
    connectedByMe: false,
  };
  const render = async () => renderToStaticMarkup(await StartPage());

  it("leads with a copyable question for each usable system", async () => {
    mocks.state = {
      ...base,
      connectors: [ms, { ...ms, key: "at", name: "Atlassian", type: "atlassian-mcp" }],
    };
    const html = await render();
    expect(html).toContain("Ask Weldall about your own mail, calendar, Confluence and Jira.");
    expect(html.indexOf("What is on my calendar this week")).toBeLessThan(
      html.indexOf("Your next step"),
    );
    expect(html).toContain("Summarize what changed in Confluence this week.");
    expect(html).toContain('aria-label="Copy question"');
  });

  it("gives a person who is not signed in the download as the only primary action", async () => {
    mocks.state = { ...base, connectors: [ms], downloadUrl: "https://dl.example.com/app" };
    const html = await render();
    expect(html).toContain('href="https://dl.example.com/app"');
    expect(html.match(/data-variant="primary"/g)?.length).toBe(1);
    expect(html).toContain(new URL(WELDALL_ISSUER).host);
    expect(html).toContain('aria-label="Copy instance address"');
    expect(html).not.toContain("connect one account. One is enough");
  });

  it("asks a signed-in person to connect one account and shows one status per system", async () => {
    mocks.state = { ...base, clientSignedIn: true, connectors: [ms] };
    const html = await render();
    expect(html).toContain("In the app, open Connections and connect one account.");
    expect(html).toContain(">Ready<");
    expect(html).not.toContain("Not connected");
    expect(html).not.toContain("Download the Weldall app");
  });

  it("sends a done person to Skills", async () => {
    mocks.state = {
      ...base,
      clientSignedIn: true,
      done: true,
      connectors: [{ ...ms, connectedByMe: true }],
    };
    const html = await render();
    expect(html).toContain("You&#x27;re set");
    expect(html).toContain('href="/skills"');
    expect(html).toContain(">Connected<");
  });

  it("starts an admin without a system at Connectors, with setup details per provider", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      missingProviders: [
        { type: "atlassian-mcp", allowlistOrigin: `${WELDALL_ISSUER}/**` },
        { type: "google", callbackUrl: "https://w.example.com/cb/google" },
      ],
    };
    const html = await render();
    expect(html).toContain("Set up your first system");
    expect(html).toContain('href="/admin/connectors"');
    expect(html).toContain("<strong>Google Workspace</strong>");
    expect(html).toContain("<code>https://w.example.com/cb/google</code>");
    expect(html).toContain(`<code>${WELDALL_ISSUER}/**</code>`);
    expect(html).toContain('href="https://admin.atlassian.com"');
  });

  it("keeps callback URLs and other providers off the page once an admin has a system", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      connectors: [{ ...ms, inUse: false }],
      missingProviders: [{ type: "google", callbackUrl: "https://w.example.com/cb/google" }],
    };
    const html = await render();
    expect(html).not.toContain("Set up your first system");
    expect(html).not.toContain("https://w.example.com/cb/google");
    expect(html).not.toContain("Google Workspace");
    expect(html).toContain("If your Microsoft tenant blocks user consent");
    expect(html).toContain("Help with connecting");
    expect(html).toContain("The download link is not configured.");
    expect(html).not.toContain("Your admin provides the Weldall app.");
  });

  it("marks a disabled connector for an admin with a link to Connectors", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      connectors: [
        ms,
        { ...ms, key: "off", name: "Hidden Microsoft", enabled: false, usable: false },
      ],
    };
    const html = await render();
    expect(html).toContain("<strong>Hidden Microsoft</strong>");
    expect(html).toContain(">Disabled<");
    expect(html).toContain('href="/admin/connectors"');
  });

  it("hides admin help from a non-admin and says the admin provides the app", async () => {
    mocks.state = { ...base, connectors: [ms] };
    const html = await render();
    expect(html).not.toContain("Help with connecting");
    expect(html).not.toContain("user consent");
    expect(html).toContain("Your admin provides the Weldall app.");
  });

  it("tells non-admins their admin is connecting the systems when none is usable", async () => {
    mocks.state = { ...base, clientSignedIn: true };
    expect(await render()).toContain("Your admin is connecting your company&#x27;s systems.");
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
