-- An MCP server may answer dynamic client registration with a confidential client. Its secret is
-- sealed with the fixed application key, bound to the connector, and only kept for READY rows.
ALTER TABLE "ConnectorRegistration" ADD COLUMN "encryptedClientSecret" TEXT;
ALTER TABLE "ConnectorRegistration" ADD CONSTRAINT "ConnectorRegistration_secret_check"
  CHECK ("encryptedClientSecret" IS NULL OR "status" = 'READY');
