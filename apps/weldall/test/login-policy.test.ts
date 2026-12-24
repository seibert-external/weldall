import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, ensureSystemScopes, LOGIN_SCOPE_KEY } from "@weldall/db";
import { denyCliConsentWithoutLoginScope } from "../src/server/auth/consent.js";
import {
  hasLoginScopeForEmail,
  mayUseWebsite,
  requireLoginScopeForOAuthGrant,
} from "../src/server/auth/login-policy.js";
import { WELDALL_CLIENT_ID, WELDALL_ISSUER } from "../src/server/oauth/constants.js";
import {
  createGroupAssignments,
  createGroupProvider,
} from "../src/server/group-providers/service.js";
import { expireCachedMemberships } from "./membership-cache.js";

const runId = randomUUID();
const allowedUserId = `login-allowed-${runId}`;
const deniedUserId = `login-denied-${runId}`;
const groupUserId = `login-group-${runId}`;
const allowedEmail = `login-allowed-${runId}@example.com`;
const deniedEmail = `login-denied-${runId}@example.com`;
const groupEmail = `login-group-${runId}@example.com`;
const groupProviderKey = `login-policy-${runId}`;
let assignmentId: string;
let loginScopeId: string;
let groupMembership = true;
let providerUnavailable = false;

beforeAll(async () => {
  process.env.WELDALL_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (providerUnavailable) return new Response(null, { status: 503 });
    if (url.endsWith("/api/management/groups/")) {
      return Response.json([{ ou: "cli-users", cn: "CLI users" }]);
    }
    if (url.includes("/api/management/users/?mail=")) {
      return Response.json(
        url.includes(encodeURIComponent(groupEmail))
          ? [{ username: "group-user", email: groupEmail, is_active: true }]
          : [],
      );
    }
    if (url.endsWith("/api/management/users/group-user/")) {
      return Response.json({
        username: "group-user",
        email: groupEmail,
        is_active: true,
        groups: groupMembership ? ["cli-users"] : [],
      });
    }
    return new Response(null, { status: 404 });
  });
  await ensureSystemScopes(db, "login-policy-test");
  const loginScope = await db.scope.findUniqueOrThrow({ where: { key: LOGIN_SCOPE_KEY } });
  loginScopeId = loginScope.id;
  await db.user.createMany({
    data: [
      {
        id: allowedUserId,
        name: "Allowed Login",
        email: allowedEmail,
        emailVerified: true,
      },
      {
        id: deniedUserId,
        name: "Denied Login",
        email: deniedEmail,
        emailVerified: true,
      },
      {
        id: groupUserId,
        name: "Group Login",
        email: groupEmail,
        emailVerified: true,
      },
    ],
  });
  const assignment = await db.emailScopeAssignment.create({
    data: {
      normalizedEmail: allowedEmail,
      createdBy: "login-policy-test",
      updatedBy: "login-policy-test",
      grants: {
        create: {
          id: randomUUID(),
          scopeId: loginScopeId,
          createdBy: "login-policy-test",
        },
      },
    },
  });
  assignmentId = assignment.id;
  const provider = await createGroupProvider(
    {
      key: groupProviderKey,
      name: "Login policy provider",
      adapterType: "management-api-v1",
      baseUrl: "https://login-provider.example",
      token: "login-policy-token",
      enabled: true,
    },
    { id: "login-policy-test", requestId: `login-policy-${runId}` },
  );
  await createGroupAssignments(
    { providerId: provider.id, groupIds: ["cli-users"], scopeKeys: [LOGIN_SCOPE_KEY] },
    { id: "login-policy-test", requestId: `login-policy-${runId}` },
  );
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.session.deleteMany({
    where: { userId: { in: [allowedUserId, deniedUserId, groupUserId] } },
  });
  await db.groupScopeAssignment.deleteMany({ where: { provider: { key: groupProviderKey } } });
  await db.groupProvider.deleteMany({ where: { key: groupProviderKey } });
  await db.auditEvent.deleteMany({
    where: { actorId: { in: ["login-policy-test", deniedUserId, groupUserId] } },
  });
  await db.emailScopeAssignment.deleteMany({
    where: { normalizedEmail: { in: [allowedEmail, deniedEmail] } },
  });
  await db.user.deleteMany({
    where: { id: { in: [allowedUserId, deniedUserId, groupUserId] } },
  });
});

