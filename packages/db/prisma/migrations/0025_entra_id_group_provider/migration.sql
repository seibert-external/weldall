-- Entra ID group providers: the tenant and app registration that the stored client secret belongs to.
ALTER TABLE "GroupProvider" ADD COLUMN "tenantId" TEXT,
ADD COLUMN "clientId" TEXT;

ALTER TABLE "GroupProvider"
  DROP CONSTRAINT "GroupProvider_adapter_type",
  ADD CONSTRAINT "GroupProvider_adapter_type" CHECK ("adapterType" IN ('management-api-v1', 'entra-id')),
  ADD CONSTRAINT "GroupProvider_entra_identity" CHECK (
    ("adapterType" = 'entra-id') = ("tenantId" IS NOT NULL AND "clientId" IS NOT NULL)
    AND ("tenantId" IS NULL) = ("clientId" IS NULL)
  );
