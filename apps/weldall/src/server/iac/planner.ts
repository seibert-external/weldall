import type { Prisma } from "@weldall/db";
import {
  publicSharedConnection,
  publicGroupProvider,
  publicLoginProvider,
  sameLoginAuthority,
} from "../domain/secret-primitive-contracts";
import { sharedConfigInclude } from "../connectors/core/shared-connections";
import { secretPrimitiveBlockers } from "./secret-primitives";
import {
  skillMcpDependenciesSchema,
  mcpDependencyKey,
  type SkillMcpDependency,
} from "@weldall/sdk/mcp";
import type { ConnectorConfig } from "../connectors/contracts";
import { buildConnectorState, tokenHoldingAttemptStatuses } from "../connectors/configuration";
import { connectorScopeInclude } from "../connectors/access";
import { liftedBans } from "../connectors/core/agent-bans";
import { banWords } from "../delegations/bans";
import {
  delegationState,
  isWeldallScope,
  type ConnectorDelegation,
  type ResourceDelegation,
} from "../delegations/contracts";
import { getConnectorProvider } from "../connectors/registry";
import {
  canonicalJson,
  digest,
  type DesiredState,
  type IacAction,
  type IacBlocker,
  type IacKind,
  type IacPlan,
  publicKeySummary,
} from "./contracts";

export interface CurrentObject {
  address?: string;
  kind: IacKind;
  id: string;
  identity: string;
  version: number;
  ownerWorkspaceId?: string;
  state: unknown;
  tombstone?: boolean;
}

export interface PlanningState {
  revision: number;
  objects: CurrentObject[];
  cliSettings?: { logoUrl: string; darkLogoUrl: string; policy: unknown; version: number };
  externalBlockers?: IacBlocker[];
}

/** Expands the declarative manifest into canonical addressable objects for planning. */
export function desiredObjects(manifest: DesiredState): Array<{
  address: string;
  kind: IacKind;
  identity: string;
  state: unknown;
}> {
  return [
    ...Object.entries(manifest.sharedConnections ?? {}).map(([name, state]) => ({
      address: `sharedConnection.${name}`,
      kind: "sharedConnection" as const,
      identity: state.key,
      state,
    })),
    ...Object.entries(manifest.groupProviders ?? {}).map(([name, state]) => ({
      address: `groupProvider.${name}`,
      kind: "groupProvider" as const,
      identity: state.key,
      state,
    })),
    ...Object.entries(manifest.loginProviders ?? {}).map(([name, state]) => ({
      address: `loginProvider.${name}`,
      kind: "loginProvider" as const,
      identity: state.id,
      state,
    })),
    ...Object.entries(manifest.connectors).map(([name, state]) => ({
      address: `connector.${name}`,
      kind: "connector" as const,
      identity: state.key,
      state,
    })),
    ...Object.entries(manifest.scopes).map(([name, state]) => ({
      address: `scope.${name}`,
      kind: "scope" as const,
      identity: state.key,
      state,
    })),
    ...Object.entries(manifest.resources).map(([name, state]) => ({
      address: `resource.${name}`,
      kind: "resource" as const,
      identity: state.key,
      state,
    })),
    ...Object.entries(manifest.machines).map(([name, state]) => ({
      address: `machine.${name}`,
      kind: "machine" as const,
      identity: state.clientId,
      state: {
        ...state,
        // Registered keys always have these two optional JWK members filled in.
        publicKeys: Object.fromEntries(
          Object.entries(state.publicKeys).map(([kid, key]) => [
            kid,
            { ...key, alg: "ES256", use: "sig" },
          ]),
        ),
      },
    })),
    ...Object.entries(manifest.skills).map(([name, state]) => ({
      address: `skill.${name}`,
      kind: "skill" as const,
      identity: state.slug,
      state,
    })),
    ...Object.entries(manifest.emailAssignments).map(([name, state]) => ({
      address: `emailAssignment.${name}`,
      kind: "emailAssignment" as const,
      identity: state.email,
      state,
    })),
    ...Object.entries(manifest.groupAssignments).map(([name, state]) => ({
      address: `groupAssignment.${name}`,
      kind: "groupAssignment" as const,
      identity: `${state.provider}:${state.groupId}`,
      state,
    })),
  ].sort((left, right) => left.address.localeCompare(right.address));
}

