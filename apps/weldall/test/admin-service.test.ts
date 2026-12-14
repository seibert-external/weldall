import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@weldall/db";
import { generateEs256KeyPair } from "@weldall/sdk";
import {
  assertAdminCanBeRemoved,
  countVerifiedAdminEmails,
  createResource,
  createScope,
  createSkill,
  deleteResource,
  deleteScope,
  deleteSkill,
  getAssignmentByEmail,
  getCliSettings,
  getResource,
  getUser,
  listSkills,
  listUserAuditEvents,
  listUsers,
  replaceAssignment,
  updateCliSettings,
  updateResource,
  updateSkill,
  type AdminActor,
} from "../src/server/admin/service.js";
import {
  getDefaultClientPolicy,
  updateDefaultClientPolicy,
} from "../src/server/client-policies/service.js";
import { exchangePolicyFor, resourceRegistryFor } from "../src/server/policy/resources.js";
import {
  createMachineClient,
  getMachineClient,
  listMachineAccessOptions,
  replaceMachineAccess,
} from "../src/server/machines/service.js";
import { getVisibleSkill, listVisibleSkills } from "../src/server/skills/service.js";

const runId = randomUUID().replaceAll("-", "");
const namespace = `admintest-${runId}`;
const primaryEmail = `${runId}-primary@example.com`;
const secondaryEmail = `${runId}-secondary@example.com`;
const primaryUserId = `${runId}-primary-user`;
const secondaryUserId = `${runId}-secondary-user`;
const primaryActor: AdminActor = {
  id: primaryUserId,
  email: primaryEmail,
  requestId: `${runId}-primary-request`,
};
const secondaryActor: AdminActor = {
  id: secondaryUserId,
  email: secondaryEmail,
  requestId: `${runId}-secondary-request`,
};
type ResourceInput = Parameters<typeof createResource>[0];
const resourceInput = (
  suffix: string,
  scopeId: string,
  overrides: Partial<ResourceInput> = {},
): ResourceInput => {
  const origin = `https://${namespace}-${suffix}.example`;
  return {
    key: `${namespace}-${suffix}`,
    name: `Resource ${suffix}`,
    resourceIdentifier: `${origin}/resource`,
    authorizationServer: origin,
    downstreamClientId: `client-${suffix}`,
    enabled: true,
    skillDiscoveryEnabled: false,
    agentDiscoveryEnabled: false,
    appDiscoveryEnabled: false,
    scopeIds: [scopeId],
    requestPrefixes: [`${origin}/api`],
    ...overrides,
  };
};

beforeAll(async () => {
  const adminScope = await db.scope.findUniqueOrThrow({
    where: { key: "weldall:administer" },
  });
  await db.user.createMany({
    data: [
      {
        id: primaryUserId,
        name: "Primary Admin Test",
        email: primaryEmail,
        emailVerified: true,
      },
      {
        id: secondaryUserId,
        name: "Secondary Admin Test",
        email: secondaryEmail,
        emailVerified: true,
      },
    ],
  });
  await db.emailScopeAssignment.create({
    data: {
      normalizedEmail: primaryEmail,
      createdBy: "admin-service-test",
      updatedBy: "admin-service-test",
      grants: {
        create: {
          id: randomUUID(),
          scopeId: adminScope.id,
          createdBy: "admin-service-test",
        },
      },
    },
  });
});

afterAll(async () => {
  await db.emailScopeAssignment.deleteMany({
    where: { normalizedEmail: { contains: runId } },
  });
  await db.machineClient.deleteMany({
    where: { clientId: { startsWith: namespace } },
  });
  await db.downstreamResource.deleteMany({
    where: { key: { startsWith: namespace } },
  });
  await db.scope.deleteMany({ where: { key: { startsWith: namespace } } });
  await db.skill.deleteMany({ where: { slug: { startsWith: namespace } } });
  await db.auditEvent.deleteMany({
    where: { actorId: { in: [primaryUserId, secondaryUserId] } },
  });
  await db.user.deleteMany({
    where: { id: { in: [primaryUserId, secondaryUserId] } },
  });
});

