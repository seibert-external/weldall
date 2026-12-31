import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("../src/server/auth/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("../src/app/consent/consent-options", () => ({ ConsentOptions: () => null }));
import Consent from "../src/app/consent/page";

const consent = async (query: Record<string, string | string[]> = {}) =>
  Consent({ searchParams: Promise.resolve(query) });

describe("Consent page", () => {
  beforeEach(() => mocks.getSession.mockResolvedValue({ user: { id: "user-1" } }));

  it("keeps a visible login heading, its accessible panel label and the anti-phishing warning", async () => {
    const html = renderToStaticMarkup(await consent());
    expect(html).toMatch(/<h1\b[^>]*id="consent-heading"[^>]*>Sign in to Weldall<\/h1>/);
    expect(html).toContain('aria-labelledby="consent-heading"');
    expect(html).toContain(
      "Approve only if you just started this sign-in yourself on this device, in the Weldall app, the desktop client or the CLI.",
    );
    expect(html).toContain('alt="Weldall"');
  });

  it("sends a browser without a session to the login page with the whole OAuth request", async () => {
    mocks.getSession.mockResolvedValue(null);
    await expect(
      consent({
        client_id: "weldall-cli",
        redirect_uri: "http://127.0.0.1:43123/callback",
        resource: ["https://a.example", "https://b.example"],
        sig: "a+b/c=",
      }),
    ).rejects.toThrow(
      "redirect /login?client_id=weldall-cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A43123%2Fcallback&resource=https%3A%2F%2Fa.example&resource=https%3A%2F%2Fb.example&sig=a%2Bb%2Fc%3D",
    );
  });
});
