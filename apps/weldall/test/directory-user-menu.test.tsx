import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/automations" }));
vi.mock("../src/lib/auth-client", () => ({ authClient: { signOut: vi.fn() } }));
vi.mock("../src/app/_components/directory-primitive-search", () => ({
  DirectoryPrimitiveSearch: () => null,
}));

import { DirectoryUserMenu } from "../src/app/_components/directory-user-menu";

const menu = (showAutomations: boolean, canViewAudit = false) =>
  renderToStaticMarkup(
    <DirectoryUserMenu
      email="holder@example.com"
      isAdmin={false}
      canViewStatistics={false}
      canViewAudit={canViewAudit}
      showAutomations={showAutomations}
    />,
  );

describe("directory user menu", () => {
  it("shows the Automations tab only while a resource offers automations", () => {
    expect(menu(true)).toContain('href="/automations"');
    expect(menu(true)).toContain('aria-current="page"');
    expect(menu(false)).not.toContain('href="/automations"');
  });

  it("shows the audit log only to people who may read it", () => {
    expect(menu(false, true)).toContain('href="/audit"');
    expect(menu(false)).not.toContain('href="/audit"');
  });
});