export function createPlan(manifest: DesiredState, current: PlanningState): IacPlan {
  const configDigest = digest(manifest);
  const desired = desiredObjects(manifest);
  const byAddress = new Map(
    current.objects
      .filter((object) => object.address && object.ownerWorkspaceId === manifest.workspace.id)
      .map((object) => [object.address!, object]),
  );
  const byNatural = new Map(
    current.objects.map((object) => [`${object.kind}:${object.identity}`, object]),
  );
  const actions: IacAction[] = [];
  const blockers: IacBlocker[] = [...(current.externalBlockers ?? [])];

  for (const object of desired) {
    const bound = byAddress.get(object.address);
    if (bound) {
      const immutableResourceChange =
        object.kind === "resource" &&
        !bound.tombstone &&
        (bound.state as { resourceIdentifier?: string }).resourceIdentifier !==
          (object.state as { resourceIdentifier?: string }).resourceIdentifier;
      if (
        bound.kind !== object.kind ||
        bound.identity !== object.identity ||
        immutableResourceChange
      ) {
        const collision = current.objects.find(
          (candidate) =>
            !candidate.tombstone &&
            candidate.id !== bound.id &&
            candidate.kind === object.kind &&
            candidate.identity === object.identity,
        );
        if (collision) blockers.push(collisionBlocker(object, collision, manifest.workspace.id));
        else actions.push(actionFor(object, "replace", bound));
      } else if (bound.tombstone) {
        const collision = current.objects.find(
          (candidate) =>
            !candidate.tombstone &&
            candidate.id !== bound.id &&
            candidate.kind === object.kind &&
            candidate.identity === object.identity,
        );
        if (collision) blockers.push(collisionBlocker(object, collision, manifest.workspace.id));
        else actions.push({ ...actionFor(object, "recreate"), drift: true });
      } else if (canonicalJson(bound.state) !== canonicalJson(object.state)) {
        if (object.kind === "machine") {
          const before = (bound.state as { publicKeys?: Record<string, any> }).publicKeys ?? {};
          const after = (object.state as { publicKeys?: Record<string, any> }).publicKeys ?? {};
          for (const kid of Object.keys(after)
            .filter((key) => !(key in before))
            .sort()) {
            const summary = publicKeySummary(kid, after[kid]);
            actions.push({
              address: object.address,
              kind: "machine",
              identity: object.identity,
              action: "register_key",
              observedVersion: bound.version,
              keyId: summary.kid,
              keyThumbprint: summary.thumbprint,
            });
          }
          for (const kid of Object.keys(before)
            .filter((key) => !(key in after))
            .sort()) {
            const summary = publicKeySummary(kid, before[kid]);
            actions.push({
              address: object.address,
              kind: "machine",
              identity: object.identity,
              action: "revoke_key",
              observedVersion: bound.version,
              irreversible: true,
              keyId: summary.kid,
              keyThumbprint: summary.thumbprint,
            });
          }
        }
        actions.push({ ...actionFor(object, "update", bound), drift: true });
      } else actions.push(actionFor(object, "noop", bound));
      continue;
    }
    const collision = byNatural.get(`${object.kind}:${object.identity}`);
    if (collision) blockers.push(collisionBlocker(object, collision, manifest.workspace.id));
    else actions.push(actionFor(object, "create"));
  }

  if (manifest.cli) {
    const currentCli = current.cliSettings;
    const desiredDarkLogoUrl = manifest.cli.darkLogoUrl ?? currentCli?.darkLogoUrl ?? "";
    const currentPolicy = currentCli?.policy ?? null;
    const desiredPolicy = manifest.cli.policy === undefined ? currentPolicy : manifest.cli.policy;
    actions.push({
      address: "cli.default",
      kind: "cli",
      identity: "default",
      action:
        currentCli?.logoUrl === manifest.cli.logoUrl &&
        currentCli.darkLogoUrl === desiredDarkLogoUrl &&
        canonicalJson(currentPolicy) === canonicalJson(desiredPolicy)
          ? "noop"
          : "update",
      ...(currentCli ? { observedVersion: currentCli.version } : {}),
    });
  }

  const desiredAddresses = new Set(desired.map((object) => object.address));
  for (const existing of current.objects
    .filter((object) => object.ownerWorkspaceId === manifest.workspace.id && object.address)
    .sort((left, right) => right.address!.localeCompare(left.address!))) {
    if (!desiredAddresses.has(existing.address!)) {
      actions.push({
        address: existing.address!,
        kind: existing.kind,
        identity: existing.identity,
        action: "delete",
        ...(!existing.tombstone ? { observedVersion: existing.version } : {}),
      });
    }
  }
  for (const action of actions.filter(
    (a) => a.kind === "loginProvider" && a.action !== "noop" && a.action !== "delete",
  )) {
    const after = desired.find((o) => o.address === action.address)?.state as any;
    const before = byAddress.get(action.address)?.state as any;
    if (after?.enabled && (!before?.enabled || !sameLoginAuthority(before, after)))
      action.requiresAuthorityConfirmation = true;
  }
  for (const action of actions) {
    if (action.action === "noop" || action.action === "delete") continue;
    // Only an update keeps the object, and with it what was open before.
    const before = action.action === "update" ? byAddress.get(action.address)?.state : undefined;
    const after = desired.find((o) => o.address === action.address)?.state;
    const opened =
      action.kind === "resource"
        ? rightsOpened((before ?? {}) as OpenableResource, after as OpenableResource)
        : action.kind === "connector"
          ? accessOpened(
              (before as ConnectorConfig | undefined)?.delegation,
              after as ConnectorConfig,
            )
          : [];
    // Shown in the plan, but no reason to ask: whoever may apply the manifest approved it.
    if (opened.length) action.opensForAgents = opened;
  }
  blockers.push(...mcpGraphBlockers(manifest, current.objects));
  const orderedActions = orderMcpActions(actions.sort(compareActions), desired, current.objects);
  const planWithoutDigest = {
    version: 1 as const,
    workspaceId: manifest.workspace.id,
    revision: current.revision,
    configDigest,
    actions: orderedActions,
    blockers: blockers.sort((left, right) =>
      `${left.address ?? ""}:${left.code}`.localeCompare(`${right.address ?? ""}:${right.code}`),
    ),
  };
  return { ...planWithoutDigest, digest: digest(planWithoutDigest) };
}

