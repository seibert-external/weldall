import {
  createDpopProof,
  connectorCapabilitiesSchema,
  type ConnectorCapability,
} from "@weldall/sdk";
import type { WeldallConfig } from "../config.js";
import { CliError } from "../errors.js";
import {
  successfulResponse,
  successfulResponseStream,
  isRecord,
  boundedJsonResponse,
} from "../http.js";
import { withAccess } from "./auth.js";
import { browserOpener } from "./browser.js";
import type { PreparedRequest } from "./resources.js";
import { printErrorLine } from "../stdio.js";

export interface ConnectorScopeSummary {
  id: string;
  label: string;
  description: string;
  group: string;
  required: boolean;
}

export interface ConnectorSummary {
  /** Absent only on shipped servers predating capability metadata. */
  capabilities?: ConnectorCapability[];
  key: string;
  name: string;
  type: string;
  /** Set when every connector of this type is a service of its own. Absent otherwise. */
  ownService?: boolean;
  requiredScopes: string[];
  scopes: ConnectorScopeSummary[];
  defaultScopes: string[];
}

export interface ConnectionUsage {
  instructions: string[];
  examples: { label: string; method: string; url: string }[];
}

export interface ConnectionSummary {
  capabilities?: ConnectorCapability[];
  id: string;
  ownerId?: string;
  accessMode?: "OWNER_ONLY" | "SCOPED";
  key?: string | null;
  useScopes?: string[];
  connectorId: string;
  name: string;
  accountId: string;
  accountName: string;
  details?: { label: string; value: string }[];
  usage?: ConnectionUsage;
  selectedScopes: string[];
  grantedScopes: string[];
  status: string;
  version: number;
  lastUsedAt: string | null;
  requestCount: number;
  revocationError: string | null;
  createdAt: string;
  updatedAt: string;
  connectorKey: string;
  connectorEnabled: boolean;
}

export interface ConnectionAttempt {
  id: string;
  status: string;
  connector: { key: string; name: string; version: number };
  scopes: ConnectorScopeSummary[];
  selection: { scopes: string[] };
  expiresAt: string;
  /** Absent on servers that predate it. Clients key on `code`. */
  failure?: { code: string; message: string } | null;
  connection: ConnectionSummary | null;
}

export interface DisconnectResult {
  status: string;
  revocationConfirmed?: boolean;
  message?: string;
}

/** Validates string arrays received from the managed-connection API boundary. */
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Validates nullable metadata strings received from Weldall. */
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isUsageUrl = (value: unknown): value is string => {
  if (
    typeof value !== "string" ||
    value.length > 8000 ||
    /[\u0000-\u0020\u007F-\u009F]/.test(value)
  )
    return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
};
/** Validate optional guidance without teaching the CLI any provider's URL or scope rules. */
export const isConnectionUsage = (value: unknown): value is ConnectionUsage =>
  isRecord(value) &&
  isStringArray(value.instructions) &&
  value.instructions.length <= 20 &&
  value.instructions.every((instruction) => instruction.length <= 2000) &&
  Array.isArray(value.examples) &&
  value.examples.length <= 20 &&
  value.examples.every(
    (example) =>
      isRecord(example) &&
      typeof example.label === "string" &&
      example.label.length <= 200 &&
      typeof example.method === "string" &&
      /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(example.method) &&
      isUsageUrl(example.url),
  );

/** Validates the credential-free connection contract before CLI rendering or persistence. */
export const isConnectionSummary = (value: unknown): value is ConnectionSummary =>
  isRecord(value) &&
  typeof value.id === "string" &&
  (typeof value.ownerId === "string" ||
    (value.accessMode === "SCOPED" && value.ownerId === undefined)) &&
  typeof value.connectorId === "string" &&
  typeof value.name === "string" &&
  typeof value.accountId === "string" &&
  typeof value.accountName === "string" &&
  (value.capabilities === undefined ||
    connectorCapabilitiesSchema.safeParse(value.capabilities).success) &&
  (value.details === undefined ||
    (Array.isArray(value.details) &&
      value.details.every(
        (detail) =>
          isRecord(detail) && typeof detail.label === "string" && typeof detail.value === "string",
      ))) &&
  (value.usage === undefined || isConnectionUsage(value.usage)) &&
  isStringArray(value.selectedScopes) &&
  isStringArray(value.grantedScopes) &&
  typeof value.status === "string" &&
  typeof value.version === "number" &&
  isNullableString(value.lastUsedAt) &&
  typeof value.requestCount === "number" &&
  isNullableString(value.revocationError) &&
  typeof value.createdAt === "string" &&
  typeof value.updatedAt === "string" &&
  typeof value.connectorKey === "string" &&
  typeof value.connectorEnabled === "boolean";

/** Validates one administrator-approved scope descriptor before CLI rendering. */
const isConnectorScopeSummary = (value: unknown): value is ConnectorScopeSummary =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.label === "string" &&
  typeof value.description === "string" &&
  typeof value.group === "string" &&
  typeof value.required === "boolean";

