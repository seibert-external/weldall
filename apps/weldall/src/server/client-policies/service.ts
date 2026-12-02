import { db, Prisma } from "@weldall/db";
import { AdminDomainError, type AdminActor, type ManagementDto } from "../admin/service";
import {
  lockConfigurationChanges,
  managementBindingInclude,
  managementMetadata,
} from "../domain/configuration";
import {
  clientPolicyAudit,
  mutateGroupAssignment,
  PrimitiveMutationError,
  type MutationActor,
} from "../domain/primitive-mutations";
import {
  canonicalPolicyJson,
  type ClientPolicy,
  type DefaultClientPolicy,
} from "../policy/client-policy";

export interface DefaultClientPolicyDto {
  policy: DefaultClientPolicy | null;
  /** The CLI settings version: the default policy is stored on the CLI settings row. */
  version: number;
  updatedAt: string;
}

export interface GroupClientPolicyDto {
  /** The group assignment that stores the policy. */
  id: string;
  providerName: string;
  providerKey: string;
  groupId: string;
  policy: ClientPolicy | null;
  version: number;
  updatedAt: string;
  management: ManagementDto;
}

const assignmentInclude = {
  provider: { select: { key: true, name: true } },
  iacBinding: managementBindingInclude,
} as const;

export async function getDefaultClientPolicy(): Promise<DefaultClientPolicyDto> {
  const settings = await db.cliSettings.findUnique({ where: { id: "default" } });
  if (!settings) throw new AdminDomainError("NOT_FOUND", "CLI settings are not initialized.");
  return serializeDefault(settings);
}

/** Every group assignment, with or without a policy: the page lists one and offers the other. */
export async function listGroupClientPolicies(): Promise<GroupClientPolicyDto[]> {
  const assignments = await db.groupScopeAssignment.findMany({
    orderBy: [{ provider: { name: "asc" } }, { groupId: "asc" }],
    include: assignmentInclude,
  });
  return assignments.map(serializeGroup);
}

export async function getGroupClientPolicy(id: string): Promise<GroupClientPolicyDto> {
  const assignment = await db.groupScopeAssignment.findUnique({
    where: { id },
    include: assignmentInclude,
  });
  if (!assignment) throw new AdminDomainError("NOT_FOUND", "Group assignment not found.");
  return serializeGroup(assignment);
}

/** `null` clears the default policy. */
export async function updateDefaultClientPolicy(
  input: { policy: DefaultClientPolicy | null; expectedVersion: number },
  actor: AdminActor,
): Promise<DefaultClientPolicyDto> {
  return db.$transaction(async (tx) => {
    // IaC apply writes the same row under this lock.
    await lockConfigurationChanges(tx);
    const current = await tx.cliSettings.findUnique({ where: { id: "default" } });
    if (!current) throw new AdminDomainError("NOT_FOUND", "CLI settings are not initialized.");
    if (current.version !== input.expectedVersion) throw conflict(current.version);
    if (canonicalPolicyJson(current.policy) === canonicalPolicyJson(input.policy))
      return serializeDefault(current);
    const write = await tx.cliSettings.updateMany({
      where: { id: current.id, version: input.expectedVersion },
      data: {
        policy: input.policy ?? Prisma.DbNull,
        version: { increment: 1 },
        updatedBy: actor.id,
      },
    });
    if (write.count !== 1) throw conflict(current.version);
    await clientPolicyAudit(
      tx,
      mutationActor(actor),
      { kind: "default" },
      current.policy as DefaultClientPolicy | null,
      input.policy,
    );
    return serializeDefault(await tx.cliSettings.findUniqueOrThrow({ where: { id: current.id } }));
  });
}

/** Changes only the policy of a group assignment; its scopes stay. `null` clears the policy. */
export async function updateGroupClientPolicy(
  input: { id: string; policy: ClientPolicy | null; expectedVersion: number },
  actor: AdminActor,
): Promise<GroupClientPolicyDto> {
  return db.$transaction(async (tx) => {
    await lockConfigurationChanges(tx);
    const current = await tx.groupScopeAssignment.findUnique({
      where: { id: input.id },
      select: { grants: { select: { scope: { select: { key: true } } } } },
    });
    if (!current) throw new AdminDomainError("NOT_FOUND", "Group assignment not found.");
    try {
      await mutateGroupAssignment(
        tx,
        {
          action: "update",
          id: input.id,
          scopeKeys: current.grants.map(({ scope }) => scope.key),
          policy: input.policy,
          expectedVersion: input.expectedVersion,
        },
        mutationActor(actor),
      );
    } catch (error) {
      if (error instanceof PrimitiveMutationError)
        throw new AdminDomainError(error.code, error.message, error.details);
      throw error;
    }
    return serializeGroup(
      await tx.groupScopeAssignment.findUniqueOrThrow({
        where: { id: input.id },
        include: assignmentInclude,
      }),
    );
  });
}

function serializeDefault(settings: {
  policy: Prisma.JsonValue;
  version: number;
  updatedAt: Date;
}): DefaultClientPolicyDto {
  return {
    policy: settings.policy === null ? null : (settings.policy as DefaultClientPolicy),
    version: settings.version,
    updatedAt: settings.updatedAt.toISOString(),
  };
}

function serializeGroup(assignment: {
  id: string;
  groupId: string;
  policy: Prisma.JsonValue;
  version: number;
  updatedAt: Date;
  provider: { key: string; name: string };
  iacBinding: { address: string; workspace: { id: string; name: string } } | null;
}): GroupClientPolicyDto {
  return {
    id: assignment.id,
    providerName: assignment.provider.name,
    providerKey: assignment.provider.key,
    groupId: assignment.groupId,
    policy: assignment.policy === null ? null : (assignment.policy as ClientPolicy),
    version: assignment.version,
    updatedAt: assignment.updatedAt.toISOString(),
    management: managementMetadata(assignment.iacBinding),
  };
}

function conflict(currentVersion: number) {
  return new AdminDomainError("CONFLICT", "The client policy changed. Reload and try again.", {
    currentVersion,
  });
}

function mutationActor(actor: AdminActor): MutationActor {
  return {
    type: "user",
    id: actor.id,
    ...(actor.email ? { email: actor.email } : {}),
    requestId: actor.requestId,
    ...(actor.correlationId ? { correlationId: actor.correlationId } : {}),
    source: "admin_api",
  };
}