/** Whether something is open for agents that was closed, for longer, or for another service. */
function widens(
  before: ResourceDelegation | ConnectorDelegation | undefined,
  after: ResourceDelegation | ConnectorDelegation | undefined,
): boolean {
  if (!after) return false;
  return (
    !before ||
    after.maxDays > before.maxDays ||
    after.agentServices.some((service) => !before.agentServices.includes(service))
  );
}

/** What agents can do at a connector after the change but could not before. */
function accessOpened(
  before: ConnectorDelegation | undefined,
  { type, delegation: after }: Pick<ConnectorConfig, "type" | "delegation">,
): string[] {
  if (!after) return [];
  return [
    ...(widens(before, after) ? ["full access"] : []),
    ...liftedBans(getConnectorProvider(type), before?.except, after.except).map(
      (ban) => `${banWords(ban)} (no longer forbidden)`,
    ),
  ];
}

interface OpenableResource {
  scopes?: string[];
  delegation?: ResourceDelegation;
}

/** The scopes that a resource opens for agents, each with its mode. */
const openModes = ({ scopes = [], delegation }: OpenableResource): Map<string, "read" | "full"> =>
  new Map(
    delegation?.access
      ? scopes
          .filter((scope) => !isWeldallScope(scope) && !delegation.except?.includes(scope))
          .map((scope) => [scope, "full"])
      : Object.entries(delegation?.scopes ?? {}).map(([scope, { mode }]) => [scope, mode]),
  );

/**
 * The scopes that agents can use after the change but could not before, or only for reading. All of
 * them if they are open for longer, for another service, or without a scope that limited agents.
 */
function rightsOpened(before: OpenableResource, after: OpenableResource): string[] {
  const all =
    widens(before.delegation, after.delegation) ||
    before.delegation?.narrowedBy?.some((key) => !after.delegation?.narrowedBy?.includes(key));
  const open = openModes(before);
  return [...openModes(after)]
    .filter(
      ([scope, mode]) => all || !open.has(scope) || (mode === "full" && open.get(scope) === "read"),
    )
    .map(([scope, mode]) => (mode === "full" ? `${scope} (full)` : scope))
    .sort((left, right) => left.localeCompare(right));
}

