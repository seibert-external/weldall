import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, SUBJECT_SCOPES_CHECK_SCOPE_KEY } from "@weldall/db";
import { WELDALL_ISSUER } from "../src/server/oauth/constants.js";
import {
  createTestMachine,
  prepareMachineApiEnvironment,
  providerJson,
  type TestMachine,
} from "./machine-api-client.js";

vi.mock("../src/server/auth/auth.js", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

const runId = randomUUID().replaceAll("-", "");
const actorId = `email-scope-test-${runId}`;
const endpoint = `${WELDALL_ISSUER}/api/authorization/v1/check-scopes`;
const directKey = `emailcheck:direct-${runId}`;
const groupKey = `emailcheck:group-${runId}`;
const otherKey = `emailcheck:other-${runId}`;
const foreignKey = `emailcheck:foreign-${runId}`;
const resourceIdentifier = `https://emailcheck-${runId}.example/api`;
const foreignResourceIdentifier = `https://emailcheck-foreign-${runId}.example/api`;
const providerKey = `emailcheck-${runId}`;
const providerOrigin = `https://${providerKey}.example`;
const directEmail = `direct-${runId}@example.com`;
const memberEmail = `member-${runId}@example.com`;
const inactiveEmail = `inactive-${runId}@example.com`;
const userEmail = `user-${runId}@example.com`;
const unverifiedEmail = `unverified-${runId}@example.com`;
const userId = `email-check-user-${runId}`;
const unverifiedUserId = `email-check-unverified-${runId}`;
const members: Record<string, string[]> = { [memberEmail]: ["scope-group"] };
let providerAvailable = true;
let machine: TestMachine;
let providerId: string;

beforeAll(async () => {
  await prepareMachineApiEnvironment(runId, actorId);
  const [direct, group, other, foreign] = await Promise.all(
    [directKey, groupKey, otherKey, foreignKey].map((key) =>
      db.scope.create({
        data: { key, description: key, createdBy: actorId, updatedBy: actorId },
      }),
    ),
  );
  const resource = await db.downstreamResource.create({
    data: {
      key: `emailcheck-${runId}`,
      name: "Email scope check resource",
      resourceIdentifier,
      authorizationServer: new URL(resourceIdentifier).origin,
      downstreamClientId: `emailcheck-downstream-${runId}`,
      createdBy: actorId,
      updatedBy: actorId,
      requestPrefixes: { create: { urlPrefix: resourceIdentifier, createdBy: actorId } },
      scopes: {
        create: [{ scopeId: direct!.id }, { scopeId: group!.id }, { scopeId: other!.id }],
      },
    },
  });
  await db.downstreamResource.create({
    data: {
      key: `emailcheck-foreign-${runId}`,
      name: "Foreign email scope check resource",
      resourceIdentifier: foreignResourceIdentifier,
      authorizationServer: new URL(foreignResourceIdentifier).origin,
      downstreamClientId: `emailcheck-foreign-downstream-${runId}`,
      createdBy: actorId,
      updatedBy: actorId,
      requestPrefixes: { create: { urlPrefix: foreignResourceIdentifier, createdBy: actorId } },
      scopes: { create: { scopeId: foreign!.id } },
    },
  });
  await db.emailScopeAssignment.create({
    data: {
      normalizedEmail: directEmail,
      createdBy: actorId,
      updatedBy: actorId,
      grants: { create: { scopeId: direct!.id, createdBy: actorId } },
    },
  });
  await db.user.createMany({
    data: [
      { id: userId, name: "Email Check User", email: userEmail, emailVerified: true },
      {
        id: unverifiedUserId,
        name: "Unverified Email Check User",
        email: unverifiedEmail,
        emailVerified: false,
      },
    ],
  });
  machine = await createTestMachine({
    clientId: `email-scope-client-${runId}`,
    actorId,
    scopeKeys: [SUBJECT_SCOPES_CHECK_SCOPE_KEY],
    resourceIds: [resource.id],
  });
  const { createGroupAssignments, createGroupProvider } =
    await import("../src/server/group-providers/service.js");
  const provider = await createGroupProvider(
    {
      key: providerKey,
      name: "Email scope check provider",
      adapterType: "management-api-v1",
      baseUrl: providerOrigin,
      token: "emailcheck-token",
      enabled: true,
    },
    { id: actorId, requestId: `create-provider-${runId}` },
  );
  providerId = provider.id;
  await createGroupAssignments(
    { providerId, groupIds: ["scope-group"], scopeKeys: [groupKey] },
    { id: actorId, requestId: `create-group-${runId}` },
  );
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== providerOrigin || !providerAvailable) {
      return new Response(null, { status: 503 });
    }
    if (url.pathname === "/api/management/users/") {
      const mail = url.searchParams.get("mail") ?? "";
      if (mail === inactiveEmail) {
        return providerJson([{ username: "inactive", email: mail, is_active: false }]);
      }
      return providerJson(
        members[mail] ? [{ username: mail.split("@")[0], email: mail, is_active: true }] : [],
      );
    }
    const username = decodeURIComponent(
      /^\/api\/management\/users\/([^/]+)\/$/.exec(url.pathname)?.[1] ?? "",
    );
    const email = Object.keys(members).find((mail) => mail.split("@")[0] === username);
    return email
      ? providerJson({ username, email, is_active: true, groups: members[email] })
      : new Response(null, { status: 404 });
  });
});

