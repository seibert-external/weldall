import { beforeEach, describe, expect, it, vi } from "vitest";
import { calculateJwkThumbprint, decodeJwt } from "jose";
import {
  JWT_DPOP_GRANT,
  WeldallAuthError,
  consumeReplay,
  createDpopProof,
  generateEs256KeyPair,
  inMemory,
  initWeldall,
  isSha256JwkThumbprint,
  issueAccessToken,
  issueIdJag as issueSdkIdJag,
  oauthErrorResponse,
  parseSkillCatalog,
  signEs256,
  verifyAccessToken,
  verifyIdJag,
  type DpopKeyPair,
  type WeldallOptions,
  agentListSchema,
  parseAgentCatalogPage,
} from "../src/index.js";

const host = "https://weldall.example";
const discoveryProxyOrigin = "https://weldall-discovery-proxy.example";
const jwksUrl = `${host}/api/oauth/jwks`;
const origin = "https://expenses.example";
const resource = `${origin}/api`;
const clientId = "weldall-cli-at-expenses";
let weldallKey: DpopKeyPair;
let localKey: DpopKeyPair;
let deviceKey: DpopKeyPair;
let discoveredKey: DpopKeyPair;
let discoveredKid: string;
let fetchCalls: string[];

const issueIdJag = (input: Omit<Parameters<typeof issueSdkIdJag>[0], "email">) =>
  issueSdkIdJag({ ...input, email: "user@example.com" });

it.each([[""], ["x".repeat(41)], Array.from({ length: 21 }, (_, index) => `tag-${index}`)])(
  "rejects invalid published skill tags",
  (tags) => {
    expect(() =>
      parseSkillCatalog({
        schemaVersion: 1,
        resource,
        skills: [
          {
            id: "review",
            title: "Review expenses",
            requiredScopes: [],
            visibility: "DEFAULT",
            content: "# Review expenses",
            meta: { tags },
          },
        ],
      }),
    ).toThrow(/meta/);
  },
);

beforeEach(async () => {
  weldallKey = await generateEs256KeyPair();
  localKey = await generateEs256KeyPair();
  deviceKey = await generateEs256KeyPair();
  discoveredKey = weldallKey;
  discoveredKid = "w1";
  fetchCalls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push(url);
      if (
        url === `${host}/.well-known/oauth-authorization-server` ||
        url === `${discoveryProxyOrigin}/.well-known/oauth-authorization-server`
      )
        return Response.json({ issuer: host, jwks_uri: jwksUrl });
      if (url === jwksUrl || url === `${discoveryProxyOrigin}/api/oauth/jwks`)
        return Response.json({
          keys: [
            {
              ...discoveredKey.publicJwk,
              kid: discoveredKid,
              alg: "ES256",
              use: "sig",
            },
          ],
        });
      return new Response(null, { status: 404 });
    }),
  );
});

const sdk = (overrides: Partial<WeldallOptions> = {}) =>
  initWeldall(host, {
    resource,
    publicOrigin: origin,
    clientId,
    supportedScopes: ["read", "write", "admin"],
    signingKey: {
      kid: "local",
      privateJwk: localKey.privateJwk,
      publicJwk: localKey.publicJwk,
    },
    replayStore: inMemory({ suppressWarning: true }),
    ...overrides,
  });

const assertion = (key = weldallKey, kid = "w1", scopes = ["read", "write"]) =>
  issueIdJag({
    issuer: host,
    subject: "user-1",
    audience: origin,
    clientId,
    resource,
    scopes,
    jkt: deviceKey.jkt,
    kid,
    privateJwk: key.privateJwk,
  });