function actionFor(
  object: { address: string; kind: IacKind; identity: string },
  action: IacAction["action"],
  observed?: CurrentObject,
): IacAction {
  return {
    address: object.address,
    kind: object.kind,
    identity: object.identity,
    action,
    ...(observed && !observed.tombstone ? { observedVersion: observed.version } : {}),
  };
}

function collisionBlocker(
  object: { address: string; identity: string },
  collision: CurrentObject,
  workspaceId: string,
): IacBlocker {
  const ownedByOther =
    collision.ownerWorkspaceId !== undefined && collision.ownerWorkspaceId !== workspaceId;
  return {
    code: ownedByOther ? "OWNED_BY_OTHER_WORKSPACE" : "MANUAL_COLLISION",
    address: object.address,
    message: ownedByOther
      ? `${object.identity} is owned by another workspace`
      : `${object.identity} already exists; import it explicitly`,
    ...(ownedByOther ? { ownerWorkspaceId: collision.ownerWorkspaceId } : {}),
  };
}

const actionRank: Record<IacAction["action"], number> = {
  create: 1,
  recreate: 1,
  register_key: 2,
  update: 3,
  replace: 4,
  revoke_key: 5,
  delete: 6,
  noop: 7,
};
const kindRank: Record<IacKind, number> = {
  connector: 2,
  groupProvider: 2,
  loginProvider: 2,
  sharedConnection: 3,
  scope: 1,
  resource: 2,
  machine: 3,
  emailAssignment: 4,
  groupAssignment: 4,
  skill: 2,
  cli: 1,
};
function compareActions(left: IacAction, right: IacAction): number {
  const action = actionRank[left.action] - actionRank[right.action];
  if (action) return action;
  const kind = kindRank[left.kind] - kindRank[right.kind];
  // Delete dependants before the primitives they reference.
  const dependency = left.action === "delete" ? -kind : kind;
  return (
    dependency ||
    left.address.localeCompare(right.address) ||
    (left.keyId ?? "").localeCompare(right.keyId ?? "")
  );
}

/**
 * Loads current IaC state and blocks connector changes while connections or cleanup depend on them.
 */
