import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getVisibleApp: vi.fn(),
  getVisibleAgent: vi.fn(),
}));

vi.mock("next/headers", () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock("next/navigation", () => ({
  notFound: vi.fn(),
  redirect: vi.fn(),
  usePathname: vi.fn().mockReturnValue("/apps"),
  useRouter: vi.fn().mockReturnValue({ push: vi.fn() }),
}));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("../src/server/admin/service", () => ({ isAdminEmail: vi.fn().mockResolvedValue(false) }));
vi.mock("../src/server/auth/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn().mockResolvedValue({ user: { id: "user-1", email: "user@example.com" } }),
    },
  },
}));
vi.mock("../src/server/branding", () => ({
  getEffectiveCliLogoUrls: vi.fn().mockResolvedValue({ light: "", dark: "" }),
}));
vi.mock("../src/server/skills/catalogs", () => ({ refreshDueCatalogs: vi.fn() }));
vi.mock("../src/server/statistics/access", () => ({
  canViewStatistics: vi.fn().mockResolvedValue(false),
}));
vi.mock("../src/server/apps/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/apps/service")>()),
  appsOffered: vi.fn().mockResolvedValue(true),
  getVisibleApp: mocks.getVisibleApp,
}));
vi.mock("../src/server/agents/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/agents/service")>()),
  agentsOffered: vi.fn().mockResolvedValue(true),
  getVisibleAgent: mocks.getVisibleAgent,
}));

import { AppDirectory } from "../src/app/_components/app-directory";
import AgentPage from "../src/app/agent/[id]/page";
import AppPage from "../src/app/app/[id]/page";
import { clientAgentHref } from "../src/server/agents/service";

const source = { type: "resource" as const, key: "registry", name: "Registry" };
const app = {
  id: "registry.app_1",
  sourceId: "app_1",
  name: "Conference overview",
  description: "Every conference of the year with budget and staff.",
  own: false,
  hasOwner: true,
  ownerName: "Miriam Schulz",
  scopes: ["marketing:team"],
  repository: { name: "example-org/app-conference-overview", url: "https://github.com/x/y" },
  url: "https://conferences.example.com",
  revision: 1,
  createdAt: "2026-07-24T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
  expiresAt: "2027-07-24T00:00:00.000Z",
  expired: false,
  expiringSoonDays: 14,
  source,
};
const agent = {
  id: "registry.agt_1",
  sourceId: "agt_1",
  name: "Weekly sales plan",
  description: "Sums up next week's appointments.",
  own: false,
  ownerName: "Lena Hoffmann",
  scopes: ["sales:team"],
  config: {
    format: "weldall-agent",
    version: 1,
    definition: { instructions: "Sum up.", tools: { mode: "all" } },
  },
  revision: 1,
  createdAt: "2026-10-27T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
  expiresAt: "9999-12-31T00:00:00.000Z",
  expired: false,
  expiringSoonDays: null,
  source,
};
const params = Promise.resolve({ id: "x" });

describe("app card", () => {
  it("puts the icon in the title row, as agent cards do", () => {
    const html = renderToStaticMarkup(
      <NuqsTestingAdapter>
        <AppDirectory
          apps={[
            {
              id: app.id,
              name: app.name,
              description: app.description,
              own: false,
              hasOwner: true,
              owner: "Miriam Schulz",
              scopes: app.scopes,
              resource: { key: "registry", name: "Registry" },
              repository: app.repository.name,
              running: false,
              updatedAt: app.updatedAt,
              expired: false,
              dueSoon: true,
            },
          ]}
        />
      </NuqsTestingAdapter>,
    );
    expect(html).not.toContain("skill-card-icon");
    expect(html).toMatch(/<div class="skill-card-title"><[^>]*skill-icon-tile/);
  });
});

describe("app detail page", () => {
  beforeEach(() => mocks.getVisibleApp.mockReset().mockResolvedValue(app));

  it("has the layout of the agent page: a card with the back link, the icon and the purpose", async () => {
    const html = renderToStaticMarkup(await AppPage({ params }));
    expect(html).toContain("skill-detail-intro");
    expect(html).toContain("Back to apps overview");
    expect(html).toMatch(/skill-detail-title-row"><[^>]*skill-icon-tile/);
  });

  it("shows the review date, and none when nothing expires", async () => {
    expect(renderToStaticMarkup(await AppPage({ params }))).toContain(
      "<dt>Review by</dt><dd>2027-07-24",
    );
    mocks.getVisibleApp.mockResolvedValue({ ...app, expiresAt: "9999-12-31T00:00:00.000Z" });
    const html = renderToStaticMarkup(await AppPage({ params }));
    expect(html).not.toContain("Review by");
    expect(html).not.toContain("9999");
  });
});

describe("agent detail page", () => {
  it("opens the agent in the desktop client and says where it is found there", async () => {
    mocks.getVisibleAgent.mockReset().mockResolvedValue(agent);
    const html = renderToStaticMarkup(await AgentPage({ params }));
    expect(html).toContain('href="weldall-desktop://shared-agent?id=registry.agt_1"');
    expect(html).toMatch(/<h2>Use it<\/h2><p>In the desktop client, on the Agents page\.<\/p>/);
  });

  it("opens the client the instance names by its URL scheme", async () => {
    mocks.getVisibleAgent.mockReset().mockResolvedValue(agent);
    vi.stubEnv("WELDALL_CLIENT_URL_SCHEME", "seibert-desktop");
    try {
      const html = renderToStaticMarkup(await AgentPage({ params }));
      expect(html).toContain('href="seibert-desktop://shared-agent?id=registry.agt_1"');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a client URL scheme that is none", () => {
    vi.stubEnv("WELDALL_CLIENT_URL_SCHEME", "javascript:alert(1)//");
    try {
      expect(() => clientAgentHref("a")).toThrow("WELDALL_CLIENT_URL_SCHEME");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shows the expiry date, and none when nothing expires", async () => {
    mocks.getVisibleAgent.mockReset().mockResolvedValue(agent);
    const html = renderToStaticMarkup(await AgentPage({ params }));
    expect(html).not.toContain("<dt>Expires</dt>");
    expect(html).not.toContain("9999");
    mocks.getVisibleAgent.mockResolvedValue({ ...agent, expiresAt: "2027-10-27T00:00:00.000Z" });
    expect(renderToStaticMarkup(await AgentPage({ params }))).toContain(
      "<dt>Expires</dt><dd>2027-10-27",
    );
  });
});
