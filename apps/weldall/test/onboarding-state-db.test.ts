import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { requiredScopes } from "../src/server/connectors/providers/microsoft/setup";
import { LOGIN_SCOPE_KEY, db, ensureSystemScopes } from "@weldall/db";
import { ADMIN_SCOPE_KEY } from "../src/server/admin/service";
import { WELDALL_CLIENT_ID, WELDALL_ISSUER } from "../src/server/oauth/constants";

// The shared test database may hold connectors of other suites; only this run's are visible.
vi.mock("../src/server/connectors/configuration", async (original) => {
  const actual = await original<typeof import("../src/server/connectors/configuration")>();
  return {
    ...actual,
    listManagedConnectorConfiguration: async () => {
      const { connectors } = await actual.listManagedConnectorConfiguration();
      return { connectors: connectors.filter((c) => c.config.key.startsWith(prefix)) };
    },
  };
});
vi.mock("../src/server/connectors/core/connections", async (original) => {
  const actual = await original<typeof import("../src/server/connectors/core/connections")>();
  return {
    ...actual,
    listConnectors: async (...args: Parameters<typeof actual.listConnectors>) =>
      (await actual.listConnectors(...args)).filter((c) => c.key.startsWith(prefix)),
  };
});
import { onboardingState } from "../src/server/onboarding/state";

const prefix = `onboarding-${randomUUID().replaceAll("-", "")}`;
const person = (name: string) => ({
  id: `${prefix}-${name}`,
  email: `${prefix}-${name}@example.com`,
});
const admin = person("admin");
const member = person("member");
const colleague = person("colleague");
const outsider = person("outsider");
const tenantId = "11111111-2222-3333-4444-555555555555";
const clientId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

async function addMicrosoft(enabled = true) {
  return db.connector.create({
    data: {
      key: `${prefix}-microsoft`,
      name: "Microsoft 365",
      providerType: "microsoft",
      enabled,
      providerConfig: { tenantId, clientId, allowedScopes: ["Mail.Send"] },
      envelopeProvider: "LOCAL_ENV",
      createdBy: prefix,
      updatedBy: prefix,
    },
  });
}
async function addAtlassian(providerType: "atlassian-mcp" | "atlassian") {
  return db.connector.create({
    data: {
      key: `${prefix}-${providerType}`,
      name: providerType,
      providerType,
      enabled: true,
      providerConfig:
        providerType === "atlassian-mcp"
          ? { allowedScopes: ["read:jira:agent-interface"], defaultScopes: [] }
          : {
              clientId: "client",
              grantType: "resource",
              products: ["jira"],
              allowedCloudIds: ["8594f221-9797-5f78-afa4-485e198d7cd0"],
              allowedScopes: ["read:jira-work"],
              defaultScopes: ["read:jira-work"],
            },
      envelopeProvider: "LOCAL_ENV",
      createdBy: prefix,
      updatedBy: prefix,
    },
  });
}
async function addGoogle(provider: object) {
  return db.connector.create({
    data: {
      key: `${prefix}-google`,
      name: "Google Workspace",
      providerType: "google",
      enabled: true,
      providerConfig: {
        clientId: "relay.apps.googleusercontent.com",
        allowedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        defaultScopes: [],
        ...provider,
      },
      envelopeProvider: "LOCAL_ENV",
      createdBy: prefix,
      updatedBy: prefix,
    },
  });
}
async function connect(connectorId: string, ownerId: string, shared?: { scopeId: string }) {
  const credential = await db.encryptedValue.create({
    data: {
      provider: "LOCAL_ENV",
      wrappedDek: {},
      context: prefix,
      nonce: "n",
      ciphertext: "c",
      tag: "t",
    },
  });
  return db.connection.create({
    data: {
      ownerId,
      connectorId,
      name: randomUUID(),
      accountId: "account",
      accountName: "account",
      providerSelection: { scopes: ["Mail.Send"] },
      providerGrant: { scopes: [...requiredScopes, "Mail.Send"] },
      credentialId: credential.id,
      ...(shared && {
        accessMode: "SCOPED" as const,
        key: `${prefix}-shared`,
        useScopes: { create: { scopeId: shared.scopeId } },
      }),
    },
  });
}
async function signIn(userId: string, revoked: Date | null = null) {
  await db.oauthRefreshToken.create({
    data: {
      id: randomUUID(),
      token: randomUUID(),
      clientId: WELDALL_CLIENT_ID,
      userId,
      expiresAt: new Date(Date.now() + 3_600_000),
      revoked,
      scopes: [],
    },
  });
}

