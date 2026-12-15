import { readFile } from "node:fs/promises";
import { define } from "gunshi";
import { Box, Text } from "ink";
import {
  encodeConnectionAttemptToon,
  encodeConnectionDetailToon,
  encodeConnectionsToon,
  encodeConnectorsToon,
  encodeDisconnectToon,
} from "./connections-toon.js";
import {
  CONNECTION_REQUEST_INSTRUCTIONS,
  CONNECTION_USAGE_DISCOVERY_HINT,
  connectionUsage,
  withConnectionUsage,
} from "./connection-usage.js";
import { discoverIssuer, resolveWeldallConfig, selectIssuer } from "./config.js";
import { CliError } from "./errors.js";
import { isRecord, responseValue } from "./http.js";
import {
  Card,
  IdentityCard,
  PermissionsCard,
  SkillsCard,
  TableCard,
  info,
  palette,
  printFields,
  printUi,
  printWarning,
  printWideUi,
  success,
  terminalDocument,
  terminalText,
  warning,
  type TableColumn,
} from "./output.js";
import { login, logout, whoAmI } from "./services/auth.js";
import {
  connectAccount,
  requestConnection,
  requestConnectionApi,
  disconnectConnection,
  listConnections,
  listConnectors,
  showConnection,
  showConnectionAttempt,
  type ConnectionAttempt,
  type ConnectionSummary,
  type ConnectorSummary,
} from "./services/connections.js";
import { getClientPolicyWithSubject, type ClientPolicyResponse } from "./services/policy.js";
import { getCliAppendix } from "./services/settings.js";
import {
  listScopes,
  listScopesWithSubject,
  resourceRequest,
  type ResourceGrant,
} from "./services/resources.js";
import { listAgents, type AgentSummary, type AgentWarning } from "./services/agents.js";
import { listApps, type AppSummary, type AppWarning } from "./services/apps.js";
import {
  listSkills,
  listSkillsWithSubject,
  showSkillWithSubject,
  type SkillWarning,
} from "./services/skills.js";
import { scopesToon } from "./scopes-toon.js";
import { skillDetailToon, skillMatchesToon, skillsToon } from "./skills-toon.js";
import {
  appendixCache,
  type CachedConnectionPreview,
  type CachedConnectorPreview,
  type CachedSkillPreview,
} from "./storage/appendix.js";
import { weldallConfigCache } from "./storage/config-cache.js";
import { keychain } from "./storage/keychain.js";
import { issuerPreferences } from "./storage/preferences.js";
import { buildRequestPayload, isTextResponse, writeResponseBody } from "./transfers.js";
import { printLine } from "./stdio.js";

const jsonOutput = (value: unknown) => printLine(JSON.stringify(value, null, 2));
type Identity = Awaited<ReturnType<typeof whoAmI>>;
type ScopeOverview = Awaited<ReturnType<typeof listScopes>>;
type Skill = Awaited<ReturnType<typeof listSkills>>["items"][number];

const skillPreview = (skill: Skill): CachedSkillPreview => ({
  slug: skill.slug,
  title: skill.title,
  available: skill.available,
  preview: skill.preview,
  ...(skill.meta?.tags === undefined ? {} : { tags: skill.meta.tags }),
  ...(skill.meta?.owner === undefined ? {} : { owner: skill.meta.owner }),
  ...(skill.source.type === "resource"
    ? { sourceKey: skill.source.key, sourceName: skill.source.name }
    : { sourceName: "Weldall" }),
});

const normalizedSearchTerms = (value: string): string[] => {
  const terms = [
    ...new Set((value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(Boolean)),
  ];
  return terms.length > 1 ? terms.filter((term) => term.length >= 3) : terms;
};

/**
 * Searches cached skill metadata without a network request. Exact phrase
 * matches rank first; otherwise multi-word queries match and rank by the
 * number of individual terms found across identifiers, metadata, and preview.
 */
export const findCachedSkills = (
  skills: readonly CachedSkillPreview[],
  query: string,
): CachedSkillPreview[] => {
  const phrase = query.trim().toLocaleLowerCase();
  if (!phrase) return [];
  const terms = normalizedSearchTerms(phrase);
  return skills
    .map((skill, index) => {
      const values = [
        skill.slug,
        skill.title,
        skill.preview ?? "",
        ...(skill.tags ?? []),
        skill.owner ?? "",
        skill.sourceKey ?? "",
        skill.sourceName ?? "",
      ].map((value) => value.toLocaleLowerCase());
      const phraseMatch = values.some((value) => value.includes(phrase));
      const termMatches = terms.filter((term) =>
        values.some((value) => value.includes(term)),
      ).length;
      return { skill, index, score: phraseMatch ? terms.length + 1 : termMatches };
    })
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ skill }) => skill);
};

const cachedSubject = async (issuer: string) => {
  const credentials = await keychain.get(issuer).catch(() => null);
  return credentials?.version === 2
    ? (credentials.accessSession?.subject ?? credentials.identity?.subject ?? null)
    : (credentials?.identity?.subject ?? null);
};

const connectorPreview = (connector: ConnectorSummary): CachedConnectorPreview => ({
  key: connector.key,
  name: connector.name,
  groups: [...new Set(connector.scopes.map((scope) => scope.group))],
  ...(connector.capabilities ? { capabilities: connector.capabilities } : {}),
});

const connectionPreview = (connection: ConnectionSummary): CachedConnectionPreview => ({
  name: connection.name,
  connectorKey: connection.connectorKey,
  status: connection.status,
  ...(connection.capabilities ? { capabilities: connection.capabilities } : {}),
});

const cacheConnectorState = (
  issuer: string,
  {
    connectors,
    connections,
    subject,
  }: {
    connectors?: readonly ConnectorSummary[];
    connections?: readonly ConnectionSummary[];
    subject?: string;
  },
) =>
  updateSnapshotBestEffort(issuer, {
    ...(connectors === undefined ? {} : { connectors: connectors.map(connectorPreview) }),
    ...(connections === undefined ? {} : { connections: connections.map(connectionPreview) }),
    ...(subject === undefined ? {} : { subject }),
  });

const cacheSkills = async (issuer: string, skills: Skill[], subject: string) => {
  const previews = skills.map(skillPreview);
  const patch = {
    skills: previews,
    skillsInitialized: true,
    subject,
  };
  return appendixCache.updateSnapshot(issuer, patch).catch(() => ({
    appendix: "",
    scopes: [],
    connectors: [],
    connections: [],
    ...patch,
  }));
};

const cachedPolicy = ({ policy, updatedAt, etag }: ClientPolicyResponse) => ({
  policy,
  updatedAt,
  etag,
});

const updateSnapshotBestEffort = (
  issuer: string,
  patch: Parameters<typeof appendixCache.updateSnapshot>[1],
) => appendixCache.updateSnapshot(issuer, patch).catch(() => undefined);

