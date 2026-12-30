import { createHash } from "node:crypto";
// Development fixtures use the application's actual formats rather than a second crypto implementation.
import { encrypt } from "../../../apps/weldall/src/server/connectors/encryption.js";
import { seal } from "../../../apps/weldall/src/server/auth/oidc-credentials.js";
import { reviewExpensesSkill } from "../../../apps/expenses/src/review-skill.js";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  AUDIT_SCOPE_KEY,
  DELEGATE_SCOPE_KEY,
  DELEGATIONS_SCOPE_KEY,
  LOGIN_SCOPE_KEY,
  STATISTICS_SCOPE_KEY,
} from "../src/system-scopes.js";
import { DEVELOPMENT_SKILL_SCOPE_KEYS, seedDevelopmentSkills } from "./seed.dev-skills.js";
import {
  DEVELOPMENT_USERS,
  seedDevelopmentSkillRetrievals,
  seedDevelopmentUsageEvents,
  seedDevelopmentUsers,
} from "./seed.dev-users.js";

const db = new PrismaClient();
const actor = "development-seed";

/** examples/agent-runner, registered only where that service runs, as in the E2E stack. */
const agentRunner = process.env.DEV_AGENT_RUNNER_SIGNING_PUBLIC_JWK
  ? {
      publicJwk: parseDevelopmentMachinePublicJwk("DEV_AGENT_RUNNER_SIGNING_PUBLIC_JWK"),
      kid: parseDevelopmentMachineKid("DEV_AGENT_RUNNER_SIGNING_KID"),
      resource: {
        key: "agent-runner",
        name: "Agent Runner",
        scopes: [["agents:push", "Hand agents over to the agent runner."]],
      } as const,
    }
  : null;

/** Who hands agents over to it. Connections need the person before the first login. */
const agentOwner = { email: "carol@example.com", name: "Carol E2E", emailVerified: true };

