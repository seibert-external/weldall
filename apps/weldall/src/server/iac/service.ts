import { db, IAC_SCOPE_KEY, Prisma, SYSTEM_SCOPE_DEFINITIONS } from "@weldall/db";
import {
  saveSharedConnectionConfiguration,
  sharedConfigInclude,
} from "../connectors/core/shared-connections";
import { deleteConnectionState } from "../connectors/core/deletion";
import {
  saveGroupProviderConfiguration,
  removeGroupProviderConfiguration,
} from "../group-providers/service";
import {
  prepareLoginProviderConfiguration,
  saveLoginProviderConfiguration,
  deleteLoginProviderConfiguration,
  type PreparedLoginProvider,
} from "../domain/login-provider-configuration";
import {
  publicSharedConnection,
  publicGroupProvider,
  publicLoginProvider,
} from "../domain/secret-primitive-contracts";
import { LoginError } from "../auth/oidc-config";
import { AdminDomainError } from "../admin/service";
import {
  canonicalJson,
  digest,
  parseDesiredState,
  type DesiredState,
  type IacPlan,
} from "./contracts";
import { createPlan, desiredObjects, loadPlanningState, skillMcpState } from "./planner";
import { skillMcpDependenciesSchema, mcpDependencyKey } from "@weldall/sdk/mcp";
import { lockSkillScopeChanges } from "../domain/configuration";
import { prismaAuditWriter, type AuditEventInput } from "../audit/service";
import type { AuditReasonCode } from "../../lib/audit";
import {
  buildConnectorState,
  deleteConnectorConfiguration,
  saveConnectorConfiguration,
} from "../connectors/configuration";
import { ConnectorError } from "../connectors/contracts";
import { connectorScopeInclude } from "../connectors/access";
import { replaceRememberedDirectory } from "../delegations/checks";
import { delegationState, withScopesLeft, type ResourceDelegation } from "../delegations/contracts";
import { takeHaltsOff } from "../delegations/halts";
import type { DefaultClientPolicy } from "../policy/client-policy";
import { modelAccessProblem } from "../policy/model-access";
import {
  clientPolicyAudit,
  deleteMachine,
  mutateEmailAssignment,
  mutateGroupAssignment,
  mutateResource,
  mutateScope,
  mutateSkill,
  reconcileMachine,
  type MutationActor,
  type SkillMetaInput,
  PrimitiveMutationError,
} from "../domain/primitive-mutations";

export class IacError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
export interface IacActor {
  clientId: string;
  keyId: string;
  keyThumbprint: string;
  requestId: string;
  correlationId?: string;
}

export async function getInstallationIdentity() {
  return db.installationIdentity.findUniqueOrThrow({ where: { id: "default" } });
}

export async function planIac(value: unknown, actor?: IacActor): Promise<IacPlan> {
  const manifest = parseDesiredState(value);
  const state = await db.$transaction((tx) => loadPlanningState({ tx, manifest }));
  const plan = createPlan(manifest, state);
  if (actor)
    await writeIacAudit(db, actor, "iac.plan.generated", manifest.workspace, {
      priorRevision: plan.revision,
      resultingRevision: plan.revision,
      configDigest: plan.configDigest,
      planDigest: plan.digest,
      actions: plan.actions,
    });
  return plan;
}