let loginScopeId = "";

beforeAll(async () => {
  await ensureSystemScopes(db, prefix);
  await db.user.createMany({
    data: [admin, member, colleague, outsider].map(({ id, email }) => ({
      id,
      name: id,
      email,
      emailVerified: true,
    })),
  });
  const adminScope = await db.scope.findUniqueOrThrow({ where: { key: ADMIN_SCOPE_KEY } });
  loginScopeId = (await db.scope.findUniqueOrThrow({ where: { key: LOGIN_SCOPE_KEY } })).id;
  const grant = (scopeId: string) => ({
    create: { id: randomUUID(), scopeId, createdBy: prefix },
  });
  await db.emailScopeAssignment.create({
    data: {
      normalizedEmail: admin.email,
      createdBy: prefix,
      updatedBy: prefix,
      grants: {
        create: [adminScope.id, loginScopeId].map((scopeId) => ({
          id: randomUUID(),
          scopeId,
          createdBy: prefix,
        })),
      },
    },
  });
  for (const { email } of [member, colleague])
    await db.emailScopeAssignment.create({
      data: {
        normalizedEmail: email,
        createdBy: prefix,
        updatedBy: prefix,
        grants: grant(loginScopeId),
      },
    });
});

async function cleanup() {
  await db.oauthRefreshToken.deleteMany({ where: { userId: { startsWith: prefix } } });
  await db.connection.deleteMany({ where: { ownerId: { startsWith: prefix } } });
  await db.connector.deleteMany({ where: { key: { startsWith: prefix } } });
  await db.encryptedValue.deleteMany({ where: { context: prefix } });
}

beforeEach(cleanup);

afterAll(async () => {
  await cleanup();
  await db.emailScopeAssignment.deleteMany({
    where: { normalizedEmail: { startsWith: prefix } },
  });
  await db.auditEvent.deleteMany({ where: { actorId: { startsWith: prefix } } });
  await db.user.deleteMany({ where: { id: { startsWith: prefix } } });
});

