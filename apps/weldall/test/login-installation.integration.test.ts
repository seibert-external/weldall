import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { ADMIN_SCOPE_KEY, LOGIN_SCOPE_KEY } from "@weldall/db";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const fixture = vi.hoisted(() => ({
  prisma: null as unknown as PrismaClient,
  claims: {} as Record<string, unknown>,
  // The discovery document and ID tokens name this issuer; tests reset it after use.
  issuer: "https://id.example.com",
  nonce: "",
  offline: false,
  pauseDiscovery: null as (() => Promise<void>) | null,
  pauseExchange: null as (() => Promise<void>) | null,
  privateKey: null as unknown as CryptoKey,
  jwk: {} as Record<string, unknown>,
}));
vi.mock("@weldall/db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // Better Auth retains its adapter client; delegate to the current disposable DB as well.
  db: new Proxy({} as PrismaClient, {
    get: (_, property) => {
      const value = Reflect.get(fixture.prisma, property);
      return typeof value === "function" ? value.bind(fixture.prisma) : value;
    },
  }),
}));
// Pages read the browser's cookies through Next, which has no request here.
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: cookieHeader() }) }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  redirect: (path: string) => {
    throw new Error(`redirect ${path}`);
  },
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  after: () => undefined,
}));
const upstreamFetch = async (url: string) => {
  if (fixture.offline) throw new Error("fixture offline");
  if (url.endsWith("openid-configuration")) {
    await fixture.pauseDiscovery?.();
    return Response.json({
      issuer: fixture.issuer,
      authorization_endpoint: "https://id.example.com/authorize",
      token_endpoint: "https://id.example.com/token",
      jwks_uri: "https://id.example.com/jwks",
      response_types_supported: ["code"],
      id_token_signing_alg_values_supported: ["ES256"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
    });
  }
  if (url.endsWith("/jwks")) return Response.json({ keys: [fixture.jwk] });
  if (url.endsWith("/token")) {
    await fixture.pauseExchange?.();
    return Response.json({
      access_token: "fixture-access-token",
      token_type: "Bearer",
      id_token: await new SignJWT({
        nonce: fixture.nonce,
        email: "alice@example.com",
        email_verified: true,
        ...fixture.claims,
      })
        .setProtectedHeader({ alg: "ES256", kid: "test" })
        .setIssuer(fixture.issuer)
        .setAudience("client")
        .setSubject(String(fixture.claims.sub ?? "alice"))
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(fixture.privateKey),
    });
  }
  throw new Error("unexpected upstream");
};
import { AUDIT_EVENT_TYPES } from "../src/lib/audit";
import {
  completeVerifiedAttempt,
  consumeAttempt,
  firstProviderId,
  callbackUrl,
  completeInstallationFromEnvironment,
  linkIdentity,
  publicLoginProviders,
  startSetup,
  type ConsumedAttempt,
} from "../src/server/auth/login-service";
import { providerConfigSchema } from "../src/server/auth/oidc-config";
import { digest, seal, unseal } from "../src/server/auth/oidc-credentials";
import { INSTALLATION_VARIABLES } from "../src/server/auth/installation-environment";
import {
  deleteLoginProviderConfiguration,
  prepareLoginProviderConfiguration,
} from "../src/server/domain/login-provider-configuration";
import { lockSkillScopeChanges } from "../src/server/domain/configuration";
import { deployMigrations, withMigrationSubset } from "./migrations.js";

const server = process.env.OIDC_TEST_SERVER_URL;
if (process.env.CI && process.env.CI !== "false" && !server)
  throw new Error(
    "OIDC_TEST_SERVER_URL is required in CI; PostgreSQL security tests must not skip.",
  );
const databaseName = `weldall_oidc_test_${randomUUID().replaceAll("-", "")}`;
const root = fileURLToPath(new URL("../../../", import.meta.url));
const origin = "https://weldall.seibert.localdev";
const setupToken = "x".repeat(43);
const config = providerConfigSchema.parse({
  name: "Test",
  buttonLabel: "Continue",
  buttonColor: "#ffffff",
  issuer: "https://id.example.com",
  clientId: "client",
  clientSecret: "secret",
  tokenEndpointAuthMethod: "client_secret_post",
});
// A made-up tenant: the tenant-bound v2.0 issuer form switches on the Entra ID claim rules.
const entraTenantId = "0b5e7c3a-1d2f-4e6a-9b8c-7d6e5f4a3b2c";
const entraConfig = providerConfigSchema.parse({
  ...config,
  name: "Entra test",
  issuer: `https://login.microsoftonline.com/${entraTenantId}/v2.0`,
});
const entraGuestClaims = { tid: entraTenantId, acct: 1, xms_edov: true };
let nextHandlers: typeof import("../src/app/api/auth/[...all]/route");
let control: PrismaClient;
let created = false;
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const cookies = new Map<string, string>();
function cookieHeader() {
  return [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
}
async function request(path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const response = await (body ? nextHandlers.POST : nextHandlers.GET)(
    new Request(`${origin}/api/auth${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        cookie: cookieHeader(),
        ...(body ? { origin, "content-type": "application/json", "x-weldall-csrf": "1" } : {}),
        ...extraHeaders,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  );
  for (const value of response.headers.getSetCookie()) {
    const [pair] = value.split(";");
    const separator = pair!.indexOf("=");
    cookies.set(pair!.slice(0, separator), pair!.slice(separator + 1));
  }
  return response;
}
function attempt(providerId: string, mode = "setup", email = "alice@example.com"): ConsumedAttempt {
  return {
    id: randomUUID(),
    state: "s".repeat(43),
    providerId,
    providerVersion: mode === "login" ? 1 : null,
    mode,
    encryptedPayload: "",
    payload: {
      config,
      nonce: "nonce",
      verifier: "verifier",
      returnTo: "/",
      adminEmail: email,
      setupTokenHash: digest(setupToken),
    },
  };
}
// Sign-ins write their own records, covered separately; everything else here changes configuration.
const configurationAudits = {
  where: { eventType: { notIn: ["login.succeeded", "login.denied"] } },
};
async function snapshot() {
  return {
    installation: await fixture.prisma.loginInstallation.findMany(),
    providers: await fixture.prisma.loginProvider.findMany(),
    users: await fixture.prisma.user.findMany(),
    accounts: await fixture.prisma.account.findMany(),
    sessions: await fixture.prisma.session.findMany(),
    assignments: await fixture.prisma.emailScopeAssignment.findMany(),
    scopes: await fixture.prisma.scope.findMany(),
    grants: await fixture.prisma.emailScopeGrant.findMany(),
    audits: await fixture.prisma.auditEvent.findMany(configurationAudits),
  };
}
const setupBody = (mode: "setup" | "setup-test", providerConfig = config) => ({
  mode,
  ...(mode === "setup-test" ? { testId: randomUUID() } : {}),
  token: setupToken,
  adminEmail: "alice@example.com",
  acknowledgeAuthority: true,
  config: providerConfig,
});
async function beginSetup(mode: "setup" | "setup-test", providerConfig = config) {
  const body = setupBody(mode, providerConfig);
  const response = await request("/oidc/setup", body);
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(200);
  expect(
    response.headers.getSetCookie().every((cookie) => !cookie.includes("setup-provider")),
  ).toBe(true);
  const url = new URL(result.url);
  const providerId = await firstProviderId();
  expect(url.searchParams.get("redirect_uri")).toBe(callbackUrl(providerId));
  return {
    url,
    path: `/callback/${providerId}?state=${url.searchParams.get("state")}&code=test`,
    nonce: url.searchParams.get("nonce")!,
    testId: "testId" in body ? body.testId : undefined,
  };
}
function expectTestResult(
  response: Response,
  mode: "setup-test" | "provider-test",
  testId: string,
  passed: boolean,
  reason?: string,
) {
  expect(response.status).toBe(302);
  expect(response.headers.getSetCookie()).toEqual([]);
  const location = new URL(response.headers.get("location")!);
  expect(`${location.origin}${location.pathname}`).toBe(`${origin}/login/test-result`);
  expect(Object.fromEntries(location.searchParams)).toEqual({
    mode,
    testId,
    passed: String(passed),
    ...(reason ? { reason } : {}),
  });
}
const installEnvironment = {
  WELDALL_INSTALL_ADMIN_EMAIL: "Alice@example.com",
  WELDALL_INSTALL_OIDC_ISSUER: "https://id.example.com",
  WELDALL_INSTALL_OIDC_CLIENT_ID: "client",
  WELDALL_INSTALL_OIDC_CLIENT_SECRET: "env-secret",
};
async function withInstallEnvironment(values: Record<string, string>, run: () => Promise<void>) {
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  try {
    await run();
  } finally {
    for (const name of INSTALLATION_VARIABLES) vi.stubEnv(name, undefined);
  }
}
async function freshInstallation(run: () => Promise<void>) {
  const name = `weldall_oidc_test_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(server!);
  url.pathname = `/${name}`;
  const original = fixture.prisma;
  const originalCookies = new Map(cookies);
  execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE "${name}"`]);
  try {
    deployMigrations(url.toString());
    fixture.prisma = new PrismaClient({ datasourceUrl: url.toString() });
    cookies.clear();
    await run();
  } finally {
    fixture.pauseDiscovery = null;
    fixture.pauseExchange = null;
    fixture.claims = {};
    fixture.issuer = "https://id.example.com";
    vi.stubEnv("WELDALL_SETUP_TOKEN", setupToken);
    if (fixture.prisma !== original) await fixture.prisma.$disconnect();
    fixture.prisma = original;
    cookies.clear();
    for (const [key, value] of originalCookies) cookies.set(key, value);
    execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE "${name}"`]);
  }
}
describe.skipIf(!server)("login installation (isolated real PostgreSQL)", () => {
  beforeAll(async () => {
    const url = new URL(server!);
    url.pathname = `/${databaseName}`;
    execFileSync("psql", [
      server!,
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      `CREATE DATABASE "${databaseName}"`,
    ]);
    created = true;
    deployMigrations(url.toString());
    fixture.prisma = new PrismaClient({ datasourceUrl: url.toString() });
    control = new PrismaClient({ datasourceUrl: url.toString() });
    vi.stubEnv("WELDALL_CREDENTIAL_ENCRYPTION_KEY", Buffer.alloc(32, 2).toString("base64"));
    vi.stubEnv("WELDALL_SETUP_TOKEN", setupToken);
    const keys = await generateKeyPair("ES256", { extractable: true });
    fixture.privateKey = keys.privateKey;
    fixture.jwk = { ...(await exportJWK(keys.publicKey)), kid: "test", alg: "ES256" };
    vi.stubEnv("BETTER_AUTH_SECRET", "a-test-secret-with-at-least-thirty-two-characters");
    vi.stubEnv("WELDALL_SIGNING_KID", "test");
    vi.stubEnv("WELDALL_SIGNING_PRIVATE_JWK", JSON.stringify(await exportJWK(keys.privateKey)));
    vi.stubEnv("WELDALL_SIGNING_PUBLIC_JWK", JSON.stringify(await exportJWK(keys.publicKey)));
    vi.stubEnv("WELDALL_SKIP_RESOURCE_SEED", "true");
    vi.stubGlobal("fetch", upstreamFetch);
    nextHandlers = await import("../src/app/api/auth/[...all]/route");
  }, 60000);
  afterAll(async () => {
    await fixture.prisma?.$disconnect();
    await control?.$disconnect();
    if (created)
      execFileSync("psql", [
        server!,
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        `DROP DATABASE "${databaseName}"`,
      ]);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  it("advertises only served endpoints in both discovery documents", async () => {
    const { GET: oauth } = await import("../src/app/.well-known/oauth-authorization-server/route");
    const { GET: oidc } = await import("../src/app/.well-known/openid-configuration/route");
    for (const [path, get] of [
      ["oauth-authorization-server", oauth],
      ["openid-configuration", oidc],
    ] as const) {
      const response = await get(new Request(`${origin}/.well-known/${path}`));
      expect(response.status).toBe(200);
      const metadata = await response.json();
      expect(metadata).toMatchObject({
        authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
        token_endpoint: `${origin}/api/auth/oauth2/token`,
        revocation_endpoint: `${origin}/api/auth/oauth2/revoke`,
        jwks_uri: `${origin}/api/oauth/jwks`,
      });
      expect(Object.keys(metadata).some((key) => key.startsWith("introspection_endpoint"))).toBe(
        false,
      );
      expect(metadata).not.toHaveProperty("end_session_endpoint");
    }
  });
  it("replays all migrations and initializes singleton without any provider", async () => {
    expect(
      (await fixture.prisma.loginInstallation.findUniqueOrThrow({ where: { id: "default" } }))
        .state,
    ).toBe("UNINITIALIZED");
    expect(await publicLoginProviders()).toEqual([]);
  });
  it.each(["WELDALL_SETUP_TOKEN", "WELDALL_CREDENTIAL_ENCRYPTION_KEY"])(
    "rejects setup submission without attempts when %s is missing",
    async (name) => {
      const previous = process.env[name];
      vi.stubEnv(name, undefined);
      try {
        const response = await request("/oidc/setup", {
          mode: "setup",
          token: setupToken,
          adminEmail: "alice@example.com",
          acknowledgeAuthority: true,
          config,
        });
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: "setup_unavailable" });
        expect(await fixture.prisma.loginAttempt.count()).toBe(0);
        expect(await fixture.prisma.user.count()).toBe(0);
        expect(await fixture.prisma.auditEvent.count()).toBe(0);
      } finally {
        vi.stubEnv(name, previous);
      }
    },
  );
  it("rejects CSRF and wrong operator token without attempts or writes", async () => {
    const body = {
      mode: "setup",
      token: setupToken,
      adminEmail: "alice@example.com",
      acknowledgeAuthority: true,
      config,
    };
    expect(
      (await request("/oidc/setup", body, { origin: "https://evil.example.com" })).status,
    ).toBe(403);
    expect((await request("/oidc/setup", { ...body, token: "wrong" })).status).toBe(400);
    expect(await fixture.prisma.loginAttempt.count()).toBe(0);
    expect(await fixture.prisma.user.count()).toBe(0);
    expect(await fixture.prisma.auditEvent.count()).toBe(0);
  });
  it("keeps one server-owned callback across tabs, secret changes and long form dwell without a draft cookie", async () => {
    const initial = await firstProviderId();
    expect(new Set(await Promise.all(Array.from({ length: 8 }, () => firstProviderId())))).toEqual(
      new Set([initial]),
    );
    const removed = await request("/oidc/setup-context");
    expect(removed.status).toBe(404);
    expect(removed.headers.getSetCookie()).toEqual([]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86400000);
    try {
      vi.stubEnv("WELDALL_SETUP_TOKEN", "z".repeat(43));
      expect(await firstProviderId()).toBe(initial);
      const start = await request(
        "/oidc/setup",
        {
          ...setupBody("setup"),
          token: "z".repeat(43),
          config: {
            ...config,
            discoveryUrl: `https://id.example.com/${randomUUID()}/openid-configuration`,
          },
        },
        { cookie: "" },
      );
      expect(start.status).toBe(200);
      const url = new URL((await start.json()).url);
      expect(url.searchParams.get("redirect_uri")).toBe(callbackUrl(initial));
      const row = await fixture.prisma.loginAttempt.findUniqueOrThrow({
        where: { id: digest(url.searchParams.get("state")!) },
      });
      expect(row.expiresAt.getTime()).toBe(Date.now() + 600000);
      await fixture.prisma.loginAttempt.delete({ where: { id: row.id } });
    } finally {
      clock.mockRestore();
      vi.stubEnv("WELDALL_SETUP_TOKEN", setupToken);
      cookies.clear();
    }
    expect(await fixture.prisma.loginProvider.count()).toBe(0);
  });
  it("setup modes reject caller IDs, wrong tokens/origins/CSRF and test-mode confusion without side effects", async () => {
    const before = await snapshot();
    for (const mode of ["setup", "setup-test"] as const) {
      const body = setupBody(mode);
      for (const headers of [
        { origin: "https://evil.example.com" },
        { "x-weldall-csrf": "" },
        { "sec-fetch-site": "cross-site" },
      ])
        expect((await request("/oidc/setup", body, headers)).status).toBe(403);
      for (const extra of [
        { token: "wrong" },
        { providerId: randomUUID() },
        { mode: "provider-test" },
      ])
        expect((await request("/oidc/setup", { ...body, ...extra })).status).toBe(400);
    }
    expect(
      (await request("/oidc/setup", { ...setupBody("setup"), testId: randomUUID() })).status,
    ).toBe(400);
    const { testId: _, ...withoutTestId } = setupBody("setup-test");
    expect((await request("/oidc/setup", withoutTestId)).status).toBe(400);
    expect(await fixture.prisma.loginAttempt.count()).toBe(0);
    expect(await snapshot()).toEqual(before);
  });
  it("optional setup tests pass/fail against the nominated verified email with no persistent side effects; completion after failure is independent", async () => {
    await freshInstallation(async () => {
      const before = await snapshot();
      for (const claims of [
        {},
        { email: "wrong@example.com" },
        { email_verified: "true" },
        { email_verified: false },
      ]) {
        const flow = await beginSetup("setup-test");
        expect(await snapshot()).toEqual(before);
        fixture.nonce = flow.nonce;
        fixture.claims = claims;
        const result = await request(flow.path);
        expectTestResult(result, "setup-test", flow.testId!, Object.keys(claims).length === 0);
        expect(await snapshot()).toEqual(before);
        expect(await fixture.prisma.loginAttempt.count()).toBe(0);
        expect((await request(flow.path)).headers.get("location")).toContain("invalid_attempt");
        expect(await snapshot()).toEqual(before);
      }
      fixture.claims = {};
      const complete = await beginSetup("setup");
      fixture.nonce = complete.nonce;
      expect((await request(complete.path)).headers.get("location")).toBe(`${origin}/`);
      expect(await fixture.prisma.emailScopeGrant.count()).toBe(2);
      expect(await fixture.prisma.session.count()).toBe(1);
      expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(1);
    });
  });
  it("an Entra ID rejection names its allowlisted reason in the setup test and the first administrator login", async () => {
    await freshInstallation(async () => {
      fixture.issuer = entraConfig.issuer;
      const before = await snapshot();
      const test = await beginSetup("setup-test", entraConfig);
      fixture.nonce = test.nonce;
      fixture.claims = entraGuestClaims;
      expectTestResult(
        await request(test.path),
        "setup-test",
        test.testId!,
        false,
        "entra_guest_denied",
      );
      expect(await snapshot()).toEqual(before);
      // A real first administrator login lands on /login, which forwards the code to /setup.
      const setup = await beginSetup("setup", entraConfig);
      fixture.nonce = setup.nonce;
      const rejected = await request(setup.path);
      expect(rejected.status).toBe(302);
      expect(rejected.headers.get("location")).toBe(
        `${origin}/login?loginError=entra_guest_denied`,
      );
      expect(await snapshot()).toEqual(before);
    });
  });
  it("setup-test remains browser-bound, expiring, cancellable and unable to complete through the service", async () => {
    await freshInstallation(async () => {
      const before = await snapshot();
      const bound = await beginSetup("setup-test");
      fixture.nonce = bound.nonce;
      expect(
        (await request(bound.path, undefined, { cookie: "" })).headers.get("location"),
      ).toContain("invalid_attempt");
      expect(await fixture.prisma.loginAttempt.count()).toBe(1);
      expectTestResult(await request(bound.path), "setup-test", bound.testId!, true);
      const expired = await beginSetup("setup-test");
      await fixture.prisma.loginAttempt.updateMany({
        data: { expiresAt: new Date(Date.now() - 1) },
      });
      expect((await request(expired.path)).headers.get("location")).toContain("invalid_attempt");
      const cancelled = await beginSetup("setup-test");
      expectTestResult(
        await request(`${cancelled.path}&error=access_denied`),
        "setup-test",
        cancelled.testId!,
        false,
      );
      await expect(
        completeVerifiedAttempt(attempt(await firstProviderId(), "setup-test"), {
          issuer: config.issuer,
          subject: "alice",
          email: "alice@example.com",
          name: "Alice",
        }),
      ).rejects.toThrow("setup_email_mismatch");
      expect(await snapshot()).toEqual(before);
      expect(await fixture.prisma.loginAttempt.count()).toBe(0);
    });
  });
  it.each(["setup", "setup-test"] as const)(
    "%s rejects operator token revocation before and during callback without side effects",
    async (mode) => {
      await freshInstallation(async () => {
        const before = await snapshot();
        const revoked = await beginSetup(mode);
        fixture.nonce = revoked.nonce;
        vi.stubEnv("WELDALL_SETUP_TOKEN", "z".repeat(43));
        const failed = await request(revoked.path);
        if (mode === "setup")
          expect(failed.headers.get("location")).toContain("setup_unauthorized");
        else expectTestResult(failed, "setup-test", revoked.testId!, false);
        vi.stubEnv("WELDALL_SETUP_TOKEN", setupToken);
        const flow = await beginSetup(mode);
        fixture.nonce = flow.nonce;
        const entered = barrier();
        const resume = barrier();
        fixture.pauseExchange = async () => {
          entered.release();
          await resume.promise;
        };
        const pending = request(flow.path);
        try {
          await entered.promise;
          vi.stubEnv("WELDALL_SETUP_TOKEN", undefined);
        } finally {
          resume.release();
        }
        const result = await pending;
        if (mode === "setup")
          expect(result.headers.get("location")).toContain("setup_unauthorized");
        else expectTestResult(result, "setup-test", flow.testId!, false);
        expect(await snapshot()).toEqual(before);
        expect(await fixture.prisma.loginAttempt.count()).toBe(0);
      });
    },
  );
  it("completion prunes both setup capabilities and rejects a consumed setup-test after exchange", async () => {
    await freshInstallation(async () => {
      const test = await beginSetup("setup-test");
      const complete = await beginSetup("setup");
      const outstandingTest = await beginSetup("setup-test");
      const outstandingSetup = await beginSetup("setup");
      fixture.nonce = test.nonce;
      const entered = barrier();
      const resume = barrier();
      fixture.pauseExchange = async () => {
        entered.release();
        await resume.promise;
      };
      const pending = request(test.path);
      await entered.promise;
      fixture.pauseExchange = null;
      try {
        fixture.nonce = complete.nonce;
        expect((await request(complete.path)).headers.get("location")).toBe(`${origin}/`);
        fixture.nonce = test.nonce;
      } finally {
        resume.release();
      }
      const committed = await snapshot();
      expectTestResult(await pending, "setup-test", test.testId!, false);
      expect(await fixture.prisma.loginAttempt.count()).toBe(0);
      for (const path of [outstandingTest.path, outstandingSetup.path, complete.path])
        expect((await request(path)).headers.get("location")).toContain("invalid_attempt");
      for (const mode of ["setup", "setup-test"] as const)
        expect((await (await request("/oidc/setup", setupBody(mode))).json()).error).toBe(
          "setup_completed",
        );
      vi.stubEnv("WELDALL_SETUP_TOKEN", undefined);
      expect((await (await request("/oidc/setup", setupBody("setup"))).json()).error).toBe(
        "setup_completed",
      );
      expect(await snapshot()).toEqual(committed);
      expect(committed.providers[0]?.id).toBe(await firstProviderId());
    });
  });
  it.each(["setup", "setup-test"] as const)(
    "completion wins against %s discovery preflight without leaving a capability",
    async (mode) => {
      await freshInstallation(async () => {
        const entered = barrier();
        const resume = barrier();
        fixture.pauseDiscovery = async () => {
          entered.release();
          await resume.promise;
        };
        const pending = request("/oidc/setup", {
          ...setupBody(mode),
          config: {
            ...config,
            discoveryUrl: `https://id.example.com/${randomUUID()}/openid-configuration`,
          },
        });
        await entered.promise;
        fixture.pauseDiscovery = null;
        try {
          const completion = await beginSetup("setup");
          fixture.nonce = completion.nonce;
          expect((await request(completion.path)).headers.get("location")).toBe(`${origin}/`);
        } finally {
          resume.release();
        }
        expect((await (await pending).json()).error).toBe("setup_completed");
        expect(await fixture.prisma.loginAttempt.count()).toBe(0);
        expect(await fixture.prisma.loginProvider.count()).toBe(1);
        expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(1);
        expect(await fixture.prisma.session.count()).toBe(1);
      });
    },
  );
  it("callback boundary rejects ambiguous state without consumption, but consumes duplicate-code and invalid protocol responses without writes", async () => {
    await freshInstallation(async () => {
      const before = await snapshot();
      const flow = await beginSetup("setup");
      fixture.nonce = flow.nonce;
      const state = flow.url.searchParams.get("state")!;
      for (const query of ["code=test", `state=${state}&state=${state}&code=test`]) {
        expect(
          (await request(`/callback/${firstProviderId()}?${query}`)).headers.get("location"),
        ).toContain("invalid_callback");
        expect(await fixture.prisma.loginAttempt.count()).toBe(1);
        expect(await snapshot()).toEqual(before);
      }
      expect((await request(`${flow.path}&code=duplicate`)).headers.get("location")).toContain(
        "invalid_id_token",
      );
      expect(await fixture.prisma.loginAttempt.count()).toBe(0);
      expect((await request(flow.path)).headers.get("location")).toContain("invalid_attempt");
      for (const claims of [
        { nonce: "wrong" },
        { email: undefined },
        { email_verified: undefined },
      ]) {
        const invalid = await beginSetup("setup");
        fixture.nonce = invalid.nonce;
        fixture.claims = claims;
        expect((await request(invalid.path)).headers.get("location")).not.toBe(`${origin}/`);
        expect(await fixture.prisma.loginAttempt.count()).toBe(0);
        expect(await snapshot()).toEqual(before);
      }
    });
  });
  it("real signed callback rejects wrong email and replay without grants/session/provider", async () => {
    const ctx = { providerId: await firstProviderId() };
    const start = await request("/oidc/setup", {
      mode: "setup",
      token: setupToken,
      adminEmail: "admin@example.com",
      acknowledgeAuthority: true,
      config,
    });
    const result = await start.json();
    expect(start.status, JSON.stringify(result)).toBe(200);
    const upstream = new URL(result.url);
    fixture.nonce = upstream.searchParams.get("nonce")!;
    const path = `/callback/${ctx.providerId}?code=test&state=${upstream.searchParams.get("state")}&iss=${encodeURIComponent(config.issuer)}`;
    const response = await request(path);
    expect(response.headers.get("location")).toContain("setup_email_mismatch");
    expect((await request(path)).headers.get("location")).toContain("invalid_attempt");
    for (const count of [
      await fixture.prisma.user.count(),
      await fixture.prisma.session.count(),
      await fixture.prisma.loginProvider.count(),
      await fixture.prisma.emailScopeGrant.count(),
      await fixture.prisma.auditEvent.count(configurationAudits),
    ])
      expect(count).toBe(0);
  });
  it("completes without any prior optional test through Better Auth, preserves an existing verified user, and reads native session", async () => {
    const existing = await fixture.prisma.user.create({
      data: {
        id: randomUUID(),
        email: "alice@example.com",
        name: "Existing Alice",
        emailVerified: true,
      },
    });
    const ctx = { providerId: await firstProviderId() };
    const result = await (
      await request("/oidc/setup", {
        mode: "setup",
        token: setupToken,
        adminEmail: "ALICE@example.com",
        acknowledgeAuthority: true,
        config,
      })
    ).json();
    const upstream = new URL(result.url);
    fixture.nonce = upstream.searchParams.get("nonce")!;
    expect(upstream.searchParams.get("code_challenge_method")).toBe("S256");
    const callback = await request(
      `/callback/${ctx.providerId}?code=test&state=${upstream.searchParams.get("state")}`,
    );
    expect(callback.headers.get("location")).toBe(`${origin}/`);
    const session = await (await request("/get-session")).json();
    expect(session.user.email).toBe("alice@example.com");
    expect(session.user.id).toBe(existing.id);
    expect(await fixture.prisma.emailScopeGrant.count()).toBe(2);
    expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(1);
    expect(await fixture.prisma.loginAttempt.count()).toBe(0);
    const account = await fixture.prisma.account.findFirstOrThrow();
    expect(account.accessToken).toBeNull();
    expect(account.refreshToken).toBeNull();
    expect(account.idToken).toBeNull();
    expect((await publicLoginProviders())[0]?.id).toBe(await firstProviderId());
    expect((await publicLoginProviders())[0]).not.toHaveProperty("clientSecret");
  });
  it("ordinary login reuses the linked user and rechecks verification on an existing binding", async () => {
    const provider = await fixture.prisma.loginProvider.findFirstOrThrow();
    const sessionsBefore = await fixture.prisma.session.count();
    async function login() {
      const start = await (
        await request("/oidc/start", {
          providerId: provider.id,
          returnTo: "/login?client_id=weldall-cli",
        })
      ).json();
      const url = new URL(start.url);
      fixture.nonce = url.searchParams.get("nonce")!;
      return request(`/callback/${provider.id}?state=${url.searchParams.get("state")}&code=repeat`);
    }
    expect((await login()).headers.get("location")).toBe(`${origin}/login?client_id=weldall-cli`);
    expect(await fixture.prisma.user.count()).toBe(1);
    expect(await fixture.prisma.account.count()).toBe(1);
    expect(await fixture.prisma.session.count()).toBe(sessionsBefore + 1);
    fixture.claims = { email_verified: "true" };
    expect((await login()).headers.get("location")).toContain("unverified_identity");
    fixture.claims = {};
    expect(await fixture.prisma.session.count()).toBe(sessionsBefore + 1);
    expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(1);
    expect(await fixture.prisma.emailScopeGrant.count()).toBe(2);
  });
  it("provider changes during code exchange prevent all login completion writes", async () => {
    const provider = await fixture.prisma.loginProvider.findFirstOrThrow();
    const flow = new URL(
      (await (await request("/oidc/start", { providerId: provider.id })).json()).url,
    );
    fixture.nonce = flow.searchParams.get("nonce")!;
    const entered = barrier();
    const resume = barrier();
    fixture.pauseExchange = async () => {
      entered.release();
      await resume.promise;
    };
    const pending = request(
      `/callback/${provider.id}?state=${flow.searchParams.get("state")}&code=test`,
    );
    try {
      await entered.promise;
      await control.loginProvider.update({
        where: { id: provider.id },
        data: { version: { increment: 1 } },
      });
      const before = await snapshot();
      resume.release();
      expect((await pending).headers.get("location")).toContain("provider_changed");
      expect(await snapshot()).toEqual(before);
      expect(await fixture.prisma.loginAttempt.count()).toBe(0);
    } finally {
      resume.release();
      await pending;
      fixture.pauseExchange = null;
    }
  });
  it("rejects an in-flight callback after same-UUID, same-version provider recreation and clears pending attempts", async () => {
    await freshInstallation(async () => {
      const setup = await beginSetup("setup");
      fixture.nonce = setup.nonce;
      expect((await request(setup.path)).headers.get("location")).toBe(`${origin}/`);
      const provider = await fixture.prisma.loginProvider.findFirstOrThrow();
      const backupId = randomUUID();
      await fixture.prisma.loginProvider.create({
        data: {
          ...provider,
          id: backupId,
          encryptedClientSecret: seal("provider", backupId, config.clientSecret),
        },
      });
      const queued = new URL(
        (await (await request("/oidc/start", { providerId: provider.id })).json()).url,
      );
      const flow = new URL(
        (await (await request("/oidc/start", { providerId: provider.id })).json()).url,
      );
      fixture.nonce = flow.searchParams.get("nonce")!;
      const entered = barrier(),
        resume = barrier();
      fixture.pauseExchange = async () => {
        entered.release();
        await resume.promise;
      };
      const pending = request(
        `/callback/${provider.id}?state=${flow.searchParams.get("state")}&code=test`,
      );
      try {
        await entered.promise;
        await fixture.prisma.$transaction(async (tx) => {
          await lockSkillScopeChanges(tx);
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(181923, 3)`;
          await deleteLoginProviderConfiguration(tx, provider.id, {
            type: "machine",
            id: "test",
            requestId: randomUUID(),
            source: "weldall_up",
          });
          const { createdAt: _createdAt, updatedAt: _updatedAt, ...restored } = provider;
          await tx.loginProvider.create({ data: restored });
        });
        const restored = await fixture.prisma.loginProvider.findUniqueOrThrow({
          where: { id: provider.id },
        });
        expect(restored.version).toBe(provider.version);
        expect(restored.createdAt).not.toEqual(provider.createdAt);
        const before = await snapshot();
        resume.release();
        expect((await pending).headers.get("location")).toContain("provider_changed");
        expect(await snapshot()).toEqual(before);
        expect(
          await fixture.prisma.loginAttempt.count({ where: { providerId: provider.id } }),
        ).toBe(0);
        expect(
          (
            await request(
              `/callback/${provider.id}?state=${queued.searchParams.get("state")}&code=test`,
            )
          ).headers.get("location"),
        ).toContain("invalid_attempt");
        fixture.pauseExchange = null;
        const fresh = new URL(
          (await (await request("/oidc/start", { providerId: provider.id })).json()).url,
        );
        fixture.nonce = fresh.searchParams.get("nonce")!;
        expect(
          (
            await request(
              `/callback/${provider.id}?state=${fresh.searchParams.get("state")}&code=test`,
            )
          ).headers.get("location"),
        ).toBe(`${origin}/`);
      } finally {
        resume.release();
        await pending;
        fixture.pauseExchange = null;
      }
    });
  });
  it("blocks alternate upstream linking, local signup, and verification routes in real auth configuration", async () => {
    const before = [
      await fixture.prisma.user.count(),
      await fixture.prisma.account.count(),
      await fixture.prisma.session.count(),
    ];
    for (const path of [
      "/sign-in/social",
      "/sign-in/email",
      "/sign-up/email",
      "/link-social",
      "/unlink-account",
      "/change-email",
      "/set-password",
      "/send-verification-email",
      "/verify-email",
      "/update-user",
      "/oauth2/create-client",
      "/oauth2/update-client",
    ])
      expect(
        (await request(path, { email: "attacker@example.com", provider: "google" })).status,
        path,
      ).toBe(404);
    // GET-only routes: a POST would get 404 even while they are enabled.
    for (const path of ["/token", "/oauth2/public-client"])
      expect((await request(path)).status, path).toBe(404);
    expect([
      await fixture.prisma.user.count(),
      await fixture.prisma.account.count(),
      await fixture.prisma.session.count(),
    ]).toEqual(before);
  });
  it("rejects consumed/in-flight login after disable or version change without linking", async () => {
    const provider = await fixture.prisma.loginProvider.findFirstOrThrow();
    await fixture.prisma.loginProvider.update({
      where: { id: provider.id },
      data: { enabled: false, version: { increment: 1 } },
    });
    const identity = {
      issuer: config.issuer,
      subject: "new",
      email: "new@example.com",
      name: "New",
    };
    await expect(completeVerifiedAttempt(attempt(provider.id, "login"), identity)).rejects.toThrow(
      "provider_changed",
    );
    await fixture.prisma.loginProvider.update({
      where: { id: provider.id },
      data: { enabled: true },
    });
    await expect(completeVerifiedAttempt(attempt(provider.id, "login"), identity)).rejects.toThrow(
      "provider_changed",
    );
    expect(await fixture.prisma.user.count()).toBe(1);
    expect(await fixture.prisma.account.count()).toBe(1);
  });
  it("concurrent issuer/subject linking produces one user and no permission grants", async () => {
    const identity = {
      issuer: "https://second.example.com",
      subject: "alice",
      email: "linked@example.com",
      name: "Linked",
    };
    const users = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        fixture.prisma.$transaction((tx) =>
          linkIdentity(
            tx,
            { ...identity, issuer: `https://issuer${i % 2}.example.com` },
            randomUUID(),
          ),
        ),
      ),
    );
    expect(new Set(users.map((u) => u.id)).size).toBe(1);
    expect(await fixture.prisma.account.count({ where: { userId: users[0]!.id } })).toBe(2);
    const pairwise = await fixture.prisma.$transaction((tx) =>
      linkIdentity(
        tx,
        { ...identity, issuer: "https://issuer0.example.com", subject: "pairwise-subject" },
        randomUUID(),
      ),
    );
    expect(pairwise.id).toBe(users[0]!.id);
    const collision = await fixture.prisma.$transaction((tx) =>
      linkIdentity(
        tx,
        {
          ...identity,
          issuer: "https://independent.example.com",
          email: "independent@example.com",
        },
        randomUUID(),
      ),
    );
    expect(collision.id).not.toBe(users[0]!.id);
    expect(await fixture.prisma.emailScopeGrant.count()).toBe(2);
    await expect(
      fixture.prisma.$transaction((tx) =>
        linkIdentity(
          tx,
          { ...identity, issuer: "https://issuer0.example.com", email: "changed@example.com" },
          randomUUID(),
        ),
      ),
    ).rejects.toThrow("identity_email_changed");
    await fixture.prisma.user.create({
      data: {
        id: randomUUID(),
        email: "unverified@example.com",
        name: "Unverified",
        emailVerified: false,
      },
    });
    await expect(
      fixture.prisma.$transaction((tx) =>
        linkIdentity(tx, { ...identity, email: "unverified@example.com" }, randomUUID()),
      ),
    ).rejects.toThrow("local_identity_conflict");
  });
  it("atomic consume has exactly one winner across connections and binds browser/provider", async () => {
    const state = "s".repeat(43);
    const id = digest(state);
    const providerId = randomUUID();
    const payload = attempt(providerId).payload;
    await fixture.prisma.loginAttempt.create({
      data: {
        id,
        providerId,
        mode: "setup",
        browserHash: digest("browser"),
        encryptedPayload: seal("attempt", id, JSON.stringify(payload)),
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    await expect(consumeAttempt(providerId, state, "wrong")).rejects.toThrow("invalid_attempt");
    await expect(consumeAttempt(randomUUID(), state, "browser")).rejects.toThrow("invalid_attempt");
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => consumeAttempt(providerId, state, "browser")),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
  it("upgrades populated secret primitives without losing credentials or activation semantics", async () => {
    const name = `weldall_oidc_test_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(server!);
    url.pathname = `/${name}`;
    execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE "${name}"`]);
    const databaseUrl = url.toString();
    const upgrade = new PrismaClient({ datasourceUrl: databaseUrl });
    try {
      withMigrationSubset(
        (migration) => migration < "0021_",
        (schema) => deployMigrations(databaseUrl, schema),
      );
      const userId = randomUUID(),
        connectorId = randomUUID(),
        providerId = randomUUID();
      await upgrade.user.create({
        data: {
          id: userId,
          name: "Migration fixture",
          email: "migration@example.com",
          emailVerified: true,
        },
      });
      const connector = await upgrade.connector.create({
        data: {
          id: connectorId,
          key: "migration",
          name: "Migration",
          providerType: "google",
          enabled: true,
          providerConfig: {},
          envelopeProvider: "LOCAL_ENV",
          encryptedProviderSecrets: "unchanged-connector-ciphertext",
          version: 7,
          createdBy: "test",
          updatedBy: "test",
        },
        // Columns from later migrations do not exist yet in this schema.
        omit: { leaseMaxDays: true, personalDataReportedAt: true },
      });
      const group = await upgrade.groupProvider.create({
        data: {
          key: "migration",
          name: "Migration",
          adapterType: "management-api-v1",
          baseUrl: "https://directory.example.com",
          encryptedToken: "unchanged-group-ciphertext",
          encryptionKeyVersion: 1,
          enabled: false,
          version: 8,
          createdBy: "test",
          updatedBy: "test",
        },
        // Columns from later migrations do not exist yet in this schema.
        omit: { tenantId: true, clientId: true },
      });
      // The generated client already has environmentManaged; raw SQL targets the prior schema.
      await upgrade.$executeRaw`INSERT INTO "LoginProvider" ("id", "name", "buttonLabel", "buttonColor", "issuer", "clientId", "encryptedClientSecret", "tokenEndpointAuthMethod", "scopes", "enabled", "validatedAt", "version", "createdBy", "updatedBy", "updatedAt")
        VALUES (${providerId}, 'Migration', 'Login', '#112233', 'https://id.example.com', 'client', ${seal("provider", providerId, "fixture-secret")}, 'client_secret_post', ARRAY['openid', 'email'], true, NOW(), 9, 'test', 'test', NOW())`;
      const [login] = await upgrade.$queryRaw<
        Array<Record<string, unknown>>
      >`SELECT * FROM "LoginProvider" WHERE "id" = ${providerId}`;
      const states = ["READY", "RECONNECT_REQUIRED", "DISABLED"] as const;
      for (const status of states) {
        const credential = await upgrade.encryptedValue.create({
          data: {
            provider: "LOCAL_ENV",
            wrappedDek: { ciphertext: "wrapped-fixture" },
            context: `connection:${status}:credentials`,
            nonce: "fixture-nonce",
            ciphertext: "unchanged-credential-ciphertext",
            tag: "fixture-tag",
          },
        });
        // The generated client already has enabled; raw SQL intentionally targets the prior schema.
        await upgrade.$executeRaw`INSERT INTO "Connection" ("id", "key", "connectorId", "ownerId", "accessMode", "name", "accountId", "accountName", "providerSelection", "providerGrant", "status", "version", "credentialId", "updatedAt")
          VALUES (${status}, ${status.toLowerCase().replaceAll("_", "-")}, ${connectorId}, ${userId}, 'SCOPED', 'Migration', ${status}, 'Fixture', '{}'::jsonb, '{}'::jsonb, ${status}::"ConnectionStatus", 10, ${credential.id}, NOW())`;
      }
      const connections = await upgrade.$queryRaw<
        Array<Record<string, unknown>>
      >`SELECT * FROM "Connection" ORDER BY "id"`;
      const credentials = await upgrade.encryptedValue.findMany({ orderBy: { id: "asc" } });
      deployMigrations(databaseUrl);
      deployMigrations(databaseUrl);
      expect(await upgrade.connector.findUniqueOrThrow({ where: { id: connector.id } })).toEqual({
        ...connector,
        leaseMaxDays: null,
        personalDataReportedAt: null,
      });
      expect(await upgrade.groupProvider.findUniqueOrThrow({ where: { id: group.id } })).toEqual({
        ...group,
        tenantId: null,
        clientId: null,
      });
      expect(await upgrade.loginProvider.findUniqueOrThrow({ where: { id: providerId } })).toEqual({
        ...login,
        environmentManaged: false,
        requireLoginPermission: false,
      });
      expect(await upgrade.encryptedValue.findMany({ orderBy: { id: "asc" } })).toEqual(
        credentials,
      );
      for (const before of connections) {
        const migrated = await upgrade.connection.findUniqueOrThrow({
          where: { id: before.id as string },
        });
        expect(migrated).toEqual({
          ...before,
          enabled: before.status !== "DISABLED",
          status: before.status === "DISABLED" ? "READY" : before.status,
        });
      }
    } finally {
      await upgrade.$disconnect();
      execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE "${name}"`]);
    }
  }, 60000);
  it("populated upgrade removes only exact legacy Google account bindings", async () => {
    const name = `weldall_oidc_test_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(server!);
    url.pathname = `/${name}`;
    execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE "${name}"`]);
    const databaseUrl = url.toString();
    const upgrade = new PrismaClient({ datasourceUrl: databaseUrl });
    try {
      withMigrationSubset(
        (migration) => /^00(0[1-9]|1[0-4])_/.test(migration),
        (schema) => deployMigrations(databaseUrl, schema),
      );
      const userId = randomUUID();
      const scopeId = randomUUID();
      const assignmentId = randomUUID();
      const grantId = randomUUID();
      const sessionId = randomUUID();
      const accountIds = {
        legacyGoogle: randomUUID(),
        googleDifferentIssuer: randomUUID(),
        nonGoogleAccountsIssuer: randomUUID(),
        nonGoogleDifferentIssuer: randomUUID(),
      };
      await upgrade.user.create({
        data: {
          id: userId,
          name: "Alice Upgrade",
          email: "alice-upgrade@example.com",
          emailVerified: true,
        },
      });
      await upgrade.scope.create({
        data: {
          id: scopeId,
          key: `upgrade:scope-${scopeId}`,
          description: "Upgrade scope",
          createdBy: "test",
          updatedBy: "test",
        },
      });
      await upgrade.emailScopeAssignment.create({
        data: {
          id: assignmentId,
          normalizedEmail: "alice-upgrade@example.com",
          createdBy: "test",
          updatedBy: "test",
        },
      });
      await upgrade.emailScopeGrant.create({
        data: { id: grantId, assignmentId, scopeId, createdBy: "test" },
      });
      await upgrade.session.create({
        data: {
          id: sessionId,
          token: `upgrade-session-${sessionId}`,
          userId,
          expiresAt: new Date(Date.now() + 60000),
        },
      });
      await upgrade.account.createMany({
        data: [
          {
            id: accountIds.legacyGoogle,
            providerId: "google",
            issuer: "https://accounts.google.com",
            providerAccountId: "legacy-google",
            userId,
            accessToken: "old",
            refreshToken: "old-refresh",
          },
          {
            id: accountIds.googleDifferentIssuer,
            providerId: "google",
            issuer: "https://other.example.com",
            providerAccountId: "other-issuer",
            userId,
          },
          {
            id: accountIds.nonGoogleAccountsIssuer,
            providerId: "other",
            issuer: "https://accounts.google.com",
            providerAccountId: "other-provider",
            userId,
          },
          {
            id: accountIds.nonGoogleDifferentIssuer,
            providerId: "oidc",
            issuer: "https://id.example.com",
            providerAccountId: "oidc-provider",
            userId,
          },
        ],
      });
      const before = {
        user: await upgrade.user.findUniqueOrThrow({ where: { id: userId } }),
        grant: await upgrade.emailScopeGrant.findUniqueOrThrow({ where: { id: grantId } }),
        session: await upgrade.session.findUniqueOrThrow({ where: { id: sessionId } }),
      };
      deployMigrations(databaseUrl);
      deployMigrations(databaseUrl);
      expect(
        await upgrade.account.findUnique({ where: { id: accountIds.legacyGoogle } }),
      ).toBeNull();
      expect(
        await upgrade.account.findMany({
          where: {
            id: { in: Object.values(accountIds).filter((id) => id !== accountIds.legacyGoogle) },
          },
          orderBy: { id: "asc" },
        }),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: accountIds.googleDifferentIssuer,
            providerId: "google",
            issuer: "https://other.example.com",
          }),
          expect.objectContaining({
            id: accountIds.nonGoogleAccountsIssuer,
            providerId: "other",
            issuer: "https://accounts.google.com",
          }),
          expect.objectContaining({
            id: accountIds.nonGoogleDifferentIssuer,
            providerId: "oidc",
            issuer: "https://id.example.com",
          }),
        ]),
      );
      expect(await upgrade.account.count()).toBe(3);
      expect(await upgrade.user.findUniqueOrThrow({ where: { id: userId } })).toEqual(before.user);
      expect(await upgrade.emailScopeGrant.findUniqueOrThrow({ where: { id: grantId } })).toEqual(
        before.grant,
      );
      expect(await upgrade.session.findUniqueOrThrow({ where: { id: sessionId } })).toEqual(
        before.session,
      );
      expect(
        (await upgrade.loginInstallation.findUniqueOrThrow({ where: { id: "default" } })).state,
      ).toBe("UNINITIALIZED");
    } finally {
      await upgrade.$disconnect();
      execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE "${name}"`]);
    }
  }, 60000);
  it("upgrading a database that already applied 0015_oidc_login_installation keeps login audit events", async () => {
    const name = `weldall_oidc_test_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(server!);
    url.pathname = `/${name}`;
    execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE "${name}"`]);
    const databaseUrl = url.toString();
    const upgrade = new PrismaClient({ datasourceUrl: databaseUrl });
    try {
      // Reproduce the release through 0015_oidc_login_installation, before 0015_drop_chat.
      // Later migrations must run during the upgrade, not in this historical baseline:
      // otherwise the late chat-drop migration overwrites their newer audit constraint.
      withMigrationSubset(
        (migration) =>
          migration <= "0015_oidc_login_installation" && migration !== "0015_drop_chat",
        (schema) => deployMigrations(databaseUrl, schema),
      );
      await upgrade.auditEvent.create({
        data: {
          eventType: "login.provider.saved",
          actorType: "user",
          actorId: "admin",
          requestId: "upgrade",
          outcome: "success",
          metadata: {},
        },
      });
      deployMigrations(databaseUrl);
      expect(await upgrade.auditEvent.count()).toBe(1);
      const constraints = await upgrade.$queryRaw<Array<{ definition: string }>>`
        SELECT pg_get_constraintdef(oid) AS definition
        FROM pg_constraint
        WHERE conname = 'AuditEvent_event_type'`;
      const allowed = (constraints[0]?.definition.match(/'[^']+'/g) ?? [])
        .map((literal) => literal.replaceAll("'", ""))
        .sort();
      expect(allowed).toEqual([...AUDIT_EVENT_TYPES].sort());
      expect(
        await upgrade.$queryRaw<Array<{ tablename: string }>>`
          SELECT tablename FROM pg_tables
          WHERE schemaname = 'public' AND tablename LIKE 'Chat%'`,
      ).toEqual([]);
    } finally {
      await upgrade.$disconnect();
      execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE "${name}"`]);
    }
  });
  it("competing setup transactions cannot reopen completion or grant another admin", async () => {
    const before = await fixture.prisma.emailScopeGrant.count();
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        completeVerifiedAttempt(attempt(randomUUID(), "setup", "other@example.com"), {
          issuer: config.issuer,
          subject: "other",
          email: "other@example.com",
          name: "Other",
        }),
      ),
    );
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(await fixture.prisma.emailScopeGrant.count()).toBe(before);
    expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(1);
  });
  it("two fresh setup completions race on a genuine DB row lock; exactly one wins", async () => {
    const raceName = `weldall_oidc_test_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(server!);
    url.pathname = `/${raceName}`;
    const original = fixture.prisma;
    execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE "${raceName}"`]);
    try {
      execFileSync(
        "pnpm",
        [
          "--filter",
          "@weldall/db",
          "exec",
          "prisma",
          "migrate",
          "deploy",
          "--schema",
          "prisma/schema.prisma",
        ],
        { cwd: root, env: { ...process.env, POSTGRES_URL: url.toString() }, stdio: "pipe" },
      );
      fixture.prisma = new PrismaClient({ datasourceUrl: url.toString() });
      const providerId = await firstProviderId();
      const results = await Promise.allSettled([
        ...["one", "two"].map((name) =>
          completeVerifiedAttempt(attempt(providerId, "setup", `${name}@example.com`), {
            issuer: config.issuer,
            subject: name,
            email: `${name}@example.com`,
            name,
          }),
        ),
        startSetup({
          mode: "setup",
          token: setupToken,
          config,
          adminEmail: "draft@example.com",
          browser: "racing-browser",
        }),
      ]);
      expect(results.slice(0, 2).filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await fixture.prisma.loginAttempt.count()).toBe(0);
      expect(await fixture.prisma.user.count()).toBe(1);
      expect(await fixture.prisma.account.count()).toBe(1);
      expect(await fixture.prisma.loginProvider.count()).toBe(1);
      expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(1);
      expect(await fixture.prisma.emailScopeGrant.count()).toBe(2);
      expect(await fixture.prisma.session.count()).toBe(0);
    } finally {
      if (fixture.prisma !== original) await fixture.prisma.$disconnect();
      fixture.prisma = original;
      execFileSync("psql", [server!, "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE "${raceName}"`]);
    }
  }, 60000);
  it("Next POST preserves the CLI consent login-scope denial", async () => {
    const current = await (await request("/get-session")).json();
    const grants = await control.emailScopeGrant.findMany({
      where: {
        assignment: { normalizedEmail: current.user.email },
        scope: { key: LOGIN_SCOPE_KEY },
      },
    });
    expect(grants.length).toBeGreaterThan(0);
    await control.emailScopeGrant.deleteMany({ where: { id: { in: grants.map((g) => g.id) } } });
    try {
      const response = await request("/oauth2/consent", {
        accept: true,
        oauth_query: new URLSearchParams({
          client_id: "weldall-cli",
          redirect_uri: "http://127.0.0.1:43123/callback",
          state: "consent-test",
        }).toString(),
      });
      const body = await response.json();
      expect(body.redirect).toBe(true);
      expect(new URL(body.url).searchParams.get("error")).toBe("access_denied");
      expect(new URL(body.url).searchParams.get("state")).toBe("consent-test");
    } finally {
      await control.emailScopeGrant.createMany({ data: grants });
    }
  });
  for (const wait of ["discovery", "advisory-lock", "provider-lock"] as const) {
    it.each(["session", "session-expiry", "admin-grant"] as const)(
      `Next POST rejects %s revoked during ${wait} without provider/audit writes`,
      async (revocation) => {
        const current = await (await request("/get-session")).json();
        const session = await control.session.findUniqueOrThrow({
          where: { id: current.session.id },
        });
        const grants = await control.emailScopeGrant.findMany({
          where: {
            assignment: { normalizedEmail: current.user.email },
            scope: { key: ADMIN_SCOPE_KEY },
          },
        });
        expect(grants.length).toBeGreaterThan(0);
        const row = await control.loginProvider.findFirstOrThrow();
        const providersBefore = await control.loginProvider.findMany();
        const auditsBefore = await control.auditEvent.findMany();
        const entered = barrier();
        const resume = barrier();
        let held: Promise<void> | undefined;
        if (wait === "discovery")
          fixture.pauseDiscovery = async () => {
            entered.release();
            await resume.promise;
          };
        else {
          held = control.$transaction(
            async (tx) => {
              if (wait === "advisory-lock")
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(181923, 3)`;
              else
                await tx.$queryRaw`SELECT "id" FROM "LoginProvider" WHERE "id" = ${row.id} FOR UPDATE`;
              entered.release();
              await resume.promise;
            },
            { timeout: 10000 },
          );
          await entered.promise;
        }
        const pending = request("/oidc/admin-save", {
          providerId: row.id,
          expectedVersion: row.version,
          enabled: false,
          acknowledgeAuthority: true,
          acknowledgeLockout: true,
          config: {
            ...config,
            name: "Must not commit",
            ...(wait === "discovery"
              ? {
                  discoveryUrl: `https://id.example.com/${randomUUID()}/openid-configuration`,
                }
              : {}),
          },
        });
        try {
          if (wait === "discovery") await entered.promise;
          else
            await vi.waitFor(
              async () => {
                const blocked = await control.$queryRaw<Array<{ count: bigint }>>`
            SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
              AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
              AND (query LIKE '%pg_advisory_xact_lock%' OR query LIKE '%LoginProvider%')`;
                expect(Number(blocked[0]!.count)).toBeGreaterThan(0);
              },
              { timeout: 2000, interval: 10 },
            );
          // A separate connection commits revocation before discovery/the actual DB lock is released.
          if (revocation === "session") await control.session.delete({ where: { id: session.id } });
          else if (revocation === "session-expiry")
            await control.session.update({
              where: { id: session.id },
              data: { expiresAt: new Date(Date.now() - 1000) },
            });
          else
            await control.emailScopeGrant.deleteMany({
              where: { id: { in: grants.map((g) => g.id) } },
            });
          resume.release();
          await held;
          expect((await pending).status).toBe(400);
          expect(await control.loginProvider.findMany()).toEqual(providersBefore);
          expect(await control.auditEvent.findMany()).toEqual(auditsBefore);
        } finally {
          resume.release();
          await held;
          await pending;
          fixture.pauseDiscovery = null;
          await control.session.upsert({
            where: { id: session.id },
            create: session,
            update: session,
          });
          await control.emailScopeGrant.createMany({ data: grants, skipDuplicates: true });
        }
      },
    );
  }
  it("admin unsaved test uses real OIDC without provider/user/link/session/grant/audit side effects", async () => {
    fixture.claims = {};
    const snapshot = async () => ({
      providers: await fixture.prisma.loginProvider.findMany(),
      users: await fixture.prisma.user.findMany(),
      accounts: await fixture.prisma.account.findMany(),
      sessions: await fixture.prisma.session.findMany(),
      grants: await fixture.prisma.emailScopeGrant.findMany(),
      audits: await fixture.prisma.auditEvent.findMany(configurationAudits),
    });
    // Better Auth would refresh these still-valid sessions under an unrestricted lookup.
    await fixture.prisma.session.updateMany({
      data: {
        createdAt: new Date(Date.now() - 4 * 86400000),
        updatedAt: new Date(Date.now() - 3 * 86400000),
        expiresAt: new Date(Date.now() + 3 * 86400000),
      },
    });
    const before = await snapshot();
    const draft = await (await request("/oidc/admin-draft", {})).json();
    expect(draft.providerId).toBeTypeOf("string");
    const body = {
      providerId: draft.providerId,
      expectedVersion: 0,
      config: { ...config, name: "Unsaved test" },
      enabled: false,
      testId: randomUUID(),
    };
    const rejected = await request("/oidc/admin-test", {
      ...body,
      config: { ...body.config, clientSecret: "" },
    });
    expect(rejected.status).toBe(400);
    expect(await snapshot()).toEqual(before);
    const start = await request("/oidc/admin-test", body);
    expect(start.status).toBe(200);
    expect(await snapshot()).toEqual(before);
    const upstream = new URL((await start.json()).url);
    fixture.nonce = upstream.searchParams.get("nonce")!;
    const path = `/callback/${draft.providerId}?state=${upstream.searchParams.get("state")}&code=test`;
    const result = await request(path);
    expectTestResult(result, "provider-test", body.testId, true);
    expect(result.headers.getSetCookie().some((cookie) => cookie.includes("session_token"))).toBe(
      false,
    );
    expect(await snapshot()).toEqual(before);
    expect(await fixture.prisma.loginAttempt.count({ where: { mode: "provider-test" } })).toBe(0);
    expect((await request(path)).status).toBe(302);
    expect(await snapshot()).toEqual(before);
    const failedTestId = randomUUID();
    const failed = await request("/oidc/admin-test", { ...body, testId: failedTestId });
    const failedUrl = new URL((await failed.json()).url);
    fixture.nonce = failedUrl.searchParams.get("nonce")!;
    fixture.claims = { email_verified: "true" };
    expectTestResult(
      await request(
        `/callback/${draft.providerId}?state=${failedUrl.searchParams.get("state")}&code=test`,
      ),
      "provider-test",
      failedTestId,
      false,
    );
    expect(await snapshot()).toEqual(before);
    fixture.issuer = entraConfig.issuer;
    try {
      const entraTestId = randomUUID();
      const entra = await request("/oidc/admin-test", {
        ...body,
        config: { ...entraConfig, name: "Unsaved Entra test" },
        testId: entraTestId,
      });
      expect(entra.status).toBe(200);
      const entraUrl = new URL((await entra.json()).url);
      fixture.nonce = entraUrl.searchParams.get("nonce")!;
      fixture.claims = entraGuestClaims;
      expectTestResult(
        await request(
          `/callback/${draft.providerId}?state=${entraUrl.searchParams.get("state")}&code=test`,
        ),
        "provider-test",
        entraTestId,
        false,
        "entra_guest_denied",
      );
      expect(await snapshot()).toEqual(before);
    } finally {
      fixture.issuer = "https://id.example.com";
    }
    fixture.claims = {};
    const sessionBoundTestId = randomUUID();
    const sessionBound = new URL(
      (await (await request("/oidc/admin-test", { ...body, testId: sessionBoundTestId })).json())
        .url,
    );
    fixture.nonce = sessionBound.searchParams.get("nonce")!;
    expectTestResult(
      await request(
        `/callback/${draft.providerId}?state=${sessionBound.searchParams.get("state")}&code=test`,
        undefined,
        {
          cookie: cookieHeader()
            .split("; ")
            .filter((value) => !value.includes("session_token"))
            .join("; "),
        },
      ),
      "provider-test",
      sessionBoundTestId,
      false,
    );
    expect(await snapshot()).toEqual(before);
    const revokedTestId = randomUUID();
    const revoked = new URL(
      (await (await request("/oidc/admin-test", { ...body, testId: revokedTestId })).json()).url,
    );
    fixture.nonce = revoked.searchParams.get("nonce")!;
    const adminGrants = await fixture.prisma.emailScopeGrant.findMany({
      where: { scope: { key: ADMIN_SCOPE_KEY } },
    });
    await fixture.prisma.emailScopeGrant.deleteMany({
      where: { id: { in: adminGrants.map((grant) => grant.id) } },
    });
    const revokedSnapshot = await snapshot();
    expectTestResult(
      await request(
        `/callback/${draft.providerId}?state=${revoked.searchParams.get("state")}&code=test`,
      ),
      "provider-test",
      revokedTestId,
      false,
    );
    expect(await snapshot()).toEqual(revokedSnapshot);
    await fixture.prisma.emailScopeGrant.createMany({ data: adminGrants });
  });
  it("admin save rejects CSRF, non-admin, immutable issuer and stale versions; saves audit without secret DTOs", async () => {
    const draft = await (await request("/oidc/admin-draft", {})).json();
    const body = {
      providerId: draft.providerId,
      expectedVersion: 0,
      config,
      enabled: true,
      acknowledgeAuthority: true,
    };
    const before = await fixture.prisma.auditEvent.count(configurationAudits);
    expect(
      (await request("/oidc/admin-save", body, { origin: "https://evil.example.com" })).status,
    ).toBe(403);
    expect((await request("/oidc/admin-save", body, { "x-weldall-csrf": "" })).status).toBe(403);
    expect((await request("/oidc/admin-save", body, { cookie: "" })).status).toBe(400);
    const grants = await fixture.prisma.emailScopeGrant.findMany({
      where: { scope: { key: ADMIN_SCOPE_KEY } },
    });
    expect(grants.length).toBeGreaterThan(0);
    await fixture.prisma.emailScopeGrant.deleteMany({
      where: { id: { in: grants.map((g) => g.id) } },
    });
    expect((await request("/oidc/admin-save", body)).status).toBe(400);
    expect((await request("/oidc/admin-test", { ...body, testId: randomUUID() })).status).toBe(400);
    await fixture.prisma.emailScopeGrant.createMany({ data: grants });
    expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(before);
    expect(
      await fixture.prisma.loginProvider.findUnique({ where: { id: draft.providerId } }),
    ).toBeNull();
    expect(
      (await request("/oidc/admin-save", { ...body, acknowledgeAuthority: false })).status,
    ).toBe(400);
    const saved = await request("/oidc/admin-save", body);
    expect(saved.status).toBe(200);
    const dto = (await saved.json()).provider;
    expect(dto.version).toBe(1);
    expect(dto.hasClientSecret).toBe(true);
    expect(dto).not.toHaveProperty("clientSecret");
    expect(dto).not.toHaveProperty("encryptedClientSecret");
    const { clientSecret: _, ...withoutSecret } = config;
    const update = { ...body, expectedVersion: 1, config: { ...withoutSecret, sortOrder: -2 } };
    expect(
      (
        await request("/oidc/admin-save", {
          ...update,
          config: { ...withoutSecret, issuer: "https://other.example.com" },
        })
      ).status,
    ).toBe(400);
    const results = await Promise.all([
      request("/oidc/admin-save", update),
      request("/oidc/admin-save", update),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(before + 2);
    expect(
      (await fixture.prisma.loginProvider.findUniqueOrThrow({ where: { id: dto.id } })).version,
    ).toBe(2);
    const disabled = await request("/oidc/admin-save", {
      ...update,
      expectedVersion: 2,
      enabled: false,
    });
    expect(disabled.status).toBe(200);
    const last = (await fixture.prisma.loginProvider.findMany({ where: { enabled: true } }))[0]!;
    const lastBody = {
      ...update,
      providerId: last.id,
      expectedVersion: last.version,
      enabled: false,
      config: withoutSecret,
    };
    const lastDenied = await request("/oidc/admin-save", lastBody);
    expect((await lastDenied.json()).error).toBe("last_provider_acknowledgement_required");
    expect(
      (await request("/oidc/admin-save", { ...lastBody, acknowledgeLockout: true })).status,
    ).toBe(200);
    expect(await publicLoginProviders()).toEqual([]);
    for (const mode of ["setup", "setup-test"]) {
      const response = await request("/oidc/setup", {
        mode,
        ...(mode === "setup-test" ? { testId: randomUUID() } : {}),
        token: setupToken,
        adminEmail: "alice@example.com",
        acknowledgeAuthority: true,
        config,
      });
      expect((await response.json()).error).toBe("setup_completed");
    }
  });
  it("outage-safe disable/order/presentation retain validation; re-enable/authority edits preflight and invalidate old attempts", async () => {
    const row = (await fixture.prisma.loginProvider.findMany())[0]!;
    const { clientSecret: _, ...nonsecret } = config;
    const base = {
      providerId: row.id,
      expectedVersion: row.version,
      config: nonsecret,
      enabled: true,
      acknowledgeAuthority: true,
    };
    const enabled = (await (await request("/oidc/admin-save", base)).json()).provider;
    expect(enabled.enabled).toBe(true);
    const inFlight = new URL(
      (await (await request("/oidc/start", { providerId: row.id })).json()).url,
    );
    fixture.nonce = inFlight.searchParams.get("nonce")!;
    fixture.offline = true;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 360000);
    try {
      const disabledResponse = await request("/oidc/admin-save", {
        ...base,
        expectedVersion: enabled.version,
        enabled: false,
        acknowledgeLockout: true,
      });
      expect(disabledResponse.status).toBe(200);
      const disabled = (await disabledResponse.json()).provider;
      expect(disabled.validatedAt).toBe(enabled.validatedAt);
      const reorderedResponse = await request("/oidc/admin-save", {
        ...base,
        expectedVersion: disabled.version,
        enabled: false,
        config: { ...nonsecret, sortOrder: 8, buttonLabel: "Offline", name: "Outage" },
      });
      expect(reorderedResponse.status).toBe(200);
      const reordered = (await reorderedResponse.json()).provider;
      expect(reordered.validatedAt).toBe(enabled.validatedAt);
      const before = await fixture.prisma.auditEvent.count(configurationAudits);
      expect(
        (await request("/oidc/admin-save", { ...base, expectedVersion: reordered.version })).status,
      ).toBe(400);
      expect(
        (
          await request("/oidc/admin-save", {
            ...base,
            expectedVersion: reordered.version,
            enabled: false,
            config: { ...nonsecret, allowedEmailDomains: ["example.com"] },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await request("/oidc/admin-save", {
            ...base,
            expectedVersion: disabled.version,
            enabled: false,
          })
        ).status,
      ).toBe(400);
      expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(before);
      const failedLogin = await request(
        `/callback/${row.id}?state=${inFlight.searchParams.get("state")}&code=test`,
      );
      expect(failedLogin.headers.get("location")).toContain("provider_unavailable");
    } finally {
      fixture.offline = false;
      clock.mockRestore();
    }
  });
  it("serializes competing last-provider disables and enforces the provider-count bound without audit side effects", async () => {
    await fixture.prisma.loginProvider.updateMany({
      data: { enabled: true, version: { increment: 1 } },
    });
    const rows = await fixture.prisma.loginProvider.findMany();
    expect(rows).toHaveLength(2);
    const before = await fixture.prisma.auditEvent.count(configurationAudits);
    const { clientSecret: _, ...nonsecret } = config;
    const results = await Promise.all(
      rows.map((row) =>
        request("/oidc/admin-save", {
          providerId: row.id,
          expectedVersion: row.version,
          config: nonsecret,
          enabled: false,
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await fixture.prisma.loginProvider.count({ where: { enabled: true } })).toBe(1);
    expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(before + 1);
    const template = rows[0]!;
    await fixture.prisma.loginProvider.createMany({
      data: Array.from({ length: 98 }, () => {
        const id = randomUUID();
        return {
          ...template,
          id,
          enabled: false,
          encryptedClientSecret: seal("provider", id, config.clientSecret),
        };
      }),
    });
    const draft = await (await request("/oidc/admin-draft", {})).json();
    const denied = await request("/oidc/admin-save", {
      providerId: draft.providerId,
      expectedVersion: 0,
      config,
      enabled: false,
    });
    expect((await denied.json()).error).toBe("too_many_providers");
    expect(await fixture.prisma.loginProvider.count()).toBe(100);
    expect(await fixture.prisma.auditEvent.count(configurationAudits)).toBe(before + 1);
  });
  it("records browser sign-ins and refusals of verified people, and nothing for forged callbacks", async () => {
    await freshInstallation(async () => {
      const loginEvents = () =>
        fixture.prisma.auditEvent.findMany({
          where: { eventType: { in: ["login.succeeded", "login.denied"] } },
          orderBy: { occurredAt: "asc" },
        });
      const providerId = firstProviderId();
      async function signIn(claims: Record<string, unknown> = {}, nonce?: string) {
        const start = await (await request("/oidc/start", { providerId, returnTo: "/" })).json();
        const url = new URL(start.url);
        fixture.nonce = nonce ?? url.searchParams.get("nonce")!;
        fixture.claims = claims;
        return request(
          `/callback/${providerId}?state=${url.searchParams.get("state")}&code=test`,
          undefined,
          { "x-request-id": "sign-in-request", "x-correlation-id": "sign-in-correlation" },
        );
      }
      const written: string[] = [];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
      vi.stubEnv("WELDALL_AUDIT_STDOUT", "true");
      try {
        const test = await beginSetup("setup-test");
        fixture.nonce = test.nonce;
        fixture.claims = { email_verified: false };
        expectTestResult(await request(test.path), "setup-test", test.testId!, false);
        expect(await loginEvents()).toEqual([]);

        const setup = await beginSetup("setup");
        fixture.nonce = setup.nonce;
        fixture.claims = {};
        expect((await request(setup.path)).headers.get("location")).toBe(`${origin}/`);
      } finally {
        stdout.mockRestore();
        vi.stubEnv("WELDALL_AUDIT_STDOUT", undefined);
      }
      expect(written.map((line) => JSON.parse(line).eventType)).toEqual([
        "login.installation.completed",
        "login.succeeded",
      ]);

      const alice = await fixture.prisma.user.findFirstOrThrow();
      expect((await signIn()).headers.get("location")).toBe(`${origin}/`);
      expect((await loginEvents()).slice(1)).toMatchObject([
        {
          eventType: "login.succeeded",
          actorType: "user",
          actorId: alice.id,
          actorEmail: "alice@example.com",
          clientId: null,
          requestId: "sign-in-request",
          correlationId: "sign-in-correlation",
          outcome: "success",
          reasonCode: null,
          subjectType: "login-provider",
          subjectId: providerId,
        },
      ]);

      // Forged state and a token for another nonce name nobody.
      const before = await loginEvents();
      const forged = await request(`/callback/${providerId}?state=${"f".repeat(43)}&code=test`);
      expect(forged.headers.get("location")).toContain("invalid_attempt");
      expect((await signIn({}, "other-nonce")).headers.get("location")).toContain(
        "invalid_id_token",
      );
      expect(await loginEvents()).toEqual(before);

      const refusals = [
        // The provider did not verify this email, so only its subject is named.
        [{ email_verified: false }, "unverified_identity", null],
        [{ email: "alice@other.example.com" }, "identity_email_changed", "alice@other.example.com"],
        [{}, "email_domain_denied", "alice@example.com"],
      ] as const;
      for (const [claims, errorCode, actorEmail] of refusals) {
        if (errorCode === "email_domain_denied")
          await fixture.prisma.loginProvider.updateMany({
            data: { allowedEmailDomains: ["corp.example.com"] },
          });
        const sessions = await fixture.prisma.session.count();
        expect((await signIn(claims)).headers.get("location")).toContain(errorCode);
        expect(await fixture.prisma.session.count()).toBe(sessions);
        expect((await loginEvents()).at(-1)).toMatchObject({
          eventType: "login.denied",
          actorType: "user",
          actorId: "alice",
          actorEmail,
          requestId: "sign-in-request",
          outcome: "denied",
          reasonCode: "invalid_grant",
          subjectId: providerId,
          metadata: { errorCode },
        });
      }
      expect(await loginEvents()).toHaveLength(before.length + refusals.length);
    });
  });
  it("installs from WELDALL_INSTALL_* with the /setup state, then the admin logs in through the normal flow and cannot repoint the provider", async () => {
    await freshInstallation(async () => {
      await withInstallEnvironment(installEnvironment, async () => {
        expect(await completeInstallationFromEnvironment()).toBe("completed");
      });
      const installation = await fixture.prisma.loginInstallation.findUniqueOrThrow({
        where: { id: "default" },
      });
      const admin = await fixture.prisma.user.findUniqueOrThrow({
        where: { email: "alice@example.com" },
      });
      expect(installation).toMatchObject({ state: "COMPLETED", completedAdminUserId: admin.id });
      expect(admin.emailVerified).toBe(true);
      expect(await fixture.prisma.account.count()).toBe(0);
      const provider = await fixture.prisma.loginProvider.findUniqueOrThrow({
        where: { id: firstProviderId() },
      });
      expect(provider).toMatchObject({
        name: "id.example.com",
        buttonLabel: "Continue with SSO",
        issuer: "https://id.example.com",
        clientId: "client",
        tokenEndpointAuthMethod: "client_secret_basic",
        scopes: ["openid", "profile", "email"],
        enabled: true,
      });
      expect(provider.validatedAt).not.toBeNull();
      expect(provider.encryptedClientSecret).not.toContain("env-secret");
      expect(unseal("provider", provider.id, provider.encryptedClientSecret!)).toBe("env-secret");
      const assignment = await fixture.prisma.emailScopeAssignment.findUniqueOrThrow({
        where: { normalizedEmail: "alice@example.com" },
        include: { grants: { include: { scope: true } } },
      });
      expect(assignment.grants.map((grant) => grant.scope.key).sort()).toEqual(
        [ADMIN_SCOPE_KEY, LOGIN_SCOPE_KEY].sort(),
      );
      const [audit, ...otherAudits] = await fixture.prisma.auditEvent.findMany(configurationAudits);
      expect(otherAudits).toEqual([]);
      expect(audit).toMatchObject({
        eventType: "login.installation.completed",
        actorType: "machine",
        actorId: "environment-installation",
        metadata: { source: "environment", adminEmail: "alice@example.com" },
      });
      expect(JSON.stringify(audit)).not.toContain("env-secret");

      const start = await (
        await request("/oidc/start", { providerId: provider.id, returnTo: "/" })
      ).json();
      const url = new URL(start.url);
      fixture.nonce = url.searchParams.get("nonce")!;
      const callback = await request(
        `/callback/${provider.id}?state=${url.searchParams.get("state")}&code=test`,
      );
      expect(callback.headers.get("location")).toBe(`${origin}/`);
      const session = await (await request("/get-session")).json();
      expect(session.user.id).toBe(admin.id);
      expect(await fixture.prisma.account.count({ where: { userId: admin.id } })).toBe(1);

      // The shared client secret must not follow an admin-chosen discovery URL, client or domain list.
      expect(provider.environmentManaged).toBe(true);
      const installed = {
        name: provider.name,
        buttonLabel: provider.buttonLabel,
        buttonColor: provider.buttonColor,
        sortOrder: provider.sortOrder,
        issuer: provider.issuer,
        clientId: provider.clientId,
        tokenEndpointAuthMethod: provider.tokenEndpointAuthMethod,
        scopes: provider.scopes,
        allowedEmailDomains: provider.allowedEmailDomains,
      };
      const edit = (config: object) => ({
        providerId: provider.id,
        expectedVersion: provider.version,
        enabled: true,
        acknowledgeAuthority: true,
        config: { ...installed, ...config },
      });
      for (const change of [
        { discoveryUrl: "https://evil.example.net/.well-known/openid-configuration" },
        { clientId: "other" },
        { clientSecret: "other-secret" },
        { allowedEmailDomains: ["evil.example.net"] },
      ]) {
        for (const response of [
          await request("/oidc/admin-save", edit(change)),
          await request("/oidc/admin-test", { ...edit(change), testId: randomUUID() }),
        ])
          expect((await response.json()).error).toBe("environment_managed_provider");
      }
      await expect(
        prepareLoginProviderConfiguration(
          { ...installed, clientId: "other", id: provider.id, enabled: true },
          provider,
        ),
      ).rejects.toThrow("environment_managed_provider");
      const relabeled = await request("/oidc/admin-save", edit({ buttonLabel: "Acme SSO" }));
      expect((await relabeled.json()).provider).toMatchObject({
        buttonLabel: "Acme SSO",
        environmentManaged: true,
      });
    });
  });
  describe("a login provider that requires weldall:login", () => {
    const providerId = firstProviderId();
    const bob = { sub: "bob", email: "bob@example.com" };
    async function signIn(claims: Record<string, unknown>) {
      const start = await (await request("/oidc/start", { providerId, returnTo: "/" })).json();
      const url = new URL(start.url);
      fixture.nonce = url.searchParams.get("nonce")!;
      fixture.claims = claims;
      const response = await request(
        `/callback/${providerId}?state=${url.searchParams.get("state")}&code=test`,
      );
      return response.headers.get("location");
    }
    async function grantLogin(email: string) {
      const scope = await fixture.prisma.scope.findUniqueOrThrow({
        where: { key: LOGIN_SCOPE_KEY },
      });
      await fixture.prisma.emailScopeAssignment.create({
        data: {
          normalizedEmail: email,
          createdBy: "test",
          updatedBy: "test",
          grants: { create: { scopeId: scope.id, createdBy: "test" } },
        },
      });
    }
    const revokeLogin = (email: string) =>
      fixture.prisma.emailScopeGrant.deleteMany({
        where: { assignment: { normalizedEmail: email }, scope: { key: LOGIN_SCOPE_KEY } },
      });
    /** What the browser's current cookies reach: "open", "/login" or a status per route. */
    async function website() {
      const page = async (load: Promise<{ default: (props: never) => Promise<unknown> }>) => {
        try {
          const props = {
            params: Promise.resolve({ slug: "handbook" }),
            searchParams: Promise.resolve({}),
          };
          await (await load).default(props as never);
          return "open";
        } catch (error) {
          return (error as Error).message.replace("redirect ", "");
        }
      };
      const get = (path: string) =>
        new Request(`${origin}${path}`, { headers: { cookie: cookieHeader() } });
      const primitives = await import("../src/app/api/directory/primitives/route");
      const avatars = await import("../src/app/api/avatars/[userId]/route");
      const { createContext } = await import("../src/server/trpc/context");
      return {
        skill: await page(import("../src/app/skill/[slug]/page")),
        skills: await page(import("../src/app/skills/page")),
        apps: await page(import("../src/app/apps/page")),
        agents: await page(import("../src/app/agents/page")),
        resources: await page(import("../src/app/resources/page")),
        scopes: await page(import("../src/app/scopes/page")),
        start: await page(import("../src/app/start/page")),
        primitives: (await primitives.GET(get("/api/directory/primitives"))).status,
        avatar: (
          await avatars.GET(get("/api/avatars/none"), {
            params: Promise.resolve({ userId: "none" }),
          })
        ).status,
        trpc: Boolean((await createContext(get("/api/trpc"))).session),
        session: Boolean(await (await request("/get-session")).json()),
      };
    }
    const pages = (result: string) =>
      Object.fromEntries(
        ["skill", "skills", "apps", "agents", "resources", "scopes", "start"].map((name) => [
          name,
          result,
        ]),
      );
    const open = { ...pages("open"), primitives: 200, avatar: 404, trpc: true, session: true };
    const closed = {
      ...pages("/login"),
      primitives: 401,
      avatar: 401,
      trpc: false,
      session: false,
    };
    const installed = (variables: Record<string, string>, run: () => Promise<void>) =>
      freshInstallation(async () => {
        await withInstallEnvironment({ ...installEnvironment, ...variables }, async () => {
          expect(await completeInstallationFromEnvironment()).toBe("completed");
        });
        await fixture.prisma.skill.create({
          data: {
            slug: "handbook",
            title: "Handbook",
            content: "Internal",
            createdBy: "test",
            updatedBy: "test",
          },
        });
        await run();
      });

    it("refuses people without it, admits people with it and closes their session when it is removed", async () => {
      await installed({ WELDALL_INSTALL_OIDC_REQUIRE_LOGIN_PERMISSION: "true" }, async () => {
        expect(await signIn(bob)).toContain("loginError=login_permission_required");
        expect(await website()).toEqual(closed);
        expect(await fixture.prisma.user.count({ where: { email: bob.email } })).toBe(0);
        expect(
          await fixture.prisma.auditEvent.findFirstOrThrow({
            where: { eventType: "login.denied" },
          }),
        ).toMatchObject({
          actorEmail: bob.email,
          metadata: { errorCode: "login_permission_required" },
        });

        await grantLogin(bob.email);
        expect(await signIn(bob)).toBe(`${origin}/`);
        expect(await website()).toEqual(open);

        await revokeLogin(bob.email);
        expect(await website()).toEqual(closed);
      });
    }, 60_000);
    it("never locks out the administrator; an environment-installed provider keeps the rule, others can change it", async () => {
      await installed({ WELDALL_INSTALL_OIDC_REQUIRE_LOGIN_PERMISSION: "true" }, async () => {
        await revokeLogin("alice@example.com");
        expect(await signIn({})).toBe(`${origin}/`);
        expect(await website()).toEqual(open);

        const provider = await fixture.prisma.loginProvider.findUniqueOrThrow({
          where: { id: providerId },
        });
        const { clientSecret: _, ...publicConfig } = config;
        const save = async (requireLoginPermission: boolean) => {
          const row = await fixture.prisma.loginProvider.findUniqueOrThrow({
            where: { id: providerId },
          });
          const response = await request("/oidc/admin-save", {
            providerId,
            expectedVersion: row.version,
            enabled: true,
            acknowledgeAuthority: true,
            config: {
              ...publicConfig,
              tokenEndpointAuthMethod: provider.tokenEndpointAuthMethod,
              requireLoginPermission,
            },
          });
          return response.json();
        };
        expect((await save(false)).error).toBe("environment_managed_provider");
        await fixture.prisma.loginProvider.updateMany({ data: { environmentManaged: false } });
        expect((await save(false)).provider.requireLoginPermission).toBe(false);
        expect((await save(true)).provider.requireLoginPermission).toBe(true);
      });
    }, 60_000);
    it("is off by default; turning it on also closes sessions that already exist", async () => {
      await installed({}, async () => {
        expect(await signIn(bob)).toBe(`${origin}/`);
        expect(await website()).toEqual(open);
        await fixture.prisma.loginProvider.updateMany({ data: { requireLoginPermission: true } });
        expect(await website()).toEqual(closed);
      });
    }, 60_000);
  });
  it("environment installation runs once and ignores changed variables after completion", async () => {
    await freshInstallation(async () => {
      await withInstallEnvironment(installEnvironment, async () => {
        expect(await completeInstallationFromEnvironment()).toBe("completed");
      });
      const before = await snapshot();
      await withInstallEnvironment(installEnvironment, async () => {
        expect(await completeInstallationFromEnvironment()).toBe("ignored");
      });
      // Partial or changed variables after installation are ignored, not validated or reconciled.
      await withInstallEnvironment(
        { WELDALL_INSTALL_ADMIN_EMAIL: "mallory@example.com", WELDALL_INSTALL_OIDC_CLIENT_ID: "x" },
        async () => {
          expect(await completeInstallationFromEnvironment()).toBe("ignored");
        },
      );
      expect(await snapshot()).toEqual(before);
    });
  });
  it.each([
    [
      "a partial set",
      { WELDALL_INSTALL_ADMIN_EMAIL: "alice@example.com" },
      "InstallationEnvironmentError",
    ],
    // A new secret misses the five-minute discovery cache filled by earlier tests.
    [
      "an unreachable provider",
      { ...installEnvironment, WELDALL_INSTALL_OIDC_CLIENT_SECRET: "env-secret-offline" },
      "invalid_discovery",
    ],
  ])("environment installation with %s fails without writes", async (_, values, failure) => {
    await freshInstallation(async () => {
      const before = await snapshot();
      fixture.offline = failure === "invalid_discovery";
      try {
        await withInstallEnvironment(values, async () => {
          const error = await completeInstallationFromEnvironment().catch((e: Error) => e);
          expect(error).toBeInstanceOf(Error);
          expect([(error as Error).name, (error as Error).message]).toContain(failure);
          expect((error as Error).message).not.toContain("env-secret");
        });
      } finally {
        fixture.offline = false;
      }
      expect(await snapshot()).toEqual(before);
      expect(await fixture.prisma.loginAttempt.count()).toBe(0);
    });
  });
});