const identityCard = (identity: Identity) => (
  <IdentityCard
    name={identity.name}
    email={identity.email}
    issuer={identity.issuer}
    subject={identity.subject}
  />
);

const printIdentity = (identity: Identity) => printUi(identityCard(identity));

const permissionsCard = (
  grants: ResourceGrant[],
  assignedScopes = [...new Set(grants.flatMap((grant) => grant.grantedScopes))].sort(),
) => (
  <PermissionsCard
    scopes={assignedScopes}
    availableApis={grants
      .filter((grant) => grant.grantedScopes.length > 0)
      .map((grant) => ({ id: grant.key, name: grant.name }))}
  />
);

export const printPermissions = (
  grants: ResourceGrant[],
  assignedScopes = [...new Set(grants.flatMap((grant) => grant.grantedScopes))].sort(),
) => printUi(permissionsCard(grants, assignedScopes));

const printStatus = (identity: Identity, permissions: ScopeOverview) =>
  printUi(
    <Box flexDirection="column" gap={1}>
      {identityCard(identity)}
      {permissionsCard(permissions.resources, permissions.assignedScopes)}
    </Box>,
  );

export const loginCommand = define({
  name: "login",
  description: "Sign in securely through your browser",
  examples: "weldall login",
  run: async () => {
    const config = await resolveWeldallConfig({ refresh: true });
    info(`Opening ${config.issuer} in your browser…`);
    const subject = await login(config);
    await updateSnapshotBestEffort(config.issuer, { subject });
    const connectorsPromise = listConnectors(config).catch(() => undefined);
    const connectionsPromise = listConnections(config).catch(() => undefined);
    if (!process.stdout.isTTY) {
      const [connectors, connections] = await Promise.all([connectorsPromise, connectionsPromise]);
      await cacheConnectorState(config.issuer, {
        ...(connectors === undefined ? {} : { connectors }),
        ...(connections === undefined ? {} : { connections }),
        subject,
      });
      success(`Logged in as ${terminalText(subject)}.`);
      return;
    }
    success("You're signed in.");
    try {
      const [identity, scopedPermissions, appendix, connectors, connections] = await Promise.all([
        whoAmI(config),
        listScopesWithSubject(config),
        getCliAppendix(config).catch(() => undefined),
        connectorsPromise,
        connectionsPromise,
      ]);
      if (identity.subject !== scopedPermissions.subject)
        throw new CliError("The active Weldall account changed while loading login details", {
          hint: "Run `weldall status` to load one consistent account snapshot.",
        });
      const permissions = scopedPermissions.result;
      await updateSnapshotBestEffort(config.issuer, {
        subject: scopedPermissions.subject,
        scopes: permissions.assignedScopes,
        ...(appendix === undefined ? {} : { appendix }),
        ...(connectors === undefined ? {} : { connectors: connectors.map(connectorPreview) }),
        ...(connections === undefined ? {} : { connections: connections.map(connectionPreview) }),
      });
      printLine();
      printStatus(identity, permissions);
    } catch {
      warning({
        message: "Signed in, but your account details could not be loaded.",
        hint: "Run `weldall status` to try again.",
      });
    }
  },
});

export const logoutCommand = define({
  name: "logout",
  description: "Sign out and remove this device's saved session",
  examples: "weldall logout",
  run: async () => {
    const config = await resolveWeldallConfig();
    const hadSession = await logout(config);
    if (hadSession) success("Logged out.");
    else info("You were not signed in to this Weldall host.");
  },
});

const jsonArgument = {
  type: "boolean",
  description: "Print machine-readable JSON instead of explanatory text",
} as const;

// Deliberately unstable, unlike --json. The shape exists to be read by a model, so it is expected
// to be retuned as models change, and nothing should be written against it that must keep working.
const agenticArgument = {
  type: "boolean",
  description: "Print output shaped for an agent (TOON; unstable, may change without notice)",
} as const;

/** Rejects conflicting structured-output modes before any CLI command reaches the network. */
const assertExclusiveOutputFlags = ({
  json,
  agentic,
}: {
  json: boolean | undefined;
  agentic: boolean | undefined;
}) => {
  if (json && agentic) throw new CliError("--json cannot be combined with --agentic");
};

export const statusCommand = define({
  name: "status",
  description: "Show who you are signed in as and what you can do",
  args: { json: jsonArgument },
  examples: "weldall status\nweldall status --json",
  run: async (context) => {
    const config = await resolveWeldallConfig();
    // Connectors and connections only refresh the header cache, which their own commands keep
    // current. Machine callers (each new Goose chat) would otherwise wait seconds for them.
    const refreshConnectors = !context.values.json;
    const [identity, scopedPermissions, appendix, connectors, connections, policy] =
      await Promise.all([
        whoAmI(config),
        listScopesWithSubject(config),
        getCliAppendix(config).catch(() => undefined),
        refreshConnectors ? listConnectors(config).catch(() => undefined) : undefined,
        refreshConnectors ? listConnections(config).catch(() => undefined) : undefined,
        // Older servers have no policy endpoint; status must keep working against them.
        getClientPolicyWithSubject(config).catch(() => undefined),
      ]);
    if (identity.subject !== scopedPermissions.subject)
      throw new CliError("The active Weldall account changed while loading status", {
        hint: "Run `weldall status` again.",
      });
    const permissions = scopedPermissions.result;
    await updateSnapshotBestEffort(config.issuer, {
      subject: scopedPermissions.subject,
      scopes: permissions.assignedScopes,
      ...(appendix === undefined ? {} : { appendix }),
      ...(connectors === undefined ? {} : { connectors: connectors.map(connectorPreview) }),
      ...(connections === undefined ? {} : { connections: connections.map(connectionPreview) }),
      ...(policy?.subject === scopedPermissions.subject
        ? { policy: cachedPolicy(policy.result) }
        : {}),
    });
    if (context.values.json)
      jsonOutput({
        identity,
        assignedScopes: permissions.assignedScopes,
        grants: permissions.resources,
        // null means the live load failed; an empty string means none are configured.
        organizationInstructions: appendix ?? null,
        nativeDiscoveryVersion: 1,
        // null means the live load failed, for example on a server without client policies.
        policy: policy?.result.policy ?? null,
      });
    else printStatus(identity, permissions);
  },
});

export const policyCommand = define({
  name: "policy",
  description: "Show the client policy that applies to the signed-in account",
  args: { json: jsonArgument },
  examples: "weldall policy\nweldall policy --json",
  run: async (context) => {
    const config = await resolveWeldallConfig();
    let response: ClientPolicyResponse & { cached: boolean };
    try {
      const { result, subject } = await getClientPolicyWithSubject(config);
      await updateSnapshotBestEffort(config.issuer, { subject, policy: cachedPolicy(result) });
      response = { ...result, cached: false };
    } catch (error) {
      // Offline or a failing server: the last policy this account received still applies.
      const snapshot = await appendixCache.readSnapshotForSubject(
        config.issuer,
        await cachedSubject(config.issuer),
      );
      if (!snapshot?.policy) throw error;
      printWarning({
        message: "Showing the cached client policy because the live load failed.",
        hint: "Run `weldall policy` again once Weldall is reachable.",
      });
      response = { version: 1, ...snapshot.policy, cached: true };
    }
    jsonOutput(context.values.json ? response : response.policy);
  },
});

