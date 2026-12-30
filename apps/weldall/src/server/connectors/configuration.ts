import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { db, Prisma, type Connector } from "@weldall/db";
import { seal, unseal } from "../auth/oidc-credentials";
import {
  connectorConfig,
  ConnectorError,
  type ConnectorActor,
  type ConnectorConfig,
} from "./contracts";
import { banWords } from "../delegations/bans";
import { connectorDelegationState } from "../delegations/contracts";
import { keepLimit } from "../delegations/end";
import { releaseFromAgents } from "../delegations/halts";
import { connectorProviders, getConnectorProvider } from "./registry";
import { connectorCapabilities } from "./provider";
import { encrypt } from "./encryption";
import { writeConnectorAuditLog } from "./audit";
import { getConnectorRequiredScopeKeys, connectorScopeInclude } from "./access";
import { deleteConnectionState } from "./core/deletion";

type Tx = Prisma.TransactionClient;
type ConnectorWithRequiredScopes = Connector & {
  requiredScopes: { scope: { key: string } }[];
};

/** Runs lifecycle writes with serializable compare-and-set semantics. */
export const runConnectorTransaction = <T>(operation: (tx: Tx) => Promise<T>) =>
  db.$transaction(operation, {
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    timeout: 15_000,
  });

/** Ensures UI and IaC writes use the latest configuration revision. */
export function assertConfigurationVersion({
  current,
  expected,
}: {
  current: { version: number } | null;
  expected: number | null;
}) {
  if ((current?.version ?? null) !== expected)
    throw new ConnectorError("conflict", "Configuration changed; reload and try again.", 409);
}

/**
 * The stored lease switch as configuration fields. Without the key while off, so the state equals
 * a manifest without the block and an unchanged save stays a no-op.
 */
export const storedLeases = (row: { leaseMaxDays: number | null }) =>
  row.leaseMaxDays === null ? {} : { leases: { maxDays: row.leaseMaxDays } };

/** Explicit allowlist keeps the fixed-encrypted, write-only client secret out of UI and IaC. */
export function buildConnectorState(row: ConnectorWithRequiredScopes): ConnectorConfig {
  return connectorConfig.parse({
    key: row.key,
    name: row.name,
    type: row.providerType,
    enabled: row.enabled,
    envelopeProvider: row.envelopeProvider,
    requiredScopes: getConnectorRequiredScopeKeys(row),
    ...storedLeases(row),
    ...connectorDelegationState(row),
    provider: getConnectorProvider(row.providerType).parseConfiguration(row.providerConfig),
  });
}

/** Resolves required scope keys to stable relational identifiers without accepting unknown scopes. */
async function resolveRequiredScopes({
  tx,
  scopeKeys,
}: {
  tx: Tx;
  scopeKeys: string[];
}): Promise<{ id: string; key: string }[]> {
  const scopes = scopeKeys.length
    ? await tx.scope.findMany({
        where: { key: { in: scopeKeys } },
        select: { id: true, key: true },
      })
    : [];
  if (scopes.length !== scopeKeys.length)
    throw new ConnectorError("invalid_scope", "One or more required scopes do not exist.");
  return scopes.sort((left, right) => left.key.localeCompare(right.key));
}

/** Reads fixed application encryption, never the connector envelope provider. */
export function readConnectorSecrets(connector: Connector) {
  const provider = getConnectorProvider(connector.providerType);
  // A registered client keeps its secret with its registration; this one is admin-entered.
  if (provider.registration && !connector.encryptedProviderSecrets)
    return provider.parseSecrets({});
  if (!connector.encryptedProviderSecrets)
    throw new ConnectorError("unavailable", "Connector is not configured.", 503);
  try {
    return provider.parseSecrets(
      JSON.parse(
        unseal("connector-provider-secrets", connector.id, connector.encryptedProviderSecrets),
      ),
    );
  } catch {
    throw new ConnectorError(
      "credential_unavailable",
      "Connector client secret is unavailable.",
      503,
    );
  }
}

/**
 * Attempt statuses in which a code exchange is in flight or tokens of the OAuth client may exist.
 * Only these block a changed OAuth client. The version bump makes every other unfinished attempt
 * stale.
 */
export const tokenHoldingAttemptStatuses = ["PROCESSING", "NEEDS_REVOCATION", "REVOCATION_PENDING"];