try {
  const resourceDefinitions = [
    {
      key: "contracts",
      name: "Contract Service",
      scopes: [
        ["contracts:read", "Read contracts and obligations."],
        ["contracts:draft", "Draft and revise contracts."],
        ["contracts:approve", "Approve contract changes."],
      ],
    },
    {
      key: "licenses",
      name: "License Server",
      scopes: [
        ["licenses:read", "Read software license inventory."],
        ["licenses:manage", "Manage software licenses and renewals."],
        ["licenses:audit", "Audit software license usage."],
      ],
    },
    {
      key: "expenses",
      name: "Expense Service",
      scopes: [
        ["expenses:read", "Read expenses."],
        ["expenses:create", "Create expenses."],
        ["expenses:write", "Modify expenses."],
        ["expenses:delete", "Delete expenses."],
        ["expenses:submit", "Submit expenses."],
        ["expenses:approve", "Approve expenses."],
      ],
    },
    {
      key: "people",
      name: "People Directory",
      scopes: [
        ["people:read", "Read people and team information."],
        ["people:manage", "Manage people and employment records."],
        ["people:report", "Create workforce reports."],
      ],
    },
    {
      key: "crm",
      name: "Customer CRM",
      scopes: [
        ["crm:read", "Read customer and opportunity records."],
        ["crm:write", "Create and update customer records."],
        ["crm:export", "Export customer and campaign data."],
      ],
    },
    {
      key: "projects",
      name: "Project Hub",
      scopes: [
        ["projects:read", "Read projects and delivery status."],
        ["projects:plan", "Create and update project plans."],
        ["projects:manage", "Manage project execution."],
      ],
    },
    {
      key: "knowledge",
      name: "Knowledge Base",
      scopes: [
        ["knowledge:read", "Read internal knowledge."],
        ["knowledge:write", "Create and update knowledge content."],
        ["knowledge:publish", "Publish knowledge content."],
      ],
    },
  ] as const;

  if (resourceDefinitions.length !== 7) {
    throw new Error(`Expected 7 development resources, found ${resourceDefinitions.length}.`);
  }
  const seededScopeKeys = new Set<string>(
    resourceDefinitions.flatMap(({ scopes }) => scopes.map(([key]) => key)),
  );
  const missingSkillScopes = DEVELOPMENT_SKILL_SCOPE_KEYS.filter(
    (scope) => !seededScopeKeys.has(scope),
  );
  if (missingSkillScopes.length) {
    throw new Error(
      `Development skills reference unseeded scopes: ${missingSkillScopes.join(", ")}`,
    );
  }

  const seededResources = [...resourceDefinitions, ...(agentRunner ? [agentRunner.resource] : [])];
  const resourceKeys = seededResources.map(({ key }) => key);
  await db.downstreamResource.deleteMany({
    where: { createdBy: actor, key: { notIn: resourceKeys } },
  });

  const resources = new Map<string, { id: string; version: number }>();
  for (const definition of seededResources) {
    for (const [key, description] of definition.scopes) {
      await db.scope.upsert({
        where: { key },
        create: {
          id: `scope-${key.replaceAll(":", "-")}`,
          key,
          description,
          createdBy: actor,
          updatedBy: actor,
        },
        update: { description, updatedBy: actor },
      });
    }

    const origin = `https://${definition.key}.seibert.localdev`;
    const resourceIdentifier = `${origin}/api`;
    const skillDiscoveryEnabled = definition.key === "contracts" || definition.key === "expenses";
    const resource = await db.downstreamResource.upsert({
      where: { key: definition.key },
      create: {
        id: `downstream-resource-${definition.key}`,
        key: definition.key,
        name: definition.name,
        resourceIdentifier,
        authorizationServer: origin,
        downstreamClientId: `weldall-cli-at-${definition.key}`,
        enabled: true,
        skillDiscoveryEnabled,
        createdBy: actor,
        updatedBy: actor,
      },
      update: {
        name: definition.name,
        resourceIdentifier,
        authorizationServer: origin,
        downstreamClientId: `weldall-cli-at-${definition.key}`,
        enabled: true,
        skillDiscoveryEnabled,
        updatedBy: actor,
      },
    });
    await db.resourceRequestPrefix.upsert({
      where: { urlPrefix: resourceIdentifier },
      create: {
        id: `resource-prefix-${definition.key}-api`,
        resourceId: resource.id,
        urlPrefix: resourceIdentifier,
        createdBy: actor,
      },
      update: { resourceId: resource.id },
    });
    const scopes = await db.scope.findMany({
      where: { key: { in: definition.scopes.map(([key]) => key) } },
      select: { id: true },
    });
    await db.resourceScope.deleteMany({
      where: { resourceId: resource.id, scopeId: { notIn: scopes.map(({ id }) => id) } },
    });
    for (const scope of scopes) {
      await db.resourceScope.upsert({
        where: { resourceId_scopeId: { resourceId: resource.id, scopeId: scope.id } },
        create: { resourceId: resource.id, scopeId: scope.id },
        update: {},
      });
    }
    resources.set(definition.key, resource);
  }

  await seedDevelopmentSkills(db, actor);
  const contracts = resources.get("contracts");
  if (!contracts) throw new Error("Development contract resource was not seeded.");
  const expenses = resources.get("expenses");
  if (!expenses) throw new Error("Development expense resource was not seeded.");
  await seedDevelopmentResourceSkill(contracts, {
    resourceKey: "contracts",
    localId: "contract-review",
    title: "Review a contract",
    content:
      "# Review a contract\n\nReview the contract terms, identify material risks, and summarize required follow-up.",
    requiredScopes: ["contracts:read"],
    tags: ["contracts", "review"],
  });
  const expenseReview = reviewExpensesSkill("https://expenses.seibert.localdev");
  await seedDevelopmentResourceSkill(expenses, {
    ...expenseReview,
    resourceKey: "expenses",
    localId: expenseReview.id,
    tags: expenseReview.meta.tags,
  });
  await seedDevelopmentUsers(db);
  await seedDevelopmentManagedConnectors();
  await seedDevelopmentSkillRetrievals(db);
  await seedDevelopmentUsageEvents(db);

  // Non-admins who can open /statistics and /audit, so a fresh setup shows both without a manual grant.
  for (const [normalizedEmail, key] of [
    ["jane.adams@example.com", STATISTICS_SCOPE_KEY],
    ["omar.haddad@example.com", AUDIT_SCOPE_KEY],
  ] as const)
    await seedDevelopmentGrant(normalizedEmail, key);

  if (agentRunner) await seedDevelopmentAgentRunner(agentRunner, expenses.id);

  const publicJwk = parseDevelopmentMachinePublicJwk("DEV_M2M_SIGNING_PUBLIC_JWK");
  const kid = parseDevelopmentMachineKid("DEV_M2M_SIGNING_KID");
  const thumbprint = thumbprintOf(publicJwk);
  const expensesReadScope = await db.scope.findUniqueOrThrow({
    where: { key: "expenses:read" },
    select: { id: true },
  });
  await db.$transaction(async (tx) => {
    const machine = await tx.machineClient.upsert({
      where: { clientId: "dev-expenses-reader" },
      create: {
        id: "machine-client-dev-expenses-reader",
        clientId: "dev-expenses-reader",
        name: "Development expenses reader",
        enabled: true,
        createdBy: actor,
        updatedBy: actor,
      },
      update: {
        name: "Development expenses reader",
        enabled: true,
        deactivatedAt: null,
        updatedBy: actor,
      },
    });
    await Promise.all([
      tx.machineClientKey.deleteMany({
        where: { machineClientId: machine.id, kid: { not: kid } },
      }),
      tx.machineAllowedResource.deleteMany({
        where: { machineClientId: machine.id, resourceId: { not: expenses.id } },
      }),
      tx.machineAllowedScope.deleteMany({
        where: { machineClientId: machine.id, scopeId: { not: expensesReadScope.id } },
      }),
    ]);
    await Promise.all([
      tx.machineClientKey.upsert({
        where: { machineClientId_kid: { machineClientId: machine.id, kid } },
        create: {
          id: "machine-key-dev-expenses-reader",
          machineClientId: machine.id,
          kid,
          publicJwk,
          thumbprint,
          createdBy: actor,
        },
        update: { publicJwk, thumbprint, revokedAt: null, revokedBy: null },
      }),
      tx.machineAllowedResource.upsert({
        where: {
          machineClientId_resourceId: {
            machineClientId: machine.id,
            resourceId: expenses.id,
          },
        },
        create: { machineClientId: machine.id, resourceId: expenses.id },
        update: {},
      }),
      tx.machineAllowedScope.upsert({
        where: {
          machineClientId_scopeId: {
            machineClientId: machine.id,
            scopeId: expensesReadScope.id,
          },
        },
        create: { machineClientId: machine.id, scopeId: expensesReadScope.id },
        update: {},
      }),
    ]);
  });
} finally {
  await db.$disconnect();
}

