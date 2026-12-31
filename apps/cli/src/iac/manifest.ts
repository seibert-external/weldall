import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createPublicKey } from "node:crypto";
import { isAlias, isNode, parseDocument, visit } from "yaml";
import {
  FEDERATION_SUBJECT_PATTERN,
  SKILL_TAG_LENGTH_LIMIT,
  SKILL_TAG_LIMIT,
  clientPolicySchema,
  defaultClientPolicySchema,
} from "@weldall/sdk";
import {
  skillMcpDependenciesSchema,
  atlassianMcpConfigSchema,
  mcpServerConfigSchema,
} from "@weldall/sdk/mcp";
import { CliError } from "../errors.js";
import { secretSections, secretPrimitiveSchemas } from "./secret-primitives.js";
import { isRecord } from "../http.js";
import { validateAtlassianConfiguration, canonicalAtlassianConfiguration } from "./atlassian.js";
import { invalidRelayFields, relayFields } from "./relay.js";

export const MANIFEST_VERSION = "weldall.dev/v1";
export const MANIFEST_FILE = "weldall.yml";
export const LOCK_FILE = "weldall.lock.yml";
export const MAX_INCLUDES = 100;
export const MAX_OBJECTS = 1_000;

export interface Manifest {
  apiVersion: typeof MANIFEST_VERSION;
  workspace: { name: string; issuer: string };
  include?: string[];
  cli?: { logoUrl: string; darkLogoUrl?: string; policy?: Record<string, unknown> | null };
  sharedConnections?: Record<string, unknown>;
  groupProviders?: Record<string, unknown>;
  loginProviders?: Record<string, unknown>;
  connectors?: Record<string, unknown>;
  scopes?: Record<string, unknown>;
  resources?: Record<string, unknown>;
  skills?: Record<string, unknown>;
  machines?: Record<string, unknown>;
  emailAssignments?: Record<string, unknown>;
  groupAssignments?: Record<string, unknown>;
}
export interface Lockfile {
  version: 1;
  server: { issuer: string; installationId: string | null };
  workspace: { id: string; name: string; observedRevision: number };
  objects: Record<
    string,
    { kind: string; objectId: string | null; identity: string; observedVersion?: number }
  >;
}

const objectSections = [
  ...secretSections,
  "connectors",
  "scopes",
  "resources",
  "skills",
  "machines",
  "emailAssignments",
  "groupAssignments",
] as const;
const rootSections = ["cli", ...objectSections] as const;
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new CliError("Expected a YAML mapping");
  return value as Record<string, unknown>;
};

export async function loadWorkspace(
  cwd = process.cwd(),
): Promise<{ manifest: Manifest; lock: Lockfile | null; root: string }> {
  const root = resolve(cwd);
  const rootFile = join(root, MANIFEST_FILE);
  const rootReal = await realpath(root);
  const manifest = parseYaml(await readFile(rootFile, "utf8"), rootFile) as Manifest;
  validateRoot(manifest);
  const merged: Manifest = structuredClone(manifest);
  for (const section of objectSections)
    if (!secretSections.includes(section as any) || merged[section] !== undefined)
      merged[section] = { ...(merged[section] ?? {}) };
  const includes = manifest.include ?? [];
  if (includes.length > MAX_INCLUDES)
    throw new CliError(`At most ${MAX_INCLUDES} includes are allowed`);
  const paths = await expandIncludes(root, includes);
  for (const path of paths) {
    const targetReal = await realpath(path);
    if (
      relative(rootReal, targetReal).startsWith(`..${sep}`) ||
      relative(rootReal, targetReal) === ".."
    )
      throw new CliError("Included files cannot escape the workspace");
    if ((await lstat(path)).isSymbolicLink())
      throw new CliError("Symbolic-link includes are not allowed");
    const fragment = record(parseYaml(await readFile(path, "utf8"), path));
    for (const field of Object.keys(fragment))
      if (!objectSections.includes(field as any))
        throw new CliError(`Unknown fragment field ${field}`);
    for (const section of objectSections) {
      const additions = fragment[section] === undefined ? {} : record(fragment[section]);
      if (fragment[section] !== undefined) merged[section] ??= {};
      for (const [address, value] of Object.entries(additions)) {
        if (address in (merged[section] ?? {}))
          throw new CliError(`Duplicate logical address ${section}.${address}`);
        (merged[section] as Record<string, unknown>)[address] = value;
      }
    }
  }
  delete merged.include;
  validateManifest(merged);
  let lock: Lockfile | null = null;
  try {
    lock = parseYaml(await readFile(join(root, LOCK_FILE), "utf8"), LOCK_FILE) as Lockfile;
    validateLock(lock, merged);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { manifest: merged, lock, root };
}

function parseYaml(source: string, path: string): unknown {
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true, strict: true });
  if (document.errors.length)
    throw new CliError(`Invalid YAML in ${path}: ${document.errors[0]!.message}`);
  // Check the parsed nodes, not the text: `&`, `*` and `!` are ordinary characters in strings.
  let forbidden = false;
  visit(document, (_key, node) => {
    if (isAlias(node) || (isNode(node) && (node.anchor || node.tag))) {
      forbidden = true;
      return visit.BREAK;
    }
  });
  if (forbidden) throw new CliError(`YAML anchors, aliases and tags are forbidden in ${path}`);
  return document.toJS({ maxAliasCount: 0 });
}