export async function loadPlanningState({
  tx,
  manifest,
}: {
  tx: Prisma.TransactionClient;
  manifest: DesiredState;
}): Promise<PlanningState> {
  const workspace = await tx.iacWorkspace.findUnique({ where: { id: manifest.workspace.id } });
  const [bindings, scopes, resources, machines, emails, groups, skills, cliSettings] =
    await Promise.all([
      tx.iacObjectBinding.findMany({ include: { workspace: true } }),
      tx.scope.findMany(),
      tx.downstreamResource.findMany({
        include: { scopes: { include: { scope: true } }, requestPrefixes: true },
      }),
      tx.machineClient.findMany({
        include: {
          keys: true,
          allowedResources: { include: { resource: true } },
          allowedScopes: { include: { scope: true } },
        },
      }),
      tx.emailScopeAssignment.findMany({ include: { grants: { include: { scope: true } } } }),
      tx.groupScopeAssignment.findMany({
        include: { provider: true, grants: { include: { scope: true } } },
      }),
      tx.skill.findMany(),
      tx.cliSettings.findUnique({ where: { id: "default" } }),
    ]);
  const connectors = await tx.connector.findMany({
    include: {
      _count: {
        select: {
          connections: true,
          attempts: { where: { status: { in: tokenHoldingAttemptStatuses } } },
        },
      },
      ...connectorScopeInclude,
    },
  });
  const [sharedConnections, groupProviders, loginProviders] = await Promise.all([
    tx.connection.findMany({ where: { accessMode: "SCOPED" }, include: sharedConfigInclude }),
    tx.groupProvider.findMany(),
    tx.loginProvider.findMany(),
  ]);
  const bindingTargets = new Map<string, (typeof bindings)[number]>();
  for (const binding of bindings) {
    for (const id of [
      binding.scopeId,
      binding.resourceId,
      binding.machineClientId,
      binding.emailAssignmentId,
      binding.groupAssignmentId,
      binding.skillId,
      binding.connectorId,
      binding.sharedConnectionId,
      binding.groupProviderId,
      binding.loginProviderId,
    ])
      if (id) bindingTargets.set(id, binding);
  }
  const ownership = (id: string) => bindingTargets.get(id);
  // Omission means unmanaged, not removal. Only compare this field when the manifest owns it.
  const managedSubjects = new Set(
    Object.values(manifest.machines)
      .filter((m) => m.federationSubject !== undefined)
      .map((m) => m.clientId),
  );
  const objects: CurrentObject[] = [
    ...sharedConnections.map((item) => ({
      kind: "sharedConnection" as const,
      id: item.id,
      identity: item.key!,
      version: item.version,
      state: publicSharedConnection(item),
      ...bindingInfo(ownership(item.id)),
    })),
    ...groupProviders.map((item) => ({
      kind: "groupProvider" as const,
      id: item.id,
      identity: item.key,
      version: item.version,
      state: publicGroupProvider(item),
      ...bindingInfo(ownership(item.id)),
    })),
    ...loginProviders.map((item) => ({
      kind: "loginProvider" as const,
      id: item.id,
      identity: item.id,
      version: item.version,
      state: publicLoginProvider(item),
      ...bindingInfo(ownership(item.id)),
    })),
    ...connectors.map((item) => ({
      kind: "connector" as const,
      id: item.id,
      identity: item.key,
      version: item.version,
      state: buildConnectorState(item),
      ...bindingInfo(ownership(item.id)),
    })),
    ...scopes.map((item) => ({
      kind: "scope" as const,
      id: item.id,
      identity: item.key,
      version: item.version,
      state: { key: item.key, description: item.description },
      ...bindingInfo(ownership(item.id)),
    })),
    ...resources.map((item) => ({
      kind: "resource" as const,
      id: item.id,
      identity: item.key,
      version: item.version,
      state: {
        key: item.key,
        name: item.name,
        resourceIdentifier: item.resourceIdentifier,
        authorizationServer: item.authorizationServer,
        downstreamClientId: item.downstreamClientId,
        enabled: item.enabled,
        skillDiscoveryEnabled: item.skillDiscoveryEnabled,
        // Only when on, as in the canonical manifest (`contracts.ts`).
        ...(item.agentDiscoveryEnabled ? { agentDiscoveryEnabled: true as const } : {}),
        ...(item.appDiscoveryEnabled ? { appDiscoveryEnabled: true as const } : {}),
        ...(item.automationDiscoveryEnabled ? { automationDiscoveryEnabled: true as const } : {}),
        requestPrefixes: item.requestPrefixes.map((entry) => entry.urlPrefix).sort(),
        scopes: item.scopes.map((entry) => entry.scope.key).sort(),
        ...delegationState(item),
      },
      ...bindingInfo(ownership(item.id)),
    })),
    ...machines.map((item) => ({
      kind: "machine" as const,
      id: item.id,
      identity: item.clientId,
      version: item.version,
      state: {
        clientId: item.clientId,
        ...(managedSubjects.has(item.clientId)
          ? { federationSubject: item.federationSubject }
          : {}),
        name: item.name,
        enabled: item.enabled,
        publicKeys: Object.fromEntries(
          item.keys.filter((key) => !key.revokedAt).map((key) => [key.kid, key.publicJwk]),
        ),
        resources: item.allowedResources.map((entry) => entry.resource.key).sort(),
        scopes: item.allowedScopes.map((entry) => entry.scope.key).sort(),
      },
      ...bindingInfo(ownership(item.id)),
    })),
    ...emails.map((item) => ({
      kind: "emailAssignment" as const,
      id: item.id,
      identity: item.normalizedEmail,
      version: item.version,
      state: {
        email: item.normalizedEmail,
        scopes: item.grants.map((entry) => entry.scope.key).sort(),
      },
      ...bindingInfo(ownership(item.id)),
    })),
    ...groups.map((item) => ({
      kind: "groupAssignment" as const,
      id: item.id,
      identity: `${item.provider.key}:${item.groupId}`,
      version: item.version,
      state: {
        provider: item.provider.key,
        groupId: item.groupId,
        scopes: item.grants.map((entry) => entry.scope.key).sort(),
        ...(item.policy !== null ? { policy: item.policy } : {}),
      },
      ...bindingInfo(ownership(item.id)),
    })),
    ...skills.map((item) => ({
      kind: "skill" as const,
      id: item.id,
      identity: item.slug,
      version: item.version,
      state: {
        slug: item.slug,
        title: item.title,
        content: item.content,
        requiredScopes: [...item.requiredScopes].sort(),
        ...skillMcpState(item.mcpDependencies),
        visibility: item.visibility,
        ...(item.meta !== null ? { meta: item.meta } : {}),
        ...(item.lastUpdatedAt !== null ? { lastUpdatedAt: item.lastUpdatedAt } : {}),
      },
      ...bindingInfo(ownership(item.id)),
    })),
  ];
  for (const binding of bindings.filter(
    (item) =>
      !item.scopeId &&
      !item.resourceId &&
      !item.machineClientId &&
      !item.emailAssignmentId &&
      !item.groupAssignmentId &&
      !item.skillId &&
      !item.connectorId &&
      !item.sharedConnectionId &&
      !item.groupProviderId &&
      !item.loginProviderId,
  )) {
    objects.push({
      address: binding.address,
      kind: fromPrismaKind(binding.kind),
      id: binding.id,
      identity: binding.naturalIdentity,
      version: 0,
      ownerWorkspaceId: binding.workspaceId,
      state: null,
      tombstone: true,
    });
  }
  const desired = desiredObjects(manifest);
  const desiredByAddress = new Map(desired.map((object) => [object.address, object]));
  const deletingAddresses = new Set(
    objects
      .filter((object) => {
        if (object.ownerWorkspaceId !== manifest.workspace.id || !object.address) return false;
        const desiredObject = desiredByAddress.get(object.address);
        return (
          !desiredObject ||
          desiredObject.kind !== object.kind ||
          desiredObject.identity !== object.identity ||
          (object.kind === "resource" &&
            !object.tombstone &&
            (object.state as { resourceIdentifier?: string }).resourceIdentifier !==
              (desiredObject.state as { resourceIdentifier?: string }).resourceIdentifier)
        );
      })
      .map((object) => object.address!),
  );
  const bindingByTarget = new Map(objects.map((object) => [object.id, object]));
  const externalBlockers: IacBlocker[] = await secretPrimitiveBlockers({
    tx,
    manifest,
    objects,
    sharedConnections,
    groupProviders,
    loginProviders,
  });
  const subjectOwners = new Map(
    machines
      .filter((m) => m.federationSubject !== null)
      .map((m) => [m.federationSubject, m.clientId]),
  );
  for (const [name, machine] of Object.entries(manifest.machines)) {
    const owner = machine.federationSubject && subjectOwners.get(machine.federationSubject);
    if (owner && owner !== machine.clientId)
      externalBlockers.push({
        address: `machine.${name}`,
        code: "FEDERATION_SUBJECT_IN_USE",
        message: "Release the federation subject from its current machine before assigning it.",
      });
  }
  for (const [address, config] of Object.entries(manifest.connectors)) {
    try {
      getConnectorProvider(config.type).parseConfiguration(config.provider);
    } catch {
      externalBlockers.push({
        code: "INVALID_SCOPES",
        address: `connector.${address}`,
        message: "Scopes must be known to the provider and defaults must be allowed.",
      });
      continue;
    }
    const current = connectors.find((c) => c.key === config.key);
    if (
      current &&
      (current.envelopeProvider !== config.envelopeProvider || current.providerType !== config.type)
    )
      externalBlockers.push({
        code: "IMMUTABLE_PROVIDER",
        address: `connector.${address}`,
        message: "Connector envelope provider cannot change.",
      });
    if (
      config.enabled &&
      !current?.encryptedProviderSecrets &&
      !getConnectorProvider(config.type).registration
    )
      externalBlockers.push({
        code: "MISSING_SECRET",
        address: `connector.${address}`,
        message: "Create disabled and provision the write-only client secret before enabling.",
      });
    if (
      current &&
      (current.providerType !== config.type ||
        getConnectorProvider(config.type).getConfigurationIdentity(current.providerConfig) !==
          getConnectorProvider(config.type).getConfigurationIdentity(config.provider)) &&
      (current._count.connections || current._count.attempts)
    )
      externalBlockers.push({
        code: "CLIENT_IN_USE",
        address: `connector.${address}`,
        message: "Disconnect and remove connections/attempts before replacing the OAuth client.",
      });
  }
  const addReferenceBlocker = (
    target: CurrentObject,
    sourceId: string,
    desiredReferencesTarget: (state: any) => boolean,
    message: string,
  ) => {
    if (
      target.ownerWorkspaceId !== manifest.workspace.id ||
      !target.address ||
      !deletingAddresses.has(target.address)
    )
      return;
    const source = bindingByTarget.get(sourceId);
    const desiredSource = source?.address ? desiredByAddress.get(source.address) : undefined;
    if (
      !source ||
      source.ownerWorkspaceId !== manifest.workspace.id ||
      !source.address ||
      (desiredSource && desiredReferencesTarget(desiredSource.state))
    )
      externalBlockers.push({ code: "EXTERNAL_REFERENCE", address: target.address, message });
  };
  const sharedReferences = await tx.connectionUseScope.findMany({
    include: { connection: { select: { key: true, name: true } } },
  });
  for (const reference of sharedReferences) {
    const target = objects.find(
      (object) => object.kind === "scope" && object.id === reference.scopeId,
    );
    if (target)
      addReferenceBlocker(
        target,
        reference.connectionId,
        (state) => state.useScopes.includes(target.identity),
        `Scope ${target.identity} is in use by shared connection ${reference.connection.name} (${reference.connection.key}).`,
      );
  }
  for (const connector of connectors)
    for (const requiredScope of connector.requiredScopes) {
      const target = objects.find(
        (object) => object.kind === "scope" && object.id === requiredScope.scopeId,
      );
      if (target)
        addReferenceBlocker(
          target,
          connector.id,
          (state) => state.requiredScopes.includes(target.identity),
          `Scope ${target.identity} is required by connector ${connector.key}`,
        );
    }
  for (const resource of resources)
    for (const scope of resource.scopes) {
      const target = objects.find(
        (object) => object.kind === "scope" && object.id === scope.scopeId,
      );
      if (target)
        addReferenceBlocker(
          target,
          resource.id,
          (state) => state.scopes.includes(target.identity),
          `Scope ${target.identity} is referenced by resource ${resource.key}`,
        );
    }
  for (const machine of machines) {
    for (const scope of machine.allowedScopes) {
      const target = objects.find(
        (object) => object.kind === "scope" && object.id === scope.scopeId,
      );
      if (target)
        addReferenceBlocker(
          target,
          machine.id,
          (state) => state.scopes.includes(target.identity),
          `Scope ${target.identity} is referenced by machine ${machine.clientId}`,
        );
    }
    for (const resource of machine.allowedResources) {
      const target = objects.find(
        (object) => object.kind === "resource" && object.id === resource.resourceId,
      );
      if (target)
        addReferenceBlocker(
          target,
          machine.id,
          (state) => state.resources.includes(target.identity),
          `Resource ${target.identity} is referenced by machine ${machine.clientId}`,
        );
    }
  }
  for (const email of emails)
    for (const grant of email.grants) {
      const target = objects.find(
        (object) => object.kind === "scope" && object.id === grant.scopeId,
      );
      if (target)
        addReferenceBlocker(
          target,
          email.id,
          (state) => state.scopes.includes(target.identity),
          `Scope ${target.identity} is referenced by email assignment ${email.normalizedEmail}`,
        );
    }
  for (const group of groups)
    for (const grant of group.grants) {
      const target = objects.find(
        (object) => object.kind === "scope" && object.id === grant.scopeId,
      );
      if (target)
        addReferenceBlocker(
          target,
          group.id,
          (state) => state.scopes.includes(target.identity),
          `Scope ${target.identity} is referenced by group assignment ${group.provider.key}:${group.groupId}`,
        );
    }
  for (const skill of skills)
    for (const key of skill.requiredScopes) {
      const target = objects.find((object) => object.kind === "scope" && object.identity === key);
      if (target)
        addReferenceBlocker(
          target,
          skill.id,
          (state) => state.requiredScopes.includes(target.identity),
          `Scope ${key} is referenced by skill ${skill.slug}`,
        );
    }
  return {
    revision: workspace?.revision ?? 0,
    objects,
    ...(cliSettings
      ? {
          cliSettings: {
            logoUrl: cliSettings.logoUrl,
            darkLogoUrl: cliSettings.darkLogoUrl,
            policy: cliSettings.policy,
            version: cliSettings.version,
          },
        }
      : {}),
    externalBlockers,
  };
}

