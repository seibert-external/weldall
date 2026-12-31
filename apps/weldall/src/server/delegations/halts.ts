import { randomUUID } from "node:crypto";
import { db, type Prisma } from "@weldall/db";
import { z } from "zod";
import type { AdminActor } from "../admin/service";
import { prismaAuditWriter } from "../audit/service";
import { ConnectorError } from "../connectors/errors";
import {
  endDelegationsWithout,
  endingActor,
  type DelegationActor,
  type DelegationPart,
} from "./end";

/** What an administrator can stop: an agent service, a connector, a resource, or one right there. */
export const haltTargetSchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("service"), service: z.string().min(1).max(128) }).strict(),
  z.object({ target: z.literal("connector"), connector: z.string().min(1).max(191) }).strict(),
  z.object({ target: z.literal("resource"), resource: z.string().min(1).max(191) }).strict(),
  z
    .object({
      target: z.literal("right"),
      resource: z.string().min(1).max(191),
      scope: z.string().min(1).max(160),
    })
    .strict(),
]);
export type HaltTarget = z.output<typeof haltTargetSchema>;

export interface HaltView {
  id: string;
  target: HaltTarget["target"];
  service: { clientId: string; name: string } | null;
  connector: { key: string; name: string } | null;
  resource: { key: string; name: string } | null;
  scope: string | null;
  createdAt: string;
  /** The address of the administrator, or their id once the account is gone. */
  createdBy: string;
}

const haltInclude = {
  machineClient: { select: { clientId: true, name: true } },
  connector: { select: { key: true, name: true } },
  resource: { select: { key: true, name: true, resourceIdentifier: true } },
  scope: { select: { key: true } },
} satisfies Prisma.AgentHaltInclude;
type HaltRow = Prisma.AgentHaltGetPayload<{ include: typeof haltInclude }>;

const targetOf = ({ connector, resource, scope }: HaltRow) =>
  connector ? "connector" : scope ? "right" : resource ? "resource" : "service";