async function exchange(instance = sdk(), jag = assertion()) {
  const proof = await createDpopProof({
    ...deviceKey,
    method: "POST",
    url: `${origin}/oauth/token`,
  });
  const response = await instance.handlers.token(
    new Request(`${origin}/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: proof,
      },
      body: new URLSearchParams({
        grant_type: JWT_DPOP_GRANT,
        assertion: await jag,
      }),
    }),
  );
  const body = (await response.clone().json()) as {
    access_token?: string;
    error?: string;
  };
  return { instance, response, body };
}

async function protectedRequest(token: string, url = `${origin}/api/expenses`, method = "GET") {
  const proof = await createDpopProof({
    ...deviceKey,
    method,
    url,
    accessToken: token,
  });
  return new Request(url, {
    method,
    headers: { authorization: `DPoP ${token}`, dpop: proof },
  });
}

describe("configuration and metadata", () => {
  it("fails invalid local configuration synchronously", () => {
    expect(() => initWeldall("http://remote.example", {} as never)).toThrow("HTTPS");
    expect(() =>
      initWeldall(host, {
        resource,
        publicOrigin: `${origin}/path`,
        clientId,
        supportedScopes: [],
        signingKey: {} as never,
        replayStore: "disabled",
      }),
    ).toThrow("origin");
    expect(() =>
      initWeldall(host, {
        resource,
        publicOrigin: origin,
        clientId,
        supportedScopes: [],
        signingKey: {
          kid: "bad",
          privateJwk: localKey.privateJwk,
          publicJwk: weldallKey.publicJwk,
        },
        replayStore: "disabled",
      }),
    ).toThrow("signing key");
    expect(() =>
      initWeldall(host, {
        resource,
        publicOrigin: origin,
        clientId,
        supportedScopes: [],
        signingKey: {
          kid: "local",
          privateJwk: localKey.privateJwk,
          publicJwk: localKey.publicJwk,
        },
        replayStore: "disabled",
        discoveryTimeoutMs: 0,
      }),
    ).toThrow("discoveryTimeoutMs");
    expect(() => sdk({ discoveryProxyOrigin: "" })).toThrow("discoveryProxyOrigin");
    expect(() => sdk({ discoveryProxyOrigin: "http://proxy.example" })).toThrow("HTTPS");
    expect(() => sdk({ discoveryProxyOrigin: `${discoveryProxyOrigin}/path` })).toThrow("origin");
    expect(() => sdk()).not.toThrow();
  });

  it("warns once for process-local replay storage unless suppressed", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    inMemory();
    inMemory();
    inMemory({ suppressWarning: true });
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it("preloads only on ready and publishes resource metadata/JWKS", async () => {
    const instance = sdk();
    expect(fetchCalls).toEqual([]);
    await instance.ready();
    expect(fetchCalls).toEqual([`${host}/.well-known/oauth-authorization-server`, jwksUrl]);
    await expect(instance.handlers.protectedResourceMetadata()).resolves.toMatchObject({
      status: 200,
    });
    const authorizationServerMetadata = (await (
      await instance.handlers.authorizationServerMetadata()
    ).json()) as Record<string, unknown>;
    expect(authorizationServerMetadata).toMatchObject({
      response_types_supported: [],
      token_endpoint_auth_methods_supported: ["none"],
    });
    const jwks = (await (await instance.handlers.jwks()).json()) as {
      keys: { kid: string }[];
    };
    expect(jwks.keys.map(({ kid }) => kid)).toEqual(["local"]);
  });

  it("retrieves canonical Weldall metadata and keys through a discovery proxy", async () => {
    const instance = sdk({ discoveryProxyOrigin });
    await instance.ready();
    expect(fetchCalls).toEqual([
      `${discoveryProxyOrigin}/.well-known/oauth-authorization-server`,
      `${discoveryProxyOrigin}/api/oauth/jwks`,
    ]);

    const result = await exchange(instance);
    expect(result.response.status).toBe(200);
  });

  it("publishes and protects a skill catalog with a replay-safe service assertion", async () => {
    const instance = initWeldall(host, {
      resource,
      publicOrigin: origin,
      clientId,
      supportedScopes: ["expenses:read"],
      signingKey: {
        kid: "local",
        privateJwk: localKey.privateJwk,
        publicJwk: localKey.publicJwk,
      },
      replayStore: inMemory({ suppressWarning: true }),
      skills: {
        items: [
          {
            id: "review",
            title: "Review expenses",
            requiredScopes: ["expenses:read"],
            visibility: "DEFAULT",
            content: "# Review expenses",
            meta: {
              tags: ["finance", "review"],
              owner: "user-123",
              appearance: { icon: "file-text", gradientFrom: "invalid-but-safe" },
            },
            lastUpdatedAt: "not restricted to a timestamp",
          },
        ],
      },
    });
    const metadata = (await (await instance.handlers.protectedResourceMetadata()).json()) as Record<
      string,
      unknown
    >;
    expect(metadata.weldall_skills_endpoint).toBe(`${origin}/.well-known/weldall-skills`);
    const now = Math.floor(Date.now() / 1_000);
    const token = await signEs256(
      {
        iss: host,
        sub: host,
        aud: `${origin}/.well-known/weldall-skills`,
        resource,
        purpose: "skills:read",
        iat: now,
        exp: now + 60,
        jti: "skills-test",
      },
      {
        kid: "w1",
        privateJwk: weldallKey.privateJwk,
        typ: "weldall-skills+jwt",
      },
    );
    const request = () =>
      new Request(`${origin}/.well-known/weldall-skills`, {
        headers: { authorization: `Bearer ${token}` },
      });
    const response = await instance.handlers.skills(request());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      schemaVersion: 1,
      resource,
      skills: [
        {
          id: "review",
          visibility: "DEFAULT",
          meta: {
            tags: ["finance", "review"],
            owner: "user-123",
            appearance: { icon: "file-text", gradientFrom: "invalid-but-safe" },
          },
          lastUpdatedAt: "not restricted to a timestamp",
        },
      ],
    });
    await expect(instance.handlers.skills(request())).resolves.toMatchObject({
      status: 401,
    });
  });

  it("publishes a paged agent catalog for an agents assertion only", async () => {
    const agent = (id: string) => ({
      id,
      name: "Intranet helper",
      description: "Answers questions about the intranet",
      owner: "user-123",
      scopes: ["expenses:read"],
      config: { format: "weldall-agent", version: 1, definition: { instructions: "Help." } },
      revision: 1,
      createdAt: "2026-11-19T09:30:00.000Z",
      updatedAt: "2026-11-20T10:00:00.000Z",
      expiresAt: "2027-02-18T10:00:00.000Z",
    });
    const cursors: Array<string | undefined> = [];
    const base = {
      resource,
      publicOrigin: origin,
      clientId,
      supportedScopes: ["expenses:read"],
      signingKey: { kid: "local", privateJwk: localKey.privateJwk, publicJwk: localKey.publicJwk },
      replayStore: inMemory({ suppressWarning: true }),
    };
    const instance = initWeldall(host, {
      ...base,
      agents: {
        api: { endpoint: `${origin}/api/agents`, scope: "expenses:read" },
        load: ({ cursor }) => {
          cursors.push(cursor);
          return cursor === undefined
            ? { agents: [agent("agt_1")], nextCursor: "page-2" }
            : { agents: [agent("agt_2")] };
        },
      },
    });
    const endpoint = `${origin}/.well-known/weldall-agents`;
    expect(instance.agentsEndpoint).toBe(endpoint);
    const metadata = (await (await instance.handlers.protectedResourceMetadata()).json()) as Record<
      string,
      unknown
    >;
    expect(metadata.weldall_agents_endpoint).toBe(endpoint);
    expect(metadata.weldall_agents_api).toEqual({
      endpoint: `${origin}/api/agents`,
      scope: "expenses:read",
    });

    const now = Math.floor(Date.now() / 1_000);
    const assertion = (
      jti: string,
      claims: Record<string, unknown> = {},
      typ = "weldall-agents+jwt",
    ) =>
      signEs256(
        {
          iss: host,
          sub: host,
          aud: endpoint,
          resource,
          purpose: "agents:read",
          iat: now,
          exp: now + 60,
          jti,
          ...claims,
        },
        { kid: "w1", privateJwk: weldallKey.privateJwk, typ },
      );
    const read = (token: string, query = "") =>
      instance.handlers.agents(
        new Request(`${endpoint}${query}`, { headers: { authorization: `Bearer ${token}` } }),
      );

    const firstToken = await assertion("agents-1");
    const first = await read(firstToken);
    expect(first.status).toBe(200);
    const firstPage = parseAgentCatalogPage(await first.json(), resource);
    expect(firstPage).toMatchObject({
      agents: [{ id: "agt_1" }],
      skipped: 0,
      nextCursor: "page-2",
    });
    // Each assertion reads one page.
    expect((await read(firstToken, "?cursor=page-2")).status).toBe(401);
    const second = await read(await assertion("agents-2"), "?cursor=page-2");
    expect(parseAgentCatalogPage(await second.json(), resource)).toMatchObject({
      agents: [{ id: "agt_2" }],
      nextCursor: undefined,
    });
    expect(cursors).toEqual([undefined, "page-2"]);

    // The purpose is a claim of the assertion: a skills assertion does not read agents.
    expect((await read(await assertion("agents-3", { purpose: "skills:read" }))).status).toBe(401);
    expect((await read(await assertion("agents-4", {}, "weldall-skills+jwt"))).status).toBe(401);
    expect((await read(await assertion("agents-5"), "?cursor=")).status).toBe(400);
    expect(cursors).toHaveLength(2);

    const unconfigured = initWeldall(host, base);
    expect((await unconfigured.handlers.agents(new Request(endpoint))).status).toBe(404);
    expect(
      await (await unconfigured.handlers.protectedResourceMetadata()).json(),
    ).not.toHaveProperty("weldall_agents_endpoint");
    expect(() =>
      initWeldall(host, {
        ...base,
        agents: {
          load: () => ({ agents: [] }),
          api: { endpoint: "https://elsewhere.example.com/api/agents", scope: "expenses:read" },
        },
      }),
    ).toThrow("agents API endpoint and scope must match this resource");
    expect(() =>
      initWeldall(host, {
        ...base,
        replayStore: "disabled",
        agents: { load: () => ({ agents: [] }) },
      }),
    ).toThrow("agent publication requires replay protection");
  });

  it("leaves out a published agent that breaks the contract and keeps the others", () => {
    const valid = {
      id: "agt_1",
      name: "Helper",
      description: "",
      owner: "user-123",
      scopes: [],
      config: { format: "weldall-agent", version: 1, definition: {} },
      revision: 1,
      createdAt: "2026-11-19T09:30:00.000Z",
      updatedAt: "2026-11-19T09:30:00.000Z",
      expiresAt: "2027-02-18T10:00:00.000Z",
      addedLater: true,
    };
    const page = (agents: unknown[]) => ({ schemaVersion: 1, resource, agents });
    expect(
      parseAgentCatalogPage(
        page([
          valid,
          { ...valid, id: "agt_2", scopes: ["not a scope"] },
          { ...valid, id: "agt_3", config: { ...valid.config, definition: [] } },
          { ...valid, id: "agt_4", expiresAt: "tomorrow" },
        ]),
        resource,
      ),
    ).toMatchObject({ skipped: 3, agents: [{ id: "agt_1" }] });
    expect(() => parseAgentCatalogPage(page([valid]), "https://other.example.com/api")).toThrow();
    expect(() => parseAgentCatalogPage({ ...page([]), extra: true })).toThrow();
    expect(
      agentListSchema.safeParse({ items: [], warnings: [], registries: [], shareableScopes: [] })
        .success,
    ).toBe(true);
    expect(agentListSchema.safeParse({ items: [], warnings: [], registries: [] }).success).toBe(
      false,
    );
  });

  it("maps unknown endpoint failures to server errors", async () => {
    const response = oauthErrorResponse(new Error("database unavailable"));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "server_error",
      error_description: "server error",
    });
  });

  it("marks replay rejection structurally instead of relying on message text", async () => {
    await expect(
      consumeReplay(
        { consume: async () => false },
        "dpop",
        "duplicate",
        new Date(Date.now() + 60_000),
        { code: "invalid_dpop_proof", message: "already seen" },
      ),
    ).rejects.toMatchObject({ reason: "replay_detected" });
  });

  it("matches the official RFC 7638 JWK thumbprint vector", async () => {
    const thumbprint = await calculateJwkThumbprint(
      {
        kty: "RSA",
        n: "0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw",
        e: "AQAB",
        alg: "RS256",
        kid: "2011-04-29",
      },
      "sha256",
    );
    expect(thumbprint).toBe("NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs");
    expect(isSha256JwkThumbprint(thumbprint)).toBe(true);
  });
});

describe("exchange and verification", () => {
  it("exchanges a pinned ID-JAG and verifies local tokens without Weldall network", async () => {
    const { instance, response, body } = await exchange();
    expect(response.status).toBe(200);
    expect(decodeJwt(body.access_token!)).toMatchObject({
      iss: origin,
      aud: resource,
      sub: "user-1",
      email: "user@example.com",
      email_verified: true,
      scope: "read write",
      cnf: { jkt: deviceKey.jkt },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    const auth = await instance.verify(await protectedRequest(body.access_token!), {
      scopes: ["read"],
      anyScopes: ["write", "admin"],
    });
    expect(auth).toMatchObject({
      identityType: "user",
      subject: "user-1",
      email: "user@example.com",
      emailVerified: true,
      identity: {
        type: "user",
        subject: "user-1",
        email: "user@example.com",
        emailVerified: true,
      },
      scopes: ["read", "write"],
    });
  });

  it("rejects locally signed tokens with the wrong issuer or audience", async () => {
    const instance = sdk();
    for (const claims of [
      { issuer: "https://wrong.example", resource },
      { issuer: origin, resource: "https://wrong.example/api" },
    ]) {
      const token = await issueAccessToken({
        ...claims,
        subject: "user-1",
        email: "user@example.com",
        clientId,
        scopes: ["read"],
        jkt: deviceKey.jkt,
        kid: "local",
        privateJwk: localKey.privateJwk,
      });
      await expect(instance.verify(await protectedRequest(token))).rejects.toMatchObject({
        code: "invalid_token",
        status: 401,
      });
      await expect(
        verifyAccessToken(token, {
          issuer: origin,
          resource,
          clientId,
          kid: "local",
          publicJwk: localKey.publicJwk,
        }),
      ).rejects.toMatchObject({ code: "invalid_token", status: 401 });
    }
  });

  it.each([
    ["missing email", { email: undefined }],
    ["invalid email", { email: "not-an-email" }],
    ["unverified email", { email_verified: false }],
  ])("rejects an access token with %s", async (_name, patch) => {
    const valid = decodeJwt(
      await issueAccessToken({
        issuer: origin,
        subject: "user-1",
        email: "user@example.com",
        resource,
        clientId,
        scopes: ["read"],
        jkt: deviceKey.jkt,
        kid: "local",
        privateJwk: localKey.privateJwk,
      }),
    );
    const token = await signEs256(
      { ...valid, ...patch },
      { kid: "local", privateJwk: localKey.privateJwk, typ: "at+jwt" },
    );
    await expect(sdk().verify(await protectedRequest(token))).rejects.toMatchObject({
      code: "invalid_token",
      status: 401,
    });
    await expect(
      verifyAccessToken(token, {
        issuer: origin,
        resource,
        clientId,
        kid: "local",
        publicJwk: localKey.publicJwk,
      }),
    ).rejects.toMatchObject({ code: "invalid_token", status: 401 });
  });

  it("returns consistent 401/403 responses and detects proof replay", async () => {
    const { instance, body } = await exchange();
    const request = await protectedRequest(body.access_token!);
    await expect(instance.verify(request, { scopes: ["admin"] })).rejects.toMatchObject({
      code: "insufficient_scope",
      status: 403,
    });
    const malformedProof = await instance.verifyNoThrow(
      new Request(`${origin}/api/expenses`, {
        headers: {
          authorization: `DPoP ${body.access_token!}`,
          dpop: "not-a-proof",
        },
      }),
      { scopes: ["admin"] },
    );
    expect(malformedProof.ok).toBe(false);
    if (!malformedProof.ok) {
      expect(malformedProof.response.status).toBe(401);
      expect(malformedProof.error.code).toBe("invalid_dpop_proof");
    }
    const first = await protectedRequest(body.access_token!);
    const proof = first.headers.get("dpop")!;
    await instance.verify(first);
    const replay = await instance.verifyNoThrow(
      new Request(first.url, {
        headers: {
          authorization: first.headers.get("authorization")!,
          dpop: proof,
        },
      }),
    );
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.response.status).toBe(401);
      expect(replay.response.headers.get("www-authenticate")).toContain("invalid_dpop_proof");
    }
  });

  it("does not let a network-path request escape the configured public origin", async () => {
    const { instance, body } = await exchange();
    const token = body.access_token!;
    const proof = await createDpopProof({
      ...deviceKey,
      method: "GET",
      url: "https://evil.example/path",
      accessToken: token,
    });
    await expect(
      instance.verify(
        new Request(`${origin}//evil.example/path`, {
          headers: { authorization: `DPoP ${token}`, dpop: proof },
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_dpop_proof", status: 401 });
  });

  it("issues an ID-JAG for five minutes unless a shorter lifetime is asked for", async () => {
    const lifetime = async (lifetimeSeconds?: number) => {
      const { iat, exp } = decodeJwt(
        await issueIdJag({
          issuer: host,
          subject: "user-1",
          audience: origin,
          clientId,
          resource,
          scopes: ["read"],
          jkt: deviceKey.jkt,
          kid: "w1",
          privateJwk: weldallKey.privateJwk,
          ...(lifetimeSeconds === undefined ? {} : { lifetimeSeconds }),
        }),
      );
      return exp! - iat!;
    };
    await expect(lifetime()).resolves.toBe(300);
    await expect(lifetime(300)).resolves.toBe(300);
    await expect(lifetime(60)).resolves.toBe(60);
    for (const invalid of [0, -60, 301, 1.5, Number.NaN])
      await expect(lifetime(invalid)).rejects.toThrow("invalid ID-JAG issuance claims");
  });

  it("pins ID-JAG audience, client, resource, and supported scopes", async () => {
    const invalidAssertions = [
      issueIdJag({
        issuer: host,
        subject: "user-1",
        audience: "https://wrong.example",
        clientId,
        resource,
        scopes: ["read"],
        jkt: deviceKey.jkt,
        kid: "w1",
        privateJwk: weldallKey.privateJwk,
      }),
      issueIdJag({
        issuer: host,
        subject: "user-1",
        audience: origin,
        clientId: "wrong",
        resource,
        scopes: ["read"],
        jkt: deviceKey.jkt,
        kid: "w1",
        privateJwk: weldallKey.privateJwk,
      }),
      issueIdJag({
        issuer: host,
        subject: "user-1",
        audience: origin,
        clientId,
        resource: "https://wrong.example/api",
        scopes: ["read"],
        jkt: deviceKey.jkt,
        kid: "w1",
        privateJwk: weldallKey.privateJwk,
      }),
      issueIdJag({
        issuer: host,
        subject: "user-1",
        audience: origin,
        clientId,
        resource,
        scopes: ["unknown"],
        jkt: deviceKey.jkt,
        kid: "w1",
        privateJwk: weldallKey.privateJwk,
      }),
    ];
    for (const jag of invalidAssertions)
      expect((await exchange(sdk(), jag)).response.status).toBe(400);
  });

  it.each([
    ["missing email", { email: undefined }],
    ["invalid email", { email: "not-an-email" }],
    ["unverified email", { email_verified: false }],
  ])("rejects an ID-JAG with %s", async (_name, patch) => {
    const valid = decodeJwt(await assertion());
    const jag = await signEs256(
      { ...valid, ...patch },
      { kid: "w1", privateJwk: weldallKey.privateJwk, typ: "oauth-id-jag+jwt" },
    );
    await expect(
      verifyIdJag(jag, {
        issuer: host,
        audience: origin,
        resource,
        clientId,
        kid: "w1",
        publicJwk: weldallKey.publicJwk,
        allowedScopes: ["read", "write"],
      }),
    ).rejects.toMatchObject({ code: "invalid_grant" });
    expect((await exchange(sdk(), Promise.resolve(jag))).response.status).toBe(400);
  });

  const callerWithName = async (name: unknown) => {
    const jag = await signEs256(
      { ...decodeJwt(await assertion()), name },
      { kid: "w1", privateJwk: weldallKey.privateJwk, typ: "oauth-id-jag+jwt" },
    );
    const instance = sdk();
    const { response } = await exchange(instance, Promise.resolve(jag));
    expect(response.status).toBe(200);
    const { access_token: token } = (await response.json()) as { access_token: string };
    const auth = await instance.verify(await protectedRequest(token), { scopes: ["read"] });
    return { token: decodeJwt(token), identity: auth.identity };
  };

  it("hands the person's display name from the ID-JAG to the resource", async () => {
    const { token, identity } = await callerWithName(" Zoe\u0308 O'Neil ");
    expect(token.name).toBe("Zo\u00eb O'Neil");
    expect(identity).toMatchObject({ type: "user", name: "Zo\u00eb O'Neil" });
  });

  it.each([
    ["missing", undefined],
    ["empty", "  "],
    ["not a string", { first: "Ada" }],
    ["too long", "x".repeat(201)],
    ["with a line break", "Ada\nBerg"],
    ["with a direction override", "Ada\u202egreB"],
  ])("accepts an ID-JAG whose name is %s, and hands on none", async (_case, name) => {
    const { token, identity } = await callerWithName(name);
    expect(token).not.toHaveProperty("name");
    expect(identity).not.toHaveProperty("name");
  });

  it("issues tokens without a name that cannot be shown", async () => {
    const issued = (name?: string | null) =>
      issueSdkIdJag({
        issuer: host,
        subject: "user-1",
        email: "user@example.com",
        name,
        audience: origin,
        clientId,
        resource,
        scopes: ["read"],
        jkt: deviceKey.jkt,
        kid: "w1",
        privateJwk: weldallKey.privateJwk,
      });
    expect(decodeJwt(await issued("Ada Berg")).name).toBe("Ada Berg");
    for (const name of [undefined, null, "", "Ada\u0000"])
      expect(decodeJwt(await issued(name))).not.toHaveProperty("name");
  });

  it("atomically consumes ID-JAGs and enforces strict token forms", async () => {
    const instance = sdk();
    const jag = await assertion();
    const make = async () => exchange(instance, Promise.resolve(jag));
    const results = await Promise.all([make(), make()]);
    expect(results.map(({ response }) => response.status).sort()).toEqual([200, 400]);
    const bad = await instance.handlers.token(
      new Request(`${origin}/oauth/token`, { method: "GET" }),
    );
    expect(bad.status).toBe(400);
  });

  it("refreshes JWKS once for an unknown rotated kid", async () => {
    const instance = sdk();
    await instance.ready();
    const rotated = await generateEs256KeyPair();
    discoveredKey = rotated;
    discoveredKid = "w2";
    const result = await exchange(instance, assertion(rotated, "w2", ["read"]));
    expect(result.response.status).toBe(200);
    expect(fetchCalls.filter((url) => url === jwksUrl)).toHaveLength(2);
  });

  it("refreshes JWKS when a rotated key reuses the kid", async () => {
    const instance = sdk();
    await instance.ready();
    const rotated = await generateEs256KeyPair();
    discoveredKey = rotated;
    const result = await exchange(instance, assertion(rotated, "w1", ["read"]));
    expect(result.response.status).toBe(200);
    expect(fetchCalls.filter((url) => url === jwksUrl)).toHaveLength(2);
  });

  it("shares a same-kid rotation refresh across concurrent exchanges", async () => {
    const instance = sdk();
    await instance.ready();
    const rotated = await generateEs256KeyPair();
    discoveredKey = rotated;
    const results = await Promise.all([
      exchange(instance, assertion(rotated, "w1", ["read"])),
      exchange(instance, assertion(rotated, "w1", ["read"])),
    ]);
    expect(results.map(({ response }) => response.status)).toEqual([200, 200]);
    expect(fetchCalls.filter((url) => url === jwksUrl)).toHaveLength(2);
  });

  it("stops trusting a removed Weldall key after the JWKS cache expires", async () => {
    const instance = sdk();
    await instance.ready();
    const removedKey = weldallKey;
    discoveredKey = await generateEs256KeyPair();
    discoveredKid = "w2";
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    const result = await exchange(instance, assertion(removedKey, "w1", ["read"]));
    nowSpy.mockRestore();
    expect(result.response.status).toBe(400);
    expect(result.body.error).toBe("invalid_grant");
    expect(fetchCalls.filter((url) => url === jwksUrl).length).toBeGreaterThanOrEqual(2);
  });

  it("fails closed when replay storage fails", async () => {
    const instance = initWeldall(host, {
      resource,
      publicOrigin: origin,
      clientId,
      supportedScopes: ["read"],
      signingKey: {
        kid: "local",
        privateJwk: localKey.privateJwk,
        publicJwk: localKey.publicJwk,
      },
      replayStore: {
        consume: async () => {
          throw new Error("redis unavailable");
        },
      },
    });
    const result = await exchange(instance, assertion(weldallKey, "w1", ["read"]));
    expect(result.response.status).toBe(503);
    expect(result.body.error).toBe("temporarily_unavailable");
  });
});

