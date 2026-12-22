import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  headers: new Headers(),
  redirect: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: async () => mocks.headers }));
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
  redirectUrls: [],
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

  it("names what you get in two steps, without example questions", async () => {
    mocks.state = {
      ...base,
      connectors: [ms, { ...ms, key: "at", name: "Atlassian", type: "atlassian-mcp" }],
    };
    const html = await render();
    expect(html).toContain("Ask Weldall about your own mail, calendar, Confluence and Jira");
    expect(html.match(/data-step="/g)?.length).toBe(2);
    expect(html).not.toContain("Ask your first question");
    expect(html).not.toContain("Prepare your systems");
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

  it("checks both steps without a next action once an account is connected", async () => {
    mocks.state = {
      ...base,
      clientSignedIn: true,
      done: true,
      connectors: [{ ...ms, connectedByMe: true }],
    };
    const html = await render();
    expect(html).toContain('data-status="done" data-step="connect"');
    expect(html).not.toContain('data-status="current"');
    expect(html).not.toContain('data-variant="primary"');
    expect(html).not.toContain('href="/skills"');
  });

  const redirectUrls = [
    { type: "microsoft", url: "https://w.example.com/cb/microsoft" },
    { type: "atlassian", url: "https://w.example.com/cb/atlassian" },
    { type: "google", url: "https://w.example.com/cb/google" },
  ];
  const admin = { ...base, isAdmin: true, redirectUrls };
  const rovo = {
    ...ms,
    key: "at",
    name: "Atlassian",
    type: "atlassian-mcp",
    inUse: false,
    allowlistOrigin: "https://w.example.com/**",
  };

  it("makes own apps the main task for an admin without any system", async () => {
    mocks.state = {
      ...admin,
      downloadUrl: "https://dl.example.com/app",
      missingProviders: [{ type: "atlassian-mcp" }, { type: "google" }],
    };
    const html = await render();
    expect(html).toContain("Systems for your organization");
    expect(html).toContain("One system is enough to get started.");
    expect(html).toContain("Needs your own app");
    expect(html).toMatch(/<details class="start-own-app" open="">/);
    expect(html).toContain("<code>https://w.example.com/cb/google</code>");
    expect(html).toContain("Atlassian Cloud");
    // Connectors is the one primary action; the personal steps wait without one.
    expect(html.match(/data-variant="primary"/g)?.length).toBe(1);
    expect(html).toMatch(/data-variant="primary"[^>]*>.*?Open Connectors/);
    expect(html).not.toContain('data-status="current"');
  });

  it("gives an admin one row per system above the same three steps", async () => {
    mocks.state = {
      ...admin,
      downloadUrl: "https://dl.example.com/app",
      connectors: [
        { ...ms, inUse: false },
        rovo,
        { ...ms, key: "off", name: "Hidden Microsoft", enabled: false, usable: false },
      ],
      missingProviders: [{ type: "google" }],
    };
    const html = await render();
    expect(html.indexOf("Systems for your organization")).toBeLessThan(
      html.indexOf("Install the app and sign in"),
    );
    expect(html).toContain(
      "Approve it for your organization when you first connect, ideally as a Global Administrator.",
    );
    expect(html).toContain("Before connecting, allow this domain in Atlassian Administration");
    expect(html).toContain("<code>https://w.example.com/**</code>");
    expect(html).toContain('href="https://admin.atlassian.com"');
    expect(html).toContain(">Disabled<");
    expect(html).not.toContain(">Required<");
    // The shared own-app section stays closed while pre-configured systems work.
    expect(html).toContain("Use your own app");
    expect(html).not.toMatch(/<details class="start-own-app" open="">/);
    // The download stays the only primary action in a fresh trial.
    expect(html.match(/data-variant="primary"/g)?.length).toBe(1);
    expect(html).toContain('data-status="current" data-step="app"');
    expect(html).toMatch(/data-step="connect">.*?aria-hidden="true">2</);
  });

  it("shows a working Atlassian MCP connector as ready", async () => {
    mocks.state = { ...admin, connectors: [{ ...rovo, inUse: true }] };
    const html = await render();
    expect(html).not.toContain("Before connecting");
    expect(html).not.toContain("https://w.example.com/**");
  });

  it("asks an admin to trust a Google app shared through a relay until it is in use", async () => {
    const google = {
      ...ms,
      key: "gw",
      name: "Google Workspace",
      type: "google",
      inUse: false,
      googleTrustClientId: "relay.apps.googleusercontent.com",
    };
    mocks.state = { ...admin, connectors: [google] };
    const html = await render();
    expect(html).toContain("Security, API controls, App access control");
    expect(html).toContain("<code>relay.apps.googleusercontent.com</code>");
    expect(html).toContain('href="https://admin.google.com"');
    mocks.state = { ...admin, connectors: [{ ...google, inUse: true }] };
    expect(await render()).not.toContain("App access control");
  });

  it("folds the admin card with a check once the admin has a connection", async () => {
    mocks.state = { ...admin, clientSignedIn: true, connectors: [{ ...ms, connectedByMe: true }] };
    const html = await render();
    expect(html).toMatch(/data-step="systems">.*?<details class="start-row">/);
    expect(html).toMatch(/data-step="systems">.*?class="start-marker" aria-hidden="true"><span/);
  });

  it("keeps the admin card open and unchecked while Rovo needs the allowlist", async () => {
    mocks.state = {
      ...admin,
      clientSignedIn: true,
      connectors: [{ ...ms, connectedByMe: true }, rovo],
    };
    const html = await render();
    expect(html).toMatch(/data-step="systems">.*?<details class="start-row" open="">/);
    const card = html.slice(html.indexOf('data-step="systems"'), html.indexOf("</section>"));
    expect(card).not.toContain("start-marker");
  });

  it("tells an admin when the download link is not configured", async () => {
    mocks.state = { ...admin, connectors: [ms] };
    const html = await render();
    expect(html).toContain("The download link is not configured.");
    expect(html).not.toContain("Your admin provides the Weldall app.");
  });

  it("names no system in the intro when none is configured", async () => {
    mocks.state = admin;
    const html = await render();
    expect(html).toContain("Ask Weldall about your own systems,");
    expect(html).not.toContain("Confluence");
  });

  it("lists the systems a person can connect", async () => {
    mocks.state = { ...base, clientSignedIn: true, connectors: [ms, rovo] };
    const html = await render();
    expect(html).toMatch(
      /data-step="connect">.*?<strong>Microsoft 365<\/strong>.*?<strong>Atlassian<\/strong>/,
    );
  });

  it("hides admin rows from a non-admin and says the admin provides the app", async () => {
    mocks.state = { ...base, connectors: [ms] };
    const html = await render();
    expect(html).not.toContain("Systems for your organization");
    expect(html).not.toContain("for your organization when you first connect");
    expect(html).not.toContain("Use your own app");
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
    mocks.state = { ...admin, canUseApp: false, connectors: [ms] };
    const html = await render();
    expect(html).toContain("Systems for your organization");
    expect(html).toContain("Your account can&#x27;t use the Weldall app yet");
    expect(html.indexOf("Systems for your organization")).toBeLessThan(
      html.indexOf("can&#x27;t use"),
    );
    expect(html).not.toContain("Install the app and sign in");
    expect(html).not.toContain("Connect one account");
  });
});

describe("platform downloads", () => {
  const downloads = [
    { os: "windows", url: "https://dl.example.com/weldall.msi" },
    { os: "mac", arch: "x64", url: "https://dl.example.com/weldall-x64.dmg" },
    {
      os: "mac",
      arch: "arm64",
      label: "macOS (Apple silicon)",
      url: "https://dl.example.com/weldall-arm64.dmg",
    },
    { os: "linux", url: "https://dl.example.com/weldall.AppImage" },
  ];
  const render = async (requestHeaders: Record<string, string>) => {
    mocks.headers = new Headers(requestHeaders);
    mocks.state = { ...base, downloads, downloadUrl: "https://dl.example.com/fallback" };
    return renderToStaticMarkup(await StartPage());
  };
  const primaryHref = (html: string) =>
    html.match(/<a\b[^>]*data-variant="primary"[^>]*>/)?.[0].match(/href="([^"]+)"/)?.[1];

  it("offers the client hint's platform first, Apple silicon before Intel", async () => {
    const html = await render({ "sec-ch-ua-platform": '"macOS"', "user-agent": "Windows NT" });
    expect(primaryHref(html)).toBe("https://dl.example.com/weldall-arm64.dmg");
    expect(html.match(/data-variant="primary"/g)?.length).toBe(1);
    expect(html).toContain("Download for macOS (Apple silicon)");
    expect(html).toContain("Download for macOS (x64)");
    expect(html.indexOf("weldall-arm64.dmg")).toBeLessThan(html.indexOf("weldall-x64.dmg"));
    expect(html).toContain("Other platforms:");
    expect(html).toContain('<a href="https://dl.example.com/weldall.msi">Windows</a>');
    expect(html).toContain('<a href="https://dl.example.com/weldall.AppImage">Linux</a>');
    expect(html).not.toContain("dl.example.com/fallback");
  });

  it("falls back to the user agent", async () => {
    const html = await render({
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    });
    expect(primaryHref(html)).toBe("https://dl.example.com/weldall.msi");
    expect(html).toContain("Download for Windows");
    expect(html).toContain("Other platforms:");
  });

  it("shows every platform as a button when the platform is unknown", async () => {
    const html = await render({
      "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    });
    expect(html.match(/data-variant="primary"/g)?.length).toBe(1);
    expect(html).toContain("Download for Linux");
    expect(html).not.toContain("Other platforms:");
  });

  it("keeps the single download button without per-platform downloads", async () => {
    mocks.headers = new Headers({ "sec-ch-ua-platform": '"macOS"' });
    mocks.state = { ...base, downloadUrl: "https://dl.example.com/app" };
    const html = renderToStaticMarkup(await StartPage());
    expect(html).toContain("Download the Weldall app");
    expect(html).not.toContain("Other platforms:");
  });
});

describe("WELDALL_CLIENT_DOWNLOADS parsing", async () => {
  const { parseClientDownloads } = await vi.importActual<
    typeof import("../src/server/onboarding/state")
  >("../src/server/onboarding/state");

  it("accepts https entries", () => {
    const value = [{ os: "mac", arch: "arm64", url: "https://dl.example.com/a.dmg" }];
    expect(parseClientDownloads(JSON.stringify(value))).toEqual(value);
    expect(parseClientDownloads(undefined)).toBeUndefined();
  });

  it.each([
    ["not JSON", "{"],
    ["http URL", JSON.stringify([{ os: "mac", url: "http://dl.example.com/a.dmg" }])],
    ["unknown os", JSON.stringify([{ os: "ios", url: "https://dl.example.com/a" }])],
    ["empty list", "[]"],
    [
      "more than ten entries",
      JSON.stringify(
        Array.from({ length: 11 }, () => ({ os: "linux", url: "https://x.example.com" })),
      ),
    ],
  ])("ignores %s", (_label, value) => {
    expect(parseClientDownloads(value)).toBeUndefined();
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
