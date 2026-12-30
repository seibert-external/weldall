-- Agent delegations: a person lets one agent, run by one machine, use the rights they were shown.
-- CreateEnum
CREATE TYPE "AgentDelegationStatus" AS ENUM ('OPEN', 'ACTIVE', 'ENDED');

-- CreateEnum
CREATE TYPE "AgentDelegationEnd" AS ENUM ('DECLINED', 'OWNER', 'ADMIN', 'SERVICE', 'REPLACED', 'ACCOUNT_DISABLED', 'IDENTITY_CHANGED');

-- AlterTable
ALTER TABLE "AuditEvent" ADD COLUMN     "delegationId" TEXT,
ADD COLUMN     "runId" TEXT;

-- AlterTable
ALTER TABLE "DownstreamResource" ADD COLUMN     "delegationMaxDays" INTEGER,
ADD COLUMN     "delegationServices" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "ResourceScope" ADD COLUMN     "delegationSays" TEXT;

-- CreateTable
CREATE TABLE "AgentDelegation" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "machineClientId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "definitionHash" TEXT NOT NULL,
    "requestJti" TEXT NOT NULL,
    "status" "AgentDelegationStatus" NOT NULL DEFAULT 'OPEN',
    "openUntil" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "ownerAccountId" TEXT,
    "directoryIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "endedAt" TIMESTAMP(3),
    "endedBy" "AgentDelegationEnd",
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentDelegation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentDelegationScope" (
    "delegationId" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "says" TEXT NOT NULL,

    CONSTRAINT "AgentDelegationScope_pkey" PRIMARY KEY ("delegationId","resourceId","scopeId")
);