/** Everything that is halted now, the newest first. */
export async function listHalts(): Promise<HaltView[]> {
  const rows = await db.agentHalt.findMany({
    include: haltInclude,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  const administrators = await db.user.findMany({
    where: { id: { in: rows.map(({ createdBy }) => createdBy) } },
    select: { id: true, email: true },
  });
  const emails = new Map(administrators.map(({ id, email }) => [id, email]));
  return rows.map((row) => ({
    id: row.id,
    target: targetOf(row),
    service: row.machineClient,
    connector: row.connector,
    resource: row.resource && { key: row.resource.key, name: row.resource.name },
    scope: row.scope?.key ?? null,
    createdAt: row.createdAt.toISOString(),
    createdBy: emails.get(row.createdBy) ?? row.createdBy,
  }));
}

/**
 * Stops new tokens, calls through connectors and new permissions for a target; delegations stay as
 * they are. It takes no lock that a running issuance holds, so it does not wait for any. Halting
 * twice changes nothing.
 */
export async function setHalt(actor: AdminActor, target: HaltTarget): Promise<void> {
  await db.$transaction(async (tx) => {
    const id = randomUUID();
    const { count } = await tx.agentHalt.createMany({
      data: [{ id, createdBy: actor.id, ...(await idsOf(tx, target)) }],
      skipDuplicates: true,
    });
    if (count) await writeHaltEvent(tx, "agent_halt.set", id, { ...actor, type: "user" });
  });
}

/** Lets a target work again. Lifting twice changes nothing. */
export async function liftHalt(actor: AdminActor, id: string): Promise<void> {
  await db.$transaction(async (tx) => {
    // Of several administrators who lift it at once, only the first finds it after the lock.
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "AgentHalt" WHERE "id" = ${id} FOR UPDATE`;
    if (!locked) return;
    await lift(tx, id, { ...actor, type: "user" });
  });
}

/**
 * Records what agents lose when a machine, a resource, a scope or a connector is about to be
 * deleted: delegations that have nothing else, and halts.
 */
export async function releaseFromAgents(
  tx: Prisma.TransactionClient,
  part: DelegationPart,
  actor: Parameters<typeof endingActor>[0],
): Promise<void> {
  const by = endingActor(actor);
  await endDelegationsWithout(tx, part, by);
  await liftHaltsOf(tx, part, by);
}

/** The database refuses the deletion under a halt, so that none goes without a record. */
async function liftHaltsOf(
  tx: Prisma.TransactionClient,
  part: DelegationPart,
  actor: HaltActor,
): Promise<void> {
  const halts = await tx.agentHalt.findMany({ where: part, orderBy: { id: "asc" } });
  for (const { id } of halts) await lift(tx, id, actor);
}

/**
 * Takes the halts off a machine, a resource, a scope or a connector that a manifest replaces, and
 * returns how to put the same ones on what takes its place. Both happen in the transaction of the
 * apply, so nobody sees the target without them.
 */
export async function takeHaltsOff(
  tx: Prisma.TransactionClient,
  replaced: DelegationPart,
): Promise<(replacement: DelegationPart) => Promise<void>> {
  const data = await tx.agentHalt.findMany({ where: replaced });
  await tx.agentHalt.deleteMany({ where: { id: { in: data.map(({ id }) => id) } } });
  return async (replacement) => {
    await tx.agentHalt.createMany({ data: data.map((halt) => ({ ...halt, ...replacement })) });
  };
}

async function lift(tx: Prisma.TransactionClient, id: string, actor: HaltActor): Promise<void> {
  await writeHaltEvent(tx, "agent_halt.lifted", id, actor);
  await tx.agentHalt.delete({ where: { id } });
}

/** An administrator, or the machine that applies a manifest. */
type HaltActor = Pick<DelegationActor, "type" | "id" | "requestId" | "correlationId"> & {
  email?: string | null;
};

async function idsOf(
  tx: Prisma.TransactionClient,
  target: HaltTarget,
): Promise<
  { machineClientId: string } | { connectorId: string } | { resourceId: string; scopeId?: string }
> {
  const found = <T>(row: T | null, what: string): T => {
    if (!row) throw new ConnectorError("not_found", `There is no such ${what}.`, 404);
    return row;
  };
  const select = { id: true };
  if (target.target === "service") {
    const where = { clientId: target.service };
    const machine = await tx.machineClient.findUnique({ where, select });
    return { machineClientId: found(machine, "agent service").id };
  }
  if (target.target === "connector") {
    const where = { key: target.connector };
    const connector = await tx.connector.findUnique({ where, select });
    return { connectorId: found(connector, "connector").id };
  }
  const where = { key: target.resource };
  const resource = await tx.downstreamResource.findUnique({ where, select });
  const resourceId = found(resource, "resource").id;
  if (target.target === "resource") return { resourceId };
  const scope = await tx.scope.findUnique({ where: { key: target.scope }, select });
  return { resourceId, scopeId: found(scope, "scope").id };
}

async function writeHaltEvent(
  tx: Prisma.TransactionClient,
  eventType: "agent_halt.set" | "agent_halt.lifted",
  id: string,
  actor: HaltActor,
): Promise<void> {
  const row = await tx.agentHalt.findUniqueOrThrow({ where: { id }, include: haltInclude });
  await prismaAuditWriter.write(
    {
      eventType,
      actorType: actor.type,
      actorId: actor.id,
      ...(actor.email ? { actorEmail: actor.email } : {}),
      ...(actor.type === "machine" ? { clientId: actor.id } : {}),
      requestId: actor.requestId,
      ...(actor.correlationId ? { correlationId: actor.correlationId } : {}),
      outcome: "success",
      subjectType: "agent_halt",
      subjectId: id,
      metadata: {
        target: targetOf(row),
        ...(row.machineClient ? { machineClientId: row.machineClient.clientId } : {}),
        ...(row.connector ? { connector: row.connector.key } : {}),
        ...(row.resource ? { resource: row.resource.resourceIdentifier } : {}),
        ...(row.scope ? { scope: row.scope.key } : {}),
      },
    },
    tx,
  );
}