export function validateRoot(value: Manifest) {
  const root = record(value);
  for (const field of Object.keys(root))
    if (
      !["apiVersion", "workspace", "include", ...rootSections].includes(
        field as (typeof rootSections)[number] | "apiVersion" | "workspace" | "include",
      )
    )
      throw new CliError(`Unknown manifest field ${field}`);
  if (value.apiVersion !== MANIFEST_VERSION)
    throw new CliError(`apiVersion must be ${MANIFEST_VERSION}`);
  const workspace = record(value.workspace);
  for (const field of Object.keys(workspace))
    if (!["name", "issuer"].includes(field)) throw new CliError(`Unknown workspace field ${field}`);
  if (typeof workspace.name !== "string" || !workspace.name.trim())
    throw new CliError("workspace.name is required");
  if (typeof workspace.issuer !== "string") throw new CliError("workspace.issuer must be HTTPS");
  const issuer = canonicalHttpsUrl(workspace.issuer, "workspace.issuer", "origin");
  if (issuer !== workspace.issuer)
    throw new CliError("workspace.issuer must be a canonical origin");
  if (
    value.include &&
    (!Array.isArray(value.include) || !value.include.every((item) => typeof item === "string"))
  )
    throw new CliError("include must be an array of paths");
}
function validateManifest(value: Manifest) {
  if (value.cli !== undefined) {
    const cli = record(value.cli);
    if (Object.keys(cli).some((field) => !["logoUrl", "darkLogoUrl", "policy"].includes(field)))
      throw new CliError("Unknown cli field");
    if (
      cli.policy !== undefined &&
      cli.policy !== null &&
      !defaultClientPolicySchema.safeParse(cli.policy).success
    )
      throw new CliError("Invalid cli.policy");
    if (typeof cli.logoUrl !== "string" || cli.logoUrl.length > 2_000)
      throw new CliError("Invalid cli.logoUrl");
    if (cli.logoUrl && canonicalHttpsUrl(cli.logoUrl, "cli.logoUrl", "asset") !== cli.logoUrl)
      throw new CliError("cli.logoUrl must be a canonical HTTPS URL");
    if (
      cli.darkLogoUrl !== undefined &&
      (typeof cli.darkLogoUrl !== "string" || cli.darkLogoUrl.length > 2_000)
    )
      throw new CliError("Invalid cli.darkLogoUrl");
    if (
      cli.darkLogoUrl &&
      canonicalHttpsUrl(cli.darkLogoUrl, "cli.darkLogoUrl", "asset") !== cli.darkLogoUrl
    )
      throw new CliError("cli.darkLogoUrl must be a canonical HTTPS URL");
  }
  let count = 0;
  const identities = new Set<string>();
  for (const section of objectSections)
    for (const [address, item] of Object.entries(value[section] ?? {})) {
      count++;
      if (!/^[a-z][a-z0-9_-]{0,119}$/.test(address))
        throw new CliError(`Invalid logical address ${section}.${address}`);
      const object = record(item);
      if (containsPrivateJwk(object))
        throw new CliError("Private JWK member d is forbidden in Weldall YAML");
      validatePrimitive({ section, object });
      const identity = String(
        object.id ??
          object.key ??
          object.slug ??
          object.clientId ??
          object.email ??
          `${object.provider}:${object.groupId}`,
      );
      const composite = `${section}:${identity}`;
      if (identities.has(composite)) throw new CliError(`Duplicate natural identity ${identity}`);
      identities.add(composite);
      if (section === "machines" && typeof object.federationSubject === "string") {
        const subject = `federationSubject:${object.federationSubject}`;
        if (identities.has(subject)) throw new CliError("Duplicate federation subject");
        identities.add(subject);
      }
    }
  if (count > MAX_OBJECTS) throw new CliError(`At most ${MAX_OBJECTS} objects are allowed`);
  for (const scope of Object.values(value.scopes ?? {}).map(record))
    if (
      [
        "weldall:login",
        "weldall:administer",
        "weldall:iac",
        "weldall:mcp",
        "weldall:automations",
      ].includes(String(scope.key))
    )
      throw new CliError(`System scope ${scope.key} cannot be declared`);
  for (const assignment of [
    ...Object.values(value.emailAssignments ?? {}),
    ...Object.values(value.groupAssignments ?? {}),
  ].map(record))
    for (const scope of ["weldall:iac", "weldall:mcp", "weldall:automations"])
      if (Array.isArray(assignment.scopes) && assignment.scopes.includes(scope))
        throw new CliError(`${scope} is machine-only`);
}
/** Rejects secrets and unknown provider policy fields before declarative state is submitted. */
function validateGoogleConfiguration(value: unknown) {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !["clientId", "allowedScopes", "defaultScopes", ...relayFields].includes(key),
    ) ||
    typeof value.clientId !== "string" ||
    !value.clientId.trim() ||
    value.clientId.length > 500 ||
    invalidRelayFields(value)
  )
    throw new CliError("Invalid Google provider configuration");
  const known = new Set(
    [
      "gmail.readonly",
      "gmail.send",
      "gmail.modify",
      "calendar.readonly",
      "calendar.events",
      "calendar",
      "bigquery.readonly",
      "bigquery.insertdata",
      "bigquery",
      "drive.file",
      "drive.readonly",
      "spreadsheets",
      "documents",
      "chat.spaces.readonly",
      "chat.messages.readonly",
      "chat.messages.create",
      "adwords",
      "tasks",
    ].map((scope) => `https://www.googleapis.com/auth/${scope}`),
  );
  const allowed = value.allowedScopes;
  const defaults = value.defaultScopes;
  if (
    !Array.isArray(allowed) ||
    !allowed.length ||
    allowed.length > 20 ||
    allowed.some((scope) => typeof scope !== "string" || !known.has(scope)) ||
    !Array.isArray(defaults) ||
    defaults.length > 20 ||
    defaults.some((scope) => !allowed.includes(scope))
  )
    throw new CliError("Invalid Google provider scopes");
}