describe("weldall:login policy", () => {
  it("resolves the direct assignment without exposing it to browser auth", async () => {
    await expect(hasLoginScopeForEmail(allowedEmail.toUpperCase())).resolves.toBe(true);
    await expect(hasLoginScopeForEmail(deniedEmail)).resolves.toBe(false);
  });

  it("propagates unexpected policy infrastructure failures", async () => {
    const failure = new Error("database unavailable");
    const lookup = vi.spyOn(db.groupProvider, "findMany").mockRejectedValueOnce(failure);
    try {
      await expect(hasLoginScopeForEmail(allowedEmail)).rejects.toBe(failure);
    } finally {
      lookup.mockRestore();
    }
  });

  it("leaves browser session creation unchanged for a user without the scope", async () => {
    Object.assign(process.env, {
      WELDALL_DEPLOYMENT_MODE: "development",
    });
    const { auth } = await import("../src/server/auth/auth.js");
    const context = await auth.$context;
    expect(context.options.user?.validateUserInfo).toBeUndefined();
    expect(context.options.databaseHooks?.session?.create?.before).toBeUndefined();
    expect(context.options.databaseHooks?.session?.update?.before).toBeUndefined();
    const oauthProviderPlugin = context.options.plugins?.find(
      (plugin) => plugin.id === "oauth-provider",
    );
    expect(oauthProviderPlugin?.options).toMatchObject({
      customTokenResponseFields: requireLoginScopeForOAuthGrant,
    });
    const session = await context.internalAdapter.createSession(deniedUserId);
    expect(session).toMatchObject({ userId: deniedUserId });
    await db.session.deleteMany({ where: { userId: deniedUserId } });
  });

  it("gates both CLI authorization-code login and refresh grants", async () => {
    for (const grantType of ["authorization_code", "refresh_token"]) {
      await expect(
        requireLoginScopeForOAuthGrant({ grantType, user: { id: allowedUserId } }),
      ).resolves.toEqual({});
      await expect(
        requireLoginScopeForOAuthGrant({ grantType, user: { id: deniedUserId } }),
      ).rejects.toMatchObject({
        body: {
          error: "invalid_grant",
          error_description: "the weldall:login scope must be assigned to your account",
        },
      });
    }
  });

  it("accepts group-derived weldall:login for CLI consent, authorization code, and refresh", async () => {
    await expect(hasLoginScopeForEmail(groupEmail)).resolves.toBe(true);
    for (const grantType of ["authorization_code", "refresh_token"]) {
      await expect(
        requireLoginScopeForOAuthGrant({ grantType, user: { id: groupUserId } }),
      ).resolves.toEqual({});
    }
    const oauthQuery = new URLSearchParams({
      client_id: WELDALL_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:43123/callback",
      state: "group-state",
    });
    await expect(
      denyCliConsentWithoutLoginScope(
        new Request(`${WELDALL_ISSUER}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accept: true, oauth_query: oauthQuery.toString() }),
        }),
        { user: { id: groupUserId } },
      ),
    ).resolves.toBeNull();
  });

  it("revokes every CLI authorization path after group membership removal", async () => {
    const cliQuery = new URLSearchParams({
      client_id: WELDALL_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:43123/callback",
      state: "revoked-group-state",
    });
    const browserQuery = new URLSearchParams({
      client_id: "browser-client",
      redirect_uri: "https://client.example/callback",
      state: "browser-group-state",
    });
    groupMembership = false;
    expireCachedMemberships();
    try {
      for (const grantType of ["authorization_code", "refresh_token"]) {
        await expect(
          requireLoginScopeForOAuthGrant({ grantType, user: { id: groupUserId } }),
        ).rejects.toMatchObject({ body: { error: "invalid_grant" } });
      }
      const cliConsent = await denyCliConsentWithoutLoginScope(
        new Request(`${WELDALL_ISSUER}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accept: true, oauth_query: cliQuery.toString() }),
        }),
        { user: { id: groupUserId } },
      );
      await expect(cliConsent?.json()).resolves.toMatchObject({
        redirect: true,
        url: expect.stringContaining("error=access_denied"),
      });
      await expect(
        denyCliConsentWithoutLoginScope(
          new Request(`${WELDALL_ISSUER}/api/auth/oauth2/consent`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ accept: true, oauth_query: browserQuery.toString() }),
          }),
          { user: { id: groupUserId } },
        ),
      ).resolves.toBeNull();
    } finally {
      groupMembership = true;
    }
  });

  it("closes the website after group membership removal when a login provider requires the scope", async () => {
    const issuer = `https://${runId}.example.com`;
    expect(await mayUseWebsite(deniedEmail, issuer)).toBe(true);
    const provider = await db.loginProvider.create({
      data: {
        id: randomUUID(),
        name: "Required",
        buttonLabel: "Continue",
        buttonColor: "#ffffff",
        issuer,
        clientId: "client",
        tokenEndpointAuthMethod: "client_secret_basic",
        scopes: ["openid", "email"],
        requireLoginPermission: true,
        createdBy: "login-policy-test",
        updatedBy: "login-policy-test",
      },
    });
    await db.account.create({
      data: {
        id: randomUUID(),
        issuer,
        providerAccountId: "group-user",
        providerId: provider.id,
        userId: groupUserId,
      },
    });
    try {
      expireCachedMemberships();
      expect(await mayUseWebsite(groupEmail)).toBe(true);
      // Neither linked to this issuer nor signing in through it.
      expect(await mayUseWebsite(deniedEmail)).toBe(true);
      expect(await mayUseWebsite(deniedEmail, issuer)).toBe(false);
      groupMembership = false;
      expireCachedMemberships();
      expect(await mayUseWebsite(groupEmail)).toBe(false);
    } finally {
      groupMembership = true;
      expireCachedMemberships();
      await db.loginProvider.delete({ where: { id: provider.id } });
    }
  });

  it("fails group-derived CLI authorization closed during provider failure", async () => {
    providerUnavailable = true;
    expireCachedMemberships();
    try {
      await expect(
        requireLoginScopeForOAuthGrant({ grantType: "refresh_token", user: { id: groupUserId } }),
      ).rejects.toMatchObject({ body: { error: "invalid_grant" } });
    } finally {
      providerUnavailable = false;
    }
    await expect(
      requireLoginScopeForOAuthGrant({ grantType: "refresh_token", user: { id: groupUserId } }),
    ).resolves.toEqual({});
  });

  it("returns a loopback OAuth error for accepted CLI consent without weldall:login and records it", async () => {
    const requestId = `consent-${runId}`;
    const oauthQuery = new URLSearchParams({
      client_id: WELDALL_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:43123/callback",
      state: "denied-state",
    });
    const response = await denyCliConsentWithoutLoginScope(
      new Request(`${WELDALL_ISSUER}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-request-id": requestId },
        body: JSON.stringify({ accept: true, oauth_query: oauthQuery.toString() }),
      }),
      { user: { id: deniedUserId } },
    );

    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { redirect?: unknown; url?: unknown };
    expect(body.redirect).toBe(true);
    expect(typeof body.url).toBe("string");
    const callback = new URL(body.url as string);
    expect(callback.origin).toBe("http://127.0.0.1:43123");
    expect(callback.pathname).toBe("/callback");
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(callback.searchParams.get("error_description")).toBe(
      "the weldall:login scope must be assigned to your account",
    );
    expect(callback.searchParams.get("iss")).toBe(WELDALL_ISSUER);
    expect(callback.searchParams.get("state")).toBe("denied-state");
    await expect(db.auditEvent.findMany({ where: { requestId } })).resolves.toMatchObject([
      {
        eventType: "login.denied",
        actorId: deniedUserId,
        actorEmail: deniedEmail,
        clientId: WELDALL_CLIENT_ID,
        reasonCode: "scope_not_granted",
        metadata: { errorCode: "access_denied" },
      },
    ]);
  });

  it("passes through accepted CLI consent for direct weldall:login assignments", async () => {
    const oauthQuery = new URLSearchParams({
      client_id: WELDALL_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:43123/callback",
      state: "allowed-state",
    });
    await expect(
      denyCliConsentWithoutLoginScope(
        new Request(`${WELDALL_ISSUER}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accept: true, oauth_query: oauthQuery.toString() }),
        }),
        { user: { id: allowedUserId } },
      ),
    ).resolves.toBeNull();
  });

  it("does not alter non-CLI consent handling", async () => {
    const oauthQuery = new URLSearchParams({
      client_id: "browser-client",
      redirect_uri: "https://client.example/callback",
      state: "browser-state",
    });
    await expect(
      denyCliConsentWithoutLoginScope(
        new Request(`${WELDALL_ISSUER}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accept: true, oauth_query: oauthQuery.toString() }),
        }),
        { user: { id: deniedUserId } },
      ),
    ).resolves.toBeNull();
  });

  it("does not synthesize CLI consent redirects for non-loopback redirect URIs", async () => {
    const oauthQuery = new URLSearchParams({
      client_id: WELDALL_CLIENT_ID,
      redirect_uri: "https://client.example/callback",
      state: "external-state",
    });
    await expect(
      denyCliConsentWithoutLoginScope(
        new Request(`${WELDALL_ISSUER}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accept: true, oauth_query: oauthQuery.toString() }),
        }),
        { user: { id: deniedUserId } },
      ),
    ).resolves.toBeNull();
  });

  it("blocks the next CLI refresh after the scope is revoked", async () => {
    await db.emailScopeGrant.deleteMany({ where: { assignmentId, scopeId: loginScopeId } });
    try {
      await expect(
        requireLoginScopeForOAuthGrant({
          grantType: "refresh_token",
          user: { id: allowedUserId },
        }),
      ).rejects.toMatchObject({ body: { error: "invalid_grant" } });
    } finally {
      await db.emailScopeGrant.create({
        data: {
          id: randomUUID(),
          assignmentId,
          scopeId: loginScopeId,
          createdBy: "login-policy-test",
        },
      });
    }
  });
});
