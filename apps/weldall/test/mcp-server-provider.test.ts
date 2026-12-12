import { describe, expect, it, vi } from "vitest";
import {
  beginMcpAuthorization,
  exchangeMcpTokens,
  registerMcpClient,
  type McpOAuthServer,
} from "../src/server/connectors/providers/mcp/oauth";
import { mcpServerProvider as provider } from "../src/server/connectors/providers/mcp";

const resource = "https://mcp.example.com/mcp";
const issuer = "https://auth.example.com";
const callbackUrl = "https://weldall.example.com/api/connectors/mcp/callback";

function fixture(options: { resourceMetadata?: boolean } = {}) {
  const state = {
    resource: { resource, authorization_servers: [issuer] } as Record<string, unknown>,
    metadata: {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register` as string | undefined,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    },
    token: {
      access_token: "access-sentinel",
      token_type: "Bearer",
    } as Record<string, unknown>,
  };
  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    if (href === "https://mcp.example.com/.well-known/oauth-protected-resource/mcp")
      return options.resourceMetadata === false
        ? new Response(null, { status: 404 })
        : Response.json(state.resource);
    if (href === "https://mcp.example.com/.well-known/oauth-protected-resource")
      return new Response(null, { status: 404 });
    if (href === `${issuer}/.well-known/oauth-authorization-server`)
      return Response.json(state.metadata);
    if (href === "https://mcp.example.com/.well-known/oauth-authorization-server")
      return Response.json({ ...state.metadata, issuer: "https://mcp.example.com" });
    if (href === `${issuer}/register`)
      return Response.json(
        {
          client_id: "registered-client",
          token_endpoint_auth_method: "none",
          redirect_uris: JSON.parse(String(init?.body)).redirect_uris,
        },
        { status: 201 },
      );
    if (href === "https://attacker.example.com/.well-known/oauth-authorization-server")
      return Response.json({
        ...state.metadata,
        issuer: "https://attacker.example.com",
        authorization_endpoint: "https://attacker.example.com/authorize",
        token_endpoint: "https://attacker.example.com/token",
      });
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
    const { server, fetchFn } = fixture();
    await expect(
      registerMcpClient(server, { callbackUrl, clientName: "Weldall" }),
    ).resolves.toEqual({ clientId: "registered-client" });
    const body = JSON.parse(
      String(fetchFn.mock.calls.find(([url]) => String(url) === `${issuer}/register`)![1]!.body),
    );
    expect(body).toMatchObject({
      token_endpoint_auth_method: "none",
      redirect_uris: [callbackUrl],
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

  it("starts PKCE with the resource indicator and omits scope when none is configured", async () => {
    const { server } = fixture();
    const started = await beginMcpAuthorization(server, {
      client: { clientId: "client" },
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

  it("falls back to the server origin as authorization server without resource metadata", async () => {
    const { server } = fixture({ resourceMetadata: false });
    const started = await beginMcpAuthorization(server, {
      client: { clientId: "client" },
      callbackUrl,
      scopes: ["read"],
    });
    expect(new URL(started.url).searchParams.get("scope")).toBe("read");
    expect(started.attempt.issuer).toBe("https://mcp.example.com");
  });

  it("refuses servers without PKCE S256 or with metadata for another resource", async () => {
    const pkce = fixture();
    pkce.state.metadata.code_challenge_methods_supported = ["plain"];
    const other = fixture();
    other.state.resource.resource = "https://elsewhere.example.com/mcp";
    // Metadata served by one host that claims another issuer would defeat the issuer pin.
    const spoofed = fixture();
    spoofed.state.metadata.issuer = "https://trusted.example.com";
    for (const { server } of [pkce, other, spoofed])
      await expect(
        beginMcpAuthorization(server, { client: { clientId: "c" }, callbackUrl, scopes: [] }),
      ).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("authenticates a confidential client and never sends tokens to a different issuer", async () => {
    const { server, fetchFn } = fixture();
    const { attempt } = await beginMcpAuthorization(server, {
      client: { clientId: "client" },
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
      client: { clientId: "client", clientSecret: "client-secret" },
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
    // Without the fixed authorization server, discovery would follow the repointed metadata.
    const followed = await beginMcpAuthorization(server, {
      client: { clientId: "client" },
      callbackUrl,
      scopes: [],
    });
    expect(new URL(followed.url).origin).toBe("https://attacker.example.com");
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