/** Rejects secrets, tenant aliases and unknown permissions before declarative state is submitted. */
function validateMicrosoftConfiguration(value: unknown) {
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !["tenantId", "clientId", "allowedScopes"].includes(key)) ||
    typeof value.tenantId !== "string" ||
    !guid.test(value.tenantId) ||
    typeof value.clientId !== "string" ||
    !guid.test(value.clientId)
  )
    throw new CliError("Invalid Microsoft provider configuration");
  const known = new Set([
    "Files.Read",
    "Files.Read.All",
    "Files.ReadWrite",
    "Files.ReadWrite.All",
    "Sites.Read.All",
    "Sites.Selected",
    "Mail.Read",
    "Mail.ReadWrite",
    "Mail.Send",
    "Calendars.Read",
    "Calendars.ReadWrite",
    "Team.ReadBasic.All",
    "Channel.ReadBasic.All",
    "Chat.Read",
    "ChatMessage.Send",
    "ChannelMessage.Read.All",
    "ChannelMessage.Send",
    "OnlineMeetings.Read",
    "OnlineMeetingTranscript.Read.All",
    "Tasks.Read",
    "Tasks.ReadWrite",
  ]);
  const allowed = value.allowedScopes;
  if (
    !Array.isArray(allowed) ||
    !allowed.length ||
    allowed.length > 20 ||
    allowed.some((scope) => typeof scope !== "string" || !known.has(scope))
  )
    throw new CliError("Invalid Microsoft provider scopes");
}