async function seedDevelopmentGrant(normalizedEmail: string, key: string) {
  const scope = await db.scope.findUniqueOrThrow({ where: { key }, select: { id: true } });
  const assignment = await db.emailScopeAssignment.upsert({
    where: { normalizedEmail },
    create: { normalizedEmail, createdBy: actor, updatedBy: actor },
    update: {},
  });
  await db.emailScopeGrant.upsert({
    where: { assignmentId_scopeId: { assignmentId: assignment.id, scopeId: scope.id } },
    create: { assignmentId: assignment.id, scopeId: scope.id, createdBy: actor },
    update: {},
  });
}

/** Lets agents of the runner read expenses and use Google Workspace, and Carol hand agents over. */
async function seedDevelopmentAgentRunner(
  { publicJwk, kid }: NonNullable<typeof agentRunner>,
  expensesId: string,
) {
  const service = {
    clientId: "agent-runner",
    name: "Development agent runner",
    enabled: true,
    deactivatedAt: null,
    updatedBy: actor,
  };
  const { id: machineClientId } = await db.machineClient.upsert({
    where: { clientId: service.clientId },
    create: { id: "machine-client-agent-runner", ...service, createdBy: actor },
    update: service,
  });
  await db.machineClientKey.deleteMany({ where: { machineClientId, kid: { not: kid } } });
  const key = { publicJwk, thumbprint: thumbprintOf(publicJwk) };
  await db.machineClientKey.upsert({
    where: { machineClientId_kid: { machineClientId, kid } },
    create: { id: "machine-key-agent-runner", machineClientId, kid, ...key, createdBy: actor },
    update: { ...key, revokedAt: null, revokedBy: null },
  });
  const { id: scopeId } = await db.scope.findUniqueOrThrow({
    where: { key: DELEGATIONS_SCOPE_KEY },
  });
  await db.machineAllowedScope.upsert({
    where: { machineClientId_scopeId: { machineClientId, scopeId } },
    create: { machineClientId, scopeId },
    update: {},
  });

  await db.downstreamResource.update({
    where: { id: expensesId },
    data: { delegationMaxDays: 30, delegationServices: [service.clientId] },
  });
  await db.resourceScope.updateMany({
    where: { resourceId: expensesId, scope: { key: "expenses:read" } },
    data: { delegationMode: "READ", delegationSays: "Read your expenses" },
  });
  await db.connector.update({
    where: { key: "google-workspace" },
    data: {
      delegationMaxDays: 30,
      delegationServices: [service.clientId],
      delegationExcept: ["mail.send"],
    },
  });
  for (const key of [LOGIN_SCOPE_KEY, DELEGATE_SCOPE_KEY, "agents:push", "expenses:read"])
    await seedDevelopmentGrant(agentOwner.email, key);
}

