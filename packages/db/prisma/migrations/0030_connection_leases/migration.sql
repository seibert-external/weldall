-- Connection leases: a person lets one machine use a connection for a fixed list of calls.
CREATE TYPE "ConnectionLeaseStatus" AS ENUM ('PENDING', 'ACTIVE', 'REVOKED');

ALTER TABLE "Connector" ADD COLUMN "leaseMaxDays" INTEGER;

CREATE TABLE "ConnectionLease" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "machineClientId" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "fileHash" TEXT NOT NULL,
    "calls" JSONB NOT NULL,
    "status" "ConnectionLeaseStatus" NOT NULL,
    "confirmBy" TIMESTAMP(3) NOT NULL,
    "days" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConnectionLease_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ConnectionLeaseUsage" (
    "leaseId" TEXT NOT NULL,
    "callIndex" INTEGER NOT NULL,
    "day" DATE NOT NULL,
    "count" INTEGER NOT NULL,

    CONSTRAINT "ConnectionLeaseUsage_pkey" PRIMARY KEY ("leaseId","callIndex","day")
);

CREATE INDEX "ConnectionLease_machineClientId_automationId_status_idx" ON "ConnectionLease"("machineClientId", "automationId", "status");
CREATE INDEX "ConnectionLease_ownerId_idx" ON "ConnectionLease"("ownerId");

ALTER TABLE "ConnectionLease" ADD CONSTRAINT "ConnectionLease_machineClientId_fkey" FOREIGN KEY ("machineClientId") REFERENCES "MachineClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConnectionLease" ADD CONSTRAINT "ConnectionLease_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "Connection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConnectionLeaseUsage" ADD CONSTRAINT "ConnectionLeaseUsage_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "ConnectionLease"("id") ON DELETE CASCADE ON UPDATE CASCADE;