/**
 * What agents may use at a connector or a resource. Only the shape: the server decides what can be
 * opened and says why not.
 */
function validateDelegation(section: "connectors" | "resources", value: unknown) {
  const isText = (item: unknown) => typeof item === "string";
  const isTextList = (list: unknown) => Array.isArray(list) && list.every(isText);
  /** A connector also forbids addresses and tools, each written as an object of texts. */
  const isExcept = (list: unknown) =>
    section === "resources"
      ? isTextList(list)
      : Array.isArray(list) &&
        list.every((item) => isText(item) || (isRecord(item) && Object.values(item).every(isText)));
  const isRight = (right: unknown) =>
    isRecord(right) &&
    typeof right.mode === "string" &&
    (right.says === undefined || typeof right.says === "string");
  const isOpen = (delegation: Record<string, unknown>) =>
    section === "resources" && delegation.access === undefined
      ? isRecord(delegation.scopes) && Object.values(delegation.scopes).every(isRight)
      : typeof delegation.access === "string" && delegation.scopes === undefined;
  if (
    !isRecord(value) ||
    typeof value.maxDays !== "number" ||
    !isTextList(value.agentServices) ||
    (value.narrowedBy !== undefined && !isTextList(value.narrowedBy)) ||
    (value.except !== undefined && !isExcept(value.except)) ||
    !isOpen(value)
  )
    throw new CliError(
      `Invalid ${section}.delegation: maxDays, agentServices and access: full${
        section === "resources" ? " or scopes with a mode" : ""
      } are required, and except is a list of what stays forbidden`,
    );
}

