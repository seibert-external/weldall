import { db, Prisma } from "@weldall/db";
import { z } from "zod";
import { skillMcpDependenciesSchema } from "@weldall/sdk/mcp";
import {
  AUDIT_EVENT_TYPES,
  type AuditActorType,
  type AuditEventDto,
  type AuditEventType,
  type AuditOutcome,
  type AuditReasonCode,
} from "../../lib/audit";
import {
  agentRunMetadata,
  delegationAuditMetadata,
  haltAuditMetadata,
} from "../delegations/audit-metadata";
import { requestIdentifiers } from "../observability/http";
import { CLIENT_POLICY_FIELDS } from "../policy/client-policy";
import { serializeAuditEvent, storeAuditEvent } from "./store";

export { AUDIT_EVENT_TYPES } from "../../lib/audit";
export type { AuditEventDto, AuditEventType } from "../../lib/audit";

export const AUDIT_SCHEMA_VERSION = 1;

const identifierPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const safeText = z
  .string()
  .trim()
  .min(1)
  .max(2_000)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const stringArray = z.array(z.string().min(1).max(2_000)).max(100);
const scopeArray = z.array(z.string().min(1).max(160)).max(100);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const source = z.enum(["admin_api", "weldall_up", "static_manifest_import", "migration"]);
const mutationSource = z.enum(["admin_api", "weldall_up", "static_manifest_import"]);

const idJagRequestedMetadata = {
  audience: z.string().max(2_000).nullable(),
  resource: z.string().max(2_000).nullable(),
  requestedScopes: scopeArray,
  delegation: agentRunMetadata.optional(),
};
const idJagIssuedMetadata = z
  .object({
    ...idJagRequestedMetadata,
    audience: z.string().min(1).max(2_000),
    resource: z.string().min(1).max(2_000),
    grantedScopes: scopeArray.min(1),
    targetClientId: z.string().min(1).max(200),
    jti: z.string().min(1).max(128),
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    kid: z.string().min(1).max(200),
  })
  .strict();
const idJagDeniedMetadata = z.object(idJagRequestedMetadata).strict();
const idJagFailedMetadata = z.object(idJagRequestedMetadata).strict();
const machineClientMetadata = z
  .object({
    clientId: z.string().min(1).max(128),
    name: z.string().min(1).max(200),
    enabled: z.boolean(),
    federationSubject: z.string().max(127).nullable().optional(),
    version: z.number().int().positive(),
    source: mutationSource.optional(),
  })
  .strict();
const machineKeyMetadata = z
  .object({
    clientId: z.string().min(1).max(128),
    kid: z.string().min(1).max(128),
    thumbprint: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    revokedAt: z.string().datetime().nullable(),
    source: mutationSource.optional(),
  })
  .strict();
const machineAccessMetadata = z
  .object({
    clientId: z.string().min(1).max(128),
    beforeResources: stringArray,
    afterResources: stringArray,
    beforeScopes: scopeArray,
    afterScopes: scopeArray,
    versionBefore: z.number().int().nonnegative(),
    versionAfter: z.number().int().positive(),
    source: mutationSource.optional(),
  })
  .strict();
const machineTokenRequestedMetadata = z
  .object({
    clientId: z.string().min(1).max(128).nullable(),
    kid: z.string().min(1).max(128).nullable(),
    audience: z.string().max(2_000).nullable(),
    requestedScopes: scopeArray,
    tokenUse: z.literal("workload_federation").optional(),
  })
  .strict();
const machineTokenIssuedMetadata = machineTokenRequestedMetadata.extend({
  clientId: z.string().min(1).max(128),
  kid: z.string().min(1).max(128),
  audience: z.string().min(1).max(2_000),
  grantedScopes: scopeArray.min(1),
  jti: z.string().min(1).max(128),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});

const iacMetadata = z.object({}).passthrough();

const userScopesMetadata = z
  .object({
    normalizedEmail: z.string().email().max(320),
    beforeScopes: scopeArray,
    afterScopes: scopeArray,
    addedScopes: scopeArray,
    removedScopes: scopeArray,
    source: z.enum([
      "admin_api",
      "weldall_up",
      "static_manifest_import",
      "scope_delete_cascade",
      "deployment_bootstrap",
    ]),
    versionBefore: z.number().int().nonnegative(),
    versionAfter: z.number().int().positive(),
  })
  .strict();