export const whoamiCommand = define({
  name: "whoami",
  description: "Show which account is signed in",
  args: { json: jsonArgument },
  examples: "weldall whoami\nweldall whoami --json",
  run: async (context) => {
    const config = await resolveWeldallConfig();
    const identity = await whoAmI(config);
    await updateSnapshotBestEffort(config.issuer, { subject: identity.subject });
    if (context.values.json) jsonOutput(identity);
    else printIdentity(identity);
  },
});

export const scopesCommand = define({
  name: "scopes",
  description: "Explain what the signed-in account is allowed to do",
  args: { json: jsonArgument, agentic: agenticArgument },
  examples: "weldall scopes\nweldall scopes --json\nweldall scopes --agentic",
  run: async (context) => {
    assertExclusiveOutputFlags({ json: context.values.json, agentic: context.values.agentic });
    const config = await resolveWeldallConfig();
    const { result: permissions, subject } = await listScopesWithSubject(config);
    await updateSnapshotBestEffort(config.issuer, {
      scopes: permissions.assignedScopes,
      subject,
    });
    if (context.values.agentic) {
      process.stdout.write(scopesToon(permissions));
      return;
    }
    if (context.values.json) {
      jsonOutput(permissions);
      return;
    }
    if (!process.stdout.isTTY) {
      for (const scope of permissions.assignedScopes) printLine(terminalText(scope));
      return;
    }
    printPermissions(permissions.resources, permissions.assignedScopes);
  },
});

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

const parseMethod = (value: string) => {
  const method = value.toUpperCase();
  if (!HTTP_METHODS.has(method)) {
    throw new TypeError("Method must be GET, HEAD, POST, PUT, PATCH, DELETE, or OPTIONS");
  }
  return method;
};

const parseRequestUrl = (value: string) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new TypeError("URL must be an absolute HTTPS URL", { cause: error });
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new TypeError("URL must be HTTPS and must not contain credentials or a fragment");
  }
  return url.toString();
};

const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw new TypeError("--json must contain valid JSON", { cause: error });
  }
};

const parseHeaders = (values: string[] | undefined): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const value of values ?? []) {
    const separator = value.indexOf(":");
    const name = value.slice(0, separator).trim().toLowerCase();
    const headerValue = value.slice(separator + 1).trim();
    if (separator < 1 || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) {
      throw new CliError(`Invalid header ${JSON.stringify(value)}`);
    }
    if (["authorization", "dpop", "host", "content-length", "cookie"].includes(name)) {
      throw new CliError(`Header ${JSON.stringify(name)} is managed by Weldall`);
    }
    headers[name] = headerValue;
  }
  return headers;
};

export const requestCommand = define({
  name: "request",
  description: "Send a DPoP-authenticated HTTP request",
  args: {
    url: {
      type: "positional",
      required: true,
      description: "Absolute HTTPS URL",
    },
    method: {
      type: "custom",
      short: "X",
      default: "GET",
      parse: parseMethod,
      description: "HTTP method; defaults to GET",
    },
    scope: {
      type: "string",
      short: "s",
      multiple: true,
      description: "Permission to request; required for normal resources, not managed connections",
    },
    connection: {
      type: "string",
      description: "Owner-managed connection name or ID; pass a full provider HTTPS URL",
    },
    header: {
      type: "string",
      short: "H",
      multiple: true,
      description: "Additional `Name: value` header; repeat for more than one",
    },
    data: {
      type: "string",
      short: "d",
      description: "Raw text request body",
    },
    json: {
      type: "custom",
      short: "j",
      parse: parseJson,
      description: "JSON request body",
    },
    uploadFile: {
      type: "string",
      short: "T",
      toKebab: true,
      description: "Upload a file as the raw request body",
    },
    form: {
      type: "string",
      short: "F",
      multiple: true,
      description: "Multipart field as `name=value` or `name=@path[;type=MIME]`; repeatable",
    },
    output: {
      type: "string",
      short: "o",
      description: "Write the response body to a file, or `-` for stdout",
    },
  },
  examples:
    "weldall request --connection my-google https://gmail.googleapis.com/gmail/v1/users/me/messages\n" +
    "weldall request --scope expenses:read https://expenses.example/api/expenses\n" +
    "weldall request -X POST --scope expenses:create --json '{\"amount\":24}' https://expenses.example/api/expenses\n" +
    "weldall request -X PUT --scope files:write -T ./report.pdf -H 'Content-Type: application/pdf' https://files.example/api/report.pdf\n" +
    "weldall request --scope files:read -o ./report.pdf https://files.example/api/report.pdf",
  run: async (context) => {
    const headers = parseHeaders(context.values.header);
    const scopes = context.values.scope ?? [];
    if (!context.values.connection && !scopes.length)
      throw new CliError("--scope is required for normal resource requests");
    if (context.values.connection && scopes.length)
      throw new CliError("Managed connection permissions come from setup; do not pass --scope");

    const payload = await buildRequestPayload({
      method: context.values.method,
      data: context.values.data,
      json: context.values.json,
      uploadFile: context.values.uploadFile,
      form: context.values.form,
    });
    if (payload.kind === "form" && headers["content-type"] !== undefined) {
      throw new CliError(
        "Do not set Content-Type with --form; Weldall adds the multipart boundary",
      );
    }
    if (payload.kind === "file" && headers["content-type"] === undefined) {
      headers["content-type"] = "application/octet-stream";
    }

    const config = await resolveWeldallConfig();
    const input = {
      // Preserve raw provider metadata so server validation sees ambiguous encodings and dot segments.
      url: context.values.connection ? context.values.url : parseRequestUrl(context.values.url),
      method: context.values.method,
      scopes,
      headers,
      keepErrorBody: true,
      ...(payload.kind === "json"
        ? { json: payload.value }
        : payload.kind === "text" || payload.kind === "file" || payload.kind === "form"
          ? { body: payload.body }
          : {}),
    };
    let response: Response;
    try {
      response = context.values.connection
        ? await requestConnection({ config, selector: context.values.connection, input })
        : await resourceRequest(config, input);
    } catch (error) {
      if (!(error instanceof CliError) || error.response === undefined) throw error;
      if (!(await printFailedResponseBody(error.response, context.values.output))) throw error;
      throw new CliError(error.message, {
        cause: error,
        exitCode: error.exitCode,
        ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
        hint: [error.hint, "The complete response body was written to stdout."]
          .filter(Boolean)
          .join(" "),
      });
    }
    if (context.values.output !== undefined) {
      await writeResponseBody(response, context.values.output);
      return;
    }
    if (!isTextResponse(response)) {
      throw new CliError("The response is binary", {
        hint: "Use --output <path> to save it or --output - to write it to stdout.",
      });
    }
    printResponseText(await responseValue(response));
  },
});

