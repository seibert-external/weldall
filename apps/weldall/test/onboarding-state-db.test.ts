import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, ensureSystemScopes } from "@weldall/db";
import { ADMIN_SCOPE_KEY } from "../src/server/admin/service";
import {
  WELDALL_CLIENT_ID,
  WELDALL_ISSUER,
  resolveClientDownloadUrl,
} from "../src/server/oauth/constants";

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
import { onboardingState } from "../src/server/onboarding/state";

const prefix = `onboarding-${randomUUID().replaceAll("-", "")}`;
const person = (name: string) => ({
  id: `${prefix}-${name}`,
  email: `${prefix}-${name}@example.com`,
});
const admin = person("admin");
const member = person("member");
const colleague = person("colleague");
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
async function connect(connectorId: string, ownerId: string) {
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
      providerSelection: {},
      providerGrant: {},
      credentialId: credential.id,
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

beforeAll(async () => {
  await ensureSystemScopes(db, prefix);
  await db.user.createMany({
    data: [admin, member, colleague].map(({ id, email }) => ({
      id,
      name: id,
      email,
      emailVerified: true,
    })),
  });
  const adminScope = await db.scope.findUniqueOrThrow({ where: { key: ADMIN_SCOPE_KEY } });
  await db.emailScopeAssignment.create({
    data: {
      normalizedEmail: admin.email,
      createdBy: prefix,
      updatedBy: prefix,
      grants: { create: { id: randomUUID(), scopeId: adminScope.id, createdBy: prefix } },
    },
  });
});

beforeEach(async () => {
  await db.oauthRefreshToken.deleteMany({ where: { userId: { startsWith: prefix } } });
  await db.connection.deleteMany({ where: { ownerId: { startsWith: prefix } } });
  await db.connector.deleteMany({ where: { key: { startsWith: prefix } } });
  await db.encryptedValue.deleteMany({ where: { context: prefix } });
});

afterAll(async () => {
  await db.oauthRefreshToken.deleteMany({ where: { userId: { startsWith: prefix } } });
  await db.connection.deleteMany({ where: { ownerId: { startsWith: prefix } } });
  await db.connector.deleteMany({ where: { key: { startsWith: prefix } } });
  await db.encryptedValue.deleteMany({ where: { context: prefix } });
  await db.emailScopeAssignment.deleteMany({ where: { normalizedEmail: admin.email } });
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
    expect(state.missingProviders[1]!.callbackUrl).toBe(
      `${WELDALL_ISSUER}/api/connectors/microsoft/callback`,
    );
    expect(state.done).toBe(false);
  });

  it("links the admin consent of a Microsoft connector nobody uses yet", async () => {
    await addMicrosoft();
    const state = await onboardingState(admin);
    const [microsoft] = state.connectors;
    expect(microsoft!.adminConsentUrl).toContain(tenantId);
    expect(microsoft!.adminConsentUrl).toContain(`client_id=${clientId}`);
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

  it("shows a non-administrator nothing of the setup when a colleague is connected", async () => {
    const microsoft = await addMicrosoft();
    await connect(microsoft.id, colleague.id);
    const [entry] = (await onboardingState(member)).connectors;
    expect(entry).toEqual({
      key: `${prefix}-microsoft`,
      name: "Microsoft 365",
      type: "microsoft",
      enabled: true,
      connectedByMe: false,
    });
  });

  it("hides provider setup from a non-administrator", async () => {
    await addMicrosoft();
    const state = await onboardingState(member);
    expect(state.isAdmin).toBe(false);
    expect(state.missingProviders).toEqual([]);
    expect(state.connectors[0]).not.toHaveProperty("adminConsentUrl");
    expect(state.connectors[0]).not.toHaveProperty("allowlistOrigin");
  });

  it("detects a signed-in client and ignores a revoked token", async () => {
    await signIn(member.id, new Date());
    expect((await onboardingState(member)).clientSignedIn).toBe(false);
    await signIn(member.id);
    expect((await onboardingState(member)).clientSignedIn).toBe(true);
  });

  it("is done once the client is signed in and every enabled connector is connected by me", async () => {
    const microsoft = await addMicrosoft();
    await signIn(member.id);
    expect((await onboardingState(member)).done).toBe(false);
    await connect(microsoft.id, member.id);
    expect((await onboardingState(member)).done).toBe(true);
  });

  it("is not done without any enabled connector", async () => {
    await signIn(member.id);
    expect((await onboardingState(member)).done).toBe(false);
  });
});

describe("client download URL", () => {
  it("keeps an HTTPS URL and treats anything else as unset", () => {
    const url = (value?: string) =>
      resolveClientDownloadUrl({ WELDALL_CLIENT_DOWNLOAD_URL: value });
    expect(url("https://example.com/weldall.dmg")).toBe("https://example.com/weldall.dmg");
    expect(url("http://example.com/weldall.dmg")).toBeUndefined();
    expect(url("not a url")).toBeUndefined();
    expect(url("")).toBeUndefined();
    expect(url()).toBeUndefined();
  });

  it("does not break the state when the variable is malformed", async () => {
    vi.stubEnv("WELDALL_CLIENT_DOWNLOAD_URL", "not a url");
    try {
      expect(await onboardingState(member)).not.toHaveProperty("downloadUrl");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