async function seedDevelopmentResourceSkill(
  resource: { id: string; version: number },
  skill: {
    resourceKey: string;
    localId: string;
    title: string;
    content: string;
    requiredScopes: string[];
    tags: string[];
    mcpDependencies?: Prisma.InputJsonArray;
  },
) {
  const validUntil = new Date("2100-01-01T00:00:00.000Z");
  const refreshedAt = new Date();
  const catalog = await db.discoveredSkillCatalog.upsert({
    where: { resourceId: resource.id },
    create: {
      id: `development-${skill.resourceKey}-skill-catalog`,
      resourceId: resource.id,
      sourceResourceVersion: resource.version,
      schemaVersion: 1,
      lastAttemptAt: refreshedAt,
      lastSuccessfulRefreshAt: refreshedAt,
      nextRefreshAt: validUntil,
      staleAfter: validUntil,
    },
    update: {
      sourceResourceVersion: resource.version,
      schemaVersion: 1,
      lastAttemptAt: refreshedAt,
      lastSuccessfulRefreshAt: refreshedAt,
      nextRefreshAt: validUntil,
      staleAfter: validUntil,
      retryCount: 0,
      lastFailureCategory: null,
      lastFailureAt: null,
      refreshLeaseId: null,
      refreshLeaseUntil: null,
    },
  });

  const canonicalId = `${skill.resourceKey}.${skill.localId}`;
  await db.discoveredSkill.upsert({
    where: { canonicalId },
    create: {
      id: `development-discovered-skill-${skill.resourceKey}-${skill.localId}`,
      catalogId: catalog.id,
      localId: skill.localId,
      canonicalId,
      title: skill.title,
      content: skill.content,
      requiredScopes: skill.requiredScopes,
      mcpDependencies: skill.mcpDependencies ?? [],
      visibility: "DEFAULT",
      meta: { tags: skill.tags },
      lastUpdatedAt: "development-seed",
    },
    update: {
      catalogId: catalog.id,
      localId: skill.localId,
      title: skill.title,
      content: skill.content,
      requiredScopes: skill.requiredScopes,
      mcpDependencies: skill.mcpDependencies ?? [],
      visibility: "DEFAULT",
      meta: { tags: skill.tags },
      lastUpdatedAt: "development-seed",
    },
  });
}

