import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  requestConnectionApi,
  requestConnection,
  listConnectors,
  showConnectionAttempt,
  validateConnectionTarget,
  connectAccount,
} from "../src/services/connections.js";
import type { WeldallConfig } from "../src/config.js";
import { canonicalServerManifest, newLock, serverManifest } from "../src/iac/manifest.js";

vi.mock("@weldall/sdk", async (original) => ({
  ...(await original<object>()),
  createDpopProof: vi.fn().mockResolvedValue("weldall-proof"),
}));
vi.mock("../src/services/auth.js", () => ({
  withAccess: (_config: unknown, operation: (session: unknown) => unknown) =>
    operation({ accessToken: "weldall-token", credentials: { refreshToken: "weldall-refresh" } }),
}));
vi.mock("../src/services/browser.js", () => ({
  browserOpener: vi.fn().mockResolvedValue(undefined),
}));
const config = { issuer: "https://weldall.example.com" } as WeldallConfig;
const connection = {
  id: "connection-id",
  ownerId: "owner",
  connectorId: "connector",
  name: "my-google",
  accountId: "account",
  accountName: "account@example.com",
  selectedScopes: ["openid"],
  grantedScopes: ["openid"],
  status: "READY",
  version: 1,
  lastUsedAt: null,
  requestCount: 0,
  revocationError: null,
  createdAt: "now",
  updatedAt: "now",
  connectorKey: "google",
  connectorEnabled: true,
};
const scope = {
  id: "openid",
  label: "Identity",
  description: "Required identity scope.",
  group: "Identity",
  required: true,
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("managed connection CLI", () => {
  it("sends credentials only to Weldall and the provider URL only as untrusted metadata", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(connection))
      .mockResolvedValueOnce(Response.json({ items: [] }));
    vi.stubGlobal("fetch", fetcher);
    const url = "https://gmail.googleapis.com/future/arbitrary/path?newParam=yes";
    const response = await requestConnection({
      config,
      selector: "my-google",
      input: {
        url,
        method: "POST",
        json: { summary: "Meeting" },
        headers: {
          "x-weldall-upstream-url": "https://evil.example",
          "x-weldall-connection": "other",
        },
      },
    });
    expect(await response.json()).toEqual({ items: [] });
    expect(String(fetcher.mock.calls[0]![0])).toBe(`${config.issuer}/api/me/connections/my-google`);
    expect(String(fetcher.mock.calls[1]![0])).toBe(`${config.issuer}/connectors/google`);
    const options = fetcher.mock.calls[1]![1];
    expect(options.headers.get("authorization")).toBe("DPoP weldall-token");
    expect(options.headers.get("x-weldall-connection")).toBe(connection.id);
    expect(options.headers.get("x-weldall-upstream-url")).toBe(url);
    expect(options.headers.has("x-weldall-required-scope")).toBe(false);
    expect(options.body).toBe('{"summary":"Meeting"}');
    expect(options.redirect).toBe("error");
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const target of [
      "http://gmail.googleapis.com/a",
      "https://user:pass@google.com/a",
      `${url}#fragment`,
      "not a URL",
    ])
      expect(() => validateConnectionTarget(target)).toThrow();
    // Client checks are not authorization; the adapter rejects this origin on the server.
    expect(() => validateConnectionTarget("https://evil.example/a")).not.toThrow();
  });
  it("refuses HTTP dispatch for an MCP-only connection without assuming a provider type", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(Response.json({ ...connection, capabilities: ["mcp"] }));
    vi.stubGlobal("fetch", fetcher);
    await expect(
      requestConnection({
        config,
        selector: connection.name,
        input: { method: "GET", url: "https://api.example.com/items" },
      }),
    ).rejects.toThrow("does not support HTTP");
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each([["http"], ["mcp"], ["http", "mcp"]])(
    "preserves generic catalog capabilities %j",
    async (...capabilities) => {
      const connector = {
        key: "work",
        name: "Work",
        type: "arbitrary-provider",
        capabilities,
        requiredScopes: [],
        scopes: [scope],
        defaultScopes: [],
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([connector])));
      await expect(listConnectors(config)).resolves.toEqual([connector]);
    },
  );
  it.each([null, "mcp", ["mcp", "mcp"], ["invalid"]].map((capabilities) => [capabilities]))(
    "rejects invalid catalog capabilities %j",
    async (capabilities) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          Response.json([
            {
              key: "work",
              name: "Work",
              type: "arbitrary-provider",
              capabilities,
              requiredScopes: [],
              scopes: [scope],
              defaultScopes: [],
            },
          ]),
        ),
      );
      await expect(listConnectors(config)).rejects.toThrow("invalid connector");
    },
  );
  it("reads the standalone marker of a connector and rejects a malformed one", async () => {
    const connector = {
      key: "notes",
      name: "Notes",
      type: "mcp",
      standalone: true,
      capabilities: ["mcp"],
      requiredScopes: [],
      scopes: [scope],
      defaultScopes: [],
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json([connector]))
        .mockResolvedValueOnce(Response.json([{ ...connector, standalone: "yes" }])),
    );
    await expect(listConnectors(config)).resolves.toEqual([connector]);
    await expect(listConnectors(config)).rejects.toThrow("invalid connector");
  });
  it("polls metadata only through Weldall", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(Response.json({ status: "COMPLETED", connection: { id: "connection" } }));
    vi.stubGlobal("fetch", fetcher);
    expect(
      await requestConnectionApi({ config, path: "connection-authorizations/attempt" }),
    ).toMatchObject({ status: "COMPLETED" });
    expect(fetcher.mock.calls[0]![0]).toBe(
      `${config.issuer}/api/me/connection-authorizations/attempt`,
    );
  });
  it("accepts provider scope descriptors and selection without capabilities", async () => {
    const connector = {
      key: "google",
      name: "Google",
      type: "google",
      requiredScopes: [],
      scopes: [scope],
      defaultScopes: [],
    };
    const attempt = {
      id: "attempt",
      status: "SETUP",
      connector: { key: "google", name: "Google", version: 2 },
      scopes: [scope],
      selection: { scopes: ["openid"] },
      expiresAt: "now",
      connection: null,
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json([connector]))
        .mockResolvedValueOnce(Response.json(attempt))
        .mockResolvedValueOnce(
          Response.json({ ...attempt, scopes: [{ ...scope, required: "yes" }] }),
        ),
    );
    await expect(listConnectors(config)).resolves.toEqual([connector]);
    await expect(showConnectionAttempt({ config, id: "attempt" })).resolves.toEqual(attempt);
    await expect(showConnectionAttempt({ config, id: "attempt" })).rejects.toThrow(
      "invalid connection setup status",
    );
  });
  it("gives provider-neutral recovery guidance for an unused grant", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ id: "attempt", setupUrl: `${config.issuer}/connections/setup/attempt` }),
        )
        .mockResolvedValueOnce(Response.json({ status: "NEEDS_REVOCATION" })),
    );
    await expect(
      connectAccount({ config, connector: "example", name: "work" }),
    ).rejects.toMatchObject({
      hint: "Run weldall connections cancel attempt to revoke the unused grant. Depending on the provider, revocation may affect other connections for the same account and application.",
    });
  });
  it("shows the server's reason for a rejected authorization", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ id: "attempt", setupUrl: `${config.issuer}/connections/setup/attempt` }),
        )
        .mockResolvedValueOnce(
          Response.json({
            status: "NEEDS_REVOCATION",
            failure: { code: "site_not_allowed", message: "Site not allowed." },
          }),
        ),
    );
    await expect(
      connectAccount({ config, connector: "example", name: "work", site: "company.atlassian.net" }),
    ).rejects.toThrow("Authorization failed: Site not allowed. (site_not_allowed)");
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body))).toMatchObject({
      site: "company.atlassian.net",
    });
  });
  it("tells the owner to name the site when Atlassian lists several", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ id: "attempt", setupUrl: `${config.issuer}/connections/setup/attempt` }),
        )
        .mockResolvedValueOnce(
          Response.json({
            status: "NEEDS_REVOCATION",
            failure: { code: "site_ambiguous", message: "Name the site." },
          }),
        ),
    );
    await expect(
      connectAccount({ config, connector: "example", name: "work" }),
    ).rejects.toMatchObject({
      hint: "Run weldall connections cancel attempt, then connect again with --site company.atlassian.net.",
    });
  });
  it.each(["LOCAL_ENV", "OPENBAO"])(
    "round-trips %s and rejects removed fields, secrets and unsupported types",
    (envelopeProvider) => {
      const read = "https://www.googleapis.com/auth/gmail.readonly";
      const google = {
        key: "google",
        name: "Google",
        type: "google",
        enabled: false,
        envelopeProvider,
        requiredScopes: ["expenses:read"],
        provider: { clientId: "client", allowedScopes: [read], defaultScopes: [] },
      };
      const manifest = {
        apiVersion: "weldall.dev/v1" as const,
        workspace: { name: "test", issuer: config.issuer },
        connectors: { google },
      };
      expect(serverManifest(manifest, newLock(manifest)).connectors).toEqual(manifest.connectors);
      expect(canonicalServerManifest(manifest).connectors).toEqual(manifest.connectors);
      const schema = JSON.parse(
        readFileSync(
          new URL("../../../schemas/weldall-manifest-v1.schema.json", import.meta.url),
          "utf8",
        ),
      );
      expect(
        schema.properties.connectors.additionalProperties.properties.envelopeProvider.enum,
      ).toContain(envelopeProvider);
      for (const extra of [
        { enabledApis: ["gmail"] },
        { clientId: "flat" },
        { clientSecret: "secret" },
        { envelopeProvider: "UNKNOWN" },
        { type: "unknown" },
        { requiredScopes: ["INVALID"] },
        { provider: { ...google.provider, clientSecret: "secret" } },
        { provider: { ...google.provider, enabledApis: ["gmail"] } },
        { provider: { ...google.provider, allowedScopes: ["unknown"] } },
      ]) {
        expect(() =>
          serverManifest(
            { ...manifest, connectors: { google: { ...google, ...extra } } },
            newLock(manifest),
          ),
        ).toThrow();
      }
      expect(
        canonicalServerManifest({
          ...manifest,
          connectors: {
            google: {
              ...google,
              requiredScopes: ["expenses:read", "expenses:read"],
              provider: { ...google.provider, allowedScopes: [read, read] },
            },
          },
        }).connectors,
      ).toEqual(manifest.connectors);
    },
  );
});