/** Validates one declarative primitive before the CLI canonicalizes or submits a manifest. */
function validatePrimitive({
  section,
  object,
}: {
  section: (typeof objectSections)[number];
  object: Record<string, unknown>;
}) {
  if (secretSections.includes(section as any)) {
    if (
      !secretPrimitiveSchemas[section as keyof typeof secretPrimitiveSchemas].safeParse(object)
        .success
    )
      throw new CliError(
        `Invalid public ${section} configuration; secrets and unknown fields are forbidden`,
      );
    return;
  }
  const fields: Record<typeof section, string[]> = {
    sharedConnections: [],
    groupProviders: [],
    loginProviders: [],
    connectors: [
      "key",
      "name",
      "type",
      "enabled",
      "envelopeProvider",
      "requiredScopes",
      "leases",
      "delegation",
      "provider",
    ],
    scopes: ["key", "description"],
    resources: [
      "key",
      "name",
      "resourceIdentifier",
      "authorizationServer",
      "downstreamClientId",
      "enabled",
      "skillDiscoveryEnabled",
      "agentDiscoveryEnabled",
      "appDiscoveryEnabled",
      "automationDiscoveryEnabled",
      "requestPrefixes",
      "scopes",
      "delegation",
    ],
    skills: [
      "slug",
      "title",
      "content",
      "requiredScopes",
      "visibility",
      "meta",
      "lastUpdatedAt",
      "mcpDependencies",
    ],
    machines: [
      "federationSubject",
      "clientId",
      "name",
      "enabled",
      "publicKeys",
      "resources",
      "scopes",
    ],
    emailAssignments: ["email", "scopes"],
    groupAssignments: ["provider", "groupId", "scopes", "policy"],
  };
  for (const field of Object.keys(object))
    if (!fields[section].includes(field)) throw new CliError(`Unknown ${section} field ${field}`);
  const required = fields[section].filter(
    (field) =>
      ![
        "skillDiscoveryEnabled",
        "agentDiscoveryEnabled",
        "appDiscoveryEnabled",
        "automationDiscoveryEnabled",
        "delegation",
        "publicKeys",
        "federationSubject",
        "meta",
        "lastUpdatedAt",
        "mcpDependencies",
        "policy",
        "leases",
      ].includes(field),
  );
  for (const field of required)
    if (!(field in object)) throw new CliError(`${section}.${field} is required`);
  const validateText = ({
    field,
    max,
    pattern,
  }: {
    field: string;
    max: number;
    pattern?: RegExp;
  }) => {
    const value = object[field];
    if (
      typeof value !== "string" ||
      value !== value.trim() ||
      !value ||
      value.length > max ||
      (pattern && !pattern.test(value))
    )
      throw new CliError(`Invalid ${section}.${field}`);
    return value;
  };
  const validateStringList = ({
    field,
    nonEmpty = false,
  }: {
    field: string;
    nonEmpty?: boolean;
  }) => {
    const value = object[field];
    if (
      !Array.isArray(value) ||
      (nonEmpty && !value.length) ||
      value.length > 100 ||
      !value.every((item) => typeof item === "string" && item.trim() && item.length <= 160) ||
      new Set(value).size !== value.length
    )
      throw new CliError(`Invalid ${section}.${field}`);
    return value as string[];
  };
  if (section === "connectors") {
    const identity = /^[a-z0-9][a-z0-9._-]{0,119}$/;
    validateText({ field: "key", max: 120, pattern: identity });
    validateText({ field: "name", max: 200 });
    if (object.envelopeProvider !== "LOCAL_ENV" && object.envelopeProvider !== "OPENBAO")
      throw new CliError("Envelope provider must be LOCAL_ENV or OPENBAO");
    if (
      !["google", "atlassian", "atlassian-mcp", "microsoft", "mcp"].includes(String(object.type)) ||
      typeof object.enabled !== "boolean"
    )
      throw new CliError("Invalid connector type or enabled flag");
    const requiredScopes = validateStringList({ field: "requiredScopes" });
    if (!requiredScopes.every((scope) => /^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/.test(scope)))
      throw new CliError("Invalid connectors.requiredScopes");
    const leases = object.leases;
    if (
      leases !== undefined &&
      !(
        isRecord(leases) &&
        Object.keys(leases).every((key) => key === "maxDays") &&
        Number.isInteger(leases.maxDays) &&
        Number(leases.maxDays) >= 1 &&
        Number(leases.maxDays) <= 365
      )
    )
      throw new CliError("Invalid connectors.leases");
    if (object.delegation !== undefined) validateDelegation("connectors", object.delegation);
    if (object.type === "atlassian") validateAtlassianConfiguration(object.provider);
    else if (object.type === "atlassian-mcp") {
      if (!atlassianMcpConfigSchema.safeParse(object.provider).success)
        throw new CliError("Invalid Atlassian MCP scope policy");
    } else if (object.type === "mcp") {
      if (!mcpServerConfigSchema.safeParse(object.provider).success)
        throw new CliError("Invalid MCP server configuration");
    } else if (object.type === "microsoft") validateMicrosoftConfiguration(object.provider);
    else validateGoogleConfiguration(object.provider);
  } else if (section === "scopes") {
    validateText({
      field: "key",
      max: 160,
      pattern: /^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/,
    });
    validateText({ field: "description", max: 500 });
  } else if (section === "resources") {
    validateText({ field: "key", max: 120, pattern: /^[a-z0-9._-]+$/ });
    validateText({ field: "name", max: 200 });
    validateText({ field: "downstreamClientId", max: 200 });
    if (typeof object.enabled !== "boolean")
      throw new CliError(`${section}.enabled must be boolean`);
    if (
      object.skillDiscoveryEnabled !== undefined &&
      typeof object.skillDiscoveryEnabled !== "boolean"
    )
      throw new CliError(`${section}.skillDiscoveryEnabled must be boolean`);
    // Sent only when on (see the canonical form below): a server that predates agent discovery
    // refuses the field, and a default would change the digest of every existing manifest.
    if (
      object.agentDiscoveryEnabled !== undefined &&
      typeof object.agentDiscoveryEnabled !== "boolean"
    )
      throw new CliError(`${section}.agentDiscoveryEnabled must be boolean`);
    // The same for app discovery.
    if (object.appDiscoveryEnabled !== undefined && typeof object.appDiscoveryEnabled !== "boolean")
      throw new CliError(`${section}.appDiscoveryEnabled must be boolean`);
    if (
      object.automationDiscoveryEnabled !== undefined &&
      typeof object.automationDiscoveryEnabled !== "boolean"
    )
      throw new CliError(`${section}.automationDiscoveryEnabled must be boolean`);
    if (object.delegation !== undefined) validateDelegation("resources", object.delegation);
    if (
      canonicalHttpsUrl(
        validateText({ field: "resourceIdentifier", max: 2000 }),
        "resourceIdentifier",
        "identifier",
      ) !== object.resourceIdentifier
    )
      throw new CliError("resourceIdentifier must be canonical HTTPS");
    if (
      canonicalHttpsUrl(
        validateText({ field: "authorizationServer", max: 2000 }),
        "authorizationServer",
        "origin",
      ) !== object.authorizationServer
    )
      throw new CliError("authorizationServer must be a canonical HTTPS origin");
    for (const prefix of validateStringList({ field: "requestPrefixes", nonEmpty: true }))
      if (canonicalHttpsUrl(prefix, "requestPrefixes", "prefix") !== prefix)
        throw new CliError("requestPrefixes must be canonical HTTPS URLs");
    validateStringList({ field: "scopes" });
  } else if (section === "skills") {
    if (
      object.mcpDependencies !== undefined &&
      !skillMcpDependenciesSchema.safeParse(object.mcpDependencies).success
    )
      throw new CliError("Invalid skills.mcpDependencies");
    validateText({
      field: "slug",
      max: 120,
      pattern: /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
    });
    validateText({ field: "title", max: 200 });
    if (
      typeof object.content !== "string" ||
      !object.content.trim() ||
      object.content.trim().length > 100_000
    )
      throw new CliError("Invalid skills.content");
    const requiredScopes = validateStringList({ field: "requiredScopes" });
    if (!requiredScopes.every((scope) => /^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/.test(scope)))
      throw new CliError("Invalid skills.requiredScopes");
    if (!(["DEFAULT", "HIDDEN_IF_UNALLOWED"] as unknown[]).includes(object.visibility))
      throw new CliError("Invalid skills.visibility");
    if (object.meta !== undefined) {
      const meta = record(object.meta);
      if (Object.keys(meta).some((field) => !["tags", "owner", "appearance"].includes(field)))
        throw new CliError("Unknown skills.meta field");
      if (
        meta.tags !== undefined &&
        (!Array.isArray(meta.tags) ||
          meta.tags.length > SKILL_TAG_LIMIT ||
          !meta.tags.every(
            (tag) =>
              typeof tag === "string" && tag.length > 0 && tag.length <= SKILL_TAG_LENGTH_LIMIT,
          ))
      )
        throw new CliError("Invalid skills.meta.tags");
      if (meta.owner !== undefined && typeof meta.owner !== "string")
        throw new CliError("Invalid skills.meta.owner");
      if (
        meta.appearance !== undefined &&
        (!meta.appearance ||
          typeof meta.appearance !== "object" ||
          Array.isArray(meta.appearance) ||
          !Object.values(meta.appearance).every((value) => typeof value === "string"))
      )
        throw new CliError("Invalid skills.meta.appearance");
    }
    if (object.lastUpdatedAt !== undefined && typeof object.lastUpdatedAt !== "string")
      throw new CliError("Invalid skills.lastUpdatedAt");
  } else if (section === "machines") {
    validateText({ field: "clientId", max: 128, pattern: /^[A-Za-z0-9._:-]+$/ });
    validateText({ field: "name", max: 200 });
    if (object.federationSubject != null)
      validateText({ field: "federationSubject", max: 127, pattern: FEDERATION_SUBJECT_PATTERN });
    if (typeof object.enabled !== "boolean") throw new CliError("machines.enabled must be boolean");
    validateStringList({ field: "resources" });
    validateStringList({ field: "scopes" });
    const keys = object.publicKeys === undefined ? {} : record(object.publicKeys);
    for (const [kid, raw] of Object.entries(keys)) {
      if (!/^[a-z][a-z0-9_-]{0,119}$/.test(kid)) throw new CliError("Invalid public key ID");
      const jwk = record(raw);
      if (
        Object.keys(jwk).some((field) => !["kty", "crv", "x", "y", "alg", "use"].includes(field)) ||
        jwk.kty !== "EC" ||
        jwk.crv !== "P-256" ||
        typeof jwk.x !== "string" ||
        typeof jwk.y !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(jwk.x) ||
        !/^[A-Za-z0-9_-]{43}$/.test(jwk.y) ||
        (jwk.alg !== undefined && jwk.alg !== "ES256") ||
        (jwk.use !== undefined && jwk.use !== "sig")
      )
        throw new CliError("Public keys must be strict public P-256 JWKs");
      try {
        createPublicKey({ key: jwk as Record<string, string>, format: "jwk" });
      } catch {
        throw new CliError("Public keys must be valid public P-256 JWKs");
      }
    }
  } else if (section === "emailAssignments") {
    const email = validateText({ field: "email", max: 320 });
    if (!/^\S+@\S+\.\S+$/.test(email) || email !== email.toLowerCase())
      throw new CliError("Invalid emailAssignments.email");
    validateStringList({ field: "scopes", nonEmpty: true });
  } else {
    validateText({ field: "provider", max: 160 });
    validateText({ field: "groupId", max: 191 });
    validateStringList({ field: "scopes", nonEmpty: true });
    if (object.policy !== undefined && !clientPolicySchema.safeParse(object.policy).success)
      throw new CliError("Invalid groupAssignments.policy");
  }
}

