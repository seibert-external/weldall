-- Why an authorization attempt failed: a stable code for clients and fixed text for people.
ALTER TABLE "ConnectionAuthorization" ADD COLUMN "failureCode" TEXT,
ADD COLUMN "failureMessage" TEXT;