/** Empty fields are omitted for compatibility with the shipped manifest contract only. */
export function skillMcpState(value: unknown) {
  const dependencies = skillMcpDependenciesSchema.parse(value);
  return dependencies.length ? { mcpDependencies: dependencies } : {};
}

function mcpGraphBlockers(manifest: DesiredState, current: CurrentObject[]): IacBlocker[] {
  const desired = desiredObjects(manifest);
  const retained = current.filter(
    (o) => !o.tombstone && o.ownerWorkspaceId !== manifest.workspace.id,
  );
  const final = [...retained, ...desired];
  const resolves = (objects: typeof final, dep: SkillMcpDependency) =>
    objects.some((object) => {
      if ("kind" in dep && dep.kind === "resource")
        return (
          object.kind === "resource" &&
          object.identity === dep.resourceKey &&
          (object.state as { enabled: boolean }).enabled
        );
      if (object.kind !== "connector") return false;
      const config = object.state as ConnectorConfig;
      return (
        config.enabled &&
        getConnectorProvider(config.type).mcp &&
        ("connectorKey" in dep
          ? object.identity === dep.connectorKey
          : config.type === dep.connectorType && !getConnectorProvider(config.type).ownService)
      );
    });
  const blockers: IacBlocker[] = [];
  for (const object of final.filter((o) => o.kind === "skill")) {
    const deps = skillMcpDependenciesSchema.parse((object.state as any).mcpDependencies ?? []);
    for (const dep of deps) {
      const isDesired = desired.includes(object as (typeof desired)[number]);
      if (!resolves(final, dep) && (isDesired || resolves(current, dep)))
        blockers.push({
          code: "UNRESOLVED_MCP_DEPENDENCY",
          ...(object.address ? { address: object.address } : {}),
          message: `Skill ${object.identity} requires enabled MCP source ${mcpDependencyKey(dep)}.`,
        });
    }
  }
  return blockers;
}