/** Prints a decoded response body: JSON indented, text as a terminal-safe document. */
const printResponseText = (value: unknown) => {
  if (typeof value === "string") printLine(terminalDocument(value));
  else jsonOutput(value);
};

/**
 * Prints the body of a failed `weldall request` to stdout, where a successful body would go, so an
 * agent sees the whole error document (a 409 can carry the current state it needs to merge) and
 * not just the stderr summary. `--output -` keeps raw bytes; `--output <path>` leaves the file as
 * it was. Returns whether anything was printed: empty bodies, and binary ones without
 * `--output -`, are not.
 */
const printFailedResponseBody = async (response: Response, output: string | undefined) => {
  if (response.body === null) return false;
  if (output === "-") {
    await writeResponseBody(response, "-");
    return true;
  }
  if (!isTextResponse(response)) return false;
  const value = await responseValue(response);
  if (value === null) return false;
  printResponseText(value);
  return true;
};

export const formatSkillWarning = (warning: SkillWarning): string => {
  const source = terminalText(warning.source);
  const messages: Record<string, string> = {
    catalog_pending: `Skills from ${source} are not available yet because the catalog has not been fetched.`,
    catalog_temporarily_unavailable: `Skills from ${source} may be outdated because the catalog could not be refreshed.`,
    catalog_expired: `Skills from ${source} are unavailable because the catalog could not be refreshed in time.`,
  };
  return (
    messages[warning.code] ?? `The ${source} skill catalog reported ${terminalText(warning.code)}.`
  );
};

/** Loads skills and prints the selected human, JSON, or agent-oriented CLI representation. */
export const printSkills = async ({
  asJson,
  asAgentic,
}: {
  asJson: boolean | undefined;
  asAgentic?: boolean | undefined;
}) => {
  assertExclusiveOutputFlags({ json: asJson, agentic: asAgentic });
  const config = await resolveWeldallConfig();
  const { result, subject } = await listSkillsWithSubject(config);
  await cacheSkills(config.issuer, result.items, subject);
  if (asAgentic) {
    process.stdout.write(skillsToon(result));
    return;
  }
  if (asJson) {
    jsonOutput(result);
    return;
  }
  for (const item of result.warnings) printWarning({ message: formatSkillWarning(item) });
  if (result.items.length === 0) {
    info("No skills are visible to this account.");
    return;
  }
  printUi(
    <SkillsCard
      skills={result.items.map((skill) => ({
        id: skill.slug,
        title: skill.title,
        available: skill.available,
        missingScopes: skill.missingScopes,
      }))}
    />,
  );
};

const skillsListCommand = define({
  name: "list",
  description: "List skills visible to the signed-in account",
  args: { json: jsonArgument, agentic: agenticArgument },
  examples:
    "weldall skills\nweldall skills list\nweldall skills list --json\nweldall skills list --agentic",
  run: (context) => printSkills({ asJson: context.values.json, asAgentic: context.values.agentic }),
});

const skillsShowCommand = define({
  name: "show",
  description: "Print one complete skill document",
  args: {
    skill: {
      type: "positional",
      required: true,
      description: "Skill ID from `weldall skills list`",
    },
    json: jsonArgument,
    agentic: agenticArgument,
  },
  examples:
    "weldall skills show expenses.review\nweldall skills show expenses.review --json\nweldall skills show expenses.review --agentic",
  run: async (context) => {
    assertExclusiveOutputFlags({ json: context.values.json, agentic: context.values.agentic });
    const config = await resolveWeldallConfig();
    const { result: skill, subject } = await showSkillWithSubject(config, context.values.skill);
    const snapshot = await appendixCache.readSnapshotForSubject(config.issuer, subject);
    const previews = new Map((snapshot?.skills ?? []).map((item) => [item.slug, item]));
    previews.set(skill.slug, skillPreview(skill));
    await updateSnapshotBestEffort(config.issuer, {
      skills: [...previews.values()].sort((left, right) => left.slug.localeCompare(right.slug)),
      subject,
    });
    if (context.values.agentic) process.stdout.write(skillDetailToon(skill));
    else if (context.values.json) jsonOutput(skill);
    else process.stdout.write(terminalDocument(skill.document));
  },
});

const skillsFindCommand = define({
  name: "find",
  description: "Search the locally cached skill catalog",
  args: {
    keywords: {
      type: "positional",
      required: true,
      description: "Text to match in skill IDs, titles, previews, tags, owners, or resources",
    },
    json: jsonArgument,
    agentic: agenticArgument,
  },
  examples:
    'weldall skills find employee\nweldall skills find "contract review date"\nweldall skills find calendar --json\nweldall skills find calendar --agentic',
  run: async (context) => {
    assertExclusiveOutputFlags({ json: context.values.json, agentic: context.values.agentic });
    const selection = await selectIssuer({ allowPrompt: false });
    if (!selection)
      throw new CliError("No Weldall issuer is configured", {
        hint: "Run `weldall config set-issuer <https://host>` first.",
      });
    const subject = await cachedSubject(selection.issuer);
    let snapshot = await appendixCache.readSnapshotForSubject(selection.issuer, subject);
    if (
      !snapshot?.skillsInitialized ||
      snapshot.skills.some((skill) => skill.preview === undefined)
    ) {
      const config = await resolveWeldallConfig();
      const { result, subject: authenticatedSubject } = await listSkillsWithSubject(config);
      snapshot = await cacheSkills(config.issuer, result.items, authenticatedSubject);
    }
    const keyword = context.values.keywords.trim().toLocaleLowerCase();
    if (!keyword) throw new CliError("Skill search keyword must not be empty");
    const matches = findCachedSkills(snapshot.skills, keyword);
    if (context.values.agentic || context.values.json) {
      if (context.values.agentic) process.stdout.write(skillMatchesToon(matches));
      else jsonOutput(matches);
      if (matches.length === 0) {
        printWarning({
          message: `No cached skills match ${JSON.stringify(context.values.keywords)}.`,
          hint: "Try fewer or broader words, such as the system, resource, or action; run `weldall skills list` to browse every visible skill.",
        });
      }
      return;
    }
    if (matches.length === 0) {
      warning({
        message: `No cached skills match ${JSON.stringify(context.values.keywords)}.`,
        hint: "Try fewer or broader words, such as the system, resource, or action; run `weldall skills list` to browse every visible skill.",
      });
      return;
    }
    printUi(
      <SkillsCard
        skills={matches.map((skill) => ({
          id: skill.slug,
          title: skill.title,
          available: skill.available,
          missingScopes: [],
        }))}
      />,
    );
  },
});