describe("onboarding state", () => {
  it("offers every provider to an administrator of an empty instance", async () => {
    const state = await onboardingState(admin);
    expect(state.isAdmin).toBe(true);
    expect(state.missingProviders.map((p) => p.type)).toEqual([
      "atlassian-mcp",
      "microsoft",
      "google",
    ]);
    expect(state.redirectUrls).toEqual([
      { type: "microsoft", url: `${WELDALL_ISSUER}/api/connectors/microsoft/callback` },
      { type: "atlassian", url: `${WELDALL_ISSUER}/api/connectors/atlassian/callback` },
      { type: "google", url: `${WELDALL_ISSUER}/api/connectors/google/callback` },
    ]);
    expect(state.done).toBe(false);
  });

  it("reports a Microsoft connector nobody uses yet", async () => {
    await addMicrosoft();
    const state = await onboardingState(admin);
    const [microsoft] = state.connectors;
    expect(microsoft!.usable).toBe(true);
    expect(microsoft!.inUse).toBe(false);
    expect(state.missingProviders.map((p) => p.type)).toEqual(["atlassian-mcp", "google"]);
  });

  it("shows a colleague's connection as in use but not as mine", async () => {
    const microsoft = await addMicrosoft();
    await connect(microsoft.id, colleague.id);
    const [entry] = (await onboardingState(admin)).connectors;
    expect(entry).toMatchObject({ inUse: true, connectedByMe: false });
  });

  it("ignores connections without a credential or that are disabled", async () => {
    const microsoft = await addMicrosoft();
    const mine = await connect(microsoft.id, admin.id);
    await db.connection.update({ where: { id: mine.id }, data: { enabled: false } });
    const [entry] = (await onboardingState(admin)).connectors;
    expect(entry).toMatchObject({ inUse: false, connectedByMe: false });
  });

  it("gives an Atlassian MCP connector the origin to allowlist", async () => {
    await addAtlassian("atlassian-mcp");
    const state = await onboardingState(admin);
    expect(state.connectors[0]!.allowlistOrigin).toBe(`${WELDALL_ISSUER}/**`);
    expect(state.missingProviders.map((p) => p.type)).toEqual(["microsoft", "google"]);
  });

  it("counts a plain Atlassian connector as the Atlassian entry", async () => {
    await addAtlassian("atlassian");
    const state = await onboardingState(admin);
    expect(state.connectors[0]!.allowlistOrigin).toBeUndefined();
    expect(state.missingProviders.map((p) => p.type)).toEqual(["microsoft", "google"]);
  });

  it("gives an administrator the client ID only of a Google connector behind a relay", async () => {
    await addGoogle({ redirectUri: "https://relay.example.com/oauth/google/callback" });
    const state = await onboardingState(admin);
    expect(state.connectors[0]!.googleTrustClientId).toBe("relay.apps.googleusercontent.com");
    expect((await onboardingState(member)).connectors[0]!.googleTrustClientId).toBeUndefined();
    await db.connector.update({
      where: { key: `${prefix}-google` },
      data: {
        providerConfig: {
          clientId: "relay.apps.googleusercontent.com",
          allowedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          defaultScopes: [],
        },
      },
    });
    expect((await onboardingState(admin)).connectors[0]!.googleTrustClientId).toBeUndefined();
  });

  it("shows a non-administrator nothing of the setup", async () => {
    const microsoft = await addMicrosoft();
    await connect(microsoft.id, colleague.id);
    const state = await onboardingState(member);
    expect(state.isAdmin).toBe(false);
    expect(state.missingProviders).toEqual([]);
    expect(state.redirectUrls).toEqual([]);
    // Exact match: no inUse or allowlistOrigin.
    expect(state.connectors).toEqual([
      {
        key: `${prefix}-microsoft`,
        name: "Microsoft 365",
        type: "microsoft",
        enabled: true,
        usable: true,
        connectedByMe: false,
      },
    ]);
  });

  it("tells whether the person may use the app at all", async () => {
    expect((await onboardingState(member)).canUseApp).toBe(true);
    const state = await onboardingState(outsider);
    expect(state.canUseApp).toBe(false);
    expect(state.done).toBe(false);
  });

  it("does not count a ready connection of a disabled connector as in use", async () => {
    const microsoft = await addMicrosoft();
    await connect(microsoft.id, colleague.id);
    await db.connector.update({ where: { id: microsoft.id }, data: { enabled: false } });
    const [entry] = (await onboardingState(admin)).connectors;
    expect(entry).toMatchObject({ enabled: false, inUse: false });
  });

  it("detects a signed-in client and ignores a revoked token", async () => {
    await signIn(member.id, new Date());
    expect((await onboardingState(member)).clientSignedIn).toBe(false);
    await signIn(member.id);
    expect((await onboardingState(member)).clientSignedIn).toBe(true);
  });

  it("is done once the client is signed in and one usable connector is connected by me", async () => {
    const microsoft = await addMicrosoft();
    await addAtlassian("atlassian-mcp");
    await signIn(member.id);
    expect((await onboardingState(member)).done).toBe(false);
    await connect(microsoft.id, member.id);
    expect((await onboardingState(member)).done).toBe(true);
  });

  it("is not done without any enabled connector", async () => {
    await signIn(member.id);
    expect((await onboardingState(member)).done).toBe(false);
  });

  it("leaves out a connector whose required scope the person lacks", async () => {
    const microsoft = await addMicrosoft();
    const atlassian = await addAtlassian("atlassian-mcp");
    const required = await db.scope.create({
      data: { key: `${prefix}:required`, description: "x", createdBy: prefix, updatedBy: prefix },
    });
    await db.connectorRequiredScope.create({
      data: { connectorId: atlassian.id, scopeId: required.id },
    });
    await signIn(member.id);
    await connect(microsoft.id, member.id);
    const state = await onboardingState(member);
    expect(state.connectors.map((c) => c.key)).toEqual([`${prefix}-microsoft`]);
    expect(state.done).toBe(true);
    await db.connectorRequiredScope.deleteMany({ where: { scopeId: required.id } });
    await db.scope.delete({ where: { id: required.id } });
  });

  it("counts a ready shared connection the person may use as connected", async () => {
    const microsoft = await addMicrosoft();
    await connect(microsoft.id, colleague.id, { scopeId: loginScopeId });
    await signIn(member.id);
    const state = await onboardingState(member);
    expect(state.connectors[0]).toMatchObject({ connectedByMe: true });
    expect(state.done).toBe(true);
  });
});

describe("client download URL", () => {
  it("gives no downloadUrl for a value that is not https", async () => {
    vi.stubEnv("WELDALL_CLIENT_DOWNLOAD_URL", "http://example.com/weldall.dmg");
    try {
      expect(await onboardingState(member)).not.toHaveProperty("downloadUrl");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