/** Shared UI/IaC write path: identity and envelope provider cannot change after creation. */
export async function saveConnectorConfiguration({
  tx,
  value,
  id,
  expectedVersion,
  actor,
  providerSecrets,
}: {
  tx: Tx;
  value: unknown;
  id: string | undefined;
  expectedVersion: number | null;
  actor: ConnectorActor;
  /** Write-only UI input, deliberately separate from the declarative configuration. */
  providerSecrets?: unknown;
}) {
  const config = connectorConfig.parse(value);
  const provider = getConnectorProvider(config.type);
  const providerConfig = provider.parseConfiguration(config.provider);
  const requiredScopes = await resolveRequiredScopes({ tx, scopeKeys: config.requiredScopes });
  const current = id
    ? await tx.connector.findUniqueOrThrow({ where: { id }, include: connectorScopeInclude })
    : null;
  assertConfigurationVersion({ current, expected: expectedVersion });
  if (current && current.key !== config.key)
    throw new ConnectorError("immutable_identity", "Connector identity cannot change.", 409);
  if (current && current.envelopeProvider !== config.envelopeProvider)
    throw new ConnectorError(
      "immutable_provider",
      "Connector envelope provider cannot change.",
      409,
    );
  if (current && current.providerType !== config.type)
    throw new ConnectorError("immutable_provider", "Connector provider type cannot change.", 409);
  if (current && !config.enabled && (await hasMcpDependents(tx, current)))
    throw new ConnectorError(
      "in_use",
      "Remove skill MCP dependencies before disabling this connector.",
      409,
    );
  const clientIdChanged = Boolean(
    current &&
    provider.getConfigurationIdentity(current.providerConfig) !==
      provider.getConfigurationIdentity(providerConfig),
  );
  if (
    current &&
    clientIdChanged &&
    ((await tx.connection.count({ where: { connectorId: current.id } })) ||
      (await tx.connectionAuthorization.count({
        where: { connectorId: current.id, status: { in: tokenHoldingAttemptStatuses } },
      })))
  )
    throw new ConnectorError(
      "in_use",
      "Disconnect and delete connections and attempts before changing the OAuth client.",
      409,
    );
  if (clientIdChanged && config.enabled && providerSecrets === undefined && !provider.registration)
    throw new ConnectorError(
      "missing_secret",
      "Provision the new OAuth client secret before enabling the connector.",
      409,
    );
  // Local deployment keys remain fail-fast; OpenBao is only an operation-time dependency.
  if (config.envelopeProvider === "LOCAL_ENV")
    await encrypt({
      provider: config.envelopeProvider,
      plaintext: "readiness",
      context: "readiness",
    });
  const connectorId = current?.id ?? randomUUID();
  const encryptedProviderSecrets =
    providerSecrets !== undefined
      ? encryptProviderSecrets({ id: connectorId, secrets: provider.parseSecrets(providerSecrets) })
      : clientIdChanged
        ? null
        : (current?.encryptedProviderSecrets ?? null);
  if (config.enabled && !provider.registration) {
    if (!encryptedProviderSecrets)
      throw new ConnectorError(
        "missing_secret",
        "Provision the OAuth client secret before enabling the connector.",
        409,
      );
    if (providerSecrets === undefined && current) readConnectorSecrets(current);
  }
  if (
    current &&
    providerSecrets === undefined &&
    isDeepStrictEqual(buildConnectorState(current), config)
  )
    return current;
  const {
    type,
    provider: _provider,
    requiredScopes: _requiredScopes,
    leases,
    delegation,
    ...coreConfig
  } = config;
  const data = {
    ...coreConfig,
    providerType: type,
    providerConfig,
    encryptedProviderSecrets,
    leaseMaxDays: leases?.maxDays ?? null,
    delegationMaxDays: delegation?.maxDays ?? null,
    delegationServices: delegation?.agentServices ?? [],
    delegationExcept: delegation?.except ?? [],
  };
  const row = current
    ? await tx.connector.update({
        where: { id: current.id, version: expectedVersion! },
        data: {
          ...data,
          requiredScopes: {
            deleteMany: {},
            create: requiredScopes.map(({ id: scopeId }) => ({ scopeId })),
          },
          version: { increment: 1 },
          updatedBy: actor.id,
        },
        include: connectorScopeInclude,
      })
    : await tx.connector.create({
        data: {
          ...data,
          id: connectorId,
          createdBy: actor.id,
          updatedBy: actor.id,
          requiredScopes: {
            create: requiredScopes.map(({ id: scopeId }) => ({ scopeId })),
          },
        },
        include: connectorScopeInclude,
      });
  // A new server or OAuth client needs a new registration. No connection uses the old one and no
  // attempt can still complete with it.
  if (clientIdChanged)
    await tx.connectorRegistration.deleteMany({ where: { connectorId: row.id } });
  if (current && !delegation)
    await keepLimit(tx, current.delegationMaxDays, {
      connections: { some: { connectorId: current.id } },
    });
  const openingChanged = !isDeepStrictEqual(
    current ? connectorDelegationState(current).delegation : undefined,
    delegation,
  );
  await writeConnectorAuditLog({
    tx,
    actor,
    event: "configuration",
    subjectId: row.id,
    operation: "connector.saved",
    ...(openingChanged
      ? {
          details: {
            openedForAgents: delegation
              ? {
                  maxDays: delegation.maxDays,
                  agentServices: delegation.agentServices,
                  ...(delegation.except ? { except: delegation.except.map(banWords) } : {}),
                }
              : null,
          },
        }
      : {}),
  });
  if (providerSecrets !== undefined)
    await writeConnectorAuditLog({
      tx,
      actor,
      event: "configuration",
      subjectId: row.id,
      operation: "secret.provisioned",
    });
  return row;
}