const connectionSelector = {
  type: "positional",
  required: true,
  description: "Connection name or ID",
} as const;
const attemptSelector = {
  type: "positional",
  required: true,
  description: "Setup attempt ID",
} as const;

const connectionColumns = [
  { header: "Name" },
  { header: "Connector" },
  { header: "Account" },
  { header: "Status" },
  { header: "Last used" },
  { header: "Requests", align: "right" },
  { header: "Capabilities" },
] satisfies readonly TableColumn[];

/** Formats server timestamps for compact human-readable connection tables. */
const formatShortTimestamp = (value: string | null) => {
  if (value === null) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
};

/** Maps managed-connection lifecycle states onto the shared terminal palette. */
const getConnectionStatusColor = (status: string) => {
  if (status === "READY") return palette.success;
  if (["DISABLED", "RECONNECT_REQUIRED", "REVOCATION_PENDING"].includes(status))
    return palette.warning;
  if (status === "DISCONNECTED") return palette.danger;
  return undefined;
};

/** Builds the terminal-table rows for the owner connection list. */
const buildConnectionRows = (connections: readonly ConnectionSummary[]) =>
  connections.map((connection) => [
    connection.name,
    connection.connectorKey,
    connection.accountName,
    connection.status,
    formatShortTimestamp(connection.lastUsedAt),
    String(connection.requestCount),
    connection.capabilities?.join(", ") ?? "—",
  ]);

const connectorScopeGroups = (connector: ConnectorSummary) =>
  [...new Set(connector.scopes.map((scope) => scope.group))].map((group) => ({
    group,
    scopes: connector.scopes.filter((scope) => scope.group === group),
  }));

/** Renders one connector as its own permission catalog with the caller's current connections. */
export function ConnectorCard({
  connector,
  connections = [],
}: {
  connector: ConnectorSummary;
  connections?: readonly ConnectionSummary[];
}) {
  const groups = connectorScopeGroups(connector);
  return (
    <Card title={terminalText(connector.name)} accent={palette.success}>
      <Text>
        <Text dimColor>Key </Text>
        {terminalText(connector.key)}
        <Text dimColor> · Type </Text>
        {terminalText(connector.type)}
        {connector.capabilities && (
          <Text> · Capabilities {connector.capabilities.join(", ") || "none"}</Text>
        )}
      </Text>
      <Box flexDirection="column" marginTop={1}>
        <Text bold>Connection status</Text>
        {connections.length === 0 ? (
          <Text dimColor>• Not connected</Text>
        ) : (
          connections.map((connection) => {
            const color = getConnectionStatusColor(connection.status);
            const state = connection.status === "READY" ? "Connected" : "Needs attention";
            return (
              <Text key={connection.id}>
                • {state}: {terminalText(connection.name)} · {terminalText(connection.accountName)}{" "}
                ·{" "}
                <Text {...(color === undefined ? {} : { color })}>
                  {terminalText(connection.status)}
                </Text>
              </Text>
            );
          })
        )}
      </Box>
      {groups.length === 0 ? (
        <Box marginTop={1}>
          <Text dimColor>No permissions are exposed by this connector.</Text>
        </Box>
      ) : (
        groups.map(({ group, scopes }) => (
          <Box key={group} flexDirection="column" marginTop={1}>
            <Text bold>{terminalText(group)}</Text>
            {scopes.map((scope) => {
              const selection = scope.required
                ? "required"
                : connector.defaultScopes.includes(scope.id)
                  ? "selected by default"
                  : "optional";
              return (
                <Box key={scope.id} flexDirection="column" marginLeft={1}>
                  <Text>
                    • {terminalText(scope.label)} <Text dimColor>({selection})</Text>
                  </Text>
                  <Box marginLeft={2}>
                    <Text dimColor>{terminalText(scope.description)}</Text>
                  </Box>
                </Box>
              );
            })}
          </Box>
        ))
      )}
    </Card>
  );
}

function ConnectionRequestGuide({
  includeSetup = false,
  capabilities = ["http", "mcp"],
}: {
  includeSetup?: boolean;
  capabilities?: readonly string[];
}) {
  return (
    <Card title="Make provider requests" accent={palette.accent}>
      {includeSetup && (
        <Text>
          <Text dimColor>Connect: </Text>
          weldall connections connect &lt;connector-key&gt; --name &lt;connection-name&gt;
        </Text>
      )}
      {capabilities.includes("http") && (
        <Text>
          <Text dimColor>Request: </Text>
          weldall request --connection &lt;connection-name-or-id&gt; &lt;provider-https-url&gt;
        </Text>
      )}
      {capabilities.includes("mcp") && (
        <Text>
          <Text dimColor>MCP tools: </Text>
          weldall mcp tools &lt;connector-key&gt; --connection &lt;connection-name-or-id&gt; --json
        </Text>
      )}
      <Text>{terminalText(CONNECTION_USAGE_DISCOVERY_HINT)}</Text>
      {(capabilities.includes("http") ? CONNECTION_REQUEST_INSTRUCTIONS.slice(1) : []).map(
        (instruction) => (
          <Text key={instruction} dimColor>
            {instruction}
          </Text>
        ),
      )}
    </Card>
  );
}

/** Prints one connection's credential-free details for a human CLI user. */
export const printConnectionDetails = (connection: ConnectionSummary) => {
  const fields: Array<readonly [string, string]> = [
    ["Name", connection.name],
    ["Connection ID", connection.id],
    ["Connector", connection.connectorKey],
    ...(connection.capabilities
      ? [["Capabilities", connection.capabilities.join(", ") || "none"] as const]
      : []),
    ["Status", connection.status],
    ["Account", connection.accountName],
    ["Account ID", connection.accountId],
    ["Selected scopes", connection.selectedScopes.join(", ") || "—"],
    ["Granted scopes", connection.grantedScopes.join(", ") || "—"],
    ["Last used", formatShortTimestamp(connection.lastUsedAt)],
    ["Requests", String(connection.requestCount)],
    ["Created", formatShortTimestamp(connection.createdAt)],
    ["Updated", formatShortTimestamp(connection.updatedAt)],
  ];
  for (const detail of connection.details ?? [])
    fields.push([terminalText(detail.label), detail.value]);
  if (connection.revocationError) fields.push(["Revocation error", connection.revocationError]);
  printFields({ fields, title: "Connection" });
  const usage = connectionUsage(connection);
  printFields({
    title: "Make provider requests",
    fields: [
      ...usage.instructions.map(
        (instruction, index) => [`Hint ${index + 1}`, instruction] as const,
      ),
      ...usage.examples.map(
        (example, index) =>
          [`${index + 1}. ${terminalText(example.label)}`, example.command] as const,
      ),
    ],
  });
};