export async function applyIac(
  input: {
    manifest: unknown;
    plannedRevision: number;
    configDigest: string;
    planDigest: string;
    authorityConfirmation?: string | undefined;
    operationId: string;
  },
  actor: IacActor,
) {
  const manifest = parseDesiredState(input.manifest);
  try {
    assertDigest(input.configDigest, digest(manifest), "CONFIG_DIGEST_MISMATCH");
    const requestDigest = digest(input);
    const committed = await db.iacOperation.findUnique({ where: { id: input.operationId } });
    if (committed) {
      if (committed.requestDigest !== requestDigest)
        throw new IacError(
          "IDEMPOTENCY_CONFLICT",
          "Operation ID was used for a different request",
          409,
        );
      if (committed.status === "SUCCEEDED") return committed.resultSummary;
    }
    const preparedLogins = new Map<string, PreparedLoginProvider>();
    if (Object.keys(manifest.loginProviders ?? {}).length) {
      await assertCallerAuthorized(db, actor);
      const preflightPlan = createPlan(manifest, await loadPlanningState({ tx: db, manifest }));
      assertDigest(input.planDigest, preflightPlan.digest, "STALE_PLAN");
      if (preflightPlan.blockers.length)
        throw new IacError("PLAN_BLOCKED", "Plan contains blockers", 409, {
          blockers: preflightPlan.blockers,
        });
      assertAuthorityConfirmation(preflightPlan, input.authorityConfirmation);
      for (const config of Object.values(manifest.loginProviders ?? {})) {
        const row = await db.loginProvider.findUnique({ where: { id: config.id } });
        preparedLogins.set(config.id, await prepareLoginProviderConfiguration(config, row));
      }
    }
    return await retrySerializationFailure(() =>
      db.$transaction(
        async (tx) => {
          await lockIacConfiguration(tx);
          const prior = await tx.iacOperation.findUnique({ where: { id: input.operationId } });
          if (prior) {
            if (prior.requestDigest !== digest(input))
              throw new IacError(
                "IDEMPOTENCY_CONFLICT",
                "Operation ID was used for a different request",
                409,
              );
            if (prior.status === "SUCCEEDED") return prior.resultSummary;
            throw new IacError("OPERATION_IN_PROGRESS", "Operation has not completed", 409);
          }
          const workspace = await ensureWorkspace(tx, manifest, actor.clientId);
          if (workspace.revision !== input.plannedRevision)
            throw new IacError("STALE_REVISION", "Workspace revision changed", 409, {
              currentRevision: workspace.revision,
            });
          const freshPlan = createPlan(manifest, await loadPlanningState({ tx, manifest }));
          assertDigest(input.planDigest, freshPlan.digest, "STALE_PLAN");
          if (freshPlan.blockers.length)
            throw new IacError("PLAN_BLOCKED", "Plan contains blockers", 409, {
              blockers: freshPlan.blockers,
            });
          assertAuthorityConfirmation(freshPlan, input.authorityConfirmation);
          await assertCallerSafe(tx, manifest, freshPlan, actor);
          await assertFinalAdministratorSafe(tx, manifest);
          await assertFinalReferencesSafe(tx, manifest);
          await tx.iacOperation.create({
            data: {
              id: input.operationId,
              workspaceId: workspace.id,
              type: "APPLY",
              requestDigest: digest(input),
              priorRevision: workspace.revision,
            },
          });
          await executeDesiredState({ tx, manifest, actor, preparedLogins });
          // After the apply, so a resource the same manifest creates or deletes counts.
          const modelAccess = manifest.cli?.policy?.modelAccess;
          const problem = modelAccess && (await modelAccessProblem(tx, modelAccess));
          if (problem)
            throw new IacError("INVALID_CLIENT_POLICY", `cli.policy.modelAccess: ${problem}`, 409);
          const resultingRevision = workspace.revision + 1;
          const summary = {
            operationId: input.operationId,
            workspaceId: workspace.id,
            priorRevision: workspace.revision,
            resultingRevision,
            configDigest: freshPlan.configDigest,
            planDigest: freshPlan.digest,
            actions: freshPlan.actions.filter((action) => action.action !== "noop"),
          };
          await tx.iacWorkspace.update({
            where: { id: workspace.id },
            data: {
              revision: resultingRevision,
              lastConfigDigest: freshPlan.configDigest,
              lastActorId: actor.clientId,
            },
          });
          await tx.iacOperation.update({
            where: { id: input.operationId },
            data: {
              status: "SUCCEEDED",
              resultingRevision,
              resultSummary: JSON.parse(JSON.stringify(summary)) as Prisma.InputJsonObject,
            },
          });
          await writeIacAudit(tx, actor, "iac.apply.succeeded", workspace, summary);
          return summary;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  } catch (error) {
    const mapped = isSerializationFailure(error)
      ? new IacError(
          "CONFLICT",
          "A concurrent change conflicted with this apply. Apply again.",
          409,
        )
      : error instanceof LoginError || error instanceof AdminDomainError
        ? new IacError(error.code, error.message, 409)
        : error instanceof ConnectorError
          ? new IacError(error.code, error.message, error.status)
          : error instanceof PrimitiveMutationError
            ? new IacError(
                error.code,
                error.message,
                error.code === "NOT_FOUND" ? 404 : 409,
                error.details,
              )
            : error;
    await writeIacOutcomeAudit(db, actor, manifest.workspace, input, mapped);
    throw mapped;
  }
}

const isSerializationFailure = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034";

/** PostgreSQL rolls a serialization failure back completely, so the transaction can run again. */
async function retrySerializationFailure<T>(transaction: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction();
    } catch (error) {
      if (attempt === 3 || !isSerializationFailure(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 50 * attempt));
    }
  }
}

/** Applies the ordered declarative object graph, including connector dependency safety. */
async function executeDesiredState({
  tx,
  manifest,
  actor,
  preparedLogins,
}: {
  tx: Prisma.TransactionClient;
  manifest: DesiredState;
  actor: IacActor;
  preparedLogins: Map<string, PreparedLoginProvider>;
}) {
  const desired = desiredObjects(manifest);
  const desiredAddresses = new Set(desired.map((item) => item.address));
  const bindings = await tx.iacObjectBinding.findMany({
    where: { workspaceId: manifest.workspace.id },
  });
  await stageMcpRemovals(tx, bindings, desired, actor);
  const retiredGroupProviderIds: string[] = [];
  const replacementResources = new Set<string>();
  const replacementScopes = new Map<string, string>();
  for (const item of desired) {
    const binding = bindings.find((candidate) => candidate.address === item.address);
    if (!binding || fromDbKind(binding.kind) !== item.kind) continue;
    if (item.kind === "scope" && binding.scopeId && binding.naturalIdentity !== item.identity)
      replacementScopes.set(binding.naturalIdentity, item.identity);
    if (!binding.resourceId || item.kind !== "resource") continue;
    const current = await tx.downstreamResource.findUnique({ where: { id: binding.resourceId } });
    if (
      current &&
      (binding.naturalIdentity !== item.identity ||
        current.resourceIdentifier !==
          (item.state as { resourceIdentifier: string }).resourceIdentifier)
    )
      replacementResources.add(binding.naturalIdentity);
  }

  const replacedScopeIdentities = new Set([
    ...replacementScopes.keys(),
    ...replacementScopes.values(),
  ]);
  const withoutReplacedScopes = (keys: string[]) =>
    keys.filter((key) => !replacedScopeIdentities.has(key));

  const reconcileObject = async ({
    item,
    state = item.state,
  }: {
    item: (typeof desired)[number];
    state?: unknown;
  }) => {
    let existing = bindings.find((binding) => binding.address === item.address);
    let putHaltsBack: Awaited<ReturnType<typeof takeHaltsOff>> | undefined;
    const replaceGroupProvider =
      existing?.kind === "GROUP_PROVIDER" &&
      item.kind === "groupProvider" &&
      existing.naturalIdentity !== item.identity;
    if (
      existing &&
      (fromDbKind(existing.kind) !== item.kind || existing.naturalIdentity !== item.identity)
    ) {
      if (replaceGroupProvider) {
        // Keep the old provider until all desired assignments have moved to its replacement.
        if (existing.groupProviderId) retiredGroupProviderIds.push(existing.groupProviderId);
      } else {
        if (existing.machineClientId && item.kind === "machine")
          putHaltsBack = await takeHaltsOff(tx, { machineClientId: existing.machineClientId });
        if (existing.connectorId && item.kind === "connector")
          putHaltsBack = await takeHaltsOff(tx, { connectorId: existing.connectorId });
        await deleteBoundObject({ tx, binding: existing, actor: mutationActor(actor) });
        await tx.iacObjectBinding.delete({ where: { id: existing.id } });
        bindings.splice(bindings.indexOf(existing), 1);
        existing = undefined;
      }
    }
    const objectId = await upsertObject({
      tx,
      kind: item.kind,
      state: state as never,
      binding: replaceGroupProvider ? undefined : existing,
      actor,
      preparedLogins,
    });
    await putHaltsBack?.(
      item.kind === "connector" ? { connectorId: objectId } : { machineClientId: objectId },
    );
    if (replaceGroupProvider && existing?.groupProviderId)
      await replaceRememberedDirectory(tx, existing.groupProviderId, objectId);
    const target = {
      ...bindingTarget({ kind: item.kind, id: objectId }),
      naturalIdentity: item.identity,
    };
    if (existing) {
      await tx.iacObjectBinding.update({ where: { id: existing.id }, data: target });
      Object.assign(existing, target);
    } else {
      const created = await tx.iacObjectBinding.create({
        data: {
          workspaceId: manifest.workspace.id,
          address: item.address,
          kind: toDbKind(item.kind),
          ...target,
        },
      });
      bindings.push(created);
    }
  };

  // Establish desired primitives and stage relation removals before deleting
  // anything they formerly referenced. Replacements are then created and all
  // desired relations are reconnected before commit.
  for (const kind of [
    "scope",
    "connector",
    "groupProvider",
    "loginProvider",
    "sharedConnection",
    "resource",
    "machine",
    "emailAssignment",
    "groupAssignment",
    "skill",
  ] as const)
    for (const item of desired
      .filter((candidate) => candidate.kind === kind)
      .sort((a, b) =>
        kind === "loginProvider" || kind === "connector"
          ? Number((b.state as any).enabled) - Number((a.state as any).enabled)
          : 0,
      )) {
      if (
        (kind === "scope" &&
          replacementScopes.has(
            (bindings.find((b) => b.address === item.address)?.naturalIdentity)!,
          )) ||
        (kind === "resource" &&
          replacementResources.has(
            (bindings.find((b) => b.address === item.address)?.naturalIdentity)!,
          ))
      )
        continue;
      if (
        kind === "sharedConnection" &&
        (item.state as { useScopes: string[] }).useScopes.some((key) =>
          replacedScopeIdentities.has(key),
        )
      ) {
        // Stage links directly: the public mutation must always require a nonempty, valid scope list.
        const binding = bindings.find((candidate) => candidate.address === item.address);
        if (binding?.sharedConnectionId)
          await tx.connectionUseScope.deleteMany({
            where: { connectionId: binding.sharedConnectionId },
          });
      } else if (kind === "connector" && replacementScopes.size) {
        const state = item.state as { requiredScopes: string[] };
        await reconcileObject({
          item,
          state: {
            ...(item.state as object),
            requiredScopes: withoutReplacedScopes(state.requiredScopes),
          },
        });
      } else if (kind === "resource" && replacementScopes.size) {
        const state = item.state as { scopes: string[]; delegation?: ResourceDelegation };
        const { delegation } = state;
        await reconcileObject({
          item,
          state: {
            ...(item.state as object),
            scopes: withoutReplacedScopes(state.scopes),
            delegation:
              delegation && withScopesLeft(delegation, (key) => !replacedScopeIdentities.has(key)),
          },
        });
      } else if (kind === "machine" && (replacementResources.size || replacementScopes.size)) {
        const state = item.state as { resources: string[]; scopes: string[] };
        await reconcileObject({
          item,
          state: {
            ...(item.state as object),
            resources: state.resources.filter((key) => !replacementResources.has(key)),
            scopes: withoutReplacedScopes(state.scopes),
          },
        });
      } else if (kind === "skill" && (replacementScopes.size || replacementResources.size)) {
        const state = item.state as { requiredScopes: string[]; mcpDependencies?: unknown };
        await reconcileObject({
          item,
          state: {
            ...(item.state as object),
            requiredScopes: withoutReplacedScopes(state.requiredScopes),
            mcpDependencies: skillMcpDependenciesSchema
              .parse(state.mcpDependencies ?? [])
              .filter(
                (dep) =>
                  !(
                    "kind" in dep &&
                    dep.kind === "resource" &&
                    replacementResources.has(dep.resourceKey)
                  ),
              ),
          },
        });
      } else if (
        (kind === "emailAssignment" || kind === "groupAssignment") &&
        replacementScopes.size
      ) {
        const state = item.state as { scopes: string[] };
        const scopes = withoutReplacedScopes(state.scopes);
        if (scopes.length)
          await reconcileObject({ item, state: { ...(item.state as object), scopes } });
        else {
          const binding = bindings.find((candidate) => candidate.address === item.address);
          if (binding?.emailAssignmentId)
            await tx.emailScopeGrant.deleteMany({
              where: { assignmentId: binding.emailAssignmentId },
            });
          if (binding?.groupAssignmentId)
            await tx.groupScopeGrant.deleteMany({
              where: { assignmentId: binding.groupAssignmentId },
            });
        }
      } else await reconcileObject({ item });
    }

  for (const binding of bindings
    .filter((item) => !desiredAddresses.has(item.address))
    .sort(compareBindingDeletes)) {
    await deleteBoundObject({ tx, binding, actor: mutationActor(actor) });
    await tx.iacObjectBinding.delete({ where: { id: binding.id } });
  }

  for (const kind of ["scope", "resource"] as const)
    for (const item of desired.filter((candidate) => candidate.kind === kind)) {
      const binding = bindings.find((candidate) => candidate.address === item.address)!;
      const replacement =
        kind === "scope"
          ? replacementScopes.has(binding.naturalIdentity)
          : replacementResources.has(binding.naturalIdentity);
      if (!replacement) continue;
      const replaced = binding.scopeId
        ? { scopeId: binding.scopeId }
        : { resourceId: binding.resourceId! };
      const putHaltsBack = await takeHaltsOff(tx, replaced);
      await deleteBoundObject({ tx, binding, actor: mutationActor(actor) });
      const objectId = await upsertObject({
        tx,
        kind,
        state: item.state as never,
        binding: { ...binding, ...nullBindingTarget(kind) },
        actor,
      });
      await putHaltsBack(kind === "scope" ? { scopeId: objectId } : { resourceId: objectId });
      const data = {
        kind: toDbKind(kind),
        naturalIdentity: item.identity,
        ...nullBindingTarget(kind),
        ...bindingTarget({ kind, id: objectId }),
      };
      await tx.iacObjectBinding.update({ where: { id: binding.id }, data });
      Object.assign(binding, data);
    }
  if (manifest.cli) {
    const current = await tx.cliSettings.findUniqueOrThrow({ where: { id: "default" } });
    const darkLogoUrl = manifest.cli.darkLogoUrl ?? current.darkLogoUrl;
    const policyChanged =
      manifest.cli.policy !== undefined &&
      canonicalJson(current.policy) !== canonicalJson(manifest.cli.policy);
    if (
      current.logoUrl !== manifest.cli.logoUrl ||
      current.darkLogoUrl !== darkLogoUrl ||
      policyChanged
    )
      await tx.cliSettings.update({
        where: { id: current.id },
        data: {
          logoUrl: manifest.cli.logoUrl,
          darkLogoUrl,
          ...(policyChanged ? { policy: manifest.cli.policy ?? Prisma.DbNull } : {}),
          version: { increment: 1 },
          updatedBy: actor.clientId,
        },
      });
    if (policyChanged)
      await clientPolicyAudit(
        tx,
        mutationActor(actor),
        { kind: "default" },
        current.policy as DefaultClientPolicy | null,
        manifest.cli.policy ?? null,
      );
  }

  if (replacementResources.size || replacementScopes.size)
    for (const kind of [
      "connector",
      "sharedConnection",
      "resource",
      "machine",
      "emailAssignment",
      "groupAssignment",
      "skill",
    ] as const)
      for (const item of desired.filter((candidate) => candidate.kind === kind))
        await reconcileObject({ item });

  for (const id of retiredGroupProviderIds) {
    const provider = await tx.groupProvider.findUniqueOrThrow({ where: { id } });
    await removeGroupProviderConfiguration(
      tx,
      { id, expectedVersion: provider.version },
      mutationActor(actor),
    );
  }
}

/** Remove outgoing references within the same transaction before disabling/replacing targets.
 * Existing admin fields are preserved; the final skill write still goes through mutateSkill.
 */
async function stageMcpRemovals(
  tx: Prisma.TransactionClient,
  bindings: Prisma.IacObjectBindingGetPayload<{}>[],
  desired: ReturnType<typeof desiredObjects>,
  actor: IacActor,
) {
  const desiredByAddress = new Map(desired.map((item) => [item.address, item]));
  const retiringTypes = new Set<string>();
  for (const binding of bindings.filter((item) => item.connectorId)) {
    const connector = await tx.connector.findUnique({ where: { id: binding.connectorId! } });
    const next = desiredByAddress.get(binding.address);
    if (
      connector?.enabled &&
      (!next || next.identity !== connector.key || !(next.state as { enabled: boolean }).enabled)
    )
      retiringTypes.add(connector.providerType);
  }
  const replacingResources = new Set<string>();
  for (const binding of bindings.filter((item) => item.resourceId)) {
    const resource = await tx.downstreamResource.findUnique({ where: { id: binding.resourceId! } });
    const next = desiredByAddress.get(binding.address);
    if (
      resource &&
      next &&
      (next.identity !== resource.key ||
        (next.state as { resourceIdentifier: string }).resourceIdentifier !==
          resource.resourceIdentifier)
    )
      replacingResources.add(resource.key);
  }
  for (const binding of bindings.filter((b) => b.skillId)) {
    const current = await tx.skill.findUnique({ where: { id: binding.skillId! } });
    if (!current) continue;
    const previous = skillMcpDependenciesSchema.parse(current.mcpDependencies);
    const next = desiredByAddress.get(binding.address);
    const desiredDeps = skillMcpDependenciesSchema.parse(
      next?.kind === "skill" ? ((next.state as any).mcpDependencies ?? []) : [],
    );
    const kept = previous.filter(
      (dep) =>
        !(
          "kind" in dep &&
          (dep.kind === "connector"
            ? retiringTypes.has(dep.connectorType)
            : replacingResources.has(dep.resourceKey))
        ) && desiredDeps.some((desired) => mcpDependencyKey(desired) === mcpDependencyKey(dep)),
    );
    if (kept.length === previous.length) continue;
    await mutateSkill(
      tx,
      {
        action: "update",
        id: current.id,
        expectedVersion: current.version,
        title: current.title,
        content: current.content,
        visibility: current.visibility,
        requiredScopes: current.requiredScopes,
        meta: current.meta === null ? undefined : (current.meta as SkillMetaInput),
        lastUpdatedAt: current.lastUpdatedAt ?? undefined,
        mcpDependencies: kept,
      },
      mutationActor(actor),
    );
  }
}

/** Upserts one manifest object through the product-specific mutation path used by IaC apply. */
async function upsertObject({
  tx,
  kind,
  state,
  binding,
  actor,
  preparedLogins,
}: {
  tx: Prisma.TransactionClient;
  kind: ReturnType<typeof desiredObjects>[number]["kind"];
  state: any;
  binding: any;
  actor: IacActor;
  preparedLogins?: Map<string, PreparedLoginProvider>;
}): Promise<string> {
  const mutation = mutationActor(actor);
  const connectorActor = {
    id: actor.clientId,
    requestId: actor.requestId,
    type: "machine" as const,
  };
  if (kind === "sharedConnection") {
    const current = binding?.sharedConnectionId
      ? await tx.connection.findUnique({ where: { id: binding.sharedConnectionId } })
      : null;
    return (
      await saveSharedConnectionConfiguration({
        tx,
        value: state,
        ...(current ? { id: current.id } : {}),
        expectedVersion: current?.version ?? null,
        actor: connectorActor,
      })
    ).id;
  }
  if (kind === "groupProvider") {
    const current = binding?.groupProviderId
      ? await tx.groupProvider.findUnique({ where: { id: binding.groupProviderId } })
      : null;
    return (
      await saveGroupProviderConfiguration(
        tx,
        {
          value: state,
          ...(current ? { id: current.id } : {}),
          expectedVersion: current?.version ?? null,
        },
        mutation,
      )
    ).id;
  }
  if (kind === "loginProvider") {
    const prepared = preparedLogins?.get(state.id);
    if (!prepared)
      throw new IacError("PREFLIGHT_REQUIRED", "Login provider preflight is required", 409);
    return (
      await saveLoginProviderConfiguration(tx, prepared, mutation, {
        authority: true,
        allowLastDisable: false,
      })
    ).id;
  }
  if (kind === "connector") {
    const current = binding?.connectorId
      ? await tx.connector.findUnique({ where: { id: binding.connectorId } })
      : null;
    if (!current && (await tx.connector.findUnique({ where: { key: state.key } })))
      throw new IacError("MANUAL_COLLISION", `${state.key} must be imported`, 409);
    return (
      await saveConnectorConfiguration({
        tx,
        value: state,
        id: current?.id,
        expectedVersion: current?.version ?? null,
        actor: connectorActor,
      })
    ).id;
  }
  if (kind === "scope") {
    const current = binding?.scopeId
      ? await tx.scope.findUnique({ where: { id: binding.scopeId } })
      : null;
    if (!current && (await tx.scope.findUnique({ where: { key: state.key } })))
      throw new IacError("MANUAL_COLLISION", `${state.key} must be imported`, 409);
    return (
      await mutateScope({
        tx,
        input: current
          ? {
              action: "update",
              id: current.id,
              description: state.description,
              expectedVersion: current.version,
            }
          : { action: "create", key: state.key, description: state.description },
        actor: mutation,
      })
    ).id;
  }
  if (kind === "resource") {
    const current = binding?.resourceId
      ? await tx.downstreamResource.findUnique({ where: { id: binding.resourceId } })
      : null;
    if (!current && (await tx.downstreamResource.findUnique({ where: { key: state.key } })))
      throw new IacError("MANUAL_COLLISION", `${state.key} must be imported`, 409);
    const common = {
      name: state.name,
      authorizationServer: state.authorizationServer,
      downstreamClientId: state.downstreamClientId,
      enabled: state.enabled,
      skillDiscoveryEnabled: state.skillDiscoveryEnabled,
      agentDiscoveryEnabled: state.agentDiscoveryEnabled === true,
      appDiscoveryEnabled: state.appDiscoveryEnabled === true,
      automationDiscoveryEnabled: state.automationDiscoveryEnabled === true,
      scopeKeys: state.scopes,
      requestPrefixes: state.requestPrefixes,
      // The manifest is the only place that opens rights for agents, so leaving them out closes them.
      delegation: state.delegation ?? null,
    };
    return (
      await mutateResource(
        tx,
        current
          ? { action: "update", id: current.id, expectedVersion: current.version, ...common }
          : {
              action: "create",
              key: state.key,
              resourceIdentifier: state.resourceIdentifier,
              ...common,
            },
        mutation,
      )
    ).id;
  }
  if (kind === "skill") {
    const current = binding?.skillId
      ? await tx.skill.findUnique({ where: { id: binding.skillId } })
      : null;
    if (!current && (await tx.skill.findUnique({ where: { slug: state.slug } })))
      throw new IacError("MANUAL_COLLISION", `${state.slug} must be imported`, 409);
    return (
      await mutateSkill(
        tx,
        current
          ? {
              action: "update",
              id: current.id,
              expectedVersion: current.version,
              title: state.title,
              content: state.content,
              requiredScopes: state.requiredScopes,
              mcpDependencies: state.mcpDependencies ?? [],
              visibility: state.visibility,
              meta: state.meta,
              lastUpdatedAt: state.lastUpdatedAt,
            }
          : {
              action: "create",
              slug: state.slug,
              title: state.title,
              content: state.content,
              requiredScopes: state.requiredScopes,
              mcpDependencies: state.mcpDependencies ?? [],
              visibility: state.visibility,
              meta: state.meta,
              lastUpdatedAt: state.lastUpdatedAt,
            },
        mutation,
      )
    ).id;
  }
  if (kind === "emailAssignment") {
    const current = binding?.emailAssignmentId
      ? await tx.emailScopeAssignment.findUnique({ where: { id: binding.emailAssignmentId } })
      : null;
    if (
      !current &&
      (await tx.emailScopeAssignment.findUnique({ where: { normalizedEmail: state.email } }))
    )
      throw new IacError("MANUAL_COLLISION", `${state.email} must be imported`, 409);
    const assignment = await mutateEmailAssignment(
      tx,
      { email: state.email, scopeKeys: state.scopes, expectedVersion: current?.version ?? null },
      mutation,
    );
    if (!assignment)
      throw new IacError("INVALID_ASSIGNMENT", "An IaC assignment must contain a scope");
    return assignment.id;
  }
  if (kind === "groupAssignment") {
    const current = binding?.groupAssignmentId
      ? await tx.groupScopeAssignment.findUnique({ where: { id: binding.groupAssignmentId } })
      : null;
    if (current)
      return (
        await mutateGroupAssignment(
          tx,
          {
            action: "update",
            id: current.id,
            scopeKeys: state.scopes,
            expectedVersion: current.version,
            // IaC is declarative: a group without `policy` has none.
            policy: state.policy ?? null,
          },
          mutation,
        )
      ).id;
    return (
      await mutateGroupAssignment(
        tx,
        {
          action: "create",
          providerKey: state.provider,
          groupId: state.groupId,
          scopeKeys: state.scopes,
          policy: state.policy ?? null,
        },
        mutation,
      )
    ).id;
  }
  const current = binding?.machineClientId
    ? await tx.machineClient.findUnique({ where: { id: binding.machineClientId } })
    : null;
  if (!current && (await tx.machineClient.findUnique({ where: { clientId: state.clientId } })))
    throw new IacError("MANUAL_COLLISION", `${state.clientId} must be imported`, 409);
  return (
    await reconcileMachine(
      tx,
      {
        ...(current ? { id: current.id } : {}),
        clientId: state.clientId,
        ...(state.federationSubject !== undefined
          ? { federationSubject: state.federationSubject }
          : {}),
        name: state.name,
        enabled: state.enabled,
        resourceKeys: state.resources,
        scopeKeys: state.scopes,
        publicKeys: state.publicKeys,
        expectedVersion: current?.version ?? null,
      },
      mutation,
    )
  ).id;
}

export async function importIac(
  input: {
    workspace: DesiredState["workspace"];
    kind: string;
    identity: string;
    address: string;
    operationId: string;
  },
  actor: IacActor,
) {
  if (input.kind === "scope" && SYSTEM_SCOPE_DEFINITIONS.some(({ key }) => key === input.identity))
    throw new IacError("SYSTEM_SCOPE", "System scopes cannot be imported");
  return db.$transaction(
    async (tx) => {
      await lockIacConfiguration(tx);
      await assertCallerAuthorized(tx, actor);
      const manifest = parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace: input.workspace,
      });
      const workspace = await ensureWorkspace(tx, manifest, actor.clientId);
      const replay = await beginOperation(tx, workspace, "IMPORT", input);
      if (replay) return replay;
      const found = await findNatural({ tx, kind: input.kind, identity: input.identity });
      if (!found) throw new IacError("NOT_FOUND", "Primitive not found", 404);
      if (found.owned)
        throw new IacError("OWNED", "Primitive is already owned", 409, {
          ownerWorkspaceId: found.owned,
        });
      await tx.iacObjectBinding.create({
        data: {
          workspaceId: workspace.id,
          address: input.address,
          kind: toDbKind(input.kind as any),
          naturalIdentity: input.identity,
          ...bindingTarget({ kind: input.kind as any, id: found.id }),
        },
      });
      const updated = await tx.iacWorkspace.update({
        where: { id: workspace.id },
        data: { revision: { increment: 1 }, lastActorId: actor.clientId },
      });
      const result = {
        workspaceId: workspace.id,
        address: input.address,
        objectId: found.id,
        state: found.state,
        revision: updated.revision,
      };
      await completeOperation(tx, input.operationId, updated.revision, result);
      await writeIacAudit(
        tx,
        actor,
        "iac.object.imported",
        workspace,
        lifecycleSummary(workspace.revision, updated.revision, input.address),
      );
      return result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}
export async function unmanageIac(
  input: {
    workspaceId: string;
    address: string;
    manifest: unknown;
    configDigest: string;
    operationId: string;
  },
  actor: IacActor,
) {
  const manifest = parseDesiredState(input.manifest);
  assertDigest(input.configDigest, digest(manifest), "CONFIG_DIGEST_MISMATCH");
  if (manifest.workspace.id !== input.workspaceId)
    throw new IacError("WORKSPACE_MISMATCH", "Workspace identity does not match", 409);
  return db.$transaction(
    async (tx) => {
      await lockIacConfiguration(tx);
      await assertCallerAuthorized(tx, actor);
      const workspaceBefore = await tx.iacWorkspace.findUnique({
        where: { id: input.workspaceId },
      });
      if (!workspaceBefore) throw new IacError("NOT_FOUND", "Workspace not found", 404);
      if (
        workspaceBefore.name !== manifest.workspace.name ||
        workspaceBefore.issuer !== manifest.workspace.issuer
      )
        throw new IacError("WORKSPACE_MISMATCH", "Workspace identity does not match", 409);
      if (desiredObjects(manifest).some(({ address }) => address === input.address))
        throw new IacError(
          "DECLARATION_PRESENT",
          "Remove the declaration before unmanaging it",
          409,
        );
      const replay = await beginOperation(tx, workspaceBefore, "UNMANAGE", input);
      if (replay) return replay;
      const binding = await tx.iacObjectBinding.findUnique({
        where: { workspaceId_address: { workspaceId: input.workspaceId, address: input.address } },
      });
      if (!binding) throw new IacError("NOT_FOUND", "Binding not found", 404);
      await tx.iacObjectBinding.delete({ where: { id: binding.id } });
      const workspace = await tx.iacWorkspace.update({
        where: { id: input.workspaceId },
        data: { revision: { increment: 1 }, lastActorId: actor.clientId },
      });
      const result = {
        workspaceId: workspace.id,
        address: input.address,
        revision: workspace.revision,
      };
      await completeOperation(tx, input.operationId, workspace.revision, result);
      await writeIacAudit(
        tx,
        actor,
        "iac.object.unmanaged",
        workspace,
        lifecycleSummary(workspaceBefore.revision, workspace.revision, input.address),
      );
      return result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}
export async function moveIacState(
  input: { workspaceId: string; from: string; to: string; operationId: string },
  actor: IacActor,
) {
  return db.$transaction(
    async (tx) => {
      await lockIacConfiguration(tx);
      await assertCallerAuthorized(tx, actor);
      const workspaceBefore = await tx.iacWorkspace.findUnique({
        where: { id: input.workspaceId },
      });
      if (!workspaceBefore) throw new IacError("NOT_FOUND", "Workspace not found", 404);
      const replay = await beginOperation(tx, workspaceBefore, "STATE_MOVE", input);
      if (replay) return replay;
      const [binding, destination] = await Promise.all([
        tx.iacObjectBinding.findUnique({
          where: { workspaceId_address: { workspaceId: input.workspaceId, address: input.from } },
        }),
        tx.iacObjectBinding.findUnique({
          where: { workspaceId_address: { workspaceId: input.workspaceId, address: input.to } },
        }),
      ]);
      if (!binding) throw new IacError("NOT_FOUND", "Binding not found", 404);
      if (destination) throw new IacError("ADDRESS_EXISTS", "Destination address exists", 409);
      if (input.from.split(".", 1)[0] !== input.to.split(".", 1)[0])
        throw new IacError("KIND_MISMATCH", "State moves must keep the same primitive kind", 409);
      await tx.iacObjectBinding.update({ where: { id: binding.id }, data: { address: input.to } });
      const workspace = await tx.iacWorkspace.update({
        where: { id: input.workspaceId },
        data: { revision: { increment: 1 }, lastActorId: actor.clientId },
      });
      const result = {
        workspaceId: workspace.id,
        from: input.from,
        to: input.to,
        revision: workspace.revision,
      };
      await completeOperation(tx, input.operationId, workspace.revision, result);
      await writeIacAudit(
        tx,
        actor,
        "iac.state.moved",
        workspace,
        lifecycleSummary(workspaceBefore.revision, workspace.revision, input.to),
      );
      return result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}
export async function getIacState(workspaceId: string) {
  const workspace = await db.iacWorkspace.findUnique({
    where: { id: workspaceId },
    include: { bindings: { orderBy: { address: "asc" } } },
  });
  if (!workspace) throw new IacError("NOT_FOUND", "Workspace not found", 404);
  return {
    workspace: {
      id: workspace.id,
      name: workspace.name,
      issuer: workspace.issuer,
      revision: workspace.revision,
      lastConfigDigest: workspace.lastConfigDigest,
      updatedAt: workspace.updatedAt.toISOString(),
    },
    objects: await Promise.all(
      workspace.bindings.map(async (item) => {
        const objectId =
          item.scopeId ??
          item.resourceId ??
          item.machineClientId ??
          item.emailAssignmentId ??
          item.groupAssignmentId ??
          item.skillId ??
          item.connectorId ??
          item.sharedConnectionId ??
          item.groupProviderId ??
          item.loginProviderId;
        return {
          address: item.address,
          kind: fromDbKind(item.kind),
          identity: item.naturalIdentity,
          objectId,
          observedVersion: objectId ? await observedVersion(db, item) : 0,
          tombstone: !objectId,
        };
      }),
    ),
  };
}

async function beginOperation(
  tx: Prisma.TransactionClient,
  workspace: { id: string; revision: number },
  type: "IMPORT" | "UNMANAGE" | "STATE_MOVE",
  input: { operationId: string },
): Promise<any | null> {
  const requestDigest = digest(input);
  const prior = await tx.iacOperation.findUnique({ where: { id: input.operationId } });
  if (prior) {
    if (
      prior.workspaceId !== workspace.id ||
      prior.type !== type ||
      prior.requestDigest !== requestDigest
    )
      throw new IacError(
        "IDEMPOTENCY_CONFLICT",
        "Operation ID was used for a different request",
        409,
      );
    if (prior.status === "SUCCEEDED") return prior.resultSummary;
    throw new IacError("OPERATION_IN_PROGRESS", "Operation has not completed", 409);
  }
  await tx.iacOperation.create({
    data: {
      id: input.operationId,
      workspaceId: workspace.id,
      type,
      requestDigest,
      priorRevision: workspace.revision,
    },
  });
  return null;
}

async function completeOperation(
  tx: Prisma.TransactionClient,
  operationId: string,
  revision: number,
  result: Record<string, unknown>,
) {
  await tx.iacOperation.update({
    where: { id: operationId },
    data: {
      status: "SUCCEEDED",
      resultingRevision: revision,
      resultSummary: JSON.parse(JSON.stringify(result)) as Prisma.InputJsonObject,
    },
  });
}

function lifecycleSummary(priorRevision: number, resultingRevision: number, address: string) {
  return { priorRevision, resultingRevision, actions: [{ address }] };
}

async function observedVersion(client: typeof db, binding: any): Promise<number> {
  if (binding.connectorId)
    return (
      await client.connector.findUniqueOrThrow({
        where: { id: binding.connectorId },
        select: { version: true },
      })
    ).version;
  if (binding.sharedConnectionId)
    return (
      await client.connection.findUniqueOrThrow({
        where: { id: binding.sharedConnectionId },
        select: { version: true },
      })
    ).version;
  if (binding.groupProviderId)
    return (
      await client.groupProvider.findUniqueOrThrow({
        where: { id: binding.groupProviderId },
        select: { version: true },
      })
    ).version;
  if (binding.loginProviderId)
    return (
      await client.loginProvider.findUniqueOrThrow({
        where: { id: binding.loginProviderId },
        select: { version: true },
      })
    ).version;
  if (binding.scopeId)
    return (
      await client.scope.findUniqueOrThrow({
        where: { id: binding.scopeId },
        select: { version: true },
      })
    ).version;
  if (binding.resourceId)
    return (
      await client.downstreamResource.findUniqueOrThrow({
        where: { id: binding.resourceId },
        select: { version: true },
      })
    ).version;
  if (binding.machineClientId)
    return (
      await client.machineClient.findUniqueOrThrow({
        where: { id: binding.machineClientId },
        select: { version: true },
      })
    ).version;
  if (binding.emailAssignmentId)
    return (
      await client.emailScopeAssignment.findUniqueOrThrow({
        where: { id: binding.emailAssignmentId },
        select: { version: true },
      })
    ).version;
  if (binding.groupAssignmentId)
    return (
      await client.groupScopeAssignment.findUniqueOrThrow({
        where: { id: binding.groupAssignmentId },
        select: { version: true },
      })
    ).version;
  if (binding.skillId)
    return (
      await client.skill.findUniqueOrThrow({
        where: { id: binding.skillId },
        select: { version: true },
      })
    ).version;
  return 0;
}

async function ensureWorkspace(
  tx: Prisma.TransactionClient,
  manifest: DesiredState,
  actorId: string,
) {
  const current = await tx.iacWorkspace.findUnique({ where: { id: manifest.workspace.id } });
  if (
    current &&
    (current.issuer !== manifest.workspace.issuer || current.name !== manifest.workspace.name)
  )
    throw new IacError("WORKSPACE_MISMATCH", "Workspace identity does not match", 409);
  return (
    current ?? tx.iacWorkspace.create({ data: { ...manifest.workspace, lastActorId: actorId } })
  );
}
function mutationActor(actor: IacActor): MutationActor {
  return {
    type: "machine",
    id: actor.clientId,
    requestId: actor.requestId,
    ...(actor.correlationId ? { correlationId: actor.correlationId } : {}),
    source: "weldall_up",
  };
}
async function assertCallerSafe(
  tx: Prisma.TransactionClient,
  manifest: DesiredState,
  plan: IacPlan,
  actor: IacActor,
) {
  const desired = Object.values(manifest.machines).find(
    (machine) => machine.clientId === actor.clientId,
  );
  // A caller need not be owned by this workspace. Only validate desired final
  // state when this snapshot actually manages that machine.
  if (
    desired &&
    (!desired.enabled ||
      !desired.scopes.includes(IAC_SCOPE_KEY) ||
      !(actor.keyId in desired.publicKeys))
  )
    throw new IacError(
      "CALLER_SELF_PROTECTION",
      "Apply would remove the caller's active IaC authorization",
      409,
    );
  const destructiveAddresses = plan.actions
    .filter(
      (item) => item.kind === "machine" && (item.action === "delete" || item.action === "replace"),
    )
    .map((item) => item.address);
  const destructiveBindings = destructiveAddresses.length
    ? await tx.iacObjectBinding.findMany({
        where: {
          workspaceId: manifest.workspace.id,
          address: { in: destructiveAddresses },
          machineClientId: { not: null },
        },
        include: { machineClient: { select: { clientId: true } } },
      })
    : [];
  if (
    destructiveBindings.some(({ machineClient }) => machineClient?.clientId === actor.clientId) ||
    plan.actions.some(
      (item) =>
        item.kind === "machine" &&
        item.identity === actor.clientId &&
        (item.action === "delete" ||
          item.action === "replace" ||
          (item.action === "revoke_key" && item.keyId === actor.keyId)),
    )
  )
    throw new IacError(
      "CALLER_SELF_PROTECTION",
      "Apply would remove the caller's active IaC authorization",
      409,
    );
  await assertCallerAuthorized(tx, actor);
}

async function assertCallerAuthorized(tx: Prisma.TransactionClient, actor: IacActor) {
  const live = await tx.machineClient.findUnique({
    where: { clientId: actor.clientId },
    include: { keys: true, allowedScopes: { include: { scope: true } } },
  });
  if (
    !live?.enabled ||
    live.deactivatedAt ||
    !live.keys.some(
      (key) => key.kid === actor.keyId && key.thumbprint === actor.keyThumbprint && !key.revokedAt,
    ) ||
    !live.allowedScopes.some(({ scope }) => scope.key === IAC_SCOPE_KEY)
  )
    throw new IacError("AUTHORIZATION_REVOKED", "Machine authorization is no longer active", 401);
}
async function assertFinalReferencesSafe(tx: Prisma.TransactionClient, manifest: DesiredState) {
  const deletingScopeKeys = new Set(
    (
      await tx.iacObjectBinding.findMany({
        where: { workspaceId: manifest.workspace.id, kind: "SCOPE" },
        select: { address: true, naturalIdentity: true },
      })
    )
      .filter((binding) => {
        const desired = manifest.scopes[binding.address.slice("scope.".length)];
        return !desired || desired.key !== binding.naturalIdentity;
      })
      .map((binding) => binding.naturalIdentity),
  );
  if (!deletingScopeKeys.size) return;
  for (const resource of Object.values(manifest.resources))
    if (resource.scopes.some((key) => deletingScopeKeys.has(key)))
      throw new IacError(
        "PLAN_BLOCKED",
        `Resource ${resource.key} still references a deleted scope`,
        409,
      );
  for (const machine of Object.values(manifest.machines))
    if (machine.scopes.some((key) => deletingScopeKeys.has(key)))
      throw new IacError(
        "PLAN_BLOCKED",
        `Machine ${machine.clientId} still references a deleted scope`,
        409,
      );
  for (const skill of Object.values(manifest.skills))
    if (skill.requiredScopes.some((key) => deletingScopeKeys.has(key)))
      throw new IacError(
        "PLAN_BLOCKED",
        `Skill ${skill.slug} still references a deleted scope`,
        409,
      );
  for (const assignment of Object.values(manifest.emailAssignments))
    if (assignment.scopes.some((key) => deletingScopeKeys.has(key)))
      throw new IacError(
        "PLAN_BLOCKED",
        `Email assignment ${assignment.email} still references a deleted scope`,
        409,
      );
  for (const assignment of Object.values(manifest.groupAssignments))
    if (assignment.scopes.some((key) => deletingScopeKeys.has(key)))
      throw new IacError(
        "PLAN_BLOCKED",
        `Group assignment ${assignment.provider}:${assignment.groupId} still references a deleted scope`,
        409,
      );
}

async function assertFinalAdministratorSafe(tx: Prisma.TransactionClient, manifest: DesiredState) {
  const [users, assignments, bindings] = await Promise.all([
    tx.user.findMany({ where: { emailVerified: true }, select: { email: true } }),
    tx.emailScopeAssignment.findMany({
      where: { grants: { some: { scope: { key: "weldall:administer" } } } },
      select: { id: true, normalizedEmail: true },
    }),
    tx.iacObjectBinding.findMany({
      where: { workspaceId: manifest.workspace.id, kind: "EMAIL_ASSIGNMENT" },
      select: { emailAssignmentId: true, address: true },
    }),
  ]);
  const verified = new Set(users.map(({ email }) => email.trim().toLowerCase()));
  const finalAdmins = new Set(assignments.map(({ normalizedEmail }) => normalizedEmail));
  const desiredByAddress = new Map(
    Object.entries(manifest.emailAssignments).map(([name, item]) => [
      `emailAssignment.${name}`,
      item,
    ]),
  );
  for (const binding of bindings) {
    const current = assignments.find(({ id }) => id === binding.emailAssignmentId);
    if (current) finalAdmins.delete(current.normalizedEmail);
    const desired = desiredByAddress.get(binding.address);
    if (desired?.scopes.includes("weldall:administer")) finalAdmins.add(desired.email);
  }
  for (const [address, desired] of desiredByAddress) {
    if (
      !bindings.some((binding) => binding.address === address) &&
      desired.scopes.includes("weldall:administer")
    )
      finalAdmins.add(desired.email);
  }
  if (![...finalAdmins].some((email) => verified.has(email)))
    throw new IacError("LAST_ADMIN", "The last verified administrator cannot be removed", 409);
}

/** Deletes one IaC-bound product object through its domain mutation and audit path. */
async function deleteBoundObject({
  tx,
  binding,
  actor,
}: {
  tx: Prisma.TransactionClient;
  binding: any;
  actor: MutationActor;
}) {
  if (binding.sharedConnectionId) {
    await deleteConnectionState({
      tx,
      target: { connectionId: binding.sharedConnectionId },
      actor,
    });
  } else if (binding.groupProviderId) {
    const current = await tx.groupProvider.findUniqueOrThrow({
      where: { id: binding.groupProviderId },
    });
    await removeGroupProviderConfiguration(
      tx,
      { id: current.id, expectedVersion: current.version },
      actor,
    );
  } else if (binding.loginProviderId) {
    await deleteLoginProviderConfiguration(tx, binding.loginProviderId, actor);
  } else if (binding.connectorId) {
    if (await tx.connection.count({ where: { connectorId: binding.connectorId } }))
      throw new IacError(
        "EXTERNAL_REFERENCE",
        "Remove dependent connections explicitly before deleting a connector",
        409,
      );
    const current = await tx.connector.findUniqueOrThrow({ where: { id: binding.connectorId } });
    await deleteConnectorConfiguration({
      tx,
      id: current.id,
      version: current.version,
      actor,
    });
  } else if (binding.scopeId) {
    const current = await tx.scope.findUniqueOrThrow({ where: { id: binding.scopeId } });
    await mutateScope({
      tx,
      input: { action: "delete", id: current.id, expectedVersion: current.version },
      actor,
    });
  } else if (binding.resourceId) {
    const current = await tx.downstreamResource.findUniqueOrThrow({
      where: { id: binding.resourceId },
    });
    await mutateResource(
      tx,
      { action: "delete", id: current.id, expectedVersion: current.version },
      actor,
    );
  } else if (binding.machineClientId) {
    const current = await tx.machineClient.findUniqueOrThrow({
      where: { id: binding.machineClientId },
    });
    await deleteMachine(tx, { id: current.id, expectedVersion: current.version }, actor);
  } else if (binding.emailAssignmentId) {
    const current = await tx.emailScopeAssignment.findUniqueOrThrow({
      where: { id: binding.emailAssignmentId },
    });
    await mutateEmailAssignment(
      tx,
      { email: current.normalizedEmail, scopeKeys: [], expectedVersion: current.version },
      actor,
    );
  } else if (binding.groupAssignmentId) {
    const current = await tx.groupScopeAssignment.findUniqueOrThrow({
      where: { id: binding.groupAssignmentId },
    });
    await mutateGroupAssignment(
      tx,
      { action: "delete", id: current.id, expectedVersion: current.version },
      actor,
    );
  } else if (binding.skillId) {
    const current = await tx.skill.findUniqueOrThrow({ where: { id: binding.skillId } });
    await mutateSkill(
      tx,
      { action: "delete", id: current.id, expectedVersion: current.version },
      actor,
    );
  }
}

function compareBindingDeletes(left: any, right: any) {
  const rank: Record<string, number> = {
    GROUP_ASSIGNMENT: 1,
    EMAIL_ASSIGNMENT: 1,
    SKILL: 1,
    MACHINE: 2,
    RESOURCE: 3,
    SHARED_CONNECTION: 1,
    GROUP_PROVIDER: 4,
    LOGIN_PROVIDER: 4,
    CONNECTOR: 4,
    SCOPE: 5,
  };
  return (
    (rank[left.kind] ?? 9) - (rank[right.kind] ?? 9) || right.address.localeCompare(left.address)
  );
}
async function lockIacConfiguration(tx: Prisma.TransactionClient) {
  await lockSkillScopeChanges(tx);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(181923, 3)`;
}
function assertAuthorityConfirmation(plan: IacPlan, confirmation?: string) {
  if (plan.actions.some((a) => a.requiresAuthorityConfirmation) && confirmation !== plan.digest)
    throw new IacError(
      "AUTHORITY_CONFIRMATION_REQUIRED",
      `Confirm the login authority or the rights for agents in this exact plan with --acknowledge-authority ${plan.digest}; --yes is not sufficient.`,
      409,
    );
}
function assertDigest(received: string, expected: string, code: string) {
  if (received !== expected)
    throw new IacError(code, "Digest does not match canonical content", 409, { expected });
}
function toDbKind(kind: string): any {
  return (
    {
      scope: "SCOPE",
      resource: "RESOURCE",
      machine: "MACHINE",
      emailAssignment: "EMAIL_ASSIGNMENT",
      groupAssignment: "GROUP_ASSIGNMENT",
      skill: "SKILL",
      connector: "CONNECTOR",
      sharedConnection: "SHARED_CONNECTION",
      groupProvider: "GROUP_PROVIDER",
      loginProvider: "LOGIN_PROVIDER",
    } as any
  )[kind];
}
function fromDbKind(kind: string): any {
  return (
    {
      SCOPE: "scope",
      RESOURCE: "resource",
      MACHINE: "machine",
      EMAIL_ASSIGNMENT: "emailAssignment",
      GROUP_ASSIGNMENT: "groupAssignment",
      SKILL: "skill",
      CONNECTOR: "connector",
      SHARED_CONNECTION: "sharedConnection",
      GROUP_PROVIDER: "groupProvider",
      LOGIN_PROVIDER: "loginProvider",
    } as any
  )[kind];
}
/** Builds the polymorphic IaC binding columns for one persisted product object. */
function bindingTarget({ kind, id }: { kind: string; id: string }) {
  return (
    {
      scope: { scopeId: id },
      resource: { resourceId: id },
      machine: { machineClientId: id },
      emailAssignment: { emailAssignmentId: id },
      groupAssignment: { groupAssignmentId: id },
      skill: { skillId: id },
      connector: { connectorId: id },
      sharedConnection: { sharedConnectionId: id },
      groupProvider: { groupProviderId: id },
      loginProvider: { loginProviderId: id },
    } as any
  )[kind];
}
function nullBindingTarget(kind: string) {
  return (
    {
      scope: { scopeId: null },
      resource: { resourceId: null },
      machine: { machineClientId: null },
      emailAssignment: { emailAssignmentId: null },
      groupAssignment: { groupAssignmentId: null },
      skill: { skillId: null },
      connector: { connectorId: null },
      sharedConnection: { sharedConnectionId: null },
      groupProvider: { groupProviderId: null },
      loginProvider: { loginProviderId: null },
    } as any
  )[kind];
}
/** Finds and projects an existing product object for explicit IaC import. */
async function findNatural({
  tx,
  kind,
  identity,
}: {
  tx: Prisma.TransactionClient;
  kind: string;
  identity: string;
}): Promise<any> {
  let row: any;
  if (kind === "sharedConnection")
    row = await tx.connection.findFirst({
      where: { key: identity, accessMode: "SCOPED" },
      include: sharedConfigInclude,
    });
  else if (kind === "groupProvider")
    row = await tx.groupProvider.findUnique({ where: { key: identity } });
  else if (kind === "loginProvider")
    row = await tx.loginProvider.findUnique({ where: { id: identity } });
  else if (kind === "connector")
    row = await tx.connector.findUnique({
      where: { key: identity },
      include: connectorScopeInclude,
    });
  else if (kind === "scope") row = await tx.scope.findUnique({ where: { key: identity } });
  else if (kind === "resource")
    row = await tx.downstreamResource.findUnique({
      where: { key: identity },
      include: { scopes: { include: { scope: true } }, requestPrefixes: true },
    });
  else if (kind === "machine")
    row = await tx.machineClient.findUnique({
      where: { clientId: identity },
      include: {
        keys: true,
        allowedResources: { include: { resource: true } },
        allowedScopes: { include: { scope: true } },
      },
    });
  else if (kind === "emailAssignment")
    row = await tx.emailScopeAssignment.findUnique({
      where: { normalizedEmail: identity },
      include: { grants: { include: { scope: true } } },
    });
  else if (kind === "groupAssignment") {
    const separator = identity.indexOf(":");
    const provider = identity.slice(0, separator);
    const groupId = identity.slice(separator + 1);
    if (!provider || !groupId) return null;
    const p = await tx.groupProvider.findUnique({ where: { key: provider } });
    if (p)
      row = await tx.groupScopeAssignment.findUnique({
        where: { providerId_groupId: { providerId: p.id, groupId } },
        include: { provider: true, grants: { include: { scope: true } } },
      });
  } else if (kind === "skill") row = await tx.skill.findUnique({ where: { slug: identity } });
  else return null;
  if (!row) return null;
  const owned = await tx.iacObjectBinding.findFirst({
    where: {
      OR: [
        { scopeId: row.id },
        { resourceId: row.id },
        { machineClientId: row.id },
        { emailAssignmentId: row.id },
        { groupAssignmentId: row.id },
        { skillId: row.id },
        { connectorId: row.id },
        { sharedConnectionId: row.id },
        { groupProviderId: row.id },
        { loginProviderId: row.id },
      ],
    },
  });
  const state =
    kind === "sharedConnection"
      ? publicSharedConnection(row)
      : kind === "groupProvider"
        ? publicGroupProvider(row)
        : kind === "loginProvider"
          ? publicLoginProvider(row)
          : kind === "connector"
            ? buildConnectorState(row)
            : kind === "scope"
              ? { key: row.key, description: row.description }
              : kind === "resource"
                ? {
                    key: row.key,
                    name: row.name,
                    resourceIdentifier: row.resourceIdentifier,
                    authorizationServer: row.authorizationServer,
                    downstreamClientId: row.downstreamClientId,
                    enabled: row.enabled,
                    skillDiscoveryEnabled: row.skillDiscoveryEnabled,
                    ...(row.agentDiscoveryEnabled ? { agentDiscoveryEnabled: true } : {}),
                    ...(row.appDiscoveryEnabled ? { appDiscoveryEnabled: true } : {}),
                    ...(row.automationDiscoveryEnabled ? { automationDiscoveryEnabled: true } : {}),
                    requestPrefixes: row.requestPrefixes.map((item: any) => item.urlPrefix).sort(),
                    scopes: row.scopes.map((item: any) => item.scope.key).sort(),
                    ...delegationState(row),
                  }
                : kind === "machine"
                  ? {
                      clientId: row.clientId,
                      ...(row.federationSubject != null
                        ? { federationSubject: row.federationSubject }
                        : {}),
                      name: row.name,
                      enabled: row.enabled,
                      publicKeys: Object.fromEntries(
                        row.keys
                          .filter((item: any) => !item.revokedAt)
                          .sort((a: any, b: any) => a.kid.localeCompare(b.kid))
                          .map((item: any) => [item.kid, item.publicJwk]),
                      ),
                      resources: row.allowedResources.map((item: any) => item.resource.key).sort(),
                      scopes: row.allowedScopes.map((item: any) => item.scope.key).sort(),
                    }
                  : kind === "emailAssignment"
                    ? {
                        email: row.normalizedEmail,
                        scopes: row.grants.map((item: any) => item.scope.key).sort(),
                      }
                    : kind === "groupAssignment"
                      ? {
                          provider: row.provider.key,
                          groupId: row.groupId,
                          scopes: row.grants.map((item: any) => item.scope.key).sort(),
                          ...(row.policy !== null ? { policy: row.policy } : {}),
                        }
                      : {
                          slug: row.slug,
                          title: row.title,
                          content: row.content,
                          requiredScopes: [...row.requiredScopes].sort(),
                          ...skillMcpState(row.mcpDependencies),
                          visibility: row.visibility,
                        };
  return { id: row.id, owned: owned?.workspaceId, state };
}
async function writeIacAudit(
  tx: Prisma.TransactionClient,
  actor: IacActor,
  eventType:
    | "iac.plan.generated"
    | "iac.apply.succeeded"
    | "iac.object.imported"
    | "iac.object.unmanaged"
    | "iac.state.moved",
  workspace: { id: string; name: string },
  summary: any,
) {
  await prismaAuditWriter.write(
    iacAuditData(actor, eventType, workspace, "success", summary),
    tx === db ? undefined : tx,
  );
}

async function writeIacOutcomeAudit(
  client: typeof db,
  actor: IacActor,
  workspace: DesiredState["workspace"],
  input: {
    plannedRevision: number;
    configDigest: string;
    planDigest: string;
    operationId: string;
  },
  error: unknown,
) {
  const denied =
    error instanceof IacError &&
    ["AUTHORIZATION_REVOKED", "CALLER_SELF_PROTECTION", "LAST_ADMIN", "PLAN_BLOCKED"].includes(
      error.code,
    );
  const reasonCode: AuditReasonCode =
    error instanceof IacError &&
    ["AUTHORIZATION_REVOKED", "CALLER_SELF_PROTECTION", "LAST_ADMIN", "PLAN_BLOCKED"].includes(
      error.code,
    )
      ? "scope_not_granted"
      : error instanceof IacError
        ? "invalid_request"
        : "internal_error";
  await prismaAuditWriter.write(
    iacAuditData(
      actor,
      denied ? "iac.apply.denied" : "iac.apply.failed",
      workspace,
      denied ? "denied" : "failed",
      {
        priorRevision: input.plannedRevision,
        resultingRevision: input.plannedRevision,
        configDigest: input.configDigest,
        planDigest: input.planDigest,
        actions: [],
        reasonCode,
        operationId: input.operationId,
      },
    ),
  );
}

function iacAuditData(
  actor: IacActor,
  eventType:
    | "iac.plan.generated"
    | "iac.apply.succeeded"
    | "iac.apply.denied"
    | "iac.apply.failed"
    | "iac.object.imported"
    | "iac.object.unmanaged"
    | "iac.state.moved",
  workspace: { id: string; name: string },
  outcome: "success" | "denied" | "failed",
  summary: any,
): AuditEventInput {
  const actions = Array.isArray(summary.actions) ? summary.actions.slice(0, 200) : [];
  return {
    eventType,
    actorType: "machine",
    actorId: actor.clientId.slice(0, 128),
    clientId: actor.clientId.slice(0, 200),
    requestId: actor.requestId.slice(0, 128),
    ...(actor.correlationId ? { correlationId: actor.correlationId.slice(0, 128) } : {}),
    outcome,
    ...(outcome === "success" ? {} : { reasonCode: summary.reasonCode as AuditReasonCode }),
    subjectType: "iac_workspace",
    subjectId: workspace.id,
    metadata: {
      workspaceId: workspace.id,
      workspaceName: workspace.name.slice(0, 200),
      priorRevision: summary.priorRevision,
      resultingRevision: summary.resultingRevision,
      ...(summary.configDigest ? { configDigest: String(summary.configDigest).slice(0, 64) } : {}),
      ...(summary.planDigest ? { planDigest: String(summary.planDigest).slice(0, 64) } : {}),
      ...(summary.operationId ? { operationId: String(summary.operationId).slice(0, 128) } : {}),
      ...(summary.reasonCode ? { reasonCode: String(summary.reasonCode).slice(0, 100) } : {}),
      actionCount: Array.isArray(summary.actions) ? summary.actions.length : 0,
      addresses: actions.map((item: any) => String(item.address).slice(0, 160)),
      keys: actions
        .filter((item: any) => item.keyId)
        .map((item: any) => ({
          keyId: String(item.keyId).slice(0, 128),
          thumbprint: String(item.keyThumbprint ?? "").slice(0, 100),
        })),
    },
  };
}
