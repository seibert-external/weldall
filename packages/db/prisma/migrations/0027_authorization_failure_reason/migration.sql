-- Fixed, user-facing text explaining why an authorization attempt failed, shown by the CLI.
ALTER TABLE "ConnectionAuthorization" ADD COLUMN "failureReason" TEXT;