/** Prints one interrupted setup attempt for human CLI recovery. */
const printConnectionAttempt = (attempt: ConnectionAttempt) => {
  const fields: Array<readonly [string, string]> = [
    ["Attempt", attempt.id],
    ["Status", attempt.status],
    ["Connector", `${attempt.connector.name} (${attempt.connector.key})`],
    ["Expires", formatShortTimestamp(attempt.expiresAt)],
    ["Selected scopes", attempt.selection.scopes.join(", ") || "—"],
  ];
  if (attempt.failure)
    fields.push(["Reason", `${attempt.failure.message} (${attempt.failure.code})`]);
  if (attempt.connection)
    fields.push(["Connection", `${attempt.connection.name} (${attempt.connection.id})`]);
  printFields({ fields, title: "Connection setup" });
};

/** Loads connections and prints the selected human, JSON, or agent-oriented CLI representation. */
export const printConnections = async ({
  asJson,
  asAgentic,
}: {
  asJson: boolean | undefined;
  asAgentic: boolean | undefined;
}) => {
  assertExclusiveOutputFlags({ json: asJson, agentic: asAgentic });
  const config = await resolveWeldallConfig();
  const connections = await listConnections(config);
  await cacheConnectorState(config.issuer, { connections });
  if (asAgentic) {
    process.stdout.write(encodeConnectionsToon({ connections, issuer: config.issuer }));
    return;
  }
  if (asJson) {
    jsonOutput(connections.map(withConnectionUsage));
    return;
  }
  if (connections.length === 0) {
    printUi(
      <Box flexDirection="column" gap={1}>
        <Card title="Connections" accent={palette.primary}>
          <Text>No connections yet. Run `weldall connectors` to see what you can connect.</Text>
        </Card>
        <ConnectionRequestGuide includeSetup />
      </Box>,
    );
    return;
  }
  printWideUi(
    <Box flexDirection="column" gap={1}>
      <TableCard
        title="Connections"
        columns={connectionColumns}
        rows={buildConnectionRows(connections)}
        cellColor={(_rowIndex, columnIndex, value) =>
          columnIndex === 3 ? getConnectionStatusColor(value) : undefined
        }
      />
      <ConnectionRequestGuide
        capabilities={connections.flatMap((connection) => connection.capabilities ?? ["http"])}
      />
    </Box>,
  );
};

const connectionsListCommand = define({
  name: "list",
  description: "List connections owned by the signed-in account",
  args: { json: jsonArgument, agentic: agenticArgument },
  examples:
    "weldall connections list\nweldall connections list --json\nweldall connections list --agentic",
  run: (context) =>
    printConnections({ asJson: context.values.json, asAgentic: context.values.agentic }),
});

export const connectorsCommand = define({
  name: "connectors",
  description: "Discover connectors, their permissions, and how to make provider requests",
  args: { json: jsonArgument, agentic: agenticArgument },
  examples:
    "weldall connectors\n" +
    "weldall connections connect <connector-key> --name <connection-name>\n" +
    "weldall request --connection <connection-name> <provider-https-url>\n" +
    "weldall connectors --json\n" +
    "weldall connectors --agentic",
  run: async (context) => {
    assertExclusiveOutputFlags({ json: context.values.json, agentic: context.values.agentic });
    const config = await resolveWeldallConfig();
    const showConnections = !context.values.json;
    const [connectors, connections] = await Promise.all([
      listConnectors(config),
      showConnections ? listConnections(config) : Promise.resolve([]),
    ]);
    await cacheConnectorState(config.issuer, {
      connectors,
      ...(showConnections ? { connections } : {}),
    });
    if (context.values.agentic) {
      process.stdout.write(encodeConnectorsToon({ connectors, connections }));
      return;
    }
    if (context.values.json) {
      jsonOutput(connectors);
      return;
    }
    if (connectors.length === 0) {
      info("No connectors are enabled on this Weldall installation.");
      return;
    }
    printWideUi(
      <Box flexDirection="column" gap={1}>
        {connectors.map((connector) => (
          <ConnectorCard
            key={connector.key}
            connector={connector}
            connections={connections.filter(
              (connection) =>
                connection.connectorKey === connector.key && connection.status !== "DISCONNECTED",
            )}
          />
        ))}
        <ConnectionRequestGuide
          includeSetup
          capabilities={connectors.flatMap((connector) => connector.capabilities ?? ["http"])}
        />
      </Box>,
    );
  },
});

const connectCommand = define({
  name: "connect",
  description: "Authorize an account for a connector",
  args: {
    connector: {
      type: "positional",
      required: true,
      description: "Connector key from `weldall connectors`",
    },
    name: { type: "string", required: true, description: "Name for this connection" },
    site: {
      type: "string",
      description: "Atlassian site to connect, such as company.atlassian.net",
    },
    json: jsonArgument,
    agentic: agenticArgument,
  },
  examples:
    "weldall connections connect google --name my-google\nweldall connections connect jira --name my-jira --site company.atlassian.net\nweldall connections connect google --name my-google --json\nweldall connections connect google --name my-google --agentic",
  run: async ({ values }) => {
    assertExclusiveOutputFlags({ json: values.json, agentic: values.agentic });
    const config = await resolveWeldallConfig();
    const connection = await connectAccount({
      config,
      connector: values.connector,
      name: values.name,
      site: values.site,
    });
    if (values.agentic)
      process.stdout.write(encodeConnectionDetailToon({ connection, issuer: config.issuer }));
    else if (values.json) jsonOutput(withConnectionUsage(connection));
    else {
      success(`Connected ${terminalText(connection.name)}.`);
      printConnectionDetails(connection);
    }
  },
});

const reconnectCommand = define({
  name: "reconnect",
  description: "Re-authorize an existing connection while keeping its identity",
  args: { connection: connectionSelector, json: jsonArgument, agentic: agenticArgument },
  examples:
    "weldall connections reconnect my-google\nweldall connections reconnect my-google --json\nweldall connections reconnect my-google --agentic",
  run: async ({ values }) => {
    assertExclusiveOutputFlags({ json: values.json, agentic: values.agentic });
    const config = await resolveWeldallConfig();
    const current = await showConnection({ config, selector: values.connection });
    const connection = await connectAccount({
      config,
      connector: current.connectorKey,
      name: current.name,
      reconnect: current.id,
    });
    if (values.agentic)
      process.stdout.write(encodeConnectionDetailToon({ connection, issuer: config.issuer }));
    else if (values.json) jsonOutput(withConnectionUsage(connection));
    else {
      success(`Reconnected ${terminalText(connection.name)}.`);
      printConnectionDetails(connection);
    }
  },
});

const showConnectionCommand = define({
  name: "show",
  description: "Show one connection's permissions, provider details, and request examples",
  args: { connection: connectionSelector, json: jsonArgument, agentic: agenticArgument },
  examples:
    "weldall connections show my-google\nweldall connections show my-google --json\nweldall connections show my-google --agentic",
  run: async ({ values }) => {
    assertExclusiveOutputFlags({ json: values.json, agentic: values.agentic });
    const config = await resolveWeldallConfig();
    const connection = await showConnection({ config, selector: values.connection });
    if (values.agentic)
      process.stdout.write(encodeConnectionDetailToon({ connection, issuer: config.issuer }));
    else if (values.json) jsonOutput(withConnectionUsage(connection));
    else printConnectionDetails(connection);
  },
});