async function seedDevelopmentManagedConnectors() {
  const gmailRead = "https://www.googleapis.com/auth/gmail.readonly";
  const gmailSend = "https://www.googleapis.com/auth/gmail.send";
  const calendarRead = "https://www.googleapis.com/auth/calendar.readonly";
  const calendarEvents = "https://www.googleapis.com/auth/calendar.events";
  const connectorDefinitions = [
    {
      id: "dev-connector-workspace",
      key: "google-workspace",
      name: "Company Google Workspace",
      enabled: true,
      allowedScopes: [gmailRead, gmailSend, calendarRead, calendarEvents],
      defaultScopes: [gmailRead, calendarRead],
      clientId: "weldall-workspace-dev.apps.googleusercontent.com",
      secret: "development-workspace-client-secret",
    },
    {
      id: "dev-connector-mail",
      key: "google-mail",
      name: "Support mailbox connector",
      enabled: true,
      allowedScopes: [gmailRead, gmailSend],
      defaultScopes: [gmailRead],
      clientId: "weldall-mail-dev.apps.googleusercontent.com",
      secret: "development-mail-client-secret",
    },
    {
      id: "dev-connector-sandbox",
      key: "google-sandbox",
      name: "Calendar sandbox",
      enabled: false,
      allowedScopes: [calendarRead, calendarEvents],
      defaultScopes: [calendarRead],
      clientId: "weldall-sandbox-dev.apps.googleusercontent.com",
      secret: null,
    },
  ] as const;
  const connectors = new Map<string, { id: string; version: number }>();
  for (const definition of connectorDefinitions) {
    const connector = await db.connector.upsert({
      where: { key: definition.key },
      create: {
        id: definition.id,
        key: definition.key,
        name: definition.name,
        enabled: definition.enabled,
        providerType: "google",
        providerConfig: {
          allowedScopes: [...definition.allowedScopes],
          defaultScopes: [...definition.defaultScopes],
          clientId: definition.clientId,
        },
        envelopeProvider: "LOCAL_ENV",
        createdBy: actor,
        updatedBy: actor,
      },
      update: {
        name: definition.name,
        enabled: definition.enabled,
        providerType: "google",
        providerConfig: {
          allowedScopes: [...definition.allowedScopes],
          defaultScopes: [...definition.defaultScopes],
          clientId: definition.clientId,
        },
        updatedBy: actor,
      },
    });
    await db.connector.update({
      where: { id: connector.id },
      data: {
        encryptedProviderSecrets: definition.secret
          ? seal(
              "connector-provider-secrets",
              connector.id,
              JSON.stringify({ clientSecret: definition.secret }),
            )
          : null,
      },
    });
    connectors.set(definition.key, connector);
  }

  const owner = agentRunner
    ? await db.user.upsert({
        where: { email: agentOwner.email },
        create: { id: "development-agent-owner", ...agentOwner },
        update: {},
      })
    : null;
  const scopesOfAgentOwner = [
    calendarEvents,
    "https://www.googleapis.com/auth/userinfo.email",
    "openid",
  ];
  /** Two, so that Carol has to choose one for her agent. */
  const connectionsOfAgentOwner = (owner ? ["work", "private"] : []).map((name) => ({
    id: `dev-connection-carol-${name}`,
    ownerId: owner!.id,
    connector: "google-workspace",
    name,
    accountId: `google-carol-${name}`,
    accountName: `carol.${name}@example.com`,
    selectedScopes: scopesOfAgentOwner,
    grantedScopes: scopesOfAgentOwner,
    status: "READY" as const,
    requestCount: 0,
    lastUsedAt: null,
  }));
  const connectionDefinitions = [
    ...connectionsOfAgentOwner,
    {
      id: "dev-connection-jane-workspace",
      ownerId: DEVELOPMENT_USERS[0]!.id,
      connector: "google-workspace",
      name: "jane-workspace",
      accountId: "google-jane-adams",
      accountName: "jane.adams@example.com",
      selectedScopes: [
        "openid",
        "https://www.googleapis.com/auth/userinfo.email",
        gmailRead,
        calendarRead,
      ],
      grantedScopes: [
        "openid",
        "https://www.googleapis.com/auth/userinfo.email",
        gmailRead,
        calendarRead,
      ],
      status: "READY" as const,
      requestCount: 184,
      lastUsedAt: new Date(Date.now() - 12 * 60 * 1000),
    },
    {
      id: "dev-connection-omar-support",
      ownerId: DEVELOPMENT_USERS[1]!.id,
      connector: "google-mail",
      name: "support-inbox",
      accountId: "google-omar-support",
      accountName: "support@example.com",
      selectedScopes: [
        "openid",
        "https://www.googleapis.com/auth/userinfo.email",
        gmailRead,
        gmailSend,
      ],
      grantedScopes: [
        "openid",
        "https://www.googleapis.com/auth/userinfo.email",
        gmailRead,
        gmailSend,
      ],
      status: "READY" as const,
      requestCount: 47,
      lastUsedAt: new Date(Date.now() - 4 * 60 * 60 * 1000),
    },
    {
      id: "dev-connection-sofia-calendar",
      ownerId: DEVELOPMENT_USERS[2]!.id,
      connector: "google-workspace",
      name: "team-calendar",
      accountId: "google-sofia-calendar",
      accountName: "sofia.marchetti@example.com",
      selectedScopes: [
        "openid",
        "https://www.googleapis.com/auth/userinfo.email",
        calendarRead,
        calendarEvents,
      ],
      grantedScopes: ["openid", "https://www.googleapis.com/auth/userinfo.email", calendarRead],
      status: "RECONNECT_REQUIRED" as const,
      requestCount: 21,
      lastUsedAt: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000),
    },
  ];
  const seededConnectionIds = connectionDefinitions.map(({ id }) => id);
  const staleAttempts = await db.connectionAuthorization.findMany({
    where: { id: { startsWith: "dev-authorization-" } },
    select: { payloadId: true },
  });
  await db.connectionAuthorization.deleteMany({
    where: { id: { startsWith: "dev-authorization-" } },
  });
  await db.encryptedValue.deleteMany({
    where: { id: { in: staleAttempts.flatMap(({ payloadId }) => (payloadId ? [payloadId] : [])) } },
  });
  const staleConnections = await db.connection.findMany({
    where: { id: { startsWith: "dev-connection-", notIn: seededConnectionIds } },
    select: { id: true, credentialId: true },
  });
  await db.connection.deleteMany({ where: { id: { in: staleConnections.map(({ id }) => id) } } });
  await db.encryptedValue.deleteMany({
    where: {
      id: {
        in: staleConnections.flatMap(({ credentialId }) => (credentialId ? [credentialId] : [])),
      },
    },
  });

  for (const definition of connectionDefinitions) {
    const connector = connectors.get(definition.connector);
    if (!connector)
      throw new Error(`Development connector ${definition.connector} was not seeded.`);
    const previous = await db.connection.findUnique({
      where: { id: definition.id },
      select: { credentialId: true },
    });
    const credentialId = `dev-encrypted-connection-${definition.id}`;
    await upsertDevelopmentEncryptedValue({
      id: credentialId,
      context: `connection:${definition.id}:credentials`,
      plaintext: JSON.stringify({
        accessToken: `development-access-${definition.id}`,
        refreshToken: `development-refresh-${definition.id}`,
        // No provider knows these tokens, so nothing may try to renew them during a day of work.
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        grantedScopes: definition.grantedScopes,
      }),
    });
    await db.connection.upsert({
      where: { id: definition.id },
      create: {
        id: definition.id,
        ownerId: definition.ownerId,
        connectorId: connector.id,
        name: definition.name,
        accountId: definition.accountId,
        accountName: definition.accountName,
        providerSelection: { scopes: definition.selectedScopes },
        providerGrant: { scopes: definition.grantedScopes },
        status: definition.status,
        credentialId,
        requestCount: definition.requestCount,
        lastUsedAt: definition.lastUsedAt,
        revocationError: null,
      },
      update: {
        ownerId: definition.ownerId,
        connectorId: connector.id,
        name: definition.name,
        accountId: definition.accountId,
        accountName: definition.accountName,
        providerSelection: { scopes: definition.selectedScopes },
        providerGrant: { scopes: definition.grantedScopes },
        status: definition.status,
        credentialId,
        requestCount: definition.requestCount,
        lastUsedAt: definition.lastUsedAt,
        revocationError: null,
      },
    });
    if (previous?.credentialId && previous.credentialId !== credentialId)
      await db.encryptedValue.delete({ where: { id: previous.credentialId } });
  }

  const now = Date.now();
  const authorizationDefinitions = [
    {
      id: "dev-authorization-active",
      ownerId: DEVELOPMENT_USERS[5]!.id,
      connector: "google-workspace",
      name: "noah-workspace",
      status: "SETUP",
      expiresAt: new Date(now + 7 * 60 * 1000),
    },
    {
      id: "dev-authorization-failed",
      ownerId: DEVELOPMENT_USERS[6]!.id,
      connector: "google-mail",
      name: "support-backup",
      status: "FAILED",
      expiresAt: new Date(now - 45 * 60 * 1000),
    },
    {
      id: "dev-authorization-expired",
      ownerId: DEVELOPMENT_USERS[7]!.id,
      connector: "google-workspace",
      name: "kenji-calendar",
      status: "EXPIRED",
      expiresAt: new Date(now - 2 * 24 * 60 * 60 * 1000),
    },
  ];
  for (const definition of authorizationDefinitions) {
    const connector = connectors.get(definition.connector)!;
    await db.connectionAuthorization.create({
      data: {
        id: definition.id,
        ownerId: definition.ownerId,
        connectorId: connector.id,
        connectorVersion: connector.version,
        name: definition.name,
        status: definition.status,
        providerSelection: { scopes: ["openid", "https://www.googleapis.com/auth/userinfo.email"] },
        expiresAt: definition.expiresAt,
      },
    });
  }
}