describe("admin scope service", () => {
  it("lists signed-in users and returns their related audit activity", async () => {
    const users = await listUsers({
      page: 1,
      pageSize: 20,
      q: runId,
      sort: "email.asc",
    });
    expect(users.items.map((user) => user.id)).toEqual([primaryUserId, secondaryUserId]);
    await expect(getUser(primaryUserId)).resolves.toMatchObject({
      id: primaryUserId,
      email: primaryEmail,
      emailVerified: true,
    });

    let assignment = await db.emailScopeAssignment.findUnique({
      where: { normalizedEmail: secondaryEmail },
    });
    assignment ??= await db.emailScopeAssignment.create({
      data: {
        normalizedEmail: secondaryEmail,
        createdBy: primaryUserId,
        updatedBy: primaryUserId,
      },
    });
    const occurredAt = new Date("2026-02-10T10:00:00.000Z");
    await db.auditEvent.createMany({
      data: [
        {
          id: `${runId}-user-activity`,
          eventType: "id_jag.denied",
          occurredAt,
          actorType: "user",
          actorId: secondaryUserId,
          actorEmail: secondaryEmail,
          clientId: "weldall-cli",
          requestId: `${runId}:user-activity`,
          outcome: "denied",
          reasonCode: "scope_not_granted",
          subjectType: "resource",
          subjectId: "https://example.test/api",
          metadata: {
            audience: "https://example.test",
            resource: "https://example.test/api",
            requestedScopes: ["example:read"],
          },
        },
        {
          id: `${runId}-user-assignment`,
          eventType: "user_scopes.created",
          occurredAt,
          actorType: "user",
          actorId: primaryUserId,
          actorEmail: primaryEmail,
          requestId: `${runId}:user-assignment`,
          outcome: "success",
          subjectType: "email_scope_assignment",
          subjectId: assignment.id,
          metadata: {
            normalizedEmail: secondaryEmail,
            beforeScopes: [],
            afterScopes: ["expenses:read"],
            addedScopes: ["expenses:read"],
            removedScopes: [],
            source: "admin_api",
            versionBefore: 0,
            versionAfter: 1,
          },
        },
      ],
    });

    const activity = await listUserAuditEvents(secondaryUserId, {
      page: 1,
      pageSize: 20,
      sort: "occurredAt.desc",
    });
    expect(activity.items.map((event) => event.id)).toEqual(
      expect.arrayContaining([`${runId}-user-activity`, `${runId}-user-assignment`]),
    );
  });

  it("atomically replaces normalized email assignments and rejects unknown scopes", async () => {
    const scope = await createScope(
      { key: `${namespace}:read`, description: "Read test data." },
      primaryActor,
    );
    const rawEmail = `  ${runId}-Person@Example.com `;
    const assignment = await replaceAssignment(
      {
        email: rawEmail,
        scopeKeys: [scope.key, scope.key],
        expectedVersion: null,
      },
      primaryActor,
    );
    expect(assignment).toMatchObject({
      email: `${runId}-person@example.com`,
      scopes: [scope.key],
      version: 1,
    });

    await expect(
      replaceAssignment(
        {
          email: rawEmail,
          scopeKeys: [scope.key, `${namespace}:missing`],
          expectedVersion: assignment!.version,
        },
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "INVALID_SCOPE" });
    await expect(getAssignmentByEmail(rawEmail)).resolves.toMatchObject({
      scopes: [scope.key],
      version: assignment!.version,
    });
  });

  it("rejects stale assignment versions", async () => {
    const email = `${runId}-stale@example.com`;
    const first = await replaceAssignment(
      { email, scopeKeys: ["expenses:read"], expectedVersion: null },
      primaryActor,
    );
    const second = await replaceAssignment(
      {
        email,
        scopeKeys: ["expenses:read", "expenses:create"],
        expectedVersion: first!.version,
      },
      primaryActor,
    );
    await expect(
      replaceAssignment(
        {
          email,
          scopeKeys: ["expenses:delete"],
          expectedVersion: first!.version,
        },
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(getAssignmentByEmail(email)).resolves.toMatchObject({
      scopes: ["expenses:create", "expenses:read"],
      version: second!.version,
    });
  });

  it("lets only one concurrent replacement commit for a version", async () => {
    const email = `${runId}-concurrent@example.com`;
    const current = await replaceAssignment(
      { email, scopeKeys: ["expenses:read"], expectedVersion: null },
      primaryActor,
    );
    const results = await Promise.allSettled([
      replaceAssignment(
        {
          email,
          scopeKeys: ["expenses:create"],
          expectedVersion: current!.version,
        },
        primaryActor,
      ),
      replaceAssignment(
        {
          email,
          scopeKeys: ["expenses:delete"],
          expectedVersion: current!.version,
        },
        primaryActor,
      ),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("cascades scope deletion, increments assignment versions, and audits each change", async () => {
    const scope = await createScope(
      { key: `${namespace}:cascade`, description: "Cascade test scope." },
      primaryActor,
    );
    const emails = [`${runId}-cascade-a@example.com`, `${runId}-cascade-b@example.com`];
    const assignments = [];
    for (const email of emails) {
      assignments.push(
        await replaceAssignment(
          {
            email,
            scopeKeys: [scope.key, "expenses:read"],
            expectedVersion: null,
          },
          primaryActor,
        ),
      );
    }

    await expect(
      deleteScope({ id: scope.id, expectedVersion: scope.version }, primaryActor),
    ).resolves.toEqual({ id: scope.id, affectedAssignments: 2 });
    for (const [index, email] of emails.entries()) {
      await expect(getAssignmentByEmail(email)).resolves.toMatchObject({
        scopes: ["expenses:read"],
        version: assignments[index]!.version + 1,
      });
    }
    await expect(
      db.auditEvent.count({
        where: {
          actorId: primaryUserId,
          eventType: "user_scopes.replaced",
          metadata: { path: ["source"], equals: "scope_delete_cascade" },
        },
      }),
    ).resolves.toBeGreaterThanOrEqual(2);
  });

  it("creates, validates, versions, audits, and disables downstream resources without grants", async () => {
    const sharedScope = await createScope(
      { key: `${namespace}:shared`, description: "Shared resource scope." },
      primaryActor,
    );
    const systemScopes = await db.scope.findMany({
      where: { key: { in: ["weldall:administer", "weldall:login"] } },
      orderBy: { key: "asc" },
    });
    expect(systemScopes).toHaveLength(2);
    const origin = `https://${namespace}.example`;
    const grantCountBefore = await db.emailScopeGrant.count();
    const resource = await createResource(
      {
        key: `${namespace}-resource`,
        name: "Admin test resource",
        resourceIdentifier: `${origin}/resource`,
        authorizationServer: origin,
        downstreamClientId: "admin-test-client",
        enabled: true,
        scopeIds: [sharedScope.id],
        requestPrefixes: [`${origin}/api/`, `${origin}/api/events`],
      },
      primaryActor,
    );
    expect(resource).toMatchObject({
      enabled: true,
      version: 1,
      // Off unless an administrator switches it on.
      skillDiscoveryEnabled: false,
      agentDiscoveryEnabled: false,
      appDiscoveryEnabled: false,
      catalogStatus: null,
      scopeKeys: [sharedScope.key],
      requestPrefixes: [`${origin}/api`, `${origin}/api/events`],
    });
    const agentOrigin = `https://${namespace}-agents.example`;
    const agentResource = await createResource(
      {
        key: `${namespace}-agents`,
        name: "Agent resource",
        resourceIdentifier: `${agentOrigin}/resource`,
        authorizationServer: agentOrigin,
        downstreamClientId: "agent-client",
        enabled: true,
        agentDiscoveryEnabled: true,
        scopeIds: [sharedScope.id],
        requestPrefixes: [`${agentOrigin}/api`],
      },
      primaryActor,
    );
    expect(agentResource).toMatchObject({
      skillDiscoveryEnabled: false,
      agentDiscoveryEnabled: true,
      catalogStatus: {
        state: "pending",
        skillCount: 0,
        agentCount: 0,
        // The agent side has its own status; without skills it is the resource's state.
        agents: {
          state: "pending",
          lastSuccessfulRefreshAt: null,
          lastFailureCategory: null,
          lastFailureAt: null,
          skippedCount: 0,
        },
      },
    });
    const skillResource = await createResource(
      { ...resourceInput("skills-only", sharedScope.id), skillDiscoveryEnabled: true },
      primaryActor,
    );
    // Agent discovery off: no agent status.
    expect(skillResource.catalogStatus).toMatchObject({ state: "pending", agents: null });
    const appOrigin = `https://${namespace}-apps.example`;
    const appResource = await createResource(
      {
        key: `${namespace}-apps`,
        name: "App resource",
        resourceIdentifier: `${appOrigin}/resource`,
        authorizationServer: appOrigin,
        downstreamClientId: "app-client",
        enabled: true,
        appDiscoveryEnabled: true,
        scopeIds: [sharedScope.id],
        requestPrefixes: [`${appOrigin}/api`],
      },
      primaryActor,
    );
    expect(appResource).toMatchObject({
      skillDiscoveryEnabled: false,
      agentDiscoveryEnabled: false,
      appDiscoveryEnabled: true,
      catalogStatus: {
        // The app side has its own status; without skills it is the resource's state.
        state: "pending",
        skillCount: 0,
        agentCount: 0,
        appCount: 0,
        agents: null,
        apps: {
          state: "pending",
          lastSuccessfulRefreshAt: null,
          lastFailureCategory: null,
          lastFailureAt: null,
          skippedCount: 0,
        },
      },
    });
    expect(agentResource.catalogStatus).toMatchObject({ apps: null, appCount: 0 });
    await expect(db.emailScopeGrant.count()).resolves.toBe(grantCountBefore);

    await expect(
      createResource(
        {
          key: `${namespace}-overlap`,
          name: "Overlapping resource",
          resourceIdentifier: `${origin}/other-resource`,
          authorizationServer: "https://other.example",
          downstreamClientId: "other-client",
          enabled: true,
          scopeIds: [sharedScope.id],
          requestPrefixes: [`${origin}/api/v2`],
        },
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const systemOrigin = `https://${namespace}-system.example`;
    let systemResource = await createResource(
      {
        key: `${namespace}-system`,
        name: "System scope resource",
        resourceIdentifier: `${systemOrigin}/resource`,
        authorizationServer: systemOrigin,
        downstreamClientId: "system-client",
        enabled: true,
        scopeIds: [systemScopes[0]!.id],
        requestPrefixes: [`${systemOrigin}/api`],
      },
      primaryActor,
    );
    expect(systemResource.scopeKeys).toEqual(["weldall:administer"]);
    await expect(resourceRegistryFor(primaryEmail)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: systemResource.key,
          supportedScopes: ["weldall:administer"],
          grantedScopes: ["weldall:administer"],
        }),
      ]),
    );
    await expect(
      exchangePolicyFor({
        email: primaryEmail,
        resourceIdentifier: systemResource.resourceIdentifier,
        authorizationServer: systemResource.authorizationServer,
      }),
    ).resolves.toMatchObject({
      supportedScopes: ["weldall:administer"],
      grantedScopes: ["weldall:administer"],
    });
    systemResource = await updateResource(
      {
        id: systemResource.id,
        name: systemResource.name,
        authorizationServer: systemResource.authorizationServer,
        downstreamClientId: systemResource.downstreamClientId,
        enabled: true,
        scopeIds: [systemScopes[1]!.id],
        requestPrefixes: systemResource.requestPrefixes,
        expectedVersion: systemResource.version,
      },
      primaryActor,
    );
    expect(systemResource).toMatchObject({ version: 2, scopeKeys: ["weldall:login"] });
    await expect(
      exchangePolicyFor({
        email: primaryEmail,
        resourceIdentifier: systemResource.resourceIdentifier,
        authorizationServer: systemResource.authorizationServer,
      }),
    ).resolves.toMatchObject({ supportedScopes: ["weldall:login"], grantedScopes: [] });
    await expect(
      createResource(
        {
          key: `${namespace}-unknown`,
          name: "Unknown scope resource",
          resourceIdentifier: "https://unknown.example/resource",
          authorizationServer: "https://unknown.example",
          downstreamClientId: "unknown-client",
          enabled: true,
          scopeIds: ["missing-scope-id"],
          requestPrefixes: ["https://unknown.example/api"],
        },
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "INVALID_SCOPE" });
    await expect(
      deleteScope({ id: sharedScope.id, expectedVersion: sharedScope.version }, primaryActor),
    ).rejects.toThrow("supported by resource");

    const disabled = await updateResource(
      {
        id: resource.id,
        name: resource.name,
        authorizationServer: resource.authorizationServer,
        downstreamClientId: resource.downstreamClientId,
        enabled: false,
        scopeIds: resource.scopeIds,
        requestPrefixes: resource.requestPrefixes,
        expectedVersion: resource.version,
      },
      primaryActor,
    );
    expect(disabled).toMatchObject({ enabled: false, version: 2 });
    await expect(
      updateResource(
        {
          id: resource.id,
          name: "Stale update",
          authorizationServer: resource.authorizationServer,
          downstreamClientId: resource.downstreamClientId,
          enabled: true,
          scopeIds: resource.scopeIds,
          requestPrefixes: resource.requestPrefixes,
          expectedVersion: resource.version,
        },
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(getResource(resource.id)).resolves.toMatchObject({
      enabled: false,
      version: 2,
    });
    await expect(
      db.auditEvent.findMany({
        where: { subjectId: resource.id },
        orderBy: { occurredAt: "asc" },
        select: { eventType: true, metadata: true },
      }),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventType: "resource_scopes.created" }),
        expect.objectContaining({ eventType: "resource_scopes.replaced" }),
      ]),
    );
  });

  it("requires explicit machine access removal before selected resource or scope deletion", async () => {
    const scope = await createScope(
      { key: `${namespace}:machine`, description: "Machine lifecycle scope." },
      primaryActor,
    );
    let resource = await createResource(resourceInput("machine-lifecycle", scope.id), primaryActor);
    await expect(listMachineAccessOptions()).resolves.toMatchObject({
      resources: expect.arrayContaining([expect.objectContaining({ id: resource.id })]),
      scopes: expect.arrayContaining([expect.objectContaining({ id: scope.id, key: scope.key })]),
    });
    const key = await generateEs256KeyPair();
    const clientId = `${namespace}-machine-lifecycle`;
    const machine = await createMachineClient(
      {
        clientId,
        name: "Machine lifecycle test",
        key: { kid: "current", publicJwk: key.publicJwk },
        access: { resourceIds: [resource.id], scopeIds: [scope.id] },
      },
      primaryActor,
    );

    resource = await updateResource(
      {
        id: resource.id,
        name: resource.name,
        authorizationServer: resource.authorizationServer,
        downstreamClientId: resource.downstreamClientId,
        enabled: true,
        scopeIds: [],
        requestPrefixes: resource.requestPrefixes,
        expectedVersion: resource.version,
      },
      primaryActor,
    );
    await expect(
      deleteResource({ id: resource.id, expectedVersion: resource.version }, primaryActor),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      deleteScope({ id: scope.id, expectedVersion: scope.version }, primaryActor),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      deleteScope({ id: scope.id, expectedVersion: scope.version }, primaryActor),
    ).rejects.toThrow("selected by machine");

    // Disabled resources remain visible so administrators can remove existing access
    // without temporarily reopening token issuance.
    resource = await updateResource(
      {
        id: resource.id,
        name: resource.name,
        authorizationServer: resource.authorizationServer,
        downstreamClientId: resource.downstreamClientId,
        enabled: false,
        scopeIds: [scope.id],
        requestPrefixes: resource.requestPrefixes,
        expectedVersion: resource.version,
      },
      primaryActor,
    );
    await expect(listMachineAccessOptions()).resolves.toMatchObject({
      resources: expect.arrayContaining([
        expect.objectContaining({ id: resource.id, enabled: false }),
      ]),
    });
    await replaceMachineAccess(
      {
        clientId: machine.id,
        resourceIds: [],
        scopeIds: [],
        expectedVersion: machine.version,
      },
      primaryActor,
    );
    await expect(getMachineClient(machine.id)).resolves.toMatchObject({
      access: { resourceIds: [], scopeIds: [] },
    });

    await expect(
      deleteResource({ id: resource.id, expectedVersion: resource.version }, primaryActor),
    ).resolves.toEqual({ id: resource.id });
    await expect(
      deleteScope({ id: scope.id, expectedVersion: scope.version }, primaryActor),
    ).resolves.toMatchObject({ id: scope.id });
  });

  it("keeps the automation switch, which only IaC sets, when an administrator saves a resource", async () => {
    const scope = await db.scope.findUniqueOrThrow({ where: { key: "expenses:read" } });
    const created = await createResource(resourceInput("automations", scope.id), primaryActor);
    const switchedOn = await db.downstreamResource.update({
      where: { id: created.id },
      data: { automationDiscoveryEnabled: true },
    });
    await updateResource(
      {
        id: created.id,
        name: "Renamed",
        authorizationServer: created.authorizationServer,
        downstreamClientId: created.downstreamClientId,
        enabled: true,
        skillDiscoveryEnabled: false,
        agentDiscoveryEnabled: false,
        appDiscoveryEnabled: false,
        scopeIds: [scope.id],
        requestPrefixes: created.requestPrefixes,
        expectedVersion: switchedOn.version,
      },
      primaryActor,
    );
    await expect(
      db.downstreamResource.findUniqueOrThrow({ where: { id: created.id } }),
    ).resolves.toMatchObject({ name: "Renamed", automationDiscoveryEnabled: true });
    await deleteResource({ id: created.id, expectedVersion: switchedOn.version + 1 }, primaryActor);
  });

  it("deletes a resource and its discovered catalog with an audit event", async () => {
    const scope = await db.scope.findUniqueOrThrow({
      where: { key: "expenses:read" },
    });
    const resource = await createResource(
      resourceInput("delete", scope.id, { skillDiscoveryEnabled: true }),
      primaryActor,
    );
    const catalog = await db.discoveredSkillCatalog.findUniqueOrThrow({
      where: { resourceId: resource.id },
    });
    const discoveredSkill = await db.discoveredSkill.create({
      data: {
        catalogId: catalog.id,
        localId: "delete-test",
        canonicalId: `${resource.key}.delete-test`,
        title: "Delete test skill",
        content: "# Delete test skill",
        requiredScopes: ["expenses:read"],
        visibility: "DEFAULT",
      },
    });

    await expect(
      deleteResource({ id: resource.id, expectedVersion: resource.version + 1 }, primaryActor),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      deleteResource({ id: resource.id, expectedVersion: resource.version }, primaryActor),
    ).resolves.toEqual({ id: resource.id });

    await expect(getResource(resource.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(db.discoveredSkillCatalog.count({ where: { id: catalog.id } })).resolves.toBe(0);
    await expect(db.discoveredSkill.count({ where: { id: discoveredSkill.id } })).resolves.toBe(0);
    await expect(
      db.resourceRequestPrefix.count({ where: { resourceId: resource.id } }),
    ).resolves.toBe(0);
    await expect(db.resourceScope.count({ where: { resourceId: resource.id } })).resolves.toBe(0);
    const deletionAudits = await db.auditEvent.findMany({
      where: {
        eventType: "resource_scopes.deleted",
        subjectType: "downstream_resource",
        subjectId: resource.id,
      },
      select: { metadata: true },
    });
    expect(deletionAudits).toHaveLength(1);
    expect(deletionAudits[0]).toMatchObject({
      metadata: expect.objectContaining({
        entityType: "registered_resource",
        before: expect.objectContaining({ key: resource.key }),
        after: null,
      }),
    });
  });

  it("rejects duplicate resource identities and normalized request prefixes", async () => {
    const scope = await db.scope.findUniqueOrThrow({
      where: { key: "expenses:read" },
    });
    const resource = await createResource(resourceInput("identity", scope.id), primaryActor);

    await expect(
      createResource(resourceInput("duplicate-key", scope.id, { key: resource.key }), primaryActor),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      createResource(
        resourceInput("duplicate-identifier", scope.id, {
          resourceIdentifier: resource.resourceIdentifier,
        }),
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const duplicateOrigin = `https://${namespace}-duplicate-prefix.example`;
    await expect(
      createResource(
        resourceInput("duplicate-prefix", scope.id, {
          requestPrefixes: [`${duplicateOrigin}/api/`, `${duplicateOrigin}/api`],
        }),
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESOURCE" });
    await expect(
      createResource(
        resourceInput("encoded-prefix", scope.id, {
          requestPrefixes: [`https://${namespace}-encoded.example/%61pi`],
        }),
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESOURCE" });
  });

  it("lets only one concurrent resource update commit for an expected version", async () => {
    const scope = await db.scope.findUniqueOrThrow({
      where: { key: "expenses:read" },
    });
    const resource = await createResource(
      resourceInput("concurrent-update", scope.id),
      primaryActor,
    );
    const update = (name: string) =>
      updateResource(
        {
          id: resource.id,
          name,
          authorizationServer: resource.authorizationServer,
          downstreamClientId: resource.downstreamClientId,
          enabled: resource.enabled,
          scopeIds: resource.scopeIds,
          requestPrefixes: resource.requestPrefixes,
          expectedVersion: resource.version,
        },
        primaryActor,
      );

    const results = await Promise.allSettled([update("Concurrent A"), update("Concurrent B")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    await expect(getResource(resource.id)).resolves.toMatchObject({
      version: resource.version + 1,
    });
  });

  it("serializes concurrent create and update prefix conflicts", async () => {
    const scope = await db.scope.findUniqueOrThrow({
      where: { key: "expenses:read" },
    });
    const createPrefix = `https://${namespace}-create-race.example/api`;
    const creates = await Promise.allSettled([
      createResource(
        resourceInput("create-race-a", scope.id, {
          requestPrefixes: [createPrefix],
        }),
        primaryActor,
      ),
      createResource(
        resourceInput("create-race-b", scope.id, {
          requestPrefixes: [createPrefix],
        }),
        primaryActor,
      ),
    ]);
    expect(creates.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(creates.filter((result) => result.status === "rejected")).toHaveLength(1);

    const left = await createResource(resourceInput("update-race-a", scope.id), primaryActor);
    const right = await createResource(resourceInput("update-race-b", scope.id), primaryActor);
    const updatePrefix = `https://${namespace}-update-race.example/api`;
    const update = (resource: Awaited<ReturnType<typeof createResource>>) =>
      updateResource(
        {
          id: resource.id,
          name: resource.name,
          authorizationServer: resource.authorizationServer,
          downstreamClientId: resource.downstreamClientId,
          enabled: resource.enabled,
          scopeIds: resource.scopeIds,
          requestPrefixes: [updatePrefix],
          expectedVersion: resource.version,
        },
        primaryActor,
      );
    const updates = await Promise.allSettled([update(left), update(right)]);
    expect(updates.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(updates.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("updates the CLI appendix with optimistic locking and an audit event", async () => {
    const initial = await getCliSettings();
    const appendix = `Gude from ${runId}. Use this for everything related to Seibert.`;
    const logoUrl = `https://${namespace}.example/logo.svg`;
    const darkLogoUrl = `https://${namespace}.example/logo-dark.svg`;
    const updated = await updateCliSettings(
      { appendix, logoUrl, darkLogoUrl, expectedVersion: initial.version },
      primaryActor,
    );
    expect(updated).toMatchObject({
      appendix,
      logoUrl,
      darkLogoUrl,
      version: initial.version + 1,
    });
    await expect(
      updateCliSettings(
        { appendix: "stale", logoUrl, expectedVersion: initial.version },
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      db.auditEvent.count({
        where: { actorId: primaryUserId, eventType: "cli_settings.updated" },
      }),
    ).resolves.toBeGreaterThanOrEqual(1);
    await expect(
      updateCliSettings(
        { appendix, logoUrl: "http://example.com/logo.svg", expectedVersion: updated.version },
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "INVALID_CLI_SETTINGS" });
    const cleared = await updateCliSettings(
      { appendix, logoUrl: "", darkLogoUrl: "", expectedVersion: updated.version },
      primaryActor,
    );
    expect(cleared.logoUrl).toBe("");
    await updateCliSettings(
      {
        appendix: initial.appendix,
        logoUrl: initial.logoUrl,
        darkLogoUrl: initial.darkLogoUrl,
        expectedVersion: cleared.version,
      },
      primaryActor,
    );
  });

  it("sets, keeps and clears the default client policy and shows the merged policy", async () => {
    const original = await getDefaultClientPolicy();
    // Start from no default policy so the first save is a change whatever the database holds.
    const initial = await updateDefaultClientPolicy(
      { policy: null, expectedVersion: original.version },
      primaryActor,
    );
    const withPolicy = await updateDefaultClientPolicy(
      {
        policy: { version: 1, approvalMode: "approve", sandbox: true },
        expectedVersion: initial.version,
      },
      primaryActor,
    );
    expect(withPolicy).toMatchObject({
      policy: { version: 1, approvalMode: "approve", sandbox: true },
      version: initial.version + 1,
    });
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { actorId: primaryUserId, eventType: "client_policy.updated" },
      orderBy: { occurredAt: "desc" },
    });
    expect(audit.metadata).toMatchObject({
      target: "default",
      changedFields: ["approvalMode", "sandbox"],
      source: "admin_api",
    });
    const user = await getUser(primaryUserId);
    expect(user.access.clientPolicy).toMatchObject({ approvalMode: "approve", sandbox: true });
    expect(user.access.clientPolicy).not.toHaveProperty("instructions");

    // Saving the CLI settings keeps the policy stored on the same row.
    const settings = await getCliSettings();
    await updateCliSettings(
      {
        appendix: `${settings.appendix}\nKept policy ${runId}.`,
        logoUrl: settings.logoUrl,
        darkLogoUrl: settings.darkLogoUrl,
        expectedVersion: settings.version,
      },
      primaryActor,
    );
    const kept = await getDefaultClientPolicy();
    expect(kept.policy).toEqual(withPolicy.policy);
    await expect(
      updateDefaultClientPolicy(
        { policy: null, expectedVersion: withPolicy.version },
        primaryActor,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const cleared = await updateDefaultClientPolicy(
      { policy: null, expectedVersion: kept.version },
      primaryActor,
    );
    expect(cleared.policy).toBeNull();
    const restored = await getCliSettings();
    await updateCliSettings(
      {
        appendix: settings.appendix,
        logoUrl: settings.logoUrl,
        darkLogoUrl: settings.darkLogoUrl,
        expectedVersion: restored.version,
      },
      primaryActor,
    );
    await updateDefaultClientPolicy(
      { policy: original.policy, expectedVersion: restored.version + 1 },
      primaryActor,
    );
  });

  it("creates, filters, updates, renders, and deletes skills", async () => {
    const publicSkill = await createSkill(
      {
        slug: `${namespace}.public`,
        title: "Public test skill",
        content: "Use `weldall request --scope expenses:read https://example.com/data`.",
        requiredScopes: ["expenses:read", "weldall:administer"],
        visibility: "DEFAULT",
        meta: {
          tags: ["finance", "review", "finance"],
          owner: "user-without-validation",
          appearance: { icon: "file-text", custom: "preserved" },
        },
        lastUpdatedAt: "arbitrary-last-update",
      },
      primaryActor,
    );
    expect(publicSkill).toMatchObject({
      requiredScopes: ["expenses:read", "weldall:administer"],
      meta: {
        tags: ["finance", "review", "finance"],
        owner: "user-without-validation",
        appearance: { icon: "file-text", custom: "preserved" },
      },
      lastUpdatedAt: "arbitrary-last-update",
      scopeWarnings: [],
    });
    const hiddenSkill = await createSkill(
      {
        slug: `${namespace}.hidden`,
        title: "Hidden test skill",
        content: "Hidden instructions.",
        requiredScopes: ["expenses:read"],
        visibility: "HIDDEN_IF_UNALLOWED",
      },
      primaryActor,
    );

    await expect(listSkills({ page: 1, pageSize: 20, q: namespace })).resolves.toMatchObject({
      total: 2,
    });
    const initiallyVisible = await listVisibleSkills(primaryEmail);
    expect(initiallyVisible.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: publicSkill.slug, available: false }),
      ]),
    );
    expect(initiallyVisible.items.some((skill) => skill.slug === hiddenSkill.slug)).toBe(false);

    const assignment = await getAssignmentByEmail(primaryEmail);
    const withRead = await replaceAssignment(
      {
        email: primaryEmail,
        scopeKeys: ["weldall:administer", "expenses:read"],
        expectedVersion: assignment!.version,
      },
      primaryActor,
    );
    await expect(getVisibleSkill(primaryEmail, hiddenSkill.slug)).resolves.toMatchObject({
      slug: hiddenSkill.slug,
      available: true,
      document: expect.stringContaining("requiredScopes:"),
    });
    await expect(getVisibleSkill(primaryEmail, publicSkill.slug)).resolves.toMatchObject({
      slug: publicSkill.slug,
      requiredScopes: ["expenses:read", "weldall:administer"],
      available: true,
      missingScopes: [],
      meta: {
        tags: ["finance", "review", "finance"],
        owner: "user-without-validation",
        appearance: { icon: "file-text", custom: "preserved" },
      },
      lastUpdatedAt: "arbitrary-last-update",
      document: expect.stringContaining('icon: "file-text"'),
    });

    const updated = await updateSkill(
      {
        id: publicSkill.id,
        title: "Updated public skill",
        content: publicSkill.content,
        requiredScopes: [],
        visibility: "HIDDEN_IF_UNALLOWED",
        expectedVersion: publicSkill.version,
      },
      primaryActor,
    );
    expect(updated).toMatchObject({
      title: "Updated public skill",
      version: 2,
    });
    expect(updated.meta).toBeUndefined();
    expect(updated.lastUpdatedAt).toBeUndefined();
    await expect(
      deleteSkill({ id: updated.id, expectedVersion: publicSkill.version }, primaryActor),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await deleteSkill({ id: updated.id, expectedVersion: updated.version }, primaryActor);
    await deleteSkill({ id: hiddenSkill.id, expectedVersion: hiddenSkill.version }, primaryActor);
    await replaceAssignment(
      {
        email: primaryEmail,
        scopeKeys: ["weldall:administer"],
        expectedVersion: withRead!.version,
      },
      primaryActor,
    );
  });

  it("resolves resources involved through required scopes", async () => {
    const scope = await createScope(
      { key: `${namespace}:skill-resource`, description: "Skill resource scope." },
      primaryActor,
    );
    const resource = await createResource(
      resourceInput("skill-details", scope.id, { name: "Skill details resource" }),
      primaryActor,
    );
    const skill = await createSkill(
      {
        slug: `${namespace}.resource-details`,
        title: "Resource details",
        content: "Use the involved resource.",
        requiredScopes: [scope.key],
        visibility: "DEFAULT",
      },
      primaryActor,
    );

    await expect(getVisibleSkill(primaryEmail, skill.slug)).resolves.toMatchObject({
      involvedResources: [{ key: resource.key, name: "Skill details resource" }],
    });

    await deleteSkill({ id: skill.id, expectedVersion: skill.version }, primaryActor);
    await deleteResource({ id: resource.id, expectedVersion: resource.version }, primaryActor);
    await deleteScope({ id: scope.id, expectedVersion: scope.version }, primaryActor);
  });

  it("blocks deleting scopes that are still referenced by skills", async () => {
    const scope = await createScope(
      { key: `${namespace}:skillref`, description: "Skill reference scope." },
      primaryActor,
    );
    const skill = await createSkill(
      {
        slug: `${namespace}.scope-reference`,
        title: "Scope reference",
        content: "Referenced scope instructions.",
        requiredScopes: [scope.key],
        visibility: "HIDDEN_IF_UNALLOWED",
      },
      primaryActor,
    );
    await expect(
      deleteScope({ id: scope.id, expectedVersion: scope.version }, primaryActor),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await deleteSkill({ id: skill.id, expectedVersion: skill.version }, primaryActor);
    await expect(
      deleteScope({ id: scope.id, expectedVersion: scope.version }, primaryActor),
    ).resolves.toMatchObject({ id: scope.id });
  });

  it.each(["weldall:administer", "weldall:login"])(
    "protects the built-in %s scope",
    async (key) => {
      const scope = await db.scope.findUniqueOrThrow({ where: { key } });
      await expect(
        deleteScope({ id: scope.id, expectedVersion: scope.version }, primaryActor),
      ).rejects.toMatchObject({ code: "SYSTEM_SCOPE" });
    },
  );

  it("protects the last administrator and allows an explicit handover", async () => {
    expect(countVerifiedAdminEmails([primaryEmail, "pending@example.com"], [primaryEmail])).toBe(1);
    expect(() => assertAdminCanBeRemoved(1)).toThrow("last administrator");
    expect(() => assertAdminCanBeRemoved(2)).not.toThrow();

    const primary = await getAssignmentByEmail(primaryEmail);
    const secondary = await replaceAssignment(
      {
        email: secondaryEmail,
        scopeKeys: ["weldall:administer"],
        expectedVersion: null,
      },
      primaryActor,
    );
    const removedPrimary = await replaceAssignment(
      { email: primaryEmail, scopeKeys: [], expectedVersion: primary!.version },
      primaryActor,
    );
    expect(removedPrimary?.scopes).toEqual([]);
    await expect(getAssignmentByEmail(primaryEmail)).resolves.toBeNull();

    const restoredPrimary = await replaceAssignment(
      {
        email: primaryEmail,
        scopeKeys: ["weldall:administer"],
        expectedVersion: null,
      },
      secondaryActor,
    );
    await replaceAssignment(
      {
        email: secondaryEmail,
        scopeKeys: [],
        expectedVersion: secondary!.version,
      },
      primaryActor,
    );
    expect(restoredPrimary?.scopes).toContain("weldall:administer");
  });

  it("keeps one admin when two verified admins remove themselves concurrently", async () => {
    const activeAdminAssignments = await db.emailScopeAssignment.findMany({
      where: { grants: { some: { scope: { key: "weldall:administer" } } } },
      select: { normalizedEmail: true },
    });
    const verifiedUsers = await db.user.findMany({
      where: { emailVerified: true },
      select: { email: true },
    });
    const activeAdminCount = countVerifiedAdminEmails(
      activeAdminAssignments.map((assignment) => assignment.normalizedEmail),
      verifiedUsers.map((user) => user.email),
    );
    expect(activeAdminCount).toBeGreaterThanOrEqual(1);
    if (activeAdminCount !== 1) return;

    const primary = await getAssignmentByEmail(primaryEmail);
    const previousSecondary = await getAssignmentByEmail(secondaryEmail);
    const secondary = await replaceAssignment(
      {
        email: secondaryEmail,
        scopeKeys: ["weldall:administer"],
        expectedVersion: previousSecondary?.version ?? null,
      },
      primaryActor,
    );
    const results = await Promise.allSettled([
      replaceAssignment(
        {
          email: primaryEmail,
          scopeKeys: [],
          expectedVersion: primary!.version,
        },
        primaryActor,
      ),
      replaceAssignment(
        {
          email: secondaryEmail,
          scopeKeys: [],
          expectedVersion: secondary!.version,
        },
        secondaryActor,
      ),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);

    let primaryAfter = await getAssignmentByEmail(primaryEmail);
    let secondaryAfter = await getAssignmentByEmail(secondaryEmail);
    if (!primaryAfter?.scopes.includes("weldall:administer")) {
      primaryAfter = await replaceAssignment(
        {
          email: primaryEmail,
          scopeKeys: ["weldall:administer"],
          expectedVersion: primaryAfter?.version ?? null,
        },
        secondaryActor,
      );
    }
    if (secondaryAfter?.scopes.includes("weldall:administer")) {
      secondaryAfter = await replaceAssignment(
        {
          email: secondaryEmail,
          scopeKeys: [],
          expectedVersion: secondaryAfter.version,
        },
        primaryActor,
      );
    }
    expect(primaryAfter?.scopes).toContain("weldall:administer");
    expect(secondaryAfter?.scopes ?? []).toEqual([]);
  });
});
