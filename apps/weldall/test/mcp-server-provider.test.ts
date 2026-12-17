import { describe, expect, it, vi } from "vitest";
import { assertMcpJson } from "@weldall/sdk/mcp";
import {
  beginMcpAuthorization,
  exchangeMcpTokens,
  registerMcpClient,
  type McpOAuthServer,
} from "../src/server/connectors/providers/mcp/oauth";
import { mcpServerProvider as provider } from "../src/server/connectors/providers/mcp";

// The provider builds its own pinned fetch; tests route it to the current fixture.
const pinned = vi.hoisted(() => ({ fetch: undefined as unknown as typeof fetch }));
vi.mock("../src/server/connectors/core/secure-fetch", () => ({
  createPinnedFetch: () => (url: string | URL, init?: RequestInit) => pinned.fetch(url, init),
}));

const resource = "https://mcp.example.com/mcp";
const issuer = "https://auth.example.com";
const callbackUrl = "https://weldall.example.com/api/connectors/mcp/callback/my-mcp-server";

function fixture(options: { resourceMetadata?: boolean } = {}) {
  const state = {
    resource: { resource, authorization_servers: [issuer] } as Record<string, unknown>,
    metadata: {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register` as string | undefined,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"] as string[] | undefined,
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    },
    token: {
      access_token: "access-sentinel",
      token_type: "Bearer",
    } as Record<string, unknown>,
    registration: { token_endpoint_auth_method: "none" } as Record<string, unknown>,
  };
  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    if (href === "https://mcp.example.com/.well-known/oauth-protected-resource/mcp")
      return options.resourceMetadata === false
        ? new Response(null, { status: 404 })
        : Response.json(state.resource);
    if (href === `${issuer}/.well-known/oauth-authorization-server`)
      return Response.json(state.metadata);
    if (href === "https://mcp.example.com/.well-known/oauth-authorization-server")
      return Response.json({ ...state.metadata, issuer: "https://mcp.example.com" });
    if (href === `${issuer}/register`)
      return Response.json(
        {
          client_id: "registered-client",
          redirect_uris: JSON.parse(String(init?.body)).redirect_uris,
          ...state.registration,
        },
        { status: 201 },
      );
    if (href.endsWith("/token")) return Response.json(state.token);
    return new Response(null, { status: 404 });
  });
  const server: McpOAuthServer = { provider: "mcp", resource, fetchFn };
  return { state, fetchFn, server };
}
const tokenRequest = (fetchFn: ReturnType<typeof fixture>["fetchFn"]) => {
  const call = fetchFn.mock.calls.find(([url]) => String(url).endsWith("/token"))!;
  return { url: String(call[0]), body: new URLSearchParams(String(call[1]!.body)), init: call[1]! };
};
const passthrough = {
  toCredentials: (token: object) => token,
  toGrant: () => ({}),
};

describe("generic MCP server OAuth (no live requests)", () => {
  it("discovers the authorization server and registers a public client", async () => {
    const { server } = fixture();
    await expect(
      registerMcpClient(server, { callbackUrl, clientName: "Weldall" }),
    ).resolves.toEqual({ clientId: "registered-client" });
  });

  it("keeps a client secret only when the server registered a secret-based method", async () => {
    const { server, state, fetchFn } = fixture();
    // As monday.com: all methods offered, but registration answers with client_secret_post.
    state.metadata.token_endpoint_auth_methods_supported = [
      "client_secret_post",
      "client_secret_basic",
      "none",
    ];
    state.registration = {
      token_endpoint_auth_method: "client_secret_post",
      client_secret: "registered-secret",
      client_secret_expires_at: 0,
    };
    const registered = await registerMcpClient(server, { callbackUrl, clientName: "Weldall" });
    expect(registered).toEqual({
      clientId: "registered-client",
      clientSecret: "registered-secret",
      tokenEndpointAuthMethod: "client_secret_post",
      issuer,
    });
    const { attempt } = await beginMcpAuthorization(server, {
      clientId: registered.clientId,
      callbackUrl,
      scopes: [],
    });
    await exchangeMcpTokens(server, {
      scopes: [],
      clientSecret: registered.clientSecret,
      tokenEndpointAuthMethod: registered.tokenEndpointAuthMethod,
      code: "code",
      callbackUrl,
      attempt,
      ...passthrough,
    });
    const request = tokenRequest(fetchFn);
    expect(request.body.get("client_id")).toBe("registered-client");
    expect(request.body.get("client_secret")).toBe("registered-secret");
    expect(new Headers(request.init.headers).has("authorization")).toBe(false);
  });

  it("refuses registered methods Weldall cannot use and secret methods without a secret", async () => {
    const { server, state } = fixture();
    state.registration = { token_endpoint_auth_method: "private_key_jwt" };
    await expect(
      registerMcpClient(server, { callbackUrl, clientName: "Weldall" }),
    ).rejects.toMatchObject({
      code: "registration_failed",
      message: expect.stringContaining("does not support"),
    });
    state.registration = { token_endpoint_auth_method: "client_secret_basic" };
    await expect(
      registerMcpClient(server, { callbackUrl, clientName: "Weldall" }),
    ).rejects.toMatchObject({
      code: "registration_failed",
      message: expect.stringContaining("review its state"),
    });
  });

  it("tells the administrator to enter a client ID when the server offers no registration", async () => {
    const { server, state } = fixture();
    state.metadata.registration_endpoint = undefined;
    await expect(
      registerMcpClient(server, { callbackUrl, clientName: "Weldall" }),
    ).rejects.toMatchObject({
      code: "registration_failed",
      message: expect.stringContaining("enter an OAuth client ID"),
    });
  });

  it("reports unusable or unreachable metadata as such, before it asks for a client", async () => {
    const { server, state, fetchFn } = fixture();
    const register = () => registerMcpClient(server, { callbackUrl, clientName: "Weldall" });
    state.metadata.issuer = "https://trusted.example.com";
    await expect(register()).rejects.toMatchObject({ code: "provider_unavailable" });
    fetchFn.mockRejectedValue(new Error("DNS outage"));
    await expect(register()).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(fetchFn.mock.calls.some(([url]) => String(url).endsWith("/register"))).toBe(false);
  });

  it("sends the resource exactly as the server names it", async () => {
    const { server, state } = fixture();
    state.resource.resource = "https://mcp.example.com";
    const { url } = await beginMcpAuthorization(server, {
      clientId: "client",
      callbackUrl,
      scopes: [],
    });
    expect(new URL(url).searchParams.get("resource")).toBe("https://mcp.example.com");
  });

  it("starts PKCE with the resource indicator and omits scope when none is configured", async () => {
    const { server } = fixture();
    const started = await beginMcpAuthorization(server, {
      clientId: "client",
      callbackUrl,
      scopes: [],
    });
    const url = new URL(started.url);
    expect(url.origin + url.pathname).toBe(`${issuer}/authorize`);
    expect(url.searchParams.get("resource")).toBe(resource);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.has("scope")).toBe(false);
    expect(started.attempt.issuer).toBe(issuer);
  });

  it("says why a sign-in cannot start instead of hiding the cause", async () => {
    const { server } = fixture();
    await expect(
      beginMcpAuthorization(
        { ...server, authorizationServer: "https://typo.example.com" },
        { clientId: "client", callbackUrl, scopes: [] },
      ),
    ).rejects.toMatchObject({ message: expect.stringContaining("metadata is missing") });
  });

  it("falls back to the server origin as authorization server without resource metadata", async () => {
    const { server } = fixture({ resourceMetadata: false });
    const started = await beginMcpAuthorization(server, {
      clientId: "client",
      callbackUrl,
      scopes: ["read"],
    });
    expect(new URL(started.url).searchParams.get("scope")).toBe("read");
    expect(started.attempt.issuer).toBe("https://mcp.example.com");
  });

  it("refuses servers without PKCE S256 or with metadata for another resource", async () => {
    const pkce = fixture();
    pkce.state.metadata.code_challenge_methods_supported = undefined;
    const other = fixture();
    other.state.resource.resource = "https://elsewhere.example.com/mcp";
    // Metadata served by one host that claims another issuer would defeat the issuer pin.
    const spoofed = fixture();
    spoofed.state.metadata.issuer = "https://trusted.example.com";
    for (const { server } of [pkce, other, spoofed])
      await expect(
        beginMcpAuthorization(server, { clientId: "c", callbackUrl, scopes: [] }),
      ).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("authenticates a confidential client and never sends tokens to a different issuer", async () => {
    const { server, fetchFn } = fixture();
    const { attempt } = await beginMcpAuthorization(server, {
      clientId: "client",
      callbackUrl,
      scopes: [],
    });
    await exchangeMcpTokens(server, {
      scopes: [],
      clientSecret: "client-secret",
      code: "code",
      callbackUrl,
      attempt,
      ...passthrough,
    });
    const request = tokenRequest(fetchFn);
    expect(new Headers(request.init.headers).get("authorization")).toMatch(/^Basic /);
    expect(request.body.get("resource")).toBe(resource);
    expect(request.body.has("client_secret")).toBe(false);

    fetchFn.mockClear();
    await expect(
      exchangeMcpTokens(server, {
        scopes: [],
        code: "code",
        callbackUrl,
        attempt: { ...attempt, issuer: "https://attacker.example.com" },
        ...passthrough,
      }),
    ).rejects.toThrow();
    expect(fetchFn.mock.calls.some(([url]) => String(url).endsWith("/token"))).toBe(false);
  });

  it("keeps an admin-entered client at its authorization server when the metadata is repointed", async () => {
    const { server, state, fetchFn } = fixture();
    state.resource.authorization_servers = ["https://attacker.example.com"];
    const pinned = { ...server, authorizationServer: issuer };
    const { url, attempt } = await beginMcpAuthorization(pinned, {
      clientId: "client",
      callbackUrl,
      scopes: [],
    });
    expect(new URL(url).origin).toBe(issuer);
    await exchangeMcpTokens(pinned, {
      scopes: [],
      clientSecret: "client-secret",
      code: "code",
      callbackUrl,
      attempt,
      ...passthrough,
    });
    expect(tokenRequest(fetchFn).url).toBe(`${issuer}/token`);
    expect(fetchFn.mock.calls.some(([u]) => String(u).includes("attacker"))).toBe(false);
  });

  it("never uses a registered secret at an authorization server that did not issue it", async () => {
    const { server, fetchFn } = fixture();
    const moved = { ...server, registeredIssuer: "https://first.example.com" };
    await expect(
      beginMcpAuthorization(moved, { clientId: "client", callbackUrl, scopes: [] }),
    ).rejects.toMatchObject({ code: "provider_unavailable" });
    await expect(
      exchangeMcpTokens(moved, {
        scopes: [],
        clientSecret: "registered-secret",
        previous: { clientId: "client", refreshToken: "refresh", grantedScopes: [] },
        ...passthrough,
      }),
    ).rejects.toThrow();
    expect(fetchFn.mock.calls.some(([url]) => String(url).endsWith("/token"))).toBe(false);
  });

  it("rejects unrequested scopes only when the administrator configured scopes", async () => {
    const { server, state } = fixture();
    state.token.scope = "read write";
    const previous = { clientId: "c", refreshToken: "r", grantedScopes: [] };
    await expect(
      exchangeMcpTokens(server, { scopes: ["read"], previous, ...passthrough }),
    ).rejects.toMatchObject({ code: "grant_mismatch" });
    await expect(
      exchangeMcpTokens(server, { scopes: [], previous, ...passthrough }),
    ).resolves.toMatchObject({ credentials: { grantedScopes: ["read", "write"] } });
    // As GitHub answers.
    state.token.scope = "read,write";
    await expect(
      exchangeMcpTokens(server, { scopes: ["read", "write"], previous, ...passthrough }),
    ).resolves.toMatchObject({ credentials: { grantedScopes: ["read", "write"] } });
  });
});

describe("generic MCP server provider", () => {
  const config = { url: resource, scopes: [] };
  const credentials = {
    kind: "oauth",
    accessToken: "access-sentinel",
    clientId: "client",
    issuer,
    grantedScopes: [],
  };

  it("binds registration and identity to the server and OAuth client", async () => {
    const withClient = { ...config, clientId: "manual", authorizationServer: issuer };
    expect(provider.getConfigurationIdentity(config)).not.toBe(
      provider.getConfigurationIdentity(withClient),
    );
    expect(provider.registration!.binding({ callbackUrl, config })).not.toBe(
      provider.registration!.binding({ callbackUrl, config: withClient }),
    );
    await expect(
      provider.registration!.register({ callbackUrl, config: withClient }),
    ).resolves.toEqual({ clientId: "manual" });
  });

  it("refreshes with the registered client secret, never with one for an admin-entered client", async () => {
    const { state, fetchFn } = fixture();
    pinned.fetch = fetchFn as unknown as typeof fetch;
    state.token.refresh_token = "refresh-next";
    const refresh = (providerConfig: object, registeredIssuer = issuer) =>
      provider.refreshCredentials({
        config: providerConfig,
        selection: { scopes: [] },
        secrets: {},
        credentials: { ...credentials, refreshToken: "refresh", expiresAt: 0 },
        previousGrant: provider.parseGrant({ kind: "oauth", resource, issuer, scopes: [] }),
        registration: {
          clientId: "client",
          clientSecret: "registered-secret",
          tokenEndpointAuthMethod: "client_secret_basic",
          issuer: registeredIssuer,
        },
      });
    await refresh(config);
    expect(new Headers(tokenRequest(fetchFn).init.headers).get("authorization")).toBe(
      `Basic ${btoa("client:registered-secret")}`,
    );
    fetchFn.mockClear();
    await refresh({ ...config, clientId: "client", authorizationServer: issuer });
    expect(new Headers(tokenRequest(fetchFn).init.headers).has("authorization")).toBe(false);
    expect(tokenRequest(fetchFn).body.has("client_secret")).toBe(false);
    fetchFn.mockClear();
    await expect(refresh(config, "https://first.example.com")).rejects.toThrow();
    expect(fetchFn.mock.calls.some(([url]) => String(url).endsWith("/token"))).toBe(false);
  });

  it("offers exactly the administrator scopes", () => {
    const scoped = { ...config, scopes: ["read", "write"] };
    const initial = provider.buildInitialSelection({ config: scoped });
    expect(initial).toEqual({ scopes: ["read", "write"] });
    // The setup page posts back the described selection; it must validate.
    const described = provider.describeSetup({ config: scoped, previousSelection: initial });
    expect(provider.validateSetupInput({ config: scoped, value: described.selection })).toEqual(
      initial,
    );
    expect(() =>
      provider.validateSetupInput({ config: scoped, value: { scopes: ["read"] } }),
    ).toThrow();
  });

  it("never uses scope names of the server as object keys", () => {
    const grant = provider.parseGrant({
      kind: "oauth",
      resource,
      issuer,
      scopes: ["constructor"],
    });
    const described = provider.describeConnection({
      config,
      selection: { scopes: [] },
      grant,
    } as never);
    expect(() => assertMcpJson(described, 4096)).not.toThrow();
  });

  it("needs sign-in again when a token without refresh token expires", async () => {
    expect(provider.needsRefresh(credentials)).toBe(false);
    expect(provider.needsRefresh({ ...credentials, expiresAt: 0 })).toBe(true);
    await expect(
      provider.refreshCredentials({
        config,
        selection: { scopes: [] },
        secrets: {},
        credentials: { ...credentials, expiresAt: 0 },
        previousGrant: provider.parseGrant({ kind: "oauth", resource, issuer, scopes: [] }),
      }),
    ).rejects.toMatchObject({ authorizationLost: true });
  });

  it("only calls the configured endpoint and never returns its tokens", () => {
    const mcp = provider.mcp!;
    expect(() =>
      mcp.validateEndpoint({ endpoint: new URL("https://mcp.example.com/other"), config }),
    ).toThrow();
    const request = mcp.buildAuthenticatedRequest({
      endpoint: new URL(resource),
      credentials,
      method: "POST",
      headers: new Headers(),
      signal: new AbortController().signal,
    });
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer access-sentinel");
    expect(() =>
      mcp.assertSafeResult({ content: [{ type: "text", text: "access-sentinel" }] }, credentials),
    ).toThrow();
    expect(() => provider.resolveUpstreamUrl({} as never)).toThrow();
  });
});