-- CreateTable
CREATE TABLE "AgentHalt" (
    "id" TEXT NOT NULL,
    "machineClientId" TEXT,
    "resourceId" TEXT,
    "scopeId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,

    CONSTRAINT "AgentHalt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentDelegation_machineClientId_agentId_status_idx" ON "AgentDelegation"("machineClientId", "agentId", "status");

-- CreateIndex
CREATE INDEX "AgentDelegation_ownerId_status_idx" ON "AgentDelegation"("ownerId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AgentDelegation_machineClientId_requestJti_key" ON "AgentDelegation"("machineClientId", "requestJti");

-- CreateIndex
CREATE INDEX "AgentDelegationScope_resourceId_idx" ON "AgentDelegationScope"("resourceId");

-- CreateIndex
CREATE INDEX "AgentDelegationScope_scopeId_idx" ON "AgentDelegationScope"("scopeId");

-- CreateIndex
CREATE INDEX "AgentHalt_resourceId_idx" ON "AgentHalt"("resourceId");

-- CreateIndex
CREATE INDEX "AgentHalt_scopeId_idx" ON "AgentHalt"("scopeId");

-- AddForeignKey
ALTER TABLE "AgentDelegation" ADD CONSTRAINT "AgentDelegation_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentDelegation" ADD CONSTRAINT "AgentDelegation_machineClientId_fkey" FOREIGN KEY ("machineClientId") REFERENCES "MachineClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentDelegationScope" ADD CONSTRAINT "AgentDelegationScope_delegationId_fkey" FOREIGN KEY ("delegationId") REFERENCES "AgentDelegation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentDelegationScope" ADD CONSTRAINT "AgentDelegationScope_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "DownstreamResource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentDelegationScope" ADD CONSTRAINT "AgentDelegationScope_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentHalt" ADD CONSTRAINT "AgentHalt_machineClientId_fkey" FOREIGN KEY ("machineClientId") REFERENCES "MachineClient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentHalt" ADD CONSTRAINT "AgentHalt_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "DownstreamResource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentHalt" ADD CONSTRAINT "AgentHalt_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Not representable in Prisma's schema.
CREATE UNIQUE INDEX "AgentDelegation_live_key" ON "AgentDelegation"("ownerId", "machineClientId", "agentId") WHERE "status" = 'ACTIVE';
ALTER TABLE "AgentDelegation" ADD CONSTRAINT "AgentDelegation_active_is_confirmed" CHECK ("status" <> 'ACTIVE' OR ("confirmedAt" IS NOT NULL AND "ownerAccountId" IS NOT NULL));
ALTER TABLE "AgentDelegation" ADD CONSTRAINT "AgentDelegation_end_is_complete" CHECK (("status" = 'ENDED') = ("endedAt" IS NOT NULL AND "endedBy" IS NOT NULL));
ALTER TABLE "AgentDelegation" ADD CONSTRAINT "AgentDelegation_expiry" CHECK ("expiresAt" <= "createdAt" + INTERVAL '90 days');
ALTER TABLE "DownstreamResource" ADD CONSTRAINT "DownstreamResource_delegationMaxDays" CHECK ("delegationMaxDays" BETWEEN 1 AND 90);

-- A halt is for one machine, or for one resource and optionally one of its scopes; each target once.
ALTER TABLE "AgentHalt" ADD CONSTRAINT "AgentHalt_target" CHECK (
  ("machineClientId" IS NULL) <> ("resourceId" IS NULL)
  AND ("scopeId" IS NULL OR "resourceId" IS NOT NULL)
);
CREATE UNIQUE INDEX "AgentHalt_machine_key" ON "AgentHalt"("machineClientId") WHERE "machineClientId" IS NOT NULL;
CREATE UNIQUE INDEX "AgentHalt_resource_key" ON "AgentHalt"("resourceId") WHERE "scopeId" IS NULL;
CREATE UNIQUE INDEX "AgentHalt_right_key" ON "AgentHalt"("resourceId", "scopeId") WHERE "scopeId" IS NOT NULL;

CREATE INDEX "AuditEvent_delegation_idx" ON "AuditEvent"("delegationId", "occurredAt", "id") WHERE "delegationId" IS NOT NULL;
ALTER TABLE "AuditEvent" DROP CONSTRAINT "AuditEvent_actor_type";
ALTER TABLE "AuditEvent" ADD CONSTRAINT "AuditEvent_actor_type" CHECK (
  "actorType" IN ('user', 'agent', 'oauth_client', 'machine', 'anonymous')
);
ALTER TABLE "AuditEvent" DROP CONSTRAINT "AuditEvent_event_type";
ALTER TABLE "AuditEvent" ADD CONSTRAINT "AuditEvent_event_type" CHECK (
  "eventType" IN (
    'audit.viewed', 'login.succeeded', 'login.denied',
    'login.installation.completed', 'login.provider.saved', 'id_jag.issued',
    'id_jag.denied', 'id_jag.failed', 'agent_delegation.granted',
    'agent_delegation.declined', 'agent_delegation.ended', 'agent_halt.set',
    'agent_halt.lifted', 'machine_client.created',
    'machine_client.updated', 'machine_client.deactivated', 'machine_client.deleted',
    'machine_key.registered', 'machine_key.revoked', 'machine_access.replaced',
    'machine_token.issued', 'machine_token.denied', 'machine_token.failed',
    'user_scopes.created', 'user_scopes.replaced', 'user_scopes.deleted',
    'resource_scopes.created', 'resource_scopes.replaced', 'resource_scopes.deleted',
    'cli_settings.updated', 'client_policy.updated', 'skill.created', 'skill.updated',
    'skill.deleted', 'group_provider.created', 'group_provider.updated',
    'group_provider.deleted', 'group_provider.tested', 'group_scopes.created',
    'group_scopes.replaced', 'group_scopes.deleted', 'iac.plan.generated',
    'iac.apply.succeeded', 'iac.apply.denied', 'iac.apply.failed',
    'iac.object.imported', 'iac.object.unmanaged', 'iac.state.moved',
    'connector.configuration', 'connector.lifecycle', 'connector.request'
  )
);