const resourceSnapshot = z
  .object({
    key: z.string().min(1).max(120),
    resourceIdentifier: z.string().min(1).max(2_000),
    authorizationServer: z.string().min(1).max(2_000),
    downstreamClientId: z.string().min(1).max(200),
    scopeKeys: scopeArray,
    requestPrefixes: stringArray,
    enabled: z.boolean(),
    skillDiscoveryEnabled: z.boolean(),
    // Absent in events written before agent discovery existed.
    agentDiscoveryEnabled: z.boolean().optional(),
    // Absent in events written before app discovery existed.
    appDiscoveryEnabled: z.boolean().optional(),
    // Absent in events written before automation discovery existed.
    automationDiscoveryEnabled: z.boolean().optional(),
    // What agents may use there, absent while the resource is closed for them.
    delegation: z
      .object({
        maxDays: z.number().int().positive(),
        agentServices: stringArray,
        narrowedBy: scopeArray.optional(),
        access: z.literal("full").optional(),
        except: scopeArray.optional(),
        scopes: z
          .record(
            z.string().min(1).max(160),
            z
              .object({
                mode: z.enum(["read", "full"]),
                says: z.string().min(1).max(160).optional(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    ownerId: z.string().min(1).max(320),
    version: z.number().int().positive(),
  })
  .strict();
const scopeSnapshot = z
  .object({
    key: z.string().min(1).max(160),
    description: z.string().min(1).max(500),
    isSystem: z.boolean(),
    version: z.number().int().positive(),
  })
  .strict();
const registeredResourceMetadata = z
  .object({
    entityType: z.literal("registered_resource"),
    source,
    resourceIdentifier: z.string().min(1).max(2_000),
    before: resourceSnapshot.nullable(),
    after: resourceSnapshot.nullable(),
    addedScopes: scopeArray,
    changedScopes: scopeArray,
    removedScopes: scopeArray,
    contentDigest: digest,
  })
  .strict();
const scopeDefinitionMetadata = z
  .object({
    entityType: z.literal("scope_definition"),
    source,
    resourceIdentifier: z.null(),
    before: scopeSnapshot.nullable(),
    after: scopeSnapshot.nullable(),
    addedScopes: scopeArray,
    changedScopes: scopeArray,
    removedScopes: scopeArray,
    contentDigest: digest,
  })
  .strict();
const resourceScopesMetadata = z.discriminatedUnion("entityType", [
  registeredResourceMetadata,
  scopeDefinitionMetadata,
]);

const cliSettingsMetadata = z
  .object({
    before: z
      .object({
        appendixSha256: digest,
        logoUrl: z.union([z.literal(""), z.string().url().max(2_000)]),
        darkLogoUrl: z.union([z.literal(""), z.string().url().max(2_000)]).optional(),
        version: z.number().int().positive(),
      })
      .strict(),
    after: z
      .object({
        appendixSha256: digest,
        logoUrl: z.union([z.literal(""), z.string().url().max(2_000)]),
        darkLogoUrl: z.union([z.literal(""), z.string().url().max(2_000)]).optional(),
        version: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();
// Digests and field names only: the policy content, including internal instructions, stays in
// the IaC repository.
const clientPolicyChange = {
  beforeSha256: digest.nullable(),
  afterSha256: digest.nullable(),
  changedFields: z.array(z.enum(CLIENT_POLICY_FIELDS)),
  source: mutationSource,
};
const clientPolicyMetadata = z.discriminatedUnion("target", [
  z
    .object({
      target: z.literal("group"),
      providerId: z.string().min(1).max(191),
      providerKey: z.string().min(1).max(120),
      groupId: z.string().min(1).max(191),
      ...clientPolicyChange,
    })
    .strict(),
  z.object({ target: z.literal("default"), ...clientPolicyChange }).strict(),
]);
const skillVisibility = z.enum(["DEFAULT", "HIDDEN_IF_UNALLOWED"]);
const skillMeta = z
  .object({
    tags: z.array(z.string()).optional(),
    owner: z.string().optional(),
    appearance: z.record(z.string(), z.string()).optional(),
  })
  .strict()
  .nullable();
const skillSnapshot = z
  .object({
    mcpDependencies: skillMcpDependenciesSchema.optional(),
    title: z.string().min(1).max(200),
    requiredScopes: scopeArray,
    visibility: skillVisibility,
    meta: skillMeta,
    lastUpdatedAt: z.string().nullable(),
    contentSha256: digest,
    version: z.number().int().positive(),
  })
  .strict();
const skillCreatedMetadata = z
  .object({
    mcpDependencies: skillMcpDependenciesSchema.optional(),
    slug: z.string().min(1).max(120),
    title: z.string().min(1).max(200),
    requiredScopes: scopeArray,
    visibility: skillVisibility,
    meta: skillMeta,
    lastUpdatedAt: z.string().nullable(),
    contentSha256: digest,
    version: z.number().int().positive(),
  })
  .strict();
const skillUpdatedMetadata = z
  .object({
    slug: z.string().min(1).max(120),
    before: skillSnapshot,
    after: skillSnapshot,
  })
  .strict();
const skillDeletedMetadata = skillCreatedMetadata;
const providerMetadata = z
  .object({
    providerKey: z.string().min(1).max(120),
    adapterType: z.enum(["management-api-v1", "entra-id"]),
    baseUrl: z.string().url().max(2_000),
    tenantId: z.string().max(100).optional(),
    clientId: z.string().max(100).optional(),
    enabled: z.boolean(),
    version: z.number().int().positive(),
    credentialChanged: z.boolean(),
  })
  .strict();
const providerTestedMetadata = providerMetadata.extend({
  version: z.number().int().nonnegative(),
  persisted: z.boolean(),
  status: z.enum(["ok", "failed"]),
  latencyMs: z.number().int().nonnegative(),
  groupCount: z.number().int().nonnegative().nullable(),
});
const groupScopesMetadata = z
  .object({
    providerId: z.string().min(1).max(191),
    providerKey: z.string().min(1).max(120),
    groupId: z.string().min(1).max(191),
    beforeScopes: scopeArray,
    afterScopes: scopeArray,
    addedScopes: scopeArray,
    removedScopes: scopeArray,
    source: z.enum(["admin_api", "weldall_up", "static_manifest_import", "scope_delete_cascade"]),
    versionBefore: z.number().int().nonnegative(),
    versionAfter: z.number().int().positive(),
  })
  .strict();

// The fixed codes of ConnectorError and LoginError.
const errorCode = z.string().min(1).max(100);

const connectorMetadata = z
  .object({
    operation: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/),
    provider: z.string().max(40).optional(),
    method: z
      .string()
      .regex(/^[A-Z]{1,20}$/)
      .optional(),
    connectorKey: z.string().max(120).optional(),
    toolName: z.string().max(64).optional(),
    ownerId: z.string().max(191).optional(),
    authorizationSource: z.enum(["owner", "scope", "lease"]).optional(),
    leaseId: z.string().max(191).optional(),
    automationId: z.string().max(200).optional(),
    leaseError: z
      .string()
      .regex(/^[a-z_]{1,64}$/)
      .optional(),
    fileHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    machineClientId: z.string().max(191).optional(),
    expiresAt: z.string().datetime().optional(),
    replacedBy: z.string().max(191).optional(),
    openedForAgents: z
      .object({
        maxDays: z.number().int().positive(),
        agentServices: stringArray,
        /** What stays forbidden there, in words. */
        except: stringArray.optional(),
      })
      .strict()
      .nullable()
      .optional(),
    delegation: agentRunMetadata.optional(),
    actorType: z.enum(["user", "machine", "agent"]).optional(),
    actorId: z.string().max(191).optional(),
    clientId: z.string().max(191).optional(),
    keyId: z.string().max(191).optional(),
    keyThumbprint: z.string().max(128).optional(),
    connectionId: z.string().max(191).optional(),
    connectionKey: z.string().max(120).optional(),
    credentialManagerId: z.string().max(191).optional(),
    outcome: z.enum(["success", "denied", "failed"]).optional(),
    errorCode: errorCode.optional(),
    requestFingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    connectorId: z.string().max(128).optional(),
    accountId: z.string().max(320).optional(),
    durationMs: z.number().nonnegative().optional(),
    status: z.number().int().optional(),
  })
  .strict();

const metadataSchemas = {
  "audit.viewed": z.object({}).strict(),
  "login.succeeded": z.object({}).strict(),
  "login.denied": z.object({ errorCode }).strict(),
  "connector.configuration": connectorMetadata,
  "connector.lifecycle": connectorMetadata,
  "connector.request": connectorMetadata,
  "id_jag.issued": idJagIssuedMetadata,
  "id_jag.denied": idJagDeniedMetadata,
  "id_jag.failed": idJagFailedMetadata,
  "agent_delegation.granted": delegationAuditMetadata,
  "agent_delegation.declined": delegationAuditMetadata,
  "agent_delegation.ended": delegationAuditMetadata,
  "agent_halt.set": haltAuditMetadata,
  "agent_halt.lifted": haltAuditMetadata,
  "login.provider.saved": z
    .object({
      providerId: z.string().uuid(),
      versionBefore: z.number().int().nonnegative(),
      versionAfter: z.number().int().positive(),
      enabledBefore: z.boolean(),
      enabledAfter: z.boolean(),
      secretChanged: z.boolean(),
    })
    .strict(),
  "login.installation.completed": z
    .object({ providerId: z.string().uuid(), scopes: scopeArray })
    .strict(),
  "machine_client.created": machineClientMetadata,
  "machine_client.updated": machineClientMetadata,
  "machine_client.deactivated": machineClientMetadata,
  "machine_client.deleted": machineClientMetadata,
  "machine_key.registered": machineKeyMetadata,
  "machine_key.revoked": machineKeyMetadata,
  "machine_access.replaced": machineAccessMetadata,
  "machine_token.issued": z.union([
    machineTokenIssuedMetadata,
    machineTokenIssuedMetadata.extend({
      tokenUse: z.literal("workload_federation"),
      federationSubject: z.string().min(1).max(127),
      grantedScopes: scopeArray.length(0),
    }),
  ]),
  "machine_token.denied": machineTokenRequestedMetadata,
  "machine_token.failed": machineTokenRequestedMetadata,
  "user_scopes.created": userScopesMetadata,
  "user_scopes.replaced": userScopesMetadata,
  "user_scopes.deleted": userScopesMetadata,
  "resource_scopes.created": resourceScopesMetadata,
  "resource_scopes.replaced": resourceScopesMetadata,
  "resource_scopes.deleted": resourceScopesMetadata,
  "cli_settings.updated": cliSettingsMetadata,
  "client_policy.updated": clientPolicyMetadata,
  "skill.created": skillCreatedMetadata,
  "skill.updated": skillUpdatedMetadata,
  "skill.deleted": skillDeletedMetadata,
  "group_provider.created": providerMetadata,
  "group_provider.updated": providerMetadata,
  "group_provider.deleted": providerMetadata,
  "group_provider.tested": providerTestedMetadata,
  "group_scopes.created": groupScopesMetadata,
  "group_scopes.replaced": groupScopesMetadata,
  "group_scopes.deleted": groupScopesMetadata,
  "iac.plan.generated": iacMetadata,
  "iac.apply.succeeded": iacMetadata,
  "iac.apply.denied": iacMetadata,
  "iac.apply.failed": iacMetadata,
  "iac.object.imported": iacMetadata,
  "iac.object.unmanaged": iacMetadata,
  "iac.state.moved": iacMetadata,
} satisfies Record<AuditEventType, z.ZodType>;

const auditInputSchema = z
  .object({
    eventType: z.enum(AUDIT_EVENT_TYPES),
    actorType: z.enum(["user", "agent", "oauth_client", "machine", "anonymous"]),
    actorId: safeText,
    actorEmail: z.string().email().max(320).optional(),
    clientId: z.string().min(1).max(200).optional(),
    requestId: z.string().regex(identifierPattern),
    correlationId: z.string().regex(identifierPattern).optional(),
    deduplicationKey: z.string().min(1).max(300).optional(),
    outcome: z.enum(["success", "denied", "failed"]),
    reasonCode: z
      .enum([
        "invalid_client",
        "invalid_resource",
        "scope_not_granted",
        "invalid_dpop_proof",
        "replay_detected",
        "invalid_grant",
        "invalid_request",
        "internal_error",
        "audit_store_unavailable",
      ])
      .optional(),
    subjectType: z.string().min(1).max(100).optional(),
    subjectId: safeText.optional(),
    delegationId: z.string().regex(identifierPattern).optional(),
    runId: z.string().regex(identifierPattern).optional(),
    metadata: z.unknown(),
  })
  .strict()
  .superRefine((event, context) => {
    if ((event.subjectType === undefined) !== (event.subjectId === undefined)) {
      context.addIssue({
        code: "custom",
        message: "subjectType and subjectId must be paired",
      });
    }
    if ((event.outcome === "success") !== (event.reasonCode === undefined)) {
      context.addIssue({
        code: "custom",
        message: "Only denied or failed events need a reason",
      });
    }
  });

export interface AuditEventInput {
  eventType: AuditEventType;
  actorType: AuditActorType;
  actorId: string;
  actorEmail?: string;
  clientId?: string;
  requestId: string;
  correlationId?: string;
  deduplicationKey?: string;
  outcome: AuditOutcome;
  reasonCode?: AuditReasonCode;
  subjectType?: string;
  subjectId?: string;
  /** Set on every event of an agent and of its delegation, so that one query finds them all. */
  delegationId?: string;
  runId?: string;
  metadata: unknown;
}

export interface AuditWriter {
  write(event: AuditEventInput, transaction?: Prisma.TransactionClient): Promise<void>;
}

export const prismaAuditWriter: AuditWriter = {
  async write(input, transaction) {
    const event = auditInputSchema.parse(input);
    const metadata = metadataSchemas[event.eventType].parse(event.metadata);
    await storeAuditEvent(transaction ?? db, {
      schemaVersion: AUDIT_SCHEMA_VERSION,
      eventType: event.eventType,
      actorType: event.actorType,
      actorId: event.actorId,
      ...(event.actorEmail ? { actorEmail: event.actorEmail.trim().toLowerCase() } : {}),
      ...(event.clientId ? { clientId: event.clientId } : {}),
      requestId: event.requestId,
      ...(event.correlationId ? { correlationId: event.correlationId } : {}),
      ...(event.deduplicationKey ? { deduplicationKey: event.deduplicationKey } : {}),
      outcome: event.outcome,
      ...(event.reasonCode ? { reasonCode: event.reasonCode } : {}),
      ...(event.subjectType ? { subjectType: event.subjectType } : {}),
      ...(event.subjectId ? { subjectId: event.subjectId } : {}),
      ...(event.delegationId ? { delegationId: event.delegationId } : {}),
      ...(event.runId ? { runId: event.runId } : {}),
      metadata: metadata as Prisma.InputJsonObject,
    });
  },
};

export async function listAuditEvents(input: {
  page: number;
  pageSize: number;
  from?: Date | undefined;
  to?: Date | undefined;
  eventType?: AuditEventType | undefined;
  outcome?: AuditOutcome | undefined;
  email?: string | undefined;
  relatedUser?: { actorId: string; assignmentId?: string | undefined } | undefined;
  delegationId?: string | undefined;
  sort: "occurredAt.asc" | "occurredAt.desc";
}): Promise<{ items: AuditEventDto[]; total: number }> {
  const filters: Prisma.AuditEventWhereInput[] = [];
  if (input.email?.trim()) {
    filters.push({
      OR: [
        { actorEmail: { contains: input.email.trim(), mode: "insensitive" } },
        {
          metadata: {
            path: ["normalizedEmail"],
            string_contains: input.email.trim().toLowerCase(),
          },
        },
      ],
    });
  }
  if (input.relatedUser) {
    filters.push({
      OR: [
        { actorType: { in: ["user", "agent"] }, actorId: input.relatedUser.actorId },
        ...(input.relatedUser.assignmentId
          ? [
              {
                subjectType: "email_scope_assignment",
                subjectId: input.relatedUser.assignmentId,
              },
            ]
          : []),
      ],
    });
  }
  const where: Prisma.AuditEventWhereInput = {
    ...(input.from || input.to
      ? {
          occurredAt: {
            ...(input.from ? { gte: input.from } : {}),
            ...(input.to ? { lte: input.to } : {}),
          },
        }
      : {}),
    ...(input.eventType ? { eventType: input.eventType } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    ...(input.delegationId ? { delegationId: input.delegationId } : {}),
    ...(filters.length ? { AND: filters } : {}),
  };
  const direction = input.sort === "occurredAt.asc" ? "asc" : "desc";
  const [items, total] = await Promise.all([
    db.auditEvent.findMany({
      where,
      orderBy: [{ occurredAt: direction }, { id: direction }],
      skip: (input.page - 1) * input.pageSize,
      take: input.pageSize,
    }),
    db.auditEvent.count({ where }),
  ]);
  return { items: items.map(serializeAuditEvent), total };
}

export async function getAuditEvent(id: string): Promise<AuditEventDto | null> {
  const event = await db.auditEvent.findUnique({ where: { id } });
  return event ? serializeAuditEvent(event) : null;
}

export const auditRequestIdentifiers = requestIdentifiers;
