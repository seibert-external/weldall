-- Automation discovery: a resource an administrator allowed to (automationDiscoveryEnabled)
-- publishes the valid automation files of its repository; Weldall copies them with the resource's
-- skill catalog and runs nothing. The automation side keeps its own freshness and failure, so it
-- never takes the skills, agents or apps offline.
ALTER TABLE "DownstreamResource" ADD COLUMN "automationDiscoveryEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "DiscoveredSkillCatalog" ADD COLUMN "automationsSourceResourceVersion" INTEGER;
ALTER TABLE "DiscoveredSkillCatalog" ADD COLUMN "automationsLastSuccessfulRefreshAt" TIMESTAMP(3);
ALTER TABLE "DiscoveredSkillCatalog" ADD COLUMN "automationsStaleAfter" TIMESTAMP(3);
ALTER TABLE "DiscoveredSkillCatalog" ADD COLUMN "automationsLastFailureCategory" TEXT;
ALTER TABLE "DiscoveredSkillCatalog" ADD COLUMN "automationsLastFailureAt" TIMESTAMP(3);
ALTER TABLE "DiscoveredSkillCatalog" ADD COLUMN "automationsSkippedCount" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "DiscoveredAutomation" (
    "id" TEXT NOT NULL,
    "catalogId" TEXT NOT NULL,
    "localId" TEXT NOT NULL,
    "canonicalId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "ownerEmail" TEXT NOT NULL,
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "cron" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "repositoryName" TEXT NOT NULL,
    "repositoryUrl" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DiscoveredAutomation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DiscoveredAutomation_canonicalId_key" ON "DiscoveredAutomation"("canonicalId");
CREATE UNIQUE INDEX "DiscoveredAutomation_catalogId_localId_key" ON "DiscoveredAutomation"("catalogId", "localId");
CREATE INDEX "DiscoveredAutomation_catalogId_idx" ON "DiscoveredAutomation"("catalogId");

ALTER TABLE "DiscoveredAutomation" ADD CONSTRAINT "DiscoveredAutomation_catalogId_fkey" FOREIGN KEY ("catalogId") REFERENCES "DiscoveredSkillCatalog"("id") ON DELETE CASCADE ON UPDATE CASCADE;