/** Stable topological ordering adds only MCP graph edges to the existing action ordering. */
function orderMcpActions(
  actions: IacAction[],
  desired: ReturnType<typeof desiredObjects>,
  current: CurrentObject[],
) {
  const before = new Map<IacAction, Set<IacAction>>(actions.map((a) => [a, new Set()]));
  const edge = (parentKind: IacKind, parentIdentity: string, child: IacAction) => {
    const parent = actions.find(
      (a) => a.kind === parentKind && a.identity === parentIdentity && a.action !== "noop",
    );
    if (!parent || child.action === "noop") return;
    if (child.action === "delete" && parent.action === "delete") before.get(parent)!.add(child);
    else if (child.action !== "delete" && parent.action !== "delete")
      before.get(child)!.add(parent);
  };
  for (const action of actions) {
    const object = (action.action === "delete" ? current : desired).find(
      (o) => o.address === action.address,
    );
    if (!object?.state) continue;
    if (action.kind === "skill")
      for (const dep of skillMcpDependenciesSchema.parse(
        (object.state as any).mcpDependencies ?? [],
      )) {
        if ("connectorKey" in dep) edge("connector", dep.connectorKey, action);
        else if (dep.kind === "resource") edge("resource", dep.resourceKey, action);
        else
          for (const connector of [...desired, ...current].filter(
            (item) =>
              item.kind === "connector" &&
              (item.state as ConnectorConfig).type === dep.connectorType,
          ))
            edge("connector", connector.identity, action);
      }
    if (action.kind === "sharedConnection") {
      edge("connector", (object.state as any).connectorKey, action);
      for (const scope of (object.state as any).useScopes) edge("scope", scope, action);
    }
    if (action.kind === "groupAssignment")
      edge("groupProvider", (object.state as any).provider, action);
  }
  const ordered: IacAction[] = [];
  const remaining = new Set(actions);
  while (remaining.size) {
    const next = actions.find(
      (a) => remaining.has(a) && [...before.get(a)!].every((p) => !remaining.has(p)),
    );
    if (!next) throw new Error("Invalid MCP dependency graph");
    ordered.push(next);
    remaining.delete(next);
  }
  return ordered;
}

function bindingInfo(binding: { address: string; workspaceId: string } | undefined) {
  return binding ? { address: binding.address, ownerWorkspaceId: binding.workspaceId } : {};
}
function fromPrismaKind(kind: string): IacKind {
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
    } as Record<string, IacKind>
  )[kind]!;
}
