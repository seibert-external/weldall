import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/automations" }));
vi.mock("../src/lib/auth-client", () => ({ authClient: { signOut: vi.fn() } }));
vi.mock("../src/app/_components/directory-primitive-search", () => ({
  DirectoryPrimitiveSearch: () => null,
}));

import { DirectoryUserMenu } from "../src/app/_components/directory-user-menu";

const menu = (showAutomations: boolean) =>
  renderToStaticMarkup(
    <DirectoryUserMenu
      email="holder@example.com"
      isAdmin={false}
      canViewStatistics={false}
      showAutomations={showAutomations}
    />,
  );

describe("directory user menu", () => {
  it("shows the Automations tab only while a resource offers automations", () => {
    expect(menu(true)).toContain('href="/automations"');
    expect(menu(true)).toContain('aria-current="page"');
    expect(menu(false)).not.toContain('href="/automations"');
  });

  it("leaves Get started out of the top navigation; it lives in the account menu", () => {
    expect(menu(true)).not.toContain('href="/start"');
  });
});
