-- Atlassian asks apps that store account data to report those accounts once per cycle.
ALTER TABLE "Connector" ADD COLUMN "personalDataReportedAt" TIMESTAMP(3);
