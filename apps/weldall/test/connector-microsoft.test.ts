import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RejectedProviderCredentials } from "../src/server/connectors/errors";
import { microsoftProvider as provider } from "../src/server/connectors/providers/microsoft";
import {
  canonicalizeScopes,
  requiredScopes,
  scopeCatalog,
} from "../src/server/connectors/providers/microsoft/setup";
import { connectorConfig } from "../src/server/connectors/contracts";
import { filterProxyHeaders, parseCanonicalHttps } from "../src/server/connectors/core/transport";

const tenantId = "11111111-2222-3333-4444-555555555555";
const otherTenant = "99999999-2222-3333-4444-555555555555";
const clientId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const authority = `https://login.microsoftonline.com/${tenantId}`;
const tokenUrl = `${authority}/oauth2/v2.0/token`;
const keysUrl = `${authority}/discovery/v2.0/keys`;
const nonce = "n".repeat(43);
const config = {
  tenantId,
  clientId,
  allowedScopes: ["Files.Read.All", "Mail.Read"],
};
const secrets = { clientSecret: "private-client-secret" };
const scopes = canonicalizeScopes([...requiredScopes, ...config.allowedScopes]);
const selection = { scopes };
const credentials = {
  accessToken: "private-access",
  refreshToken: "private-refresh",
  expiresAt: Date.now() + 3600000,
  grantedScopes: scopes,
};
const grant = provider.parseGrant({ scopes });
const context = { config, selection, credentials, previousGrant: grant };
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: { keys: Awaited<ReturnType<typeof exportJWK>>[] };
let tokenResponse: Record<string, unknown>;
let tokenStatus: number;
let jwksStatus: number;
const fetcher = vi.fn<typeof fetch>();

async function identityToken(claims: JWTPayload = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: `${authority}/v2.0`,
    aud: clientId,
    sub: "pairwise-subject",
    oid: "object-id",
    tid: tenantId,
    iat: now,
    exp: now + 300,
    nonce,
    preferred_username: "owner@example.com",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .sign(keys.privateKey);
}
const complete = () =>
  provider.completeAuthorization({
    config,
    secrets,
    selection,
    callback: new URLSearchParams({ code: "private-code" }),
    attempt: { verifier: "v".repeat(43), nonce },
    callbackUrl: "https://weldall.example.com/api/connectors/microsoft/callback",
  });
const refresh = () => provider.refreshCredentials({ ...context, secrets });
async function expectRejected(operation: () => Promise<unknown>, code: string) {
  const error: unknown = await operation().catch((error: unknown) => error);
  expect(error).toBeInstanceOf(RejectedProviderCredentials);
  expect(error).toMatchObject({ code });
  expect(error).not.toHaveProperty("cause");
  expect(JSON.stringify(error)).not.toMatch(/private-access|private-refresh|private-client-secret/);
}

