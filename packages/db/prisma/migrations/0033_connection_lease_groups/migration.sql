-- One lease request may cover several connections: one row per connection, sharing a group that
-- is confirmed, declined and revoked as one. A lease stored before is a group of its own.
ALTER TABLE "ConnectionLease" ADD COLUMN "groupId" TEXT;
UPDATE "ConnectionLease" SET "groupId" = "id";
ALTER TABLE "ConnectionLease" ALTER COLUMN "groupId" SET NOT NULL;
CREATE INDEX "ConnectionLease_groupId_idx" ON "ConnectionLease"("groupId");
