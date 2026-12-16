import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  redirect: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
  useRouter: () => ({ refresh() {} }),
}));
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
  canUseApp: true,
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

  it("names what you get and previews the first chat as the last step", async () => {
    mocks.state = {
      ...base,
      connectors: [ms, { ...ms, key: "at", name: "Atlassian", type: "atlassian-mcp" }],
    };
    const html = await render();
    expect(html).toContain("Ask Weldall about your own mail, calendar, Confluence and Jira");
    expect(html.indexOf("What is on my calendar this week")).toBeGreaterThan(
      html.indexOf("Ask your first question"),
    );
    expect(html).toContain("Copy question");
    expect(html).not.toContain("Prepare your systems");
  });

  it("shows no example question without a usable connector", async () => {
    mocks.state = base;
    expect(await render()).not.toContain("Copy question");
  });

  it("gives a person who is not signed in the download as the only primary action", async () => {
    mocks.state = { ...base, connectors: [ms], downloadUrl: "https://dl.example.com/app" };
    const html = await render();
    expect(html).toContain('href="https://dl.example.com/app"');
    expect(html.match(/data-variant="primary"/g)?.length).toBe(1);
    expect(html).toContain(new URL(WELDALL_ISSUER).host);
    expect(html).toContain('aria-label="Copy instance address"');
    // Later steps show what is coming, without a second primary button.
    expect(html).toContain("connect one account. One is enough");
  });

  it("asks a signed-in person to connect one account", async () => {
    mocks.state = { ...base, clientSignedIn: true, connectors: [ms] };
    const html = await render();
    expect(html).toContain("In the app, open Connections and connect one account.");
    expect(html).toContain('data-status="done" data-step="app"');
    expect(html).not.toContain("Download the Weldall app");
  });

  it("makes copying the question the main action once an account is connected", async () => {
    mocks.state = {
      ...base,
      clientSignedIn: true,
      done: true,
      connectors: [{ ...ms, connectedByMe: true }],
    };
    const html = await render();
    expect(html).toContain('data-status="current" data-step="ask"');
    expect(html).toMatch(/data-variant="primary"[^>]*>.*?Copy question/);
    expect(html).not.toContain('href="/skills"');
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
    expect(html).toContain("Prepare your systems");
    expect(html).toContain("Set up in Connectors");
    expect(html).toContain('data-status="current" data-step="systems"');
    expect(html).toContain("<strong>Google Workspace</strong>");
    // The connector forms do not show the redirect URL, so the row does.
    expect(html).toContain("Redirect URL for your app:");
    expect(html).toContain("<code>https://w.example.com/cb/google</code>");
    expect(html).toContain('aria-label="Copy redirect URL"');
    // The missing download link shows even though installing is not the current step.
    expect(html).toContain("The download link is not configured.");
    expect(html).not.toContain("Your admin provides the Weldall app.");
  });

  it("gives an admin one action per system and moves on to installing", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      connectors: [
        { ...ms, inUse: false },
        {
          ...ms,
          key: "at",
          name: "Atlassian",
          type: "atlassian-mcp",
          allowlistOrigin: "https://w.example.com/**",
        },
        { ...ms, key: "off", name: "Hidden Microsoft", enabled: false, usable: false },
      ],
      missingProviders: [{ type: "google", callbackUrl: "https://w.example.com/cb/google" }],
    };
    const html = await render();
    // The Atlassian allowlist cannot be detected: no check, and the row stays open.
    expect(html).toMatch(/data-step="systems">.*?<details class="start-row" open="">/);
    expect(html).toMatch(/data-step="systems">.*?aria-hidden="true">1</);
    expect(html).toContain('data-status="current" data-step="app"');
    expect(html).toContain("Accept for your organization when asked.");
    expect(html).toContain(">Required<");
    expect(html).toContain("<code>https://w.example.com/**</code>");
    expect(html).toContain('href="https://admin.atlassian.com"');
    expect(html).toContain("<strong>Hidden Microsoft</strong>");
    expect(html).toContain(">Disabled<");
    expect(html).toContain("Not set up");
    expect(html).toContain("<code>https://w.example.com/cb/google</code>");
    expect(html).toContain(">Set up<");
    expect(html).not.toContain("Set up in Connectors");
  });

  it("checks the prepare step once the Atlassian MCP connector is in use", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      connectors: [
        {
          ...ms,
          key: "at",
          name: "Atlassian",
          type: "atlassian-mcp",
          inUse: true,
          allowlistOrigin: "https://w.example.com/**",
        },
      ],
    };
    const html = await render();
    expect(html).not.toContain(">Required<");
    expect(html).not.toContain("https://w.example.com/**");
    expect(html).not.toMatch(/data-step="systems">.*?<details class="start-row" open="">/);
    expect(html).toMatch(
      /data-step="systems">.*?class="start-marker" aria-hidden="true"><span class="astryx-icon/,
    );
  });

  it("names no system in the intro when none is configured", async () => {
    mocks.state = { ...base, isAdmin: true };
    const html = await render();
    expect(html).toContain("Ask Weldall about your own systems,");
    expect(html).not.toContain("Confluence");
  });

  it("offers an admin their own app next to a pre-configured system", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      connectors: [{ ...ms, callbackUrl: "https://w.example.com/cb/microsoft" }],
    };
    const html = await render();
    expect(html).toContain("Use your own app instead");
    expect(html).toContain("<code>https://w.example.com/cb/microsoft</code>");
    expect(html).toContain('href="/admin/connectors"');
  });

  it("offers an own Atlassian app next to Rovo", async () => {
    mocks.state = {
      ...base,
      isAdmin: true,
      connectors: [
        {
          ...ms,
          key: "at",
          name: "Atlassian",
          type: "atlassian-mcp",
          allowlistOrigin: "https://w.example.com/**",
          callbackUrl: "https://w.example.com/cb/atlassian",
        },
      ],
    };
    const html = await render();
    expect(html).toContain("Use your own Atlassian app instead");
    expect(html).toContain("If Rovo MCP is not allowed in your organization");
    expect(html).toContain("<code>https://w.example.com/cb/atlassian</code>");
    expect(html).toContain(">Required<");
  });

  it("hides admin rows from a non-admin and says the admin provides the app", async () => {
    mocks.state = { ...base, connectors: [ms] };
    const html = await render();
    expect(html).not.toContain("Prepare your systems");
    expect(html).not.toContain("accept for your organization");
    expect(html).not.toContain("Use your own app instead");
    expect(html).not.toContain("Use your own Atlassian app instead");
    expect(html).toContain("Your admin provides the Weldall app.");
  });

  it("tells non-admins their admin is connecting the systems when none is usable", async () => {
    mocks.state = { ...base, clientSignedIn: true };
    expect(await render()).toContain("Your admin is connecting your company&#x27;s systems.");
  });
  it("shows only the missing access to a person who may not use the app", async () => {
    mocks.state = { ...base, canUseApp: false, connectors: [ms] };
    const html = await render();
    expect(html).toContain("Your account can&#x27;t use the Weldall app yet");
    expect(html).toContain("Ask your admin for access.");
    expect(html).not.toContain("start-steps");
    expect(html).not.toContain("Download the Weldall app");
  });

  it("lets an admin without app access still prepare the systems", async () => {
    mocks.state = { ...base, isAdmin: true, canUseApp: false, connectors: [ms] };
    const html = await render();
    expect(html).toContain("Prepare your systems");
    expect(html).toContain("Your account can&#x27;t use the Weldall app yet");
    expect(html.indexOf("Prepare your systems")).toBeLessThan(html.indexOf("can&#x27;t use"));
    expect(html).not.toContain("Install the app and sign in");
    expect(html).not.toContain("Connect one account");
    expect(html).not.toContain("Ask your first question");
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
    [true, true, "/skills"],
    [false, true, "/start"],
    [false, false, "/skills"],
  ])("done=%s canUseApp=%s goes to %s", async (done, canUseApp, target) => {
    mocks.state = { ...base, done, canUseApp };
    await expect(Home()).rejects.toThrow("redirect");
    expect(mocks.redirect).toHaveBeenCalledWith(target);
  });
});