describe("discovery and signing hardening", () => {
  it("does not accept the discovery proxy as the token issuer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          issuer: discoveryProxyOrigin,
          jwks_uri: `${discoveryProxyOrigin}/api/oauth/jwks`,
        }),
      ),
    );
    await expect(sdk({ discoveryProxyOrigin }).ready()).rejects.toBeInstanceOf(WeldallAuthError);
  });

  it.each([
    { issuer: "https://evil.example", jwks_uri: `${host}/jwks` },
    { issuer: host, jwks_uri: "https://evil.example/jwks" },
    { issuer: host, jwks_uri: `${host}/jwks?redirect=evil` },
  ])("rejects unsafe discovery metadata: $jwks_uri", async (metadata) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(metadata)),
    );
    await expect(sdk().ready()).rejects.toBeInstanceOf(WeldallAuthError);
  });

  it("accepts and validates a KMS-style async signer", async () => {
    const provider = {
      current: async () => ({
        kid: "kms",
        publicJwk: localKey.publicJwk,
        sign: (payload: Parameters<typeof signEs256>[0], header: { kid: string; typ: string }) =>
          signEs256(payload, {
            kid: header.kid,
            privateJwk: localKey.privateJwk,
            typ: header.typ,
          }),
      }),
      jwks: async () => [{ ...localKey.publicJwk, kid: "kms" }],
    };
    const instance = initWeldall(host, {
      resource,
      publicOrigin: origin,
      clientId,
      supportedScopes: ["read"],
      signingKey: provider,
      replayStore: inMemory({ suppressWarning: true }),
    });
    expect((await exchange(instance, assertion(weldallKey, "w1", ["read"]))).response.status).toBe(
      200,
    );
  });

  it.each([
    async () => "not-a-jwt",
    async (payload: Parameters<typeof signEs256>[0], header: { kid: string; typ: string }) => {
      payload.scope = "admin";
      return signEs256(payload, {
        kid: header.kid,
        privateJwk: localKey.privateJwk,
        typ: header.typ,
      });
    },
  ])("rejects invalid or payload-mutating async signer output", async (sign) => {
    const provider = {
      current: async () => ({
        kid: "kms",
        publicJwk: localKey.publicJwk,
        sign,
      }),
      jwks: async () => [{ ...localKey.publicJwk, kid: "kms" }],
    };
    const instance = initWeldall(host, {
      resource,
      publicOrigin: origin,
      clientId,
      supportedScopes: ["read"],
      signingKey: provider,
      replayStore: inMemory({ suppressWarning: true }),
    });
    const result = await exchange(instance, assertion(weldallKey, "w1", ["read"]));
    expect(result.response.status).toBe(500);
    expect(result.body.error).toBe("server_error");
  });
});
