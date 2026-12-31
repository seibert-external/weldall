import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error("not found");
  }),
}));
/** The browser reads its own storage, a server has none: "react" renders as the one or the other. */
const browser = vi.hoisted(() => ({ storage: null as null | Record<string, string> }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useSyncExternalStore: (...[, client, server]: Parameters<typeof react.useSyncExternalStore>) =>
      browser.storage ? client() : server!(),
  };
});
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));

import ConnectionResultPage, { metadata } from "../src/app/connections/result/[outcome]/page";

const link = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2ln";
const render = async (outcome: string) =>
  renderToStaticMarkup(await ConnectionResultPage({ params: Promise.resolve({ outcome }) }));

afterEach(() => {
  browser.storage = null;
  vi.unstubAllGlobals();
});

describe("the way back to the request of an agent", () => {
  /** A tab in which the start page stored this before it went to the setup. */
  const inTab = (storage: Record<string, string>) => {
    browser.storage = storage;
    vi.stubGlobal("window", {
      sessionStorage: { getItem: (key: string) => storage[key] ?? null },
    });
  };

  it.each(["success", "cancelled", "failed"])(
    "is offered after the outcome %s",
    async (outcome) => {
      inTab({ "weldall.delegation-request": link });
      const html = await render(outcome);
      expect(html).toContain("Continue with the agent");
      expect(html).toContain(`href="/delegations/start?request=${link}"`);
    },
  );

  it.each<[string, Record<string, string>]>([
    ["nothing", {}],
    ["another address", { "weldall.delegation-request": "//evil.example" }],
    ["markup", { "weldall.delegation-request": 'a.b.c"><script>' }],
  ])("is not offered with %s in the storage", async (_name, storage) => {
    inTab(storage);
    expect(await render("success")).not.toContain("Continue with the agent");
  });

  it("is not offered by the server, nor where the browser keeps no storage", async () => {
    expect(await render("success")).not.toContain("Continue with the agent");
    browser.storage = {};
    vi.stubGlobal("window", {
      get sessionStorage() {
        throw new Error("denied");
      },
    });
    expect(await render("success")).toContain("Connection ready");
    expect(await render("success")).not.toContain("Continue with the agent");
  });
});

describe("connection result page", () => {
  it.each([
    ["success", "Connection ready", "Your account is connected"],
    ["cancelled", "Authorization cancelled", "No connection was created"],
    [
      "failed",
      "Authorization failed",
      "Close this page and check where you started before trying again.",
    ],
  ] as const)("renders the %s outcome", async (outcome, heading, message) => {
    const html = renderToStaticMarkup(
      await ConnectionResultPage({ params: Promise.resolve({ outcome }) }),
    );
    expect(html).toContain('class="login-shell"');
    expect(html).toContain('class="login-panel setup-panel login-auth-panel"');
    expect(html).toContain('alt="Weldall"');
    expect(html).toContain(`<h1`);
    expect(html).toContain(heading);
    expect(html).toContain(message);
    expect(html).toContain("where you started");
    expect(html).not.toContain("CLI");
  });

  it("rejects unknown outcomes", async () => {
    await expect(
      ConnectionResultPage({ params: Promise.resolve({ outcome: "unknown" }) }),
    ).rejects.toThrow("not found");
    expect(mocks.notFound).toHaveBeenCalled();
  });

  it("prevents indexing and referrer leakage", () => {
    expect(metadata).toMatchObject({
      robots: { index: false, follow: false },
      referrer: "no-referrer",
    });
  });
});