beforeEach(() => {
  providerAvailable = true;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.groupScopeAssignment.deleteMany({ where: { providerId } });
  await db.groupProvider.deleteMany({ where: { id: providerId } });
  await db.emailScopeAssignment.deleteMany({ where: { normalizedEmail: directEmail } });
  await db.user.deleteMany({ where: { id: { in: [userId, unverifiedUserId] } } });
  await db.machineClient.deleteMany({ where: { id: machine.id } });
  await db.downstreamResource.deleteMany({
    where: { resourceIdentifier: { in: [resourceIdentifier, foreignResourceIdentifier] } },
  });
  await db.scope.deleteMany({
    where: { key: { in: [directKey, groupKey, otherKey, foreignKey] } },
  });
  await db.auditEvent.deleteMany({
    where: { OR: [{ actorId }, { actorId: machine.clientId }, { clientId: machine.clientId }] },
  });
});

async function check(body: unknown): Promise<Response> {
  const token = await machine.token([SUBJECT_SCOPES_CHECK_SCOPE_KEY]);
  const { subjectScopesCheck } = await import("../src/server/oauth/subject-scopes-api.js");
  return subjectScopesCheck(await machine.request({ method: "POST", url: endpoint, token, body }));
}

describe("machine scope checks by email", () => {
  it("evaluates an email assignment for an email without a Weldall user", async () => {
    const response = await check({
      email: directEmail.toUpperCase(),
      scopes: [otherKey, directKey],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      granted: [directKey],
      missing: [otherKey],
      subject: null,
      evaluatedAt: expect.any(String),
    });
  });

  it("names the verified Weldall user of the email", async () => {
    const response = await check({ email: ` ${userEmail.toUpperCase()} `, scopes: [directKey] });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      granted: [],
      missing: [directKey],
      subject: userId,
    });
  });

  it("names no user whose email Weldall has not verified", async () => {
    const response = await check({ email: unverifiedEmail, scopes: [directKey] });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ subject: null });
  });

  it("evaluates group assignments through the person's directory memberships", async () => {
    const response = await check({ email: memberEmail, scopes: [groupKey, directKey] });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      granted: [groupKey],
      missing: [directKey],
    });
  });

  it("reports every scope missing for an email unknown everywhere", async () => {
    const response = await check({
      email: `nobody-${runId}@example.com`,
      scopes: [groupKey, directKey, otherKey],
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      granted: [],
      missing: [directKey, groupKey, otherKey].sort(),
    });
  });

  it("does not turn a relevant provider outage into an authoritative missing scope", async () => {
    providerAvailable = false;
    const response = await check({ email: `outage-${runId}@example.com`, scopes: [groupKey] });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    await expect(response.json()).resolves.toMatchObject({ error: "temporarily_unavailable" });
  });

  it("keeps an inactive directory account an unavailable provider, even after a group check", async () => {
    const { checkDirectoryGroupMemberships } =
      await import("../src/server/group-providers/directory-groups.js");
    await expect(
      checkDirectoryGroupMemberships(inactiveEmail, [{ providerKey, groupId: "scope-group" }]),
    ).resolves.toMatchObject({ member: [] });

    const response = await check({ email: inactiveEmail, scopes: [groupKey] });
    expect(response.status).toBe(503);
    const { effectiveScopeAccessFor } = await import("../src/server/policy/resources.js");
    await expect(effectiveScopeAccessFor(inactiveEmail)).resolves.toMatchObject({
      unavailableGroupProviders: [expect.objectContaining({ key: providerKey })],
    });
  });

  it("authorizes the machine before evaluating an email", async () => {
    const response = await check({ email: directEmail, scopes: [foreignKey] });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: "insufficient_scope" });
  });

  it("requires exactly one of subject or email", async () => {
    for (const body of [
      { scopes: [directKey] },
      { subject: `user-${runId}`, email: directEmail, scopes: [directKey] },
      { email: "not-an-email", scopes: [directKey] },
    ]) {
      const response = await check(body);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: "invalid_request",
        error_description: "exactly one of subject or email and unique valid scopes are required",
      });
    }
  });
});
