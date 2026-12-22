import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  items: [] as unknown[],
  menu: vi.fn((_props: Record<string, unknown>) => null),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("../src/server/auth/auth", () => ({
  auth: {
    api: { getSession: async () => ({ user: { id: "u1", email: "holder@example.com" } }) },
  },
}));
vi.mock("../src/server/branding", () => ({
  getEffectiveCliLogoUrls: async () => ({ light: null, dark: null }),
}));
vi.mock("../src/server/admin/service", () => ({ isAdminEmail: async () => false }));
vi.mock("../src/server/statistics/access", () => ({ canViewStatistics: async () => false }));
vi.mock("../src/server/audit/access", () => ({ canViewAudit: async () => false }));
vi.mock("../src/server/agents/service", () => ({ agentsOffered: async () => false }));
vi.mock("../src/server/apps/service", () => ({ appsOffered: async () => false }));
vi.mock("../src/server/automations/service", () => ({
  automationsOffered: async () => true,
  listVisibleAutomations: async () => ({ items: mocks.items, warnings: [] }),
}));
vi.mock("../src/server/skills/catalogs", () => ({ refreshDueCatalogs: vi.fn() }));
vi.mock("../src/app/_components/directory-user-menu", () => ({ DirectoryUserMenu: mocks.menu }));

import AutomationsPage from "../src/app/automations/page";

const automation = (overrides: Record<string, unknown> = {}) => ({
  id: "registry.finance/offene-rechnungen",
  sourceId: "finance/offene-rechnungen",
  title: "Offene Rechnungen melden",
  owner: "anna@example.com",
  scopes: ["registry:automations"],
  schedule: { cron: "0 7 * * 1-5", timezone: "Europe/Berlin" },
  repository: {
    name: "example-apps/automations",
    url: "https://github.com/example-apps/automations",
  },
  source: { type: "resource", key: "registry", name: "Registry" },
  ...overrides,
});

describe("automations page", () => {
  beforeEach(() => {
    mocks.menu.mockClear();
  });

  it("shows each automation with its schedule, owner and repository, and the Automations tab", async () => {
    mocks.items = [automation()];
    const html = renderToStaticMarkup(await AutomationsPage());
    expect(html).toContain("<h1>Automations</h1>");
    expect(html).toContain("<h2>Offene Rechnungen melden</h2>");
    expect(html).toContain("<code>0 7 * * 1-5</code> (Europe/Berlin)");
    expect(html).toContain("by anna@example.com");
    expect(html).toContain("example-apps/automations");
    expect(html).toContain("<span>finance/offene-rechnungen</span>");
    expect(html).toContain('href="https://github.com/example-apps/automations"');
    expect(html).toContain('rel="noopener noreferrer"');
    // As the agent cards: the icon sits in the title, so the heading is the card's only block
    // and the tags are never cut off.
    expect(html).toMatch(
      /<article class="skill-card"[^>]*><a [^>]*class="skill-card-link"[^>]*><\/a><div class="skill-card-heading"><div class="skill-card-title">/,
    );
    expect(mocks.menu.mock.calls[0]![0]).toMatchObject({ showAutomations: true });
  });

  it("names the host the card links to next to the repository name", async () => {
    mocks.items = [
      automation({
        repository: { name: "seibert/finance", url: "https://git.example.net/other/repo" },
      }),
    ];
    const html = renderToStaticMarkup(await AutomationsPage());
    expect(html).toContain("<span>seibert/finance on git.example.net</span>");
    expect(html).toContain('href="https://git.example.net/other/repo"');
  });

  it("says so when no automation is shared with the person", async () => {
    mocks.items = [];
    const html = renderToStaticMarkup(await AutomationsPage());
    expect(html).toContain("No automations are shared with you");
    expect(html).not.toContain("skill-card");
  });
});
