import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { db, type Connector, type Connection, type Prisma } from "@weldall/db";
import { z } from "zod";
import { WELDALL_ISSUER } from "../../oauth/constants";
import { logger } from "../../observability/logger";
import {
  ConnectorError,
  connectionName,
  type AuthorizedConnectorActor,
  type ConnectorActor,
} from "../contracts";
import { readConnectorSecrets, runConnectorTransaction } from "../configuration";
import { getConnectorProvider } from "../registry";
import { ProviderTokenError, RejectedProviderCredentials } from "../errors";
import { connectorCapabilities, type ProviderGrant } from "../provider";
import {
  prepareSecretEnvelope,
  prepareSecretEncryption,
  persistSecretEnvelope,
  loadSecretEnvelope,
  decryptSecretEnvelope,
} from "../encryption";
import { EnvelopeEncryptionError } from "../envelope-errors";
import { writeConnectorAuditLog } from "../audit";
import {
  assertConnectorAccess,
  canAccessConnector,
  getConnectorRequiredScopeKeys,
  connectorScopeInclude,
} from "../access";
import { endDelegationsWithout, endingActor } from "../../delegations/end";
import { effectiveScopesRequiringSystemScopeFor } from "../../policy/resources";
import { deleteConnectionState } from "./deletion";
import {
  connectionUseInclude,
  prepareConnectionAccess,
  canUseConnection,
  liveConnectorActor,
} from "./connection-access";
import { ensureConnectorRegistration, readConnectorRegistration } from "./registration";
import { managementBindingInclude, managementMetadata } from "../../domain/configuration";

type Tx = Prisma.TransactionClient;

/** Discard prepared ciphertext/plaintext if any observed lifecycle or policy state changed. */
function assertUnchanged(before: unknown, after: unknown) {
  if (!isDeepStrictEqual(before, after))
    throw new ConnectorError("conflict", "Connection state changed; retry the operation.", 409);
}

/** Usage counters do not invalidate credentials; lifecycle, grants and connector policy do. */
function assertConnectionUnchanged(
  before: Connection & { connector: Connector },
  after: Connection & { connector: Connector },
) {
  for (const key of [
    "id",
    "ownerId",
    "connectorId",
    "credentialId",
    "version",
    "status",
    "enabled",
    "refreshStartedAt",
    "providerSelection",
    "providerGrant",
    "connector",
  ] as const)
    assertUnchanged(before[key], after[key]);
}

/** Only called outside transaction callbacks, after authorizing the owning row. */
async function readSecret({
  id,
  context,
  connectorId,
}: {
  id: string;
  context: string;
  connectorId: string;
}) {
  return decryptSecretEnvelope({
    ...(await loadSecretEnvelope({ tx: db, id, connectorId })),
    context,
  });
}
export const connectorCallbackUrl = (providerType: string) =>
  `${WELDALL_ISSUER}/api/connectors/${providerType}/callback`;
/** Callback routing is fixed by the reviewed provider discriminator and, for an `ownService`
 * provider, the stored connector key, never caller input. */
const buildCallbackUrl = (connector: Connector) => {
  const { type, ownService } = getConnectorProvider(connector.providerType);
  const callback = connectorCallbackUrl(type);
  return ownService ? `${callback}/${connector.key}` : callback;
};
/** Serializes opaque provider objects without teaching persistence their internal shape. */
const serializeProviderJson = (value: object): Prisma.InputJsonObject =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;
/** Derives non-reversible comparison values for OAuth state and account metadata. */
const hashValue = (value: string) => createHash("sha256").update(value).digest("hex");
const attemptPayload = z
  .object({
    attempt: z.unknown(),
    credentials: z.unknown().optional(),
  })
  .strict();
