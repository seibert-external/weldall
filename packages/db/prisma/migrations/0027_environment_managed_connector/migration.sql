-- A connector seeded from WELDALL_INSTALL_CONNECTORS keeps its OAuth client and secret: hosts can share
-- one client secret across instances, and an administrator who could swap the client or secret would
-- take that shared client over.
ALTER TABLE "Connector" ADD COLUMN "environmentManaged" BOOLEAN NOT NULL DEFAULT false;