/** Validates connector discovery metadata before CLI rendering. */
const isConnectorSummary = (value: unknown): value is ConnectorSummary =>
  isRecord(value) &&
  typeof value.key === "string" &&
  typeof value.name === "string" &&
  typeof value.type === "string" &&
  (value.ownService === undefined || typeof value.ownService === "boolean") &&
  (value.capabilities === undefined ||
    connectorCapabilitiesSchema.safeParse(value.capabilities).success) &&
  isStringArray(value.requiredScopes) &&
  Array.isArray(value.scopes) &&
  value.scopes.every(isConnectorScopeSummary) &&
  isStringArray(value.defaultScopes);

const isFailure = (value: unknown): value is { code: string; message: string } =>
  isRecord(value) && typeof value.code === "string" && typeof value.message === "string";
/** Validates authorization-attempt state before CLI recovery output. */
const isConnectionAttempt = (value: unknown): value is ConnectionAttempt =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.status === "string" &&
  isRecord(value.connector) &&
  typeof value.connector.key === "string" &&
  typeof value.connector.name === "string" &&
  typeof value.connector.version === "number" &&
  Array.isArray(value.scopes) &&
  value.scopes.every(isConnectorScopeSummary) &&
  isRecord(value.selection) &&
  isStringArray(value.selection.scopes) &&
  typeof value.expiresAt === "string" &&
  (value.failure == null || isFailure(value.failure)) &&
  (value.connection === null || isConnectionSummary(value.connection));

/**
 * Calls Weldall's private managed-connection API with DPoP-bound Weldall credentials. Provider
 * tokens remain on the server and never cross into the CLI process.
 */
export async function requestConnectionApi({
  config,
  path,
  method = "GET",
  body,
  signal: abort,
  expectedSubject,
}: {
  config: WeldallConfig;
  path: string;
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  expectedSubject?: string;
}) {
  const url = `${config.issuer}/api/me/${path}`;
  return withAccess(
    config,
    async (session) => {
      if (expectedSubject !== undefined && session.subject !== expectedSubject)
        throw new CliError("Signed-in identity changed; discover again.");
      const response = await fetch(url, {
        method,
        headers: {
          authorization: `DPoP ${session.accessToken}`,
          dpop: await createDpopProof({
            ...session.credentials,
            method,
            url,
            accessToken: session.accessToken,
          }),
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(abort ? [abort] : [])]),
      });
      return abort
        ? boundedJsonResponse(response, abort)
        : successfulResponse(response, "Weldall connection request");
    },
    abort,
  );
}

/** Lists credential-free managed connections for CLI table, JSON, and agentic output. */
export async function listConnections(
  config: WeldallConfig,
  options: { signal?: AbortSignal; expectedSubject?: string } = {},
): Promise<ConnectionSummary[]> {
  const value = await requestConnectionApi({ config, path: "connections", ...options });
  if (!Array.isArray(value) || value.some((connection) => !isConnectionSummary(connection)))
    throw new CliError("Weldall returned an invalid connection list");
  return value;
}

/** Lists enabled connector catalogs and scope descriptions for CLI discovery. */
export async function listConnectors(
  config: WeldallConfig,
  options: { signal?: AbortSignal; expectedSubject?: string } = {},
): Promise<ConnectorSummary[]> {
  const value = await requestConnectionApi({ config, path: "connectors", ...options });
  if (!Array.isArray(value) || value.some((connector) => !isConnectorSummary(connector)))
    throw new CliError("Weldall returned an invalid connector list");
  return value;
}