async function upsertDevelopmentEncryptedValue(input: {
  id: string;
  context: string;
  plaintext: string;
}) {
  const data = await encrypt({
    provider: "LOCAL_ENV",
    context: input.context,
    plaintext: input.plaintext,
  });
  await db.encryptedValue.upsert({
    where: { id: input.id },
    create: { id: input.id, ...data },
    update: data,
  });
}

function thumbprintOf({ crv, kty, x, y }: DevelopmentPublicJwk): string {
  return createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url");
}

type DevelopmentPublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };

function parseDevelopmentMachinePublicJwk(name: string): DevelopmentPublicJwk {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is required for development seeds. Generate .env with pnpm secrets:generate.`,
    );
  }
  let jwk: unknown;
  try {
    jwk = JSON.parse(value);
  } catch {
    throw new Error(`${name} must be valid JSON.`);
  }
  if (
    !jwk ||
    typeof jwk !== "object" ||
    Array.isArray(jwk) ||
    !("kty" in jwk) ||
    jwk.kty !== "EC" ||
    !("crv" in jwk) ||
    jwk.crv !== "P-256" ||
    !("x" in jwk) ||
    typeof jwk.x !== "string" ||
    !("y" in jwk) ||
    typeof jwk.y !== "string" ||
    "d" in jwk
  ) {
    throw new Error(`${name} must be a public ES256 P-256 JWK.`);
  }
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

function parseDevelopmentMachineKid(name: string): string {
  const value = process.env[name];
  if (!value || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    throw new Error(`${name} must be a valid machine key ID.`);
  }
  return value;
}