const disconnectCommand = define({
  name: "disconnect",
  description: "Delete a managed connection after best-effort provider revocation",
  args: { connection: connectionSelector, json: jsonArgument, agentic: agenticArgument },
  examples:
    "weldall connections disconnect my-google\nweldall connections disconnect my-google --json\nweldall connections disconnect my-google --agentic",
  run: async ({ values }) => {
    assertExclusiveOutputFlags({ json: values.json, agentic: values.agentic });
    const result = await disconnectConnection({
      config: await resolveWeldallConfig(),
      selector: values.connection,
    });
    const confirmed = result.status === "DISCONNECTED" && result.revocationConfirmed !== false;
    if (values.agentic) process.stdout.write(encodeDisconnectToon(result));
    else if (values.json) jsonOutput(result);
    else if (confirmed) success(`Disconnected ${terminalText(values.connection)}.`);
    else
      warning({
        message: "Disconnect is pending or provider revocation is unconfirmed.",
        hint: result.message ?? `Run weldall connections disconnect ${values.connection} to retry.`,
      });
    if (!confirmed) process.exitCode = 1;
  },
});

const connectionStatusCommand = define({
  name: "status",
  description: "Check an interrupted connection setup",
  args: { attempt: attemptSelector, json: jsonArgument, agentic: agenticArgument },
  examples:
    "weldall connections status <attempt-id>\nweldall connections status <attempt-id> --json\nweldall connections status <attempt-id> --agentic",
  run: async ({ values }) => {
    assertExclusiveOutputFlags({ json: values.json, agentic: values.agentic });
    const attempt = await showConnectionAttempt({
      config: await resolveWeldallConfig(),
      id: values.attempt,
    });
    if (values.agentic) process.stdout.write(encodeConnectionAttemptToon(attempt));
    else if (values.json) jsonOutput(attempt);
    else printConnectionAttempt(attempt);
  },
});

const cancelConnectionCommand = define({
  name: "cancel",
  description: "Cancel an attempt and clean up its unused provider grant where supported",
  args: { attempt: attemptSelector, json: jsonArgument },
  examples:
    "weldall connections cancel <attempt-id>\nweldall connections cancel <attempt-id> --json",
  run: async ({ values }) => {
    const result = await requestConnectionApi({
      config: await resolveWeldallConfig(),
      path: `connection-authorizations/${encodeURIComponent(values.attempt)}`,
      method: "DELETE",
    });
    if (values.json) jsonOutput(result);
    else if (
      result &&
      typeof result === "object" &&
      "message" in result &&
      typeof result.message === "string"
    )
      warning({
        message: `Cancelled setup attempt ${terminalText(values.attempt)}.`,
        hint: result.message,
      });
    else success(`Cancelled setup attempt ${terminalText(values.attempt)}.`);
  },
});

const leaseRequestCommand = define({
  name: "lease-request",
  description: "Request a connection lease for an automation and print its confirmation link",
  args: {
    input: { type: "string", required: true, description: "JSON file with the lease request" },
    json: jsonArgument,
  },
  examples:
    "weldall connections lease-request --input lease.json\nweldall connections lease-request --input lease.json --json",
  run: async ({ values }) => {
    let body: unknown;
    try {
      body = JSON.parse(await readFile(values.input, "utf8"));
    } catch {
      throw new CliError(`Cannot read a JSON lease request from ${values.input}`);
    }
    const result = await requestConnectionApi({
      config: await resolveWeldallConfig(),
      path: "connection-leases",
      method: "POST",
      body,
    });
    if (!isRecord(result) || typeof result.id !== "string" || typeof result.confirmUrl !== "string")
      throw new CliError("Weldall returned an invalid lease request");
    if (values.json) jsonOutput(result);
    else {
      success(`Requested lease ${terminalText(result.id)}.`);
      info(`Confirm it within 15 minutes: ${terminalText(result.confirmUrl)}`);
    }
  },
});

const leasesCommand = define({
  name: "leases",
  description: "List your connection leases",
  args: { json: jsonArgument },
  examples: "weldall connections leases\nweldall connections leases --json",
  run: async ({ values }) => {
    const result = await requestConnectionApi({
      config: await resolveWeldallConfig(),
      path: "connection-leases",
    });
    if (!isRecord(result) || !Array.isArray(result.leases))
      throw new CliError("Weldall returned an invalid lease list");
    const leases = result.leases as Record<string, string | null>[];
    if (values.json) jsonOutput(leases);
    else if (leases.length === 0) info("No connection leases.");
    else
      for (const lease of leases)
        printLine(
          [lease.id, lease.title, lease.status, lease.expiresAt ?? "not confirmed"]
            .map((value) => terminalText(String(value)))
            .join("  ·  "),
        );
  },
});

const leaseRevokeCommand = define({
  name: "lease-revoke",
  description: "Revoke one of your connection leases",
  args: { lease: { type: "positional", required: true, description: "Lease ID" } },
  examples: "weldall connections lease-revoke <lease-id>",
  run: async ({ values }) => {
    await requestConnectionApi({
      config: await resolveWeldallConfig(),
      path: `connection-leases/${encodeURIComponent(values.lease)}/revoke`,
      method: "POST",
    });
    success(`Revoked lease ${terminalText(values.lease)}.`);
  },
});

export const connectionsCommand = define({
  name: "connections",
  description: "Manage owner-only connections and use them for provider API requests",
  args: { json: jsonArgument, agentic: agenticArgument },
  examples:
    "weldall connections\n" +
    "weldall request --connection <connection-name-or-id> <provider-https-url>\n" +
    "weldall connections --json\n" +
    "weldall connections --agentic",
  subCommands: {
    list: connectionsListCommand,
    connect: connectCommand,
    reconnect: reconnectCommand,
    show: showConnectionCommand,
    disconnect: disconnectCommand,
    status: connectionStatusCommand,
    cancel: cancelConnectionCommand,
    "lease-request": leaseRequestCommand,
    leases: leasesCommand,
    "lease-revoke": leaseRevokeCommand,
  },
  run: (context) =>
    printConnections({ asJson: context.values.json, asAgentic: context.values.agentic }),
});

/** A registry where nothing expires stores the date 9999-12-31: there is no date to show. */
const neverExpires = (value: string) => new Date(value).getUTCFullYear() >= 9999;