/** Loads one managed connection selected by ID or owner-unique name for CLI output. */
export async function showConnection({
  config,
  selector,
  signal,
}: {
  config: WeldallConfig;
  selector: string;
  signal?: AbortSignal;
}): Promise<ConnectionSummary> {
  const value = await requestConnectionApi({
    config,
    path: `connections/${encodeURIComponent(selector)}`,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!isConnectionSummary(value)) throw new CliError("Weldall returned an invalid connection");
  return value;
}

/** Loads one interrupted authorization attempt so the CLI can report recovery state. */
export async function showConnectionAttempt({
  config,
  id,
}: {
  config: WeldallConfig;
  id: string;
}): Promise<ConnectionAttempt> {
  const value = await requestConnectionApi({
    config,
    path: `connection-authorizations/${encodeURIComponent(id)}`,
  });
  if (!isConnectionAttempt(value))
    throw new CliError("Weldall returned an invalid connection setup status");
  return value;
}

/** Requests explicit provider revocation and local disconnection for one CLI-selected connection. */
export async function disconnectConnection({
  config,
  selector,
}: {
  config: WeldallConfig;
  selector: string;
}): Promise<DisconnectResult> {
  const value = await requestConnectionApi({
    config,
    path: `connections/${encodeURIComponent(selector)}`,
    method: "POST",
  });
  if (
    !isRecord(value) ||
    typeof value.status !== "string" ||
    (value.revocationConfirmed !== undefined && typeof value.revocationConfirmed !== "boolean") ||
    (value.message !== undefined && typeof value.message !== "string")
  )
    throw new CliError("Weldall returned an invalid disconnect result");
  return value as unknown as DisconnectResult;
}

/** Runs the CLI side of browser-mediated connection setup and polls Weldall until completion. */
export async function connectAccount({
  config,
  connector,
  name,
  reconnect,
  site,
}: {
  config: WeldallConfig;
  connector: string;
  name: string;
  reconnect?: string;
  site?: string | undefined;
}): Promise<ConnectionSummary> {
  const attempt = await requestConnectionApi({
    config,
    path: "connections",
    method: "POST",
    body: {
      connector,
      name,
      ...(reconnect ? { reconnect } : {}),
      ...(site === undefined ? {} : { site }),
    },
  });
  if (!isRecord(attempt) || typeof attempt.id !== "string" || typeof attempt.setupUrl !== "string")
    throw new CliError("Invalid connection setup response");
  const url = new URL(attempt.setupUrl);
  if (
    url.origin !== config.issuer ||
    url.pathname !== `/connections/setup/${attempt.id}` ||
    url.search ||
    url.hash
  )
    throw new CliError("Unsafe setup URL");
  printErrorLine(
    `Open ${url.toString()}\nAttempt: ${attempt.id}. You can interrupt and check it with 'weldall connections status ${attempt.id}'.`,
  );
  await browserOpener(url.toString()).catch(() =>
    printErrorLine("Open the setup URL manually in your browser."),
  );
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const status = await requestConnectionApi({
      config,
      path: `connection-authorizations/${encodeURIComponent(attempt.id)}`,
    });
    if (!isRecord(status) || typeof status.status !== "string")
      throw new CliError("Invalid authorization status");
    if (status.status === "COMPLETED") {
      if (!isConnectionSummary(status.connection))
        throw new CliError("Invalid completed connection response");
      return status.connection;
    }
    if (!["SETUP", "AUTHORIZING", "PROCESSING"].includes(status.status))
      throw new CliError(
        isFailure(status.failure)
          ? `Authorization failed: ${status.failure.message} (${status.failure.code})`
          : `Authorization status: ${status.status}`,
        {
          hint:
            isFailure(status.failure) && status.failure.code === "site_ambiguous"
              ? `Run weldall connections cancel ${attempt.id}, then connect again with --site company.atlassian.net.`
              : status.status === "NEEDS_REVOCATION"
                ? `Run weldall connections cancel ${attempt.id} to revoke the unused grant. Depending on the provider, revocation may affect other connections for the same account and application.`
                : "Start a new connection attempt.",
        },
      );
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new CliError("Connection setup timed out", {
    hint: `Check weldall connections status ${attempt.id}. Completed connections remain available even if the CLI was interrupted.`,
  });
}
/** Checks basic metadata syntax, not provider authorization; only the server may trust the target. */
export function validateConnectionTarget(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError("A full HTTPS provider URL is required");
  }
  if (
    !raw.startsWith("https://") ||
    /[\s\\\x00-\x1f\x7f]/.test(raw) ||
    Buffer.byteLength(raw) > 8192 ||
    url.username ||
    url.password ||
    raw.includes("#") ||
    url.port
  )
    throw new CliError("A full HTTPS provider URL without credentials or fragments is required");
}
/** Streams one authenticated CLI request through Weldall's owner-selected connector proxy. */
export async function requestConnection({
  config,
  selector,
  input,
}: {
  config: WeldallConfig;
  selector: string;
  input: PreparedRequest;
}) {
  validateConnectionTarget(input.url);
  const connection = await showConnection({
    config,
    selector,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (connection.capabilities && !connection.capabilities.includes("http"))
    throw new CliError("This connection does not support HTTP requests.", {
      hint: connection.capabilities.includes("mcp")
        ? "Use weldall mcp tools or weldall mcp call with this connection."
        : "Inspect weldall connections show for supported capabilities.",
    });
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/.test(connection.connectorKey))
    throw new CliError("Invalid connector key");
  const url = new URL(`/connectors/${connection.connectorKey}`, config.issuer);
  return withAccess(
    config,
    async (session) => {
      const headers = new Headers(input.headers);
      headers.set("authorization", `DPoP ${session.accessToken}`);
      headers.set(
        "dpop",
        await createDpopProof({
          ...session.credentials,
          method: input.method,
          url: url.toString(),
          accessToken: session.accessToken,
        }),
      );
      headers.set("x-weldall-connection", connection.id);
      headers.set("x-weldall-upstream-url", input.url);
      if (input.json !== undefined) headers.set("content-type", "application/json");
      return successfulResponseStream(
        await fetch(url, {
          method: input.method,
          headers,
          ...(input.json !== undefined
            ? { body: JSON.stringify(input.json) }
            : input.body !== undefined
              ? { body: input.body }
              : {}),
          redirect: "error",
          signal: input.signal
            ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
            : AbortSignal.timeout(30_000),
        }),
        "Weldall connector request",
        { keepErrorBody: input.keepErrorBody },
      );
    },
    input.signal,
  );
}