function canonicalHttpsUrl(
  value: string,
  label: string,
  kind: "origin" | "identifier" | "prefix" | "asset",
) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CliError(`${label} must be an absolute HTTPS URL`);
  }
  if (url.protocol !== "https:" || url.username || url.password)
    throw new CliError(`${label} must be HTTPS without credentials`);
  if (kind === "origin") {
    if (url.pathname !== "/" || url.search || url.hash)
      throw new CliError(`${label} must be an HTTPS origin`);
    return url.origin;
  }
  if (url.hash || (kind === "prefix" && url.search))
    throw new CliError(`${label} contains forbidden URL components`);
  if (kind === "prefix") {
    if (url.pathname.includes("%"))
      throw new CliError(`${label} must not contain percent encoding`);
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  }
  return url.toString();
}

function containsPrivateJwk(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsPrivateJwk);
  if (!value || typeof value !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(value, "d")) return true;
  return Object.values(value).some(containsPrivateJwk);
}
export async function expandIncludes(root: string, patterns: string[]): Promise<string[]> {
  const glob = (await import("node:fs/promises")).glob;
  const paths: string[] = [];
  for (const pattern of patterns) {
    if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes(".."))
      throw new CliError("Includes must be root-relative and cannot contain ..");
    for await (const entry of glob(pattern, { cwd: root })) paths.push(join(root, entry));
  }
  return [...new Set(paths)].sort();
}
function validateLock(lock: Lockfile, manifest: Manifest) {
  if (
    lock.version !== 1 ||
    !lock.workspace?.id ||
    lock.server?.issuer !== manifest.workspace.issuer ||
    lock.workspace.name !== manifest.workspace.name
  )
    throw new CliError("weldall.lock.yml does not match this workspace");
}
export function newLock(manifest: Manifest): Lockfile {
  return {
    version: 1,
    server: { issuer: manifest.workspace.issuer, installationId: null },
    workspace: { id: randomUUID(), name: manifest.workspace.name, observedRevision: 0 },
    objects: {},
  };
}
export async function writeLock(root: string, lock: Lockfile) {
  const { stringify } = await import("yaml");
  const temporary = join(root, `.weldall.lock.${randomUUID()}.tmp`);
  await writeFile(temporary, stringify(lock), { mode: 0o644, flag: "wx" });
  await (await import("node:fs/promises")).rename(temporary, join(root, LOCK_FILE));
}
export function serverManifest(manifest: Manifest, lock: Lockfile) {
  // Re-run local validation immediately before constructing an API payload so
  // plan/up/import never depend on an earlier load-only validation pass.
  validateManifest(manifest);
  return canonicalServerManifest({
    ...manifest,
    workspace: { ...manifest.workspace, id: lock.workspace.id },
  });
}