function encryptProviderSecrets({ id, secrets }: { id: string; secrets: object }): string {
  try {
    return seal("connector-provider-secrets", id, JSON.stringify(secrets));
  } catch {
    throw new ConnectorError(
      "credential_unavailable",
      "Application encryption is unavailable.",
      503,
    );
  }
}

/** Replaces only the fixed-encrypted OAuth client secret; provider credentials are separate. */
export async function saveConnectorSecrets({
  id,
  secrets,
  expectedVersion,
  actor,
}: {
  id: string;
  secrets: unknown;
  expectedVersion: number;
  actor: ConnectorActor;
}) {
  return runConnectorTransaction(async (tx) => {
    const connector = await tx.connector.findUniqueOrThrow({ where: { id } });
    assertConfigurationVersion({ current: connector, expected: expectedVersion });
    const encryptedProviderSecrets = encryptProviderSecrets({
      id,
      secrets: getConnectorProvider(connector.providerType).parseSecrets(secrets),
    });
    await tx.connector.update({
      where: { id, version: expectedVersion },
      data: { encryptedProviderSecrets, version: { increment: 1 }, updatedBy: actor.id },
    });
    await writeConnectorAuditLog({
      tx,
      actor,
      event: "configuration",
      subjectId: id,
      operation: "secret.provisioned",
    });
  });
}

/** Atomically deletes a connector and all its local connection state; never revokes provider access. */
export async function deleteConnectorConfiguration({
  tx,
  id,
  version,
  actor,
}: {
  tx: Tx;
  id: string;
  version: number;
  actor: ConnectorActor;
}) {
  const connector = await tx.connector.findUniqueOrThrow({ where: { id } });
  assertConfigurationVersion({ current: connector, expected: version });
  if (await hasMcpDependents(tx, connector))
    throw new ConnectorError(
      "in_use",
      "Remove skill MCP dependencies before deleting this connector.",
      409,
    );
  await releaseFromAgents(tx, { connectorId: id }, actor);
  await deleteConnectionState({ tx, target: { connectorId: id }, actor });
  await tx.connector.delete({ where: { id, version } });
  await writeConnectorAuditLog({
    tx,
    actor,
    event: "configuration",
    subjectId: id,
    operation: "connector.deleted",
  });
}

/** A family dependency survives removal only while another enabled provider remains. It never
 * resolves to a connector of an `ownService` provider and does not hold one back, so an apply
 * agrees with the plan, which reports nothing for it. */
async function hasMcpDependents(
  tx: Tx,
  connector: { id: string; key: string; providerType: string },
) {
  // Not getConnectorProvider: a connector whose type is no longer supported must stay deletable.
  const ownService = connectorProviders.find(
    (provider) => provider.type === connector.providerType,
  )?.ownService;
  const alternatives = await tx.connector.count({
    where: { id: { not: connector.id }, providerType: connector.providerType, enabled: true },
  });
  return tx.skill.count({
    where: {
      OR: [
        { mcpDependencies: { array_contains: [{ connectorKey: connector.key }] } },
        ...(alternatives || ownService
          ? []
          : [
              {
                mcpDependencies: {
                  array_contains: [{ kind: "connector", connectorType: connector.providerType }],
                },
              },
            ]),
      ],
    },
  });
}

/** Lists only non-secret configuration and presence flags. */
export async function listManagedConnectorConfiguration() {
  const connectors = await db.connector.findMany({
    include: { iacBinding: true, ...connectorScopeInclude },
    orderBy: { key: "asc" },
  });
  return {
    connectors: connectors.map((row) => ({
      id: row.id,
      version: row.version,
      config: buildConnectorState(row),
      capabilities: connectorCapabilities(getConnectorProvider(row.providerType)),
      staticProvisioning: Boolean(getConnectorProvider(row.providerType).staticConnection),
      managed: Boolean(row.iacBinding),
      secretConfigured: Boolean(row.encryptedProviderSecrets),
    })),
  };
}