beforeAll(async () => {
  keys = await generateKeyPair("RS256");
  jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "test-key", alg: "RS256" }] };
});
beforeEach(async () => {
  tokenStatus = 200;
  jwksStatus = 200;
  tokenResponse = {
    access_token: "private-access",
    refresh_token: "private-refresh",
    expires_in: 3599,
    token_type: "Bearer",
    scope: "User.Read Mail.Read Files.Read.All",
    id_token: await identityToken(),
  };
  fetcher.mockReset().mockImplementation(async (target) => {
    switch (String(target)) {
      case tokenUrl:
        return Response.json(tokenResponse, { status: tokenStatus });
      case keysUrl:
        return Response.json(jwks, { status: jwksStatus });
      default:
        throw new Error("Unexpected network request in Microsoft OAuth test");
    }
  });
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => vi.unstubAllGlobals());

describe("Microsoft configuration", () => {
  it.each(["common", "organizations", "consumers", "example.com", "", `${tenantId}/..`])(
    "accepts only a tenant GUID, not %s",
    (value) => {
      expect(() => provider.parseConfiguration({ ...config, tenantId: value })).toThrow();
    },
  );
  it("rejects unknown permissions, personal defaults and secret-bearing configuration", () => {
    for (const value of [
      { ...config, allowedScopes: ["Mail.Send.Shared"] },
      { ...config, allowedScopes: ["openid"] },
      { ...config, defaultScopes: ["Mail.Read"] },
      { ...config, allowedScopes: [] },
      { ...config, clientSecret: "secret" },
    ])
      expect(() => provider.parseConfiguration(value)).toThrow();
    const connector = {
      key: "microsoft",
      name: "Microsoft",
      type: "microsoft",
      enabled: false,
      envelopeProvider: "LOCAL_ENV",
      requiredScopes: [],
      provider: config,
    };
    expect(connectorConfig.parse(connector)).toEqual(connector);
    expect(connectorConfig.safeParse({ ...connector, type: "google" }).success).toBe(false);
  });
  it("offers the Microsoft write permissions", () => {
    const allowedScopes = [
      "Calendars.ReadWrite",
      "ChannelMessage.Send",
      "ChatMessage.Send",
      "Files.ReadWrite",
      "Files.ReadWrite.All",
      "Mail.ReadWrite",
      "Mail.Send",
      "Tasks.ReadWrite",
    ];
    expect(provider.parseConfiguration({ ...config, allowedScopes }).allowedScopes).toEqual(
      allowedScopes,
    );
    for (const scope of ["Mail.Send.Shared", "Calendars.ReadWrite.Shared", "Sites.ReadWrite.All"])
      expect(() => provider.parseConfiguration({ ...config, allowedScopes: [scope] })).toThrow(
        "Unknown",
      );
  });
  it.each(["Files.Read.All", "Files.ReadWrite.All", "Sites.Read.All"])(
    "rejects Sites.Selected with %s, which would void the site limit",
    (scope) => {
      expect(() =>
        provider.parseConfiguration({ ...config, allowedScopes: ["Sites.Selected", scope] }),
      ).toThrow("Sites.Selected cannot be combined");
    },
  );
  it("binds connections to the tenant and the application", () => {
    const identity = provider.getConfigurationIdentity(config);
    for (const change of [{ tenantId: otherTenant }, { clientId: otherTenant }])
      expect(provider.getConfigurationIdentity({ ...config, ...change })).not.toBe(identity);
    expect(provider.getConfigurationIdentity({ ...config, clientId: clientId.toUpperCase() })).toBe(
      identity,
    );
  });
  it("shows every offered permission as required and preselected", () => {
    const setup = provider.describeSetup({ config });
    expect(canonicalizeScopes(setup.scopes.map(({ id }) => id))).toEqual(scopes);
    expect(setup.scopes.every(({ required }) => required)).toBe(true);
    expect(provider.buildInitialSelection({ config })).toEqual(selection);
  });
  it("accepts only the complete offered set", () => {
    const validate = (value: string[]) =>
      provider.validateSetupInput({ config, value: { scopes: value } });
    expect(validate([...scopes].reverse())).toEqual(selection);
    for (const value of [
      ["Mail.Read"],
      requiredScopes,
      [...requiredScopes, "Mail.Read"],
      [...scopes, "Calendars.Read"],
    ])
      expect(() => validate(value)).toThrow("Approve all");
  });
});

describe("Microsoft authorization", () => {
  it("binds consent to one tenant, PKCE, state and nonce without forcing consent", async () => {
    const result = await provider.beginAuthorization({
      config,
      selection,
      secrets,
      callbackUrl: "https://weldall.example.com/callback",
    });
    const url = new URL(result.url);
    expect(url.origin + url.pathname).toBe(`${authority}/oauth2/v2.0/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: clientId,
      redirect_uri: "https://weldall.example.com/callback",
      response_type: "code",
      response_mode: "query",
      prompt: "select_account",
      scope: scopes.join(" "),
      state: result.state,
      code_challenge_method: "S256",
    });
    const attempt = result.attempt as { nonce: string; verifier: string };
    expect(url.searchParams.get("nonce")).toBe(attempt.nonce);
    expect(url.searchParams.get("code_challenge")).toBe(
      createHash("sha256").update(attempt.verifier).digest("base64url"),
    );
    expect(result.url).not.toContain("private-client-secret");
  });

  it.each([
    ["omits sign-in scopes", "User.Read Mail.Read Files.Read.All"],
    [
      "lists sign-in scopes and full URIs",
      "openid profile email https://graph.microsoft.com/Files.Read.All https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read",
    ],
  ])("activates a verified identity when Entra %s", async (_name, scope) => {
    tokenResponse.scope = scope;
    expect(await complete()).toMatchObject({
      accountId: "object-id",
      accountName: "owner@example.com",
      grant: { scopes },
      credentials: {
        accessToken: "private-access",
        refreshToken: "private-refresh",
        grantedScopes: scopes,
      },
    });
    const [, init] = fetcher.mock.calls[0]!;
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(Object.fromEntries(init!.body as URLSearchParams)).toEqual({
      grant_type: "authorization_code",
      code: "private-code",
      redirect_uri: "https://weldall.example.com/api/connectors/microsoft/callback",
      code_verifier: "v".repeat(43),
      client_id: clientId,
      client_secret: "private-client-secret",
    });
  });

  it.each([
    ["expanded", "User.Read Mail.Read Files.Read.All Files.ReadWrite.All"],
    ["reduced", "User.Read Mail.Read"],
    ["empty", ""],
    ["for another resource", "User.Read Files.Read.All https://outlook.office.com/Mail.Read"],
  ])("fails closed when the grant is %s", async (_name, scope) => {
    tokenResponse.scope = scope;
    await expectRejected(complete, "grant_mismatch");
    await expectRejected(refresh, "grant_mismatch");
  });
  it("fails closed when sign-in omits the scope value", async () => {
    delete tokenResponse.scope;
    await expectRejected(complete, "grant_mismatch");
  });

  it.each([
    ["nonce", { nonce: "another-browser" }],
    ["issuer tenant", { iss: `https://login.microsoftonline.com/${otherTenant}/v2.0` }],
    ["v1 issuer", { iss: `https://sts.windows.net/${tenantId}/` }],
    ["audience", { aud: "another-client" }],
    ["expiry", { exp: 1 }],
    ["tenant claim", { tid: otherTenant }],
    ["missing tenant claim", { tid: undefined }],
    ["missing object ID", { oid: undefined }],
    ["missing sign-in name", { preferred_username: undefined }],
  ])("rejects an identity with invalid %s", async (_name, claims) => {
    tokenResponse.id_token = await identityToken(claims);
    await expectRejected(complete, "identity_unverified");
  });

  it.each<[string, () => void]>([
    [
      "a malformed signature",
      () => {
        tokenResponse.id_token = `${String(tokenResponse.id_token).split(".").slice(0, 2).join(".")}.AAAA`;
      },
    ],
    ["no ID token", () => delete tokenResponse.id_token],
    ["no refresh token", () => delete tokenResponse.refresh_token],
    ["a JWKS outage", () => (jwksStatus = 503)],
  ])("rejects sign-in with %s", async (_name, change) => {
    change();
    await expectRejected(complete, "identity_unverified");
  });

  it("separates lost authorization from transient token failures", async () => {
    tokenStatus = 400;
    for (const error of ["invalid_grant", "interaction_required", "consent_required"]) {
      tokenResponse = { error };
      await expect(refresh()).rejects.toMatchObject({ authorizationLost: true, retryable: false });
    }
    tokenResponse = { error: "invalid_client" };
    await expect(refresh()).rejects.toMatchObject({ authorizationLost: false, retryable: true });
    tokenResponse = { error: "invalid_request" };
    await expect(refresh()).rejects.toMatchObject({ authorizationLost: false, retryable: false });
    tokenResponse = { error: "temporarily_unavailable" };
    await expect(refresh()).rejects.toMatchObject({ authorizationLost: false, retryable: true });
    tokenStatus = 429;
    tokenResponse = { error: "throttled" };
    await expect(complete()).rejects.toMatchObject({ retryable: true });
  });

  it("rotates the refresh token within the selected consent", async () => {
    tokenResponse.refresh_token = "rotated";
    expect(await refresh()).toMatchObject({
      credentials: { refreshToken: "rotated", grantedScopes: scopes },
      grant: { scopes },
    });
    const [, init] = fetcher.mock.calls[0]!;
    expect(Object.fromEntries(init!.body as URLSearchParams)).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "private-refresh",
      scope: scopes.join(" "),
    });
    delete tokenResponse.refresh_token;
    delete tokenResponse.scope;
    expect((await refresh()).credentials).toMatchObject({
      refreshToken: "private-refresh",
      grantedScopes: scopes,
    });
  });

  it("does not claim remote revocation", async () => {
    expect(await provider.disconnectGrant()).toEqual({
      status: "unsupported",
      remediationUrl: "https://myapps.microsoft.com",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("Microsoft connection", () => {
  it("describes the granted permissions and usage without token material", () => {
    const description = provider.describeConnection({ selection, grant });
    expect(description).toMatchObject({
      selectedScopes: scopes,
      grantedScopes: scopes,
      scopeLabels: { "Mail.Read": "Read your mail" },
    });
    expect(description.usage.instructions.join(" ")).toContain("/contentStream");
    expect(description.usage.instructions.join(" ")).not.toMatch(/joinedTeams|JoinWebUrl|planner/);
    expect(JSON.stringify(description)).not.toContain("private-");
  });
  it("accepts every combinable permission in one connector", () => {
    const all = {
      ...config,
      allowedScopes: scopeCatalog
        .filter(({ id, required }) => !required && id !== "Sites.Selected")
        .map(({ id }) => id),
    };
    const initial = provider.buildInitialSelection({ config: all });
    expect(initial.scopes).toHaveLength(scopeCatalog.length - 1);
    expect(provider.validateSetupInput({ config: all, value: initial })).toEqual(initial);
  });
});

describe("Microsoft request boundary", () => {
  const resolve = (raw: string, method = "GET") =>
    provider.resolveUpstreamUrl({
      ...context,
      requestedUrl: parseCanonicalHttps(raw),
      method,
      grant,
    });
  it.each([
    "https://graph.microsoft.com/v1.0/me/messages?$top=5&$select=subject",
    "https://graph.microsoft.com/v1.0/subscribedSkus",
    "https://graph.microsoft.com/v1.0/me/drive/root:/Reports/plan.docx:/children",
    "https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com:/sites/team",
  ])("accepts Graph v1.0 paths: %s", (raw) => {
    expect(resolve(raw).href).toBe(new URL(raw).href);
  });
  it.each([
    "https://graph.microsoft.com/beta/me",
    "https://graph.microsoft.com/v1.0",
    "https://graph.microsoft.com/v1.0evil/me",
    "https://graph.microsoft.com/V1.0/me",
    "https://graph.microsoft.com.evil.example/v1.0/me",
    "https://graph.microsoft.us/v1.0/me",
    "https://graph.microsoft.com/v1.0/subscriptions",
    "https://graph.microsoft.com/v1.0//Subscriptions/id",
    "https://graph.microsoft.com/v1.0/%73ubscriptions",
    "https://graph.microsoft.com/v1.0/%24batch",
    "https://graph.microsoft.com/v1.0/myorganization/subscriptions",
    "https://graph.microsoft.com/v1.0/me/drive/root/subscriptions/socketIo",
    "https://contoso.sharepoint.com/v1.0/me",
    "https://login.microsoftonline.com/v1.0/me",
  ])("rejects other targets: %s", (raw) => {
    expect(() => resolve(raw)).toThrow("support");
  });
  it("rejects a grant that differs from the selection", async () => {
    const requestedUrl = parseCanonicalHttps("https://graph.microsoft.com/v1.0/me");
    for (const next of [requiredScopes, [...scopes, "Calendars.Read"]]) {
      expect(() =>
        provider.resolveUpstreamUrl({
          ...context,
          requestedUrl,
          method: "GET",
          grant: { scopes: next } as never,
        }),
      ).toThrow("differs");
      await expect(
        provider.ensureGrantCurrent({
          ...context,
          credentials: { ...credentials, grantedScopes: next },
        }),
      ).rejects.toThrow("differs");
    }
    expect(await provider.ensureGrantCurrent(context)).toEqual(grant);
  });
  it.each([
    ["GET", "https://graph.microsoft.com/v1.0/me/drive/root/children"],
    ["HEAD", "https://graph.microsoft.com/v1.0/me"],
    ["POST", "https://graph.microsoft.com/v1.0/search/query"],
    ["GET", "https://graph.microsoft.com/v1.0/me/drive/root:/forward/a.docx:/contentStream"],
    [
      "GET",
      "https://graph.microsoft.com/v1.0/chats/19:2da4c29f6d7041eca70b638b43d45437@thread.v2/messages",
    ],
    [
      "GET",
      "https://graph.microsoft.com/v1.0/teams/fbe2bf47-16c8-47cf-b4a5-4b9b187c508b/channels/19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2/messages",
    ],
    [
      "GET",
      "https://graph.microsoft.com/v1.0/me/onlineMeetings/MSo1N2Y5ZGFjYy03MWJmLTQ3NDMtYjQxMy01M2EdFGkdRWHJlQ/transcripts/MSMjMCMjZDAwYWU3NjUtNmM2Yi00NjQxLTgwMWQtMTkzMmFmMjEzNzdh/content",
    ],
  ])("lets a read-only connector %s %s", (method, raw) => {
    expect(resolve(raw, method).href).toBe(raw);
  });
  it.each([
    ["PUT", "https://graph.microsoft.com/v1.0/me/drive/items/root:/a.md:/content"],
    ["PATCH", "https://graph.microsoft.com/v1.0/me/drive/items/1/workbook/worksheets/S/range"],
    ["POST", "https://graph.microsoft.com/v1.0/me/messages"],
    ["POST", "https://graph.microsoft.com/v1.0/search/query/x"],
    [
      "POST",
      "https://graph.microsoft.com/v1.0/chats/19:2da4c29f6d7041eca70b638b43d45437@thread.v2/messages",
    ],
    ["POST", "https://graph.microsoft.com/v1.0/planner/tasks"],
    ["DELETE", "https://graph.microsoft.com/v1.0/me/messages/1"],
  ])("rejects %s %s on a read-only connector", (method, raw) => {
    expect(() => resolve(raw, method)).toThrow(method === "DELETE" ? "Deleting" : "read-only");
  });
  it("gives a Teams connector the Teams hints", () => {
    const scopes = canonicalizeScopes([...requiredScopes, "Chat.Read"]);
    const { instructions } = provider.describeConnection({
      selection: { scopes },
      grant: provider.parseGrant({ scopes }),
    }).usage;
    expect(instructions.join(" ")).toMatch(/\/me\/joinedTeams/);
  });
  it("gives a meetings and Planner connector their hints", () => {
    const scopes = canonicalizeScopes([...requiredScopes, "OnlineMeetings.Read", "Tasks.Read"]);
    const { instructions } = provider.describeConnection({
      selection: { scopes },
      grant: provider.parseGrant({ scopes }),
    }).usage;
    expect(instructions.join(" ")).toMatch(/JoinWebUrl.*\/me\/planner\/tasks/);
  });
  it("lets a Tasks.ReadWrite connector create and change Planner tasks", () => {
    const tasksConfig = { ...config, allowedScopes: ["Tasks.ReadWrite"] };
    const scopes = canonicalizeScopes([...requiredScopes, "Tasks.ReadWrite"]);
    const grant = provider.parseGrant({ scopes });
    for (const [method, raw] of [
      ["POST", "https://graph.microsoft.com/v1.0/planner/tasks"],
      ["PATCH", "https://graph.microsoft.com/v1.0/planner/tasks/pjE0v3sJ0kWnY6Yb2mMg1WUAEeVq"],
    ])
      expect(
        provider.resolveUpstreamUrl({
          config: tasksConfig,
          selection: { scopes },
          requestedUrl: parseCanonicalHttps(raw),
          method,
          grant,
        }).href,
      ).toBe(raw);
    const { instructions } = provider.describeConnection({ selection: { scopes }, grant }).usage;
    expect(instructions.join(" ")).toMatch(
      /POST \/planner\/tasks.*If-Match.*GET \/me\/planner\/tasks/,
    );
  });
  describe("write connector", () => {
    const writeConfig = { ...config, allowedScopes: ["Files.ReadWrite.All", "Mail.ReadWrite"] };
    const writeScopes = canonicalizeScopes([...requiredScopes, ...writeConfig.allowedScopes]);
    const resolveWrite = (raw: string, method: string) =>
      provider.resolveUpstreamUrl({
        config: writeConfig,
        selection: { scopes: writeScopes },
        requestedUrl: parseCanonicalHttps(raw),
        method,
        grant: provider.parseGrant({ scopes: writeScopes }),
      });
    it.each([
      ["PUT", "https://graph.microsoft.com/v1.0/me/drive/items/root:/a.md:/content"],
      ["PATCH", "https://graph.microsoft.com/v1.0/me/drive/items/1/workbook/worksheets/S/range"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages"],
      [
        "PATCH",
        "https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com,1,2/lists/L/items/7/fields",
      ],
      [
        "POST",
        "https://graph.microsoft.com/v1.0/drives/b!x/items/01AB/workbook/tables/Tabelle1/rows/add",
      ],
    ])("allows %s %s", (method, raw) => {
      expect(resolveWrite(raw, method).href).toBe(raw);
    });
    it.each([
      ["DELETE", "https://graph.microsoft.com/v1.0/me/drive/items/1"],
      ["POST", "https://graph.microsoft.com/v1.0/me/drive/items/1/permanentDelete"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/1/microsoft.graph.permanentDelete"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/1/%70ermanentDelete"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/1/move"],
      ["POST", "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/1/move"],
      ["POST", "https://graph.microsoft.com/v1.0/me/mailFolders/1/move"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/1/microsoft.graph.move"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/1/move/"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages('1')/move"],
      ["POST", "https://graph.microsoft.com/v1.0/me/mailFolders/1/childFolders/2/move"],
      [
        "DELETE",
        "https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com,1,2/lists/L/items/7",
      ],
    ])("rejects %s %s", (method, raw) => {
      expect(() => resolveWrite(raw, method)).toThrow("Deleting is not supported");
    });
    it.each([
      "https://graph.microsoft.com/v1.0/me/events/1/forward",
      "https://graph.microsoft.com/v1.0/me/events/1/instances/2/microsoft.graph.forward",
      "https://graph.microsoft.com/v1.0/me/messages/1/forward",
      "https://graph.microsoft.com/v1.0/me/calendarView/1/forward/",
      "https://graph.microsoft.com/v1.0/me/events/1/exceptionOccurrences/2/forward",
      "https://graph.microsoft.com/v1.0/me/messages/1/microsoft.graph.eventMessage/event/forward",
    ])("rejects forwarding without a sending permission: %s", (raw) => {
      expect(() => resolveWrite(raw, "POST")).toThrow("Forwarding needs");
    });
    it("tells the agent how to write safely", () => {
      const usage = provider.describeConnection({
        selection: { scopes: writeScopes },
        grant: provider.parseGrant({ scopes: writeScopes }),
      }).usage;
      expect(usage.instructions.join(" ")).toMatch(/conflictBehavior=fail.*If-Match/);
      expect(usage.instructions.join(" ")).toContain("Sending mail is not supported");
      expect(usage.instructions.join(" ")).not.toContain("/me/events");
      expect(
        provider.describeConnection({ selection, grant }).usage.instructions.join(" "),
      ).toContain("read-only");
    });
  });
  describe("Teams posting connector", () => {
    const teamsConfig = { ...config, allowedScopes: ["ChannelMessage.Send", "ChatMessage.Send"] };
    const teamsScopes = canonicalizeScopes([...requiredScopes, ...teamsConfig.allowedScopes]);
    const context = {
      config: teamsConfig,
      selection: { scopes: teamsScopes },
      grant: provider.parseGrant({ scopes: teamsScopes }),
    };
    const channel =
      "https://graph.microsoft.com/v1.0/teams/fbe2bf47-16c8-47cf-b4a5-4b9b187c508b/channels/19%3A4a95f7d8db4c4e7fae857bcebe0623e6%40thread.tacv2/messages";
    const chat =
      "https://graph.microsoft.com/v1.0/chats/19%3A2da4c29f6d7041eca70b638b43d45437%40thread.v2/messages";
    it.each([channel, chat])("allows POST %s", (raw) => {
      expect(
        provider.resolveUpstreamUrl({
          ...context,
          requestedUrl: parseCanonicalHttps(raw),
          method: "POST",
        }).href,
      ).toBe(raw);
    });
    it("tells the agent how to post to Teams, and only with the permission", () => {
      const text = provider.describeConnection(context).usage.instructions.join(" ");
      expect(text).toContain("POST /teams/{team-id}/channels/{channel-id}/messages");
      expect(text).toContain("POST /chats/{chat-id}/messages");
      const chatOnly = canonicalizeScopes([...requiredScopes, "ChatMessage.Send"]);
      const chatText = provider
        .describeConnection({
          selection: { scopes: chatOnly },
          grant: provider.parseGrant({ scopes: chatOnly }),
        })
        .usage.instructions.join(" ");
      expect(chatText).toContain("POST /chats/{chat-id}/messages");
      expect(chatText).not.toContain("Post to a channel");
      // Posting is no permission to read Teams.
      expect(chatText).not.toContain("/me/joinedTeams");
      expect(
        provider.describeConnection({ selection, grant }).usage.instructions.join(" "),
      ).not.toContain("POST /chats");
    });
  });
  describe("send and calendar connector", () => {
    const sendConfig = {
      ...config,
      allowedScopes: ["Mail.ReadWrite", "Mail.Send", "Calendars.ReadWrite"],
    };
    const sendScopes = canonicalizeScopes([...requiredScopes, ...sendConfig.allowedScopes]);
    const context = {
      config: sendConfig,
      selection: { scopes: sendScopes },
      grant: provider.parseGrant({ scopes: sendScopes }),
    };
    it.each([
      ["POST", "https://graph.microsoft.com/v1.0/me/sendMail"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/1/send"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/1/reply"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/1/replyAll"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/1/forward"],
      ["POST", "https://graph.microsoft.com/v1.0/me/events"],
      ["PATCH", "https://graph.microsoft.com/v1.0/me/events/1"],
      ["POST", "https://graph.microsoft.com/v1.0/me/events/1/cancel"],
      ["POST", "https://graph.microsoft.com/v1.0/me/events/1/decline"],
      ["POST", "https://graph.microsoft.com/v1.0/me/events/1/forward"],
    ])("allows %s %s", (method, raw) => {
      expect(
        provider.resolveUpstreamUrl({ ...context, requestedUrl: parseCanonicalHttps(raw), method })
          .href,
      ).toBe(raw);
    });
    it.each([
      ["DELETE", "https://graph.microsoft.com/v1.0/me/events/1"],
      ["POST", "https://graph.microsoft.com/v1.0/users/u/events/1/permanentDelete"],
    ])("still rejects deleting events: %s %s", (method, raw) => {
      expect(() =>
        provider.resolveUpstreamUrl({ ...context, requestedUrl: parseCanonicalHttps(raw), method }),
      ).toThrow("Deleting is not supported");
    });
    it("rejects sharing a calendar", () => {
      const raw = "https://graph.microsoft.com/v1.0/me/calendar/calendarPermissions";
      expect(() =>
        provider.resolveUpstreamUrl({
          ...context,
          requestedUrl: parseCanonicalHttps(raw),
          method: "POST",
        }),
      ).toThrow("Sharing calendars");
    });
    it("gives a read-and-send connection no file or draft hints", () => {
      const scopes = canonicalizeScopes([...requiredScopes, "Files.Read", "Mail.Send"]);
      const text = provider
        .describeConnection({ selection: { scopes }, grant: provider.parseGrant({ scopes }) })
        .usage.instructions.join(" ");
      expect(text).toContain("POST /me/sendMail");
      expect(text).not.toMatch(/If-Match|createReply|\/me\/events/);
    });
    it("tells the agent how to send and change events", () => {
      const text = provider.describeConnection(context).usage.instructions.join(" ");
      expect(text).toContain("POST /me/sendMail");
      expect(text).toContain("/cancel");
      expect(text).not.toContain("Sending mail is not supported");
    });
  });
  it("adds authorization, removes method overrides and never follows redirects", () => {
    const requestedUrl = parseCanonicalHttps("https://graph.microsoft.com/v1.0/search/query");
    const init = provider.buildUpstreamRequest({
      upstreamUrl: resolve(requestedUrl.href, "POST"),
      credentials,
      request: {
        requestedUrl,
        method: "POST",
        headers: filterProxyHeaders({
          input: new Headers({
            authorization: "Bearer caller",
            "x-http-method-override": "DELETE",
            consistencylevel: "eventual",
          }),
        }),
        body: new TextEncoder().encode("{}"),
      },
      signal: AbortSignal.timeout(1000),
    });
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      authorization: "Bearer private-access",
      consistencylevel: "eventual",
    });
  });
});

describe("Microsoft answers", () => {
  const filter = (body: string) =>
    Buffer.from(
      provider.filterResponse({
        headers: new Headers({ "content-type": "application/json;odata.metadata=minimal" }),
        body: Buffer.from(body),
      }),
    ).toString();

  it("lose the download addresses of files at any depth", () => {
    const plain = { id: "1", webUrl: "https://contoso.sharepoint.com/b" };
    const file = {
      "@microsoft.graph.downloadUrl": "https://contoso.sharepoint.com/download?tempauth=secret",
      "@content.downloadUrl": "https://contoso.sharepoint.com/download?tempauth=secret",
      ...plain,
    };
    expect(JSON.parse(filter(JSON.stringify({ value: [file, { children: [file] }] })))).toEqual({
      value: [plain, { children: [plain] }],
    });
  });
  it("stay byte for byte without such an address or when they do not parse", () => {
    for (const body of ['{ "value": [ {"Betrag": 3.0} ] }', '{"@microsoft.graph.downloadUrl": '])
      expect(filter(body)).toBe(body);
  });
});