export function canonicalServerManifest(manifest: Record<string, any>) {
  const canonicalSet = (values: unknown) =>
    [...new Set((values as string[]) ?? [])].sort((left, right) => left.localeCompare(right));
  /** What is forbidden at a connector is a set of names and objects. */
  const canonicalExcept = (entries: unknown[]) =>
    [
      ...new Map(
        entries.map((entry) => [typeof entry === "string" ? entry : canonicalJson(entry), entry]),
      ).entries(),
    ]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, entry]) => entry);
  /** As the server keeps it: sets sorted, sentences trimmed, and nothing added. */
  const canonicalDelegation = (delegation: any) =>
    delegation
      ? {
          delegation: {
            ...delegation,
            agentServices: canonicalSet(delegation.agentServices),
            ...(delegation.narrowedBy ? { narrowedBy: canonicalSet(delegation.narrowedBy) } : {}),
            ...(delegation.except ? { except: canonicalExcept(delegation.except) } : {}),
            ...(delegation.scopes
              ? {
                  scopes: Object.fromEntries(
                    Object.entries<Record<string, any>>(delegation.scopes).map(([scope, right]) => [
                      scope,
                      { ...right, ...(right.says ? { says: right.says.trim() } : {}) },
                    ]),
                  ),
                }
              : {}),
          },
        }
      : {};
  const canonicalRecords = (section: string, transform: (value: any) => any) =>
    Object.fromEntries(
      Object.entries(manifest[section] ?? {})
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, value]) => [name, transform(value)]),
    );
  return {
    apiVersion: manifest.apiVersion,
    workspace: manifest.workspace,
    ...(manifest.cli
      ? {
          cli: {
            logoUrl: manifest.cli.logoUrl,
            ...(manifest.cli.darkLogoUrl !== undefined
              ? { darkLogoUrl: manifest.cli.darkLogoUrl }
              : {}),
            ...(manifest.cli.policy !== undefined ? { policy: manifest.cli.policy } : {}),
          },
        }
      : {}),
    // Older IaC v1 servers reject unknown fields, even an empty connector section.
    ...(Object.keys(manifest.connectors ?? {}).length
      ? {
          connectors: canonicalRecords("connectors", ({ delegation, ...value }) => ({
            ...value,
            ...canonicalDelegation(delegation),
            requiredScopes: canonicalSet(value.requiredScopes),
            provider:
              value.type === "mcp"
                ? mcpServerConfigSchema.parse(value.provider)
                : {
                    ...(value.type === "atlassian"
                      ? canonicalAtlassianConfiguration(value.provider)
                      : value.provider),
                    allowedScopes: canonicalSet(value.provider.allowedScopes),
                    ...(value.provider.defaultScopes && {
                      defaultScopes: canonicalSet(value.provider.defaultScopes),
                    }),
                  },
          })),
        }
      : {}),
    ...Object.fromEntries(
      secretSections
        .filter((section) => manifest[section] !== undefined)
        .map((section) => [
          section,
          canonicalRecords(section, (value) => secretPrimitiveSchemas[section].parse(value)),
        ]),
    ),
    scopes: canonicalRecords("scopes", (value) => value),
    resources: canonicalRecords(
      "resources",
      ({
        agentDiscoveryEnabled,
        appDiscoveryEnabled,
        automationDiscoveryEnabled,
        delegation,
        ...value
      }) => ({
        ...value,
        ...(agentDiscoveryEnabled ? { agentDiscoveryEnabled: true } : {}),
        ...(appDiscoveryEnabled ? { appDiscoveryEnabled: true } : {}),
        ...(automationDiscoveryEnabled ? { automationDiscoveryEnabled: true } : {}),
        ...canonicalDelegation(delegation),
        skillDiscoveryEnabled: value.skillDiscoveryEnabled ?? false,
        requestPrefixes: canonicalSet(value.requestPrefixes),
        scopes: canonicalSet(value.scopes),
      }),
    ),
    skills: canonicalRecords("skills", ({ mcpDependencies, ...value }) => ({
      ...value,
      ...(mcpDependencies?.length
        ? { mcpDependencies: skillMcpDependenciesSchema.parse(mcpDependencies) }
        : {}),
      content: value.content.trim(),
      requiredScopes: canonicalSet(value.requiredScopes),
    })),
    machines: canonicalRecords("machines", (value) => ({
      ...value,
      publicKeys: Object.fromEntries(
        Object.entries(value.publicKeys ?? {}).sort(([left], [right]) => left.localeCompare(right)),
      ),
      resources: canonicalSet(value.resources),
      scopes: canonicalSet(value.scopes),
    })),
    emailAssignments: canonicalRecords("emailAssignments", (value) => ({
      ...value,
      email: value.email.toLowerCase(),
      scopes: canonicalSet(value.scopes),
    })),
    groupAssignments: canonicalRecords("groupAssignments", (value) => ({
      ...value,
      scopes: canonicalSet(value.scopes),
    })),
  };
}

export function canonicalManifestDigest(manifest: Record<string, any>) {
  return createHash("sha256")
    .update(canonicalJson(canonicalServerManifest(manifest)))
    .digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, item]) => `${JSON.stringify(name)}:${canonicalJson(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
