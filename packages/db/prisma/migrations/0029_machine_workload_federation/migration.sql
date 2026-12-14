ALTER TABLE "MachineClient" ADD COLUMN "federationSubject" VARCHAR(127);
CREATE UNIQUE INDEX "MachineClient_federationSubject_key" ON "MachineClient"("federationSubject");