/** One shared agent for the terminal: who owns it, what it is for, and when it was made and expires. */
export const formatAgentEntry = (agent: AgentSummary) => {
  const summary = [
    agent.id,
    agent.name,
    agent.own ? "yours" : `by ${agent.ownerName ?? "unknown"}`,
    `shared with ${agent.scopes.join(", ") || "nobody"}`,
    `created ${formatShortTimestamp(agent.createdAt)}`,
    ...(neverExpires(agent.expiresAt)
      ? []
      : [`${agent.expired ? "expired" : "expires"} ${formatShortTimestamp(agent.expiresAt)}`]),
  ]
    // Every part carries server text (an unparsable timestamp is shown as sent).
    .map(terminalText)
    .join("  ·  ");
  // Whitespace runs, line breaks included, become one space; any other control character, such as
  // the ESC that starts an ANSI or OSC sequence, is neutralized rather than sent to the terminal.
  const purpose = terminalText(agent.description.replace(/\s+/g, " ").trim());
  return purpose ? `${summary}\n  ${purpose}` : summary;
};

export const formatAgentWarning = (warning: AgentWarning) =>
  `Agents from ${terminalText(warning.source)}: ${terminalText(warning.code)}`;

export const agentsCommand = define({
  name: "agents",
  description: "List shared agents you own or that are shared with a permission you hold",
  args: { json: jsonArgument },
  examples: "weldall agents\nweldall agents --json",
  run: async (context) => {
    const result = await listAgents(await resolveWeldallConfig());
    if (context.values.json) {
      jsonOutput(result);
      return;
    }
    for (const warning of result.warnings) printWarning({ message: formatAgentWarning(warning) });
    if (result.items.length === 0) {
      info("No shared agents are visible to this account.");
      return;
    }
    for (const agent of result.items) printLine(formatAgentEntry(agent));
  },
});

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * True when the review date is ahead and within the days the app's resource names; never when the
 * server or the resource names none.
 */
const reviewDueSoon = (app: AppSummary, now: Date) => {
  if (typeof app.expiringSoonDays !== "number") return false;
  const left = Date.parse(app.expiresAt) - now.getTime();
  return left > 0 && left <= app.expiringSoonDays * DAY_MS;
};

/**
 * One app for the terminal: its link, owner, repository, the scopes it is shared with, and when it
 * was made and expires, followed by its purpose.
 */
export const formatAppEntry = (app: AppSummary, now: Date = new Date()) => {
  const review = app.expired
    ? "review due since"
    : reviewDueSoon(app, now)
      ? "review due soon, by"
      : "review by";
  const summary = [
    app.id,
    app.name,
    app.url ?? "no link",
    app.own ? "yours" : app.hasOwner ? `owner ${app.ownerName ?? "unknown"}` : "no owner",
    app.repository ? `repository ${app.repository.name}` : "no repository",
    `shared with ${app.scopes.join(", ") || "nobody"}`,
    `created ${formatShortTimestamp(app.createdAt)}`,
    // A flag only: an app past its review date is listed and reachable as before.
    ...(neverExpires(app.expiresAt) ? [] : [`${review} ${formatShortTimestamp(app.expiresAt)}`]),
  ]
    // Every part carries server text (an unparsable timestamp is shown as sent).
    .map(terminalText)
    .join("  ·  ");
  // As for agents: whitespace runs become one space, other control characters are neutralized.
  const purpose = terminalText(app.description.replace(/\s+/g, " ").trim());
  return purpose ? `${summary}\n  ${purpose}` : summary;
};

export const formatAppWarning = (warning: AppWarning) =>
  `Apps from ${terminalText(warning.source)}: ${terminalText(warning.code)}`;

export const appsCommand = define({
  name: "apps",
  description: "List apps you own or that are shared with a permission you hold",
  args: { json: jsonArgument },
  examples: "weldall apps\nweldall apps --json",
  run: async (context) => {
    const result = await listApps(await resolveWeldallConfig());
    if (context.values.json) {
      jsonOutput(result);
      return;
    }
    for (const warning of result.warnings) printWarning({ message: formatAppWarning(warning) });
    if (result.items.length === 0) {
      info("No apps are visible to this account.");
      return;
    }
    for (const app of result.items) printLine(formatAppEntry(app));
  },
});

export const skillsCommand = define({
  name: "skills",
  description: "Discover agent instructions published by your organization",
  args: { json: jsonArgument, agentic: agenticArgument },
  subCommands: { list: skillsListCommand, show: skillsShowCommand, find: skillsFindCommand },
  run: (context) => printSkills({ asJson: context.values.json, asAgentic: context.values.agentic }),
});

const setIssuerCommand = define({
  name: "set-issuer",
  description: "Validate and save the Weldall issuer preference",
  args: {
    issuer: {
      type: "positional",
      description: "Weldall HTTPS origin",
    },
  },
  examples: "weldall config set-issuer https://weldall.example.com",
  run: async (context) => {
    const config = await discoverIssuer(context.values.issuer);
    await weldallConfigCache.write(config.issuer, config).catch(() => undefined);
    await issuerPreferences.write(config.issuer);
    success(`Saved ${config.issuer}.`);
    if (process.env.WELDALL_ISSUER !== undefined)
      info("WELDALL_ISSUER is currently overriding this preference.");
  },
});

const getIssuerCommand = define({
  name: "get-issuer",
  description: "Show the effective Weldall issuer and its source",
  args: {
    json: {
      type: "boolean",
      description: "Print machine-readable JSON",
    },
  },
  run: async (context) => {
    const selection = await selectIssuer({ allowPrompt: false });
    if (!selection)
      throw new CliError("No Weldall issuer is configured", {
        exitCode: 2,
        hint: "Run `weldall config set-issuer <https://host>` or set WELDALL_ISSUER.",
      });
    if (context.values.json) jsonOutput(selection);
    else
      printFields({
        fields: [
          ["Issuer", selection.issuer],
          ["Source", selection.source],
        ],
        title: "Configuration",
      });
  },
});

const refreshConfigCommand = define({
  name: "refresh",
  description: "Refresh and revalidate cached Weldall discovery metadata",
  examples: "weldall config refresh",
  run: async () => {
    const config = await resolveWeldallConfig({ refresh: true });
    success(`Refreshed configuration for ${config.issuer}.`);
  },
});

const resetIssuerCommand = define({
  name: "reset-issuer",
  description: "Remove the saved Weldall issuer preference",
  run: async () => {
    await issuerPreferences.clear();
    success("Cleared the saved Weldall issuer.");
    if (process.env.WELDALL_ISSUER !== undefined)
      info("WELDALL_ISSUER remains active for this process.");
  },
});

export const configCommand = define({
  name: "config",
  description: "Choose which Weldall host this CLI uses",
  subCommands: {
    "set-issuer": setIssuerCommand,
    "get-issuer": getIssuerCommand,
    "reset-issuer": resetIssuerCommand,
    refresh: refreshConfigCommand,
  },
  run: () => info("Run `weldall config --help` to see configuration commands."),
});

export const mainCommand = define({
  name: "weldall",
  description: "Sign in securely and use your organization's APIs",
  run: () => info("Run `weldall status` to see your account and permissions."),
});