/** A connection that serves requests now: what `readiness: "READY"` in the metadata means. */
export const readyConnectionWhere = {
  enabled: true,
  credentialId: { not: null },
  status: "READY",
  connector: { enabled: true },
} satisfies Prisma.ConnectionWhereInput;
export const metadataSelect = {
  key: true,
  accessMode: true,
  enabled: true,
  credentialId: true,
  useScopes: { include: { scope: { select: { key: true } } } },
  id: true,
  ownerId: true,
  connectorId: true,
  name: true,
  accountId: true,
  accountName: true,
  providerSelection: true,
  providerGrant: true,
  status: true,
  version: true,
  lastUsedAt: true,
  requestCount: true,
  revocationError: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ConnectionSelect;
/**
 * Enforces owner authority for every connection workflow. Administrators may inspect or disconnect,
 * but never execute as another owner; future connection leases may extend this boundary.
 */
export function assertConnectionOwner({ ownerId, actorId }: { ownerId: string; actorId: string }) {
  if (ownerId !== actorId) throw new ConnectorError("not_found", "Connection not found.", 404);
}
/** Builds the credential-free connection representation returned by CLI and admin metadata APIs. */
export function buildConnectionMetadata({
  row,
  connector,
}: {
  row: Prisma.ConnectionGetPayload<{ select: typeof metadataSelect }>;
  connector: Connector;
}) {
  return {
    id: row.id,
    key: row.key,
    accessMode: row.accessMode,
    useScopes: row.useScopes.map(({ scope }) => scope.key).sort(),
    ownerId: row.ownerId,
    connectorId: row.connectorId,
    name: row.name,
    accountId: row.accountId,
    accountName: row.accountName,
    ...(row.credentialId
      ? getConnectorProvider(connector.providerType).describeConnection({
          selection: row.providerSelection,
          grant: row.providerGrant,
        })
      : {
          selectedScopes: [],
          grantedScopes: [],
          scopeLabels: {},
          details: [],
          usage: {
            instructions: [
              "Provision a credential in the admin UI before enabling this connection.",
            ],
            examples: [],
          },
        }),
    enabled: row.enabled,
    hasCredential: Boolean(row.credentialId),
    readiness: !row.credentialId
      ? "MISSING_CREDENTIAL"
      : !row.enabled
        ? "DISABLED"
        : !connector.enabled
          ? "CONNECTOR_DISABLED"
          : row.status,
    status: row.status,
    version: row.version,
    lastUsedAt: row.lastUsedAt,
    requestCount: row.requestCount,
    revocationError: row.revocationError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    connectorKey: connector.key,
    connectorEnabled: connector.enabled,
    capabilities: connectorCapabilities(getConnectorProvider(connector.providerType)),
  };
}
/** Resolves an owner-scoped connection by stable ID first and then by owner-unique name. */
export async function findOwnedConnection({
  tx,
  selector,
  actor,
}: {
  tx: Tx;
  selector: string;
  actor: ConnectorActor;
}) {
  // Stable IDs take precedence over names; a second connection's name cannot shadow an ID.
  const row =
    (await tx.connection.findFirst({
      where: { ownerId: actor.id, id: selector, accessMode: "OWNER_ONLY" },
      include: connectionUseInclude,
    })) ??
    (await tx.connection.findFirst({
      where: { ownerId: actor.id, name: selector, accessMode: "OWNER_ONLY" },
      include: connectionUseInclude,
    }));
  if (!row) throw new ConnectorError("not_found", "Connection not found.", 404);
  assertConnectionOwner({ ownerId: row.ownerId, actorId: actor.id });
  return row;
}
/** Lists credential-free connection metadata for an owner or the administrative overview. */
export async function listConnections(actor?: ConnectorActor) {
  const rows = await db.connection.findMany({
    where: actor ? { ownerId: actor.id } : {},
    select: {
      ...metadataSelect,
      connector: true,
      owner: { select: { name: true, email: true } },
      iacBinding: managementBindingInclude,
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return rows.map(({ connector, owner, iacBinding, ...row }) => ({
    ...buildConnectionMetadata({ row, connector }),
    owner,
    management: managementMetadata(iacBinding),
  }));
}
/** Runtime projection deliberately excludes manager identity and internal lifecycle metadata. */
export async function listAccessibleConnections(
  actor: AuthorizedConnectorActor,
  connectorKey?: string,
  client: Tx = db,
) {
  // A user's scopes come from this request's live authentication; a machine's token needs the
  // stored client, and a lease or a delegation its live state.
  const live =
    actor.type === "machine" || actor.lease || actor.delegation
      ? await liveConnectorActor(actor)
      : actor;
  const rows = await client.connection.findMany({
    where: {
      enabled: true,
      credentialId: { not: null },
      ...(actor.delegation && { id: { in: [...actor.delegation.connectionIds] } }),
      connector: {
        enabled: true,
        ...(connectorKey ? { key: connectorKey } : {}),
        requiredScopes: { every: { scope: { key: { in: [...live.scopeKeys] } } } },
      },
      OR: [
        ...(actor.type !== "machine"
          ? [{ ownerId: actor.id, accessMode: "OWNER_ONLY" as const }]
          : []),
        {
          accessMode: "SCOPED" as const,
          status: "READY" as const,
          useScopes: { some: {}, every: { scope: { key: { in: [...live.scopeKeys] } } } },
        },
      ],
    },
    select: { ...metadataSelect, connector: { include: connectorScopeInclude } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return rows
    .filter(
      (row) =>
        canUseConnection(row, live) &&
        canAccessConnector({ connector: row.connector, actor: live }),
    )
    .map((row) => {
      const { ownerId: _ownerId, ...metadata } = buildConnectionMetadata({
        row,
        connector: row.connector,
      });
      return row.accessMode === "OWNER_ONLY" ? { ...metadata, ownerId: row.ownerId } : metadata;
    });
}
/** Reads one connection for the admin detail page, independently of the bounded overview. */
export async function getConnectionDetails(id: string) {
  const result = await db.connection.findUnique({
    where: { id },
    select: {
      ...metadataSelect,
      connector: true,
      owner: { select: { name: true, email: true } },
      iacBinding: managementBindingInclude,
    },
  });
  if (!result) throw new ConnectorError("not_found", "Connection not found.", 404);
  const { connector, owner, iacBinding, ...row } = result;
  return {
    ...buildConnectionMetadata({ row, connector }),
    owner,
    management: managementMetadata(iacBinding),
  };
}
/** Lists enabled connector catalogs and setup metadata exposed to authenticated CLI users. */
export async function listConnectors(actor: AuthorizedConnectorActor) {
  if (actor.delegation) actor = await liveConnectorActor(actor);
  return (
    await db.connector.findMany({
      where: { enabled: true },
      include: connectorScopeInclude,
      orderBy: { key: "asc" },
    })
  )
    .filter((connector) => canAccessConnector({ connector, actor }))
    .map((connector) => ({
      key: connector.key,
      name: connector.name,
      type: getConnectorProvider(connector.providerType).type,
      capabilities: connectorCapabilities(getConnectorProvider(connector.providerType)),
      ...(getConnectorProvider(connector.providerType).ownService ? { ownService: true } : {}),
      requiredScopes: getConnectorRequiredScopeKeys(connector),
      ...getConnectorProvider(connector.providerType).describeSetup({
        config: connector.providerConfig,
      }),
    }));
}
/** Stops setup and execution when an administrator has disabled the connector. */
function assertConnectorEnabled(connector: Connector) {
  if (!connector.enabled) throw new ConnectorError("disabled", "Connector is disabled.", 409);
}
/** Removes an authorization attempt's encrypted OAuth payload after terminal handling. */
async function clearAuthorizationPayload({
  tx,
  id,
  payloadId,
}: {
  tx: Tx;
  id: string;
  payloadId: string | null;
}) {
  await tx.connectionAuthorization.update({ where: { id }, data: { payloadId: null } });
  if (payloadId) await tx.encryptedValue.delete({ where: { id: payloadId } });
}
/** Bounded opportunistic cleanup. Failed exchanges with retained tokens are never silently discarded. */
export async function cleanupAttempts() {
  const expired = await db.connectionAuthorization.findMany({
    where: {
      expiresAt: { lt: new Date() },
      status: { in: ["SETUP", "AUTHORIZING", "COMPLETED", "CANCELLED", "FAILED", "EXPIRED"] },
    },
    take: 50,
    orderBy: { expiresAt: "asc" },
  });
  for (const a of expired)
    await runConnectorTransaction(async (tx) => {
      const removed = await tx.connectionAuthorization.deleteMany({
        where: { id: a.id, status: a.status },
      });
      if (removed.count && a.payloadId)
        await tx.encryptedValue.delete({ where: { id: a.payloadId } });
    });
}
const idList = (rows: { id: string }[]) =>
  rows
    .map(({ id }) => id)
    .sort()
    .join();
/** Starts an owner-scoped connection attempt and returns the short-lived browser setup URL. */
export async function startConnection({
  actor,
  input,
}: {
  actor: AuthorizedConnectorActor;
  input: {
    connector: string;
    name: string;
    reconnect?: string | undefined;
    site?: string | undefined;
  };
}) {
  await cleanupAttempts();
  return runConnectorTransaction(async (tx) => {
    const connector = await tx.connector.findUnique({
      where: { key: input.connector },
      include: connectorScopeInclude,
    });
    if (!connector) throw new ConnectorError("not_found", "Connector not found.", 404);
    assertConnectorEnabled(connector);
    assertConnectorAccess({ connector, actor });
    const prior = input.reconnect
      ? await findOwnedConnection({ tx, selector: input.reconnect, actor })
      : null;
    if (
      prior &&
      (prior.connectorId !== connector.id ||
        !["READY", "RECONNECT_REQUIRED"].includes(prior.status))
    )
      throw new ConnectorError(
        "conflict",
        "This connection cannot be reconnected in its current state.",
        409,
      );
    const name = prior?.name ?? connectionName.parse(input.name);
    if (
      !prior &&
      (await tx.connection.findFirst({
        where: { ownerId: actor.id, name, accessMode: "OWNER_ONLY" },
      }))
    )
      throw new ConnectorError("name_exists", "Connection name already exists.", 409);
    if (
      (await tx.connectionAuthorization.count({
        where: {
          ownerId: actor.id,
          status: {
            in: ["SETUP", "AUTHORIZING", "PROCESSING", "NEEDS_REVOCATION", "REVOCATION_PENDING"],
          },
          expiresAt: { gt: new Date() },
        },
      })) >= 10
    )
      throw new ConnectorError(
        "rate_limit",
        "Too many authorization attempts. Cancel an attempt or wait for expiry.",
        429,
      );
    const provider = getConnectorProvider(connector.providerType);
    if (input.site !== undefined && (!provider.sites || prior))
      throw new ConnectorError(
        "site_unsupported",
        prior
          ? "A reconnected connection keeps its site."
          : "This connector has no sites to choose from.",
      );
    const selection = provider.buildInitialSelection({
      config: connector.providerConfig,
      ...(prior ? { previousSelection: prior.providerSelection } : {}),
      site: input.site,
    });
    const attempt = await tx.connectionAuthorization.create({
      data: {
        ownerId: actor.id,
        connectorId: connector.id,
        connectorVersion: connector.version,
        connectionId: prior?.id ?? null,
        connectionVersion: prior?.version ?? null,
        name,
        providerSelection: serializeProviderJson(selection),
        expiresAt: new Date(Date.now() + 10 * 60_000),
      },
    });
    await writeConnectorAuditLog({
      tx,
      actor,
      event: "lifecycle",
      subjectId: attempt.id,
      operation: "authorization.started",
      details: { connectorId: connector.id },
    });
    // Future external resources may advertise a scope catalog or their own short-lived setup URL; no credentials need transfer.
    return {
      id: attempt.id,
      setupUrl: `${WELDALL_ISSUER}/connections/setup/${attempt.id}`,
      expiresAt: attempt.expiresAt,
    };
  });
}
/** Returns one owner's credential-free authorization attempt for CLI polling and browser setup. */
export async function getAuthorizationAttempt({
  actor,
  id,
}: {
  actor: AuthorizedConnectorActor;
  id: string;
}) {
  const a = await db.connectionAuthorization.findUnique({
    where: { id },
    include: {
      connector: { include: connectorScopeInclude },
      connection: { select: metadataSelect },
    },
  });
  if (!a) throw new ConnectorError("not_found", "Authorization attempt not found.", 404);
  assertConnectionOwner({ ownerId: a.ownerId, actorId: actor.id });
  assertConnectorAccess({ connector: a.connector, actor });
  const status =
    a.expiresAt <= new Date() && ["SETUP", "AUTHORIZING"].includes(a.status) ? "EXPIRED" : a.status;
  return {
    id: a.id,
    status,
    connector: {
      key: a.connector.key,
      name: a.connector.name,
      version: a.connectorVersion,
      providerType: a.connector.providerType,
    },
    ...getConnectorProvider(a.connector.providerType).describeSetup({
      config: a.connector.providerConfig,
      previousSelection: a.providerSelection,
    }),
    expiresAt: a.expiresAt,
    // Clients key on failure.code; the message is fixed text for people.
    failure: a.failureCode ? { code: a.failureCode, message: a.failureMessage } : null,
    connection:
      a.status === "COMPLETED" && a.connection
        ? buildConnectionMetadata({ row: a.connection, connector: a.connector })
        : null,
  };
}
/** Validates owner setup through the provider and binds its authorization attempt to this owner. */
export async function submitScopeSelection({
  actor,
  id,
  selection,
}: {
  actor: AuthorizedConnectorActor;
  id: string;
  selection: unknown;
}) {
  const readAttempt = async (tx: Tx) => {
    const a = await tx.connectionAuthorization.findUniqueOrThrow({
      where: { id },
      include: { connector: { include: connectorScopeInclude } },
    });
    assertConnectionOwner({ ownerId: a.ownerId, actorId: actor.id });
    assertConnectorEnabled(a.connector);
    assertConnectorAccess({ connector: a.connector, actor });
    if (
      a.status !== "SETUP" ||
      a.expiresAt <= new Date() ||
      a.connectorVersion !== a.connector.version
    )
      throw new ConnectorError(
        "stale_attempt",
        "Setup expired or configuration changed. Start again.",
        409,
      );
    return a;
  };
  const a = await readAttempt(db);
  const provider = getConnectorProvider(a.connector.providerType);
  const validated = provider.validateSetupInput({
    config: a.connector.providerConfig,
    value: selection,
  });
  const authorization = await provider.beginAuthorization({
    config: a.connector.providerConfig,
    secrets: readConnectorSecrets(a.connector),
    selection: validated,
    callbackUrl: buildCallbackUrl(a.connector),
    registration: await ensureConnectorRegistration(a.connector, buildCallbackUrl(a.connector)),
  });
  const envelope = await prepareSecretEnvelope({
    provider: a.connector.envelopeProvider,
    connectorId: a.connectorId,
    context: `attempt:${id}:oauth`,
    plaintext: JSON.stringify({ attempt: authorization.attempt }),
  });
  return runConnectorTransaction(async (tx) => {
    assertUnchanged(a, await readAttempt(tx));
    const payload = await persistSecretEnvelope({ tx, envelope });
    await tx.connectionAuthorization.update({
      where: { id, status: "SETUP" },
      data: {
        providerSelection: serializeProviderJson(validated),
        stateHash: hashValue(authorization.state),
        payloadId: payload.id,
        status: "AUTHORIZING",
      },
    });
    return { url: authorization.url };
  });
}
/**
 * Verifies the authenticated owner before claiming single-use state or exchanging a code, then
 * revalidates connector policy and revisions when committing the resulting connection.
 */
export async function completeConnection({
  browser,
  state,
  code,
  cancelled,
  callbackPath,
}: {
  browser: Pick<ConnectorActor, "id">;
  state: string;
  code: string | null;
  cancelled: boolean;
  callbackPath: string;
}) {
  const pending = await db.connectionAuthorization.findUnique({
    where: { stateHash: hashValue(state) },
    include: {
      connector: { include: connectorScopeInclude },
      owner: { select: { email: true, emailVerified: true } },
    },
  });
  if (
    !pending ||
    !pending.owner.emailVerified ||
    pending.status !== "AUTHORIZING" ||
    pending.expiresAt <= new Date() ||
    pending.connectorVersion !== pending.connector.version ||
    // A code received on another connector's route must not reach this connector's token endpoint.
    callbackPath !== new URL(buildCallbackUrl(pending.connector)).pathname
  )
    throw new ConnectorError("stale_attempt", "Authorization expired or already used.", 409);
  assertConnectionOwner({ ownerId: pending.ownerId, actorId: browser.id });
  const scopeKeys = await effectiveScopesRequiringSystemScopeFor({
    email: pending.owner.email,
    requiredSystemScope: "weldall:login",
  });
  if (!scopeKeys)
    throw new ConnectorError(
      "unauthorized",
      "Sign in to Weldall with an active login permission.",
      401,
    );
  const scopeActor: AuthorizedConnectorActor = {
    id: pending.ownerId,
    email: pending.owner.email,
    requestId: pending.id,
    scopeKeys,
  };
  assertConnectorEnabled(pending.connector);
  assertConnectorAccess({ connector: pending.connector, actor: scopeActor });
  if (!pending.payloadId)
    throw new ConnectorError("stale_attempt", "Authorization expired or already used.", 409);
  const payload = attemptPayload.parse(
    JSON.parse(
      await readSecret({
        id: pending.payloadId,
        connectorId: pending.connectorId,
        context: `attempt:${pending.id}:oauth`,
      }),
    ),
  );
  const claimed = await runConnectorTransaction(async (tx) => {
    const a = await tx.connectionAuthorization.findUnique({
      where: { stateHash: hashValue(state) },
      include: { connector: { include: connectorScopeInclude } },
    });
    if (
      !a ||
      a.status !== "AUTHORIZING" ||
      a.expiresAt <= new Date() ||
      a.connectorVersion !== a.connector.version ||
      !a.payloadId ||
      a.payloadId !== pending.payloadId ||
      a.connectorId !== pending.connectorId ||
      a.connectorVersion !== pending.connectorVersion
    )
      throw new ConnectorError("stale_attempt", "Authorization expired or already used.", 409);
    assertConnectionOwner({ ownerId: a.ownerId, actorId: browser.id });
    assertConnectorEnabled(a.connector);
    assertConnectorAccess({ connector: a.connector, actor: scopeActor });
    await tx.connectionAuthorization.update({
      where: { id: a.id, status: "AUTHORIZING" },
      data: { status: cancelled ? "CANCELLED" : "PROCESSING", stateHash: null },
    });
    if (cancelled) {
      await clearAuthorizationPayload({ tx, id: a.id, payloadId: a.payloadId });
      return null;
    }
    return { a, payload, secrets: readConnectorSecrets(a.connector) };
  });
  if (!claimed) return "cancelled" as const;
  const { a } = claimed;
  const actor = scopeActor;
  const provider = getConnectorProvider(a.connector.providerType);
  // Tokens returned by OAuth must never fall back to plaintext or another envelope provider.
  const revokeUnstoredCredentials = async (credentials: unknown) => {
    let revoked = false;
    try {
      revoked =
        (
          await provider.disconnectGrant({
            config: a.connector.providerConfig,
            secrets: claimed.secrets,
            credentials,
          })
        ).status === "revoked";
    } catch {
      /* Only fixed audit metadata is emitted below. */
    }
    await runConnectorTransaction(async (tx) => {
      // Retained ciphertext remains available for explicit retry until revocation is confirmed.
      const active = await tx.connectionAuthorization.updateMany({
        where: {
          id: a.id,
          status: { in: revoked ? ["PROCESSING", "NEEDS_REVOCATION"] : ["PROCESSING"] },
          payloadId: a.payloadId,
        },
        data: { status: "FAILED", stateHash: null },
      });
      if (active.count) await clearAuthorizationPayload({ tx, id: a.id, payloadId: a.payloadId });
      await writeConnectorAuditLog({
        tx,
        actor,
        event: "lifecycle",
        subjectId: a.id,
        operation: revoked
          ? "authorization.credentials_revoked"
          : "authorization.revocation_unconfirmed",
        outcome: revoked ? "success" : "failed",
      });
    });
  };
  const prepareCredentials = async (credentials: unknown, context: string, plaintext: string) => {
    try {
      return await prepareSecretEnvelope({
        provider: a.connector.envelopeProvider,
        connectorId: a.connectorId,
        context,
        plaintext,
      });
    } catch (error) {
      await revokeUnstoredCredentials(credentials);
      throw error;
    }
  };
  let result: Awaited<ReturnType<typeof provider.completeAuthorization>>;
  let connectionIds = "";
  try {
    if (!code) throw new ConnectorError("invalid_callback", "Authorization code missing.");
    const connections = await db.connection.findMany({
      where: { ownerId: a.ownerId, connectorId: a.connectorId, accessMode: "OWNER_ONLY" },
      select: { id: true, accountId: true, providerGrant: true },
    });
    connectionIds = idList(connections);
    const previous = connections.find((connection) => connection.id === a.connectionId);
    result = await provider.completeAuthorization({
      config: a.connector.providerConfig,
      secrets: claimed.secrets,
      selection: a.providerSelection,
      callback: new URLSearchParams({ code }),
      attempt: payload.attempt,
      callbackUrl: buildCallbackUrl(a.connector),
      registration: await readConnectorRegistration(a.connector),
      connections: connections.map((connection) => ({
        accountId: connection.accountId,
        grant: provider.parseGrant(connection.providerGrant),
      })),
      previousGrant: previous && provider.parseGrant(previous.providerGrant),
    });
  } catch (error) {
    logger.error(
      {
        event: "connector.connection.completion.failed",
        provider: provider.type,
        phase: "provider_authorization",
        authorizationId: a.id,
        connectorId: a.connectorId,
        errorCode: error instanceof ConnectorError ? error.code : "provider_error",
      },
      "Connector provider authorization failed",
    );
    const envelope =
      error instanceof RejectedProviderCredentials
        ? await prepareCredentials(
            error.credentials,
            `attempt:${a.id}:oauth`,
            JSON.stringify({ ...payload, credentials: error.credentials }),
          )
        : null;
    const retained = await runConnectorTransaction(async (tx) => {
      const active = await tx.connectionAuthorization.updateMany({
        where: {
          id: a.id,
          status: "PROCESSING",
          payloadId: a.payloadId,
          ownerId: a.ownerId,
          connectorId: a.connectorId,
        },
        data: {
          status: error instanceof RejectedProviderCredentials ? "NEEDS_REVOCATION" : "FAILED",
          ...(error instanceof ConnectorError
            ? { failureCode: error.code, failureMessage: error.message }
            : {}),
        },
      });
      // Administrative deletion wins over late provider results, including rejected credentials.
      if (!active.count) return false;
      if (envelope) {
        await persistSecretEnvelope({ tx, envelope, id: a.payloadId });
      } else {
        await clearAuthorizationPayload({ tx, id: a.id, payloadId: a.payloadId });
      }
      await writeConnectorAuditLog({
        tx,
        actor,
        event: "lifecycle",
        subjectId: a.id,
        operation: "authorization.failed",
        outcome: "failed",
      });
      return true;
    });
    if (!retained && error instanceof RejectedProviderCredentials)
      await revokeUnstoredCredentials(error.credentials);
    return "failed" as const;
  }
  // Preserve newly received credentials before policy validation, so a rejected callback has an explicit revocation path.
  const retainedEnvelope = await prepareCredentials(
    result.credentials,
    `attempt:${a.id}:oauth`,
    JSON.stringify({ ...payload, credentials: result.credentials }),
  );
  const retained = await runConnectorTransaction(async (tx) => {
    const active = await tx.connectionAuthorization.updateMany({
      where: {
        id: a.id,
        status: "PROCESSING",
        payloadId: a.payloadId,
        ownerId: a.ownerId,
        connectorId: a.connectorId,
      },
      data: { status: "NEEDS_REVOCATION" },
    });
    if (!active.count) return false;
    await persistSecretEnvelope({ tx, envelope: retainedEnvelope, id: a.payloadId });
    return true;
  });
  if (!retained) {
    await revokeUnstoredCredentials(result.credentials);
    return "failed" as const;
  }
  try {
    const readCompletion = async (tx: Tx) => {
      const fresh = await tx.connectionAuthorization.findUnique({
        where: { id: a.id },
        include: { connector: { include: connectorScopeInclude } },
      });
      if (!fresh) return null;
      assertConnectionOwner({ ownerId: fresh.ownerId, actorId: actor.id });
      if (
        fresh.connectorId !== a.connectorId ||
        fresh.connectionId !== a.connectionId ||
        fresh.payloadId !== a.payloadId
      )
        throw new ConnectorError("conflict", "Authorization changed; retry.", 409);
      assertConnectorEnabled(fresh.connector);
      assertConnectorAccess({ connector: fresh.connector, actor: scopeActor });
      if (
        fresh.status !== "NEEDS_REVOCATION" ||
        fresh.connectorVersion !== fresh.connector.version ||
        fresh.expiresAt <= new Date()
      )
        throw new ConnectorError("stale_attempt", "Authorization expired or policy changed.", 409);
      provider.validateSetupInput({
        config: fresh.connector.providerConfig,
        value: fresh.providerSelection,
      });
      // CompleteAuthorization checked exact consent against this pinned configuration revision.
      const grant = provider.parseGrant(result.grant);
      // The provider chose a new connection's site against this list; one added meanwhile could duplicate it.
      const current = await tx.connection.findMany({
        where: { ownerId: fresh.ownerId, connectorId: fresh.connectorId, accessMode: "OWNER_ONLY" },
        select: { id: true },
      });
      if (provider.sites && !fresh.connectionId && idList(current) !== connectionIds)
        throw new ConnectorError(
          "conflict",
          "Your connections changed during authorization. Connect again.",
          409,
        );
      const prior = fresh.connectionId
        ? await tx.connection.findUniqueOrThrow({ where: { id: fresh.connectionId } })
        : null;
      if (
        prior &&
        (prior.ownerId !== fresh.ownerId ||
          prior.connectorId !== fresh.connectorId ||
          prior.version !== fresh.connectionVersion ||
          !["READY", "RECONNECT_REQUIRED"].includes(prior.status) ||
          prior.accountId !== result.accountId)
      )
        throw new ConnectorError(
          "stale_connection",
          "Connection changed or a different provider account was selected.",
          409,
        );
      return { fresh, prior, grant };
    };
    const observed = await readCompletion(db);
    if (!observed) return "failed" as const;
    const connectionId = observed.prior?.id ?? randomUUID();
    const envelope = await prepareCredentials(
      result.credentials,
      `connection:${connectionId}:credentials`,
      JSON.stringify(result.credentials),
    );
    const completed = await runConnectorTransaction(async (tx) => {
      const current = await readCompletion(tx);
      if (!current) return false;
      assertUnchanged(observed.fresh, current.fresh);
      const { fresh, prior, grant } = current;
      const row =
        prior ??
        (await tx.connection.create({
          data: {
            id: connectionId,
            ownerId: fresh.ownerId,
            connectorId: fresh.connectorId,
            name: fresh.name,
            accountId: result.accountId,
            accountName: result.accountName,
            providerSelection: fresh.providerSelection as Prisma.InputJsonValue,
            providerGrant: serializeProviderJson(grant),
          },
        }));
      const secret = await persistSecretEnvelope({ tx, envelope, id: row.credentialId });
      await tx.connection.update({
        where: { id: row.id, version: row.version },
        data: {
          credentialId: secret.id,
          status: "READY",
          providerSelection: fresh.providerSelection as Prisma.InputJsonValue,
          providerGrant: serializeProviderJson(grant),
          accountName: result.accountName,
          refreshStartedAt: null,
          revocationError: null,
          version: { increment: 1 },
        },
      });
      await tx.connectionAuthorization.update({
        where: { id: a.id },
        data: { status: "COMPLETED", connectionId: row.id },
      });
      await clearAuthorizationPayload({ tx, id: a.id, payloadId: a.payloadId });
      await writeConnectorAuditLog({
        tx,
        actor,
        event: "lifecycle",
        subjectId: row.id,
        operation: prior ? "connection.reconnected" : "connection.connected",
        details: { connectorId: row.connectorId, accountId: row.accountId },
      });
      return true;
    });
    return completed ? ("success" as const) : ("failed" as const);
  } catch (error) {
    if (error instanceof EnvelopeEncryptionError) throw error;
    logger.error(
      {
        event: "connector.connection.completion.failed",
        provider: provider.type,
        phase: "grant_validation_or_persistence",
        authorizationId: a.id,
        connectorId: a.connectorId,
        errorCode: error instanceof ConnectorError ? error.code : "persistence_error",
      },
      "Connector grant validation or persistence failed",
    );
    if (error instanceof ConnectorError)
      await db.connectionAuthorization.updateMany({
        where: { id: a.id, status: "NEEDS_REVOCATION" },
        data: { failureCode: error.code, failureMessage: error.message },
      });
    await writeConnectorAuditLog({
      tx: db,
      actor,
      event: "lifecycle",
      subjectId: a.id,
      operation: "authorization.cleanup_required",
      outcome: "failed",
    });
    return "failed" as const;
  }
}
/** Cancels an authorization attempt and revokes any retained provider grant before local cleanup. */
export async function cancelAuthorizationAttempt({
  actor,
  id,
  administrator = false,
}: {
  actor: ConnectorActor;
  id: string;
  administrator?: boolean;
}) {
  const a = await db.connectionAuthorization.findUniqueOrThrow({
    where: { id },
    include: { connector: true },
  });
  if (!administrator) assertConnectionOwner({ ownerId: a.ownerId, actorId: actor.id });
  if (a.status === "COMPLETED")
    throw new ConnectorError("completed", "Disconnect the completed connection instead.", 409);
  if (a.status === "PROCESSING")
    throw new ConnectorError(
      "in_progress",
      "Provider exchange is in progress or was interrupted. Check status; expired interrupted exchanges require administrator review of the provider grant.",
      409,
    );
  let expectedStatus = a.status;
  let revocationUnsupported = false;
  if (["NEEDS_REVOCATION", "REVOCATION_PENDING"].includes(a.status) && a.payloadId) {
    const payloadId = a.payloadId;
    const value = attemptPayload.parse(
      JSON.parse(
        await readSecret({
          id: a.payloadId,
          connectorId: a.connectorId,
          context: `attempt:${id}:oauth`,
        }),
      ),
    );
    await runConnectorTransaction(async (tx) => {
      const fresh = await tx.connectionAuthorization.findUniqueOrThrow({
        where: { id },
        include: { connector: true },
      });
      if (!administrator) assertConnectionOwner({ ownerId: fresh.ownerId, actorId: actor.id });
      assertUnchanged(a, fresh);
      await tx.connectionAuthorization.update({
        where: { id, status: a.status, payloadId },
        data: { status: "REVOCATION_PENDING", stateHash: null },
      });
    });
    expectedStatus = "REVOCATION_PENDING";
    try {
      if (value.credentials) {
        const remote = await getConnectorProvider(a.connector.providerType).disconnectGrant({
          config: a.connector.providerConfig,
          secrets: readConnectorSecrets(a.connector),
          credentials: value.credentials,
        });
        revocationUnsupported = remote.status === "unsupported";
        if (remote.status !== "revoked" && !revocationUnsupported)
          throw new ConnectorError(
            "revocation_unconfirmed",
            "Provider revocation is unconfirmed.",
            502,
          );
      }
    } catch (error) {
      await writeConnectorAuditLog({
        tx: db,
        actor,
        event: "lifecycle",
        subjectId: id,
        operation: "authorization.revocation_unconfirmed",
        outcome: "failed",
      });
      throw error;
    }
  }
  await runConnectorTransaction(async (tx) => {
    const removed = await tx.connectionAuthorization.updateMany({
      where: {
        id,
        status: expectedStatus,
        payloadId: a.payloadId,
        ownerId: a.ownerId,
        connectorId: a.connectorId,
      },
      data: { status: "CANCELLED", stateHash: null },
    });
    if (!removed.count) throw new ConnectorError("conflict", "Authorization changed; reload.", 409);
    await clearAuthorizationPayload({ tx, id, payloadId: a.payloadId });
    await writeConnectorAuditLog({
      tx,
      actor,
      event: "lifecycle",
      subjectId: id,
      operation: revocationUnsupported
        ? "authorization.cancelled_revocation_unsupported"
        : "authorization.cancelled",
    });
  });
  return revocationUnsupported
    ? {
        message:
          "Setup removed from Weldall. Provider revocation is unsupported; remove access in provider account settings. This may affect other connections using the same application.",
      }
    : {};
}
/** Decrypts only owner-authorized state and delegates credential validation to its provider. */
async function readStoredCredentials({
  connection,
  connector,
}: {
  connection: Connection;
  connector: Connector;
}) {
  if (!connection.credentialId)
    throw new ConnectorError("reconnect_required", "Reconnect this connection.", 409);
  return getConnectorProvider(connector.providerType).parseCredentials(
    JSON.parse(
      await readSecret({
        connectorId: connector.id,
        id: connection.credentialId,
        context: `connection:${connection.id}:credentials`,
      }),
    ),
  );
}
/**
 * Returns usable credentials for proxy execution, using a persisted compare-and-set as the
 * cross-process refresh claim; ambiguous outcomes require reconnect instead of blind retries.
 */
export async function accessCredentials({
  actor,
  selector,
  resolve,
}: {
  actor: AuthorizedConnectorActor;
  selector: string;
  /** The caller's prepared access, so one use looks up memberships once. */
  resolve?: Awaited<ReturnType<typeof prepareConnectionAccess>>;
}) {
  resolve ??= await prepareConnectionAccess(actor);
  const { row: observed } = await resolve(db, selector);
  assertConnectorEnabled(observed.connector);
  assertConnectorAccess({ connector: observed.connector, actor });
  const provider = getConnectorProvider(observed.connector.providerType);
  provider.validateSetupInput({
    config: observed.connector.providerConfig,
    value: observed.providerSelection,
  });
  const credentials =
    observed.status === "READY"
      ? await readStoredCredentials({ connection: observed, connector: observed.connector })
      : null;
  // Prove wrapping availability before claiming refresh or allowing the provider to rotate a token.
  const prepared =
    credentials && provider.needsRefresh(credentials)
      ? await prepareSecretEncryption({
          provider: observed.connector.envelopeProvider,
          connectorId: observed.connectorId,
          context: `connection:${observed.id}:credentials`,
        })
      : null;
  try {
    const claim = await runConnectorTransaction(async (tx) => {
      const { row } = await resolve(tx, observed.id);
      assertConnectionUnchanged(observed, row);
      assertConnectorEnabled(row.connector);
      assertConnectorAccess({ connector: row.connector, actor });
      if (
        row.status === "REFRESHING" &&
        row.refreshStartedAt &&
        row.refreshStartedAt.getTime() < Date.now() - 30_000
      ) {
        await tx.connection.update({
          where: { id: row.id, version: row.version },
          data: { status: "RECONNECT_REQUIRED", version: { increment: 1 } },
        });
        return null;
      }
      if (row.status !== "READY")
        throw new ConnectorError(
          "connection_unavailable",
          "Connection is not ready. Retry after an in-progress refresh or reconnect.",
          409,
        );
      const provider = getConnectorProvider(row.connector.providerType);
      provider.validateSetupInput({
        config: row.connector.providerConfig,
        value: row.providerSelection,
      });
      if (!credentials)
        throw new ConnectorError("connection_unavailable", "Connection is not ready.", 409);
      // Use the preflight decision: expiry advancing here must not claim a refresh without a wrapped DEK.
      if (!prepared) return { row, credentials, refresh: false as const };
      const updated = await tx.connection.update({
        where: { id: row.id, version: row.version, status: "READY" },
        data: { status: "REFRESHING", refreshStartedAt: new Date(), version: { increment: 1 } },
      });
      return {
        row: { ...row, ...updated },
        credentials,
        refresh: true as const,
        secrets: readConnectorSecrets(row.connector),
      };
    });
    if (!claim)
      throw new ConnectorError(
        "reconnect_required",
        "Interrupted refresh; reconnect to recover safely.",
        409,
      );
    if (!claim.refresh) return claim;
    try {
      const provider = getConnectorProvider(claim.row.connector.providerType);
      let credentials: object;
      let grant: ProviderGrant | undefined;
      try {
        const result = await provider.refreshCredentials({
          config: claim.row.connector.providerConfig,
          secrets: claim.secrets,
          selection: claim.row.providerSelection,
          credentials: claim.credentials,
          previousGrant: provider.parseGrant(claim.row.providerGrant),
          registration: await readConnectorRegistration(claim.row.connector),
        });
        credentials = result.credentials;
        grant = result.grant;
      } catch (error) {
        if (!(error instanceof RejectedProviderCredentials)) throw error;
        credentials = error.credentials;
      }
      const envelope = prepared!.encrypt(JSON.stringify(credentials));
      const refreshed = await runConnectorTransaction(async (tx) => {
        const row = await tx.connection.findUniqueOrThrow({
          where: { id: claim.row.id },
          include: connectionUseInclude,
        });
        // Disconnect can block the account while refresh is in flight. Retain a rotated token solely for manual revocation.
        const pending =
          row.status === "REVOCATION_PENDING" &&
          row.refreshStartedAt?.getTime() === claim.row.refreshStartedAt?.getTime();
        if (!pending && (row.status !== "REFRESHING" || row.version !== claim.row.version))
          throw new ConnectorError("conflict", "Connection changed during refresh.", 409);
        // The lease was read in the claim; the token is stored even if it was revoked since.
        assertConnectionOwner({ ownerId: row.ownerId, actorId: actor.lease?.ownerId ?? actor.id });
        if (
          row.connectorId !== claim.row.connectorId ||
          row.credentialId !== claim.row.credentialId
        )
          throw new ConnectorError("conflict", "Connection changed during refresh.", 409);
        await persistSecretEnvelope({ tx, envelope, id: row.credentialId });
        // Never perform provider I/O in this transaction; execution checks freshness before dispatch.
        const usable =
          Boolean(grant) &&
          row.connector.version === claim.row.connector.version &&
          row.connector.enabled &&
          canAccessConnector({ connector: row.connector, actor });
        await tx.connection.update({
          where: { id: row.id, version: row.version },
          data: {
            status: pending ? "REVOCATION_PENDING" : usable ? "READY" : "RECONNECT_REQUIRED",
            ...(usable && grant ? { providerGrant: serializeProviderJson(grant) } : {}),
            refreshStartedAt: null,
            version: { increment: 1 },
          },
        });
        await writeConnectorAuditLog({
          tx,
          actor,
          event: "lifecycle",
          subjectId: row.id,
          operation: "connection.refreshed",
        });
        return tx.connection.findUniqueOrThrow({
          where: { id: row.id },
          include: connectionUseInclude,
        });
      });
      return { row: refreshed, credentials, refresh: false as const };
    } catch (error) {
      await recordRefreshFailure({
        id: claim.row.id,
        version: claim.row.version,
        actor,
        authorizationLost: error instanceof ProviderTokenError && error.authorizationLost,
        retryable: error instanceof ProviderTokenError && error.retryable,
      });
      if (error instanceof EnvelopeEncryptionError) throw error;
      throw new ConnectorError(
        "refresh_failed",
        "Refresh failed. Check connection status; reconnect if required.",
        502,
      );
    }
  } finally {
    prepared?.dispose();
  }
}
/** Records a failed refresh claim so subsequent proxy requests observe a safe connection state. */
async function recordRefreshFailure({
  id,
  version,
  actor,
  authorizationLost,
  retryable,
}: {
  id: string;
  version: number;
  actor: ConnectorActor;
  authorizationLost: boolean;
  retryable: boolean;
}) {
  await runConnectorTransaction(async (tx) => {
    await tx.connection.updateMany({
      where: { id, version, status: "REFRESHING" },
      data: {
        status: retryable ? "READY" : "RECONNECT_REQUIRED",
        refreshStartedAt: null,
        version: { increment: 1 },
      },
    });
    await writeConnectorAuditLog({
      tx,
      actor,
      event: "lifecycle",
      subjectId: id,
      operation: authorizationLost
        ? "refresh.authorization_lost"
        : retryable
          ? "refresh.transient_failure"
          : "refresh.outcome_uncertain",
      outcome: "failed",
    });
  });
}
/**
 * Blocks a connection before provider I/O, revokes every retained provider grant, and removes all
 * local connection state. Revocation is best-effort, while audit records preserve whether the provider
 * confirmed it.
 */
async function disconnectAndDelete({
  actor,
  selector,
}: {
  actor: ConnectorActor;
  selector: string;
}) {
  const observed = await findOwnedConnection({ tx: db, selector, actor });
  const observedAttempts = await db.connectionAuthorization.findMany({
    where: { connectionId: observed.id },
    orderBy: { id: "asc" },
  });
  const processing =
    Boolean(
      observed.refreshStartedAt && observed.refreshStartedAt.getTime() > Date.now() - 30_000,
    ) ||
    observedAttempts.some(
      (attempt) =>
        attempt.status === "PROCESSING" && attempt.expiresAt.getTime() + 30_000 > Date.now(),
    );
  const credentialsToRevoke: unknown[] = [];
  const provider = getConnectorProvider(observed.connector.providerType);
  let revocationConfirmed = observed.credentialId !== null && !observed.refreshStartedAt;
  if (!processing) {
    if (observed.credentialId) {
      try {
        credentialsToRevoke.push(
          await readStoredCredentials({ connection: observed, connector: observed.connector }),
        );
      } catch (error) {
        if (
          error instanceof EnvelopeEncryptionError &&
          observed.connector.envelopeProvider === "OPENBAO"
        )
          throw error;
        revocationConfirmed = false;
      }
    }
    for (const attempt of observedAttempts) {
      if (!attempt.payloadId) {
        if (["NEEDS_REVOCATION", "REVOCATION_PENDING"].includes(attempt.status))
          revocationConfirmed = false;
        continue;
      }
      try {
        const payload = attemptPayload.parse(
          JSON.parse(
            await readSecret({
              id: attempt.payloadId,
              connectorId: observed.connectorId,
              context: `attempt:${attempt.id}:oauth`,
            }),
          ),
        );
        if (payload.credentials) credentialsToRevoke.push(payload.credentials);
        else if (["NEEDS_REVOCATION", "REVOCATION_PENDING"].includes(attempt.status))
          revocationConfirmed = false;
      } catch (error) {
        if (
          error instanceof EnvelopeEncryptionError &&
          observed.connector.envelopeProvider === "OPENBAO"
        )
          throw error;
        revocationConfirmed = false;
      }
    }
  }
  const claim = await runConnectorTransaction(async (tx) => {
    const row = await findOwnedConnection({ tx, selector, actor });
    const attempts = await tx.connectionAuthorization.findMany({
      where: { connectionId: row.id },
      orderBy: { id: "asc" },
    });
    assertConnectionUnchanged(observed, row);
    assertUnchanged(observedAttempts, attempts);
    const blocked = await tx.connection.update({
      where: { id: row.id, version: row.version },
      data: {
        status: "REVOCATION_PENDING",
        version: { increment: 1 },
        revocationError: "Provider revocation unconfirmed; explicit retry may be required.",
      },
    });
    await writeConnectorAuditLog({
      tx,
      actor,
      event: "lifecycle",
      subjectId: row.id,
      operation: "disconnect.blocked",
    });
    if (processing) return { row, attempts, version: blocked.version, processing };

    // Stop callbacks before provider I/O. Retained grants stay marked for explicit retry.
    await tx.connectionAuthorization.updateMany({
      where: { connectionId: row.id, status: { in: ["SETUP", "AUTHORIZING"] } },
      data: { status: "CANCELLED", stateHash: null },
    });
    await tx.connectionAuthorization.updateMany({
      where: { connectionId: row.id, status: "NEEDS_REVOCATION" },
      data: { status: "REVOCATION_PENDING", stateHash: null },
    });
    return {
      row,
      attempts: await tx.connectionAuthorization.findMany({
        where: { connectionId: row.id },
      }),
      version: blocked.version,
      processing,
    };
  });
  if (claim.processing) {
    const message =
      "Token processing is still in progress. Retry disconnect after it finishes or expires.";
    return { deleted: false as const, message };
  }

  for (const credentials of credentialsToRevoke) {
    try {
      const remote = await provider.disconnectGrant({
        config: claim.row.connector.providerConfig,
        secrets: readConnectorSecrets(claim.row.connector),
        credentials,
      });
      if (remote.status !== "revoked") revocationConfirmed = false;
    } catch {
      revocationConfirmed = false;
    }
  }
  await runConnectorTransaction(async (tx) => {
    // A refresh or concurrent owner operation may have changed the tokens while we contacted the provider.
    await tx.connection.findUniqueOrThrow({
      where: {
        id: claim.row.id,
        version: claim.version,
        status: "REVOCATION_PENDING",
      },
    });
    const attempts = await tx.connectionAuthorization.findMany({
      where: { connectionId: claim.row.id },
    });
    if (
      attempts.length !== claim.attempts.length ||
      attempts.some((attempt) => {
        const prior = claim.attempts.find(({ id }) => id === attempt.id);
        return !prior || prior.payloadId !== attempt.payloadId || prior.status !== attempt.status;
      })
    )
      throw new ConnectorError("conflict", "Connection setup changed; retry Disconnect.", 409);
    await tx.connectionAuthorization.deleteMany({ where: { connectionId: claim.row.id } });
    await endDelegationsWithout(tx, { connectionIds: [claim.row.id] }, endingActor(actor), "OWNER");
    await tx.connection.delete({ where: { id: claim.row.id, version: claim.version } });
    const valueIds = [
      claim.row.credentialId,
      ...claim.attempts.map((attempt) => attempt.payloadId),
    ].filter((value): value is string => value !== null);
    await tx.encryptedValue.deleteMany({ where: { id: { in: valueIds } } });
    await writeConnectorAuditLog({
      tx,
      actor,
      event: "lifecycle",
      subjectId: claim.row.id,
      operation: revocationConfirmed
        ? "disconnect.deleted_revocation_confirmed"
        : "disconnect.deleted_revocation_unconfirmed",
      outcome: revocationConfirmed ? "success" : "failed",
      details: { connectorId: claim.row.connectorId, accountId: claim.row.accountId },
    });
  });
  return {
    deleted: true as const,
    revocationConfirmed,
    ...(revocationConfirmed
      ? {}
      : {
          message:
            "Connection removed from Weldall, but provider revocation was unconfirmed. Remove access in provider account settings.",
        }),
  };
}

/** Best-effort revokes and deletes one owner-selected connection. */
export async function disconnectConnection({
  actor,
  selector,
}: {
  actor: ConnectorActor;
  selector: string;
}) {
  const result = await disconnectAndDelete({
    actor,
    selector,
  });
  return result.deleted
    ? {
        status: "DISCONNECTED",
        revocationConfirmed: result.revocationConfirmed,
        ...(result.message ? { message: result.message } : {}),
      }
    : { status: "REVOCATION_PENDING", message: result.message };
}

/** Administrative deletion removes local state immediately, without provider I/O or decryption. */
export async function deleteConnection({ actor, id }: { actor: ConnectorActor; id: string }) {
  return runConnectorTransaction(async (tx) => {
    const connection = await tx.connection.findUnique({ where: { id }, select: { id: true } });
    if (!connection) throw new ConnectorError("not_found", "Connection not found.", 404);
    await deleteConnectionState({ tx, target: { connectionId: id }, actor });
  });
}
