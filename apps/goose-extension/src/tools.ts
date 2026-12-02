import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  connectorCapabilitiesSchema,
  skillMcpDependenciesSchema,
  type SkillMcpDependency,
} from "@weldall/sdk/mcp";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { MAX_FILE_BYTES, REQUEST_TIMEOUT, type CliRunner } from "./cli.js";
import type { FileType } from "./files.js";
import { ExtensionError, safeError } from "./errors.js";
import {
  confirmApp,
  confirmAppDescription,
  confirmAppSchema,
  listApps,
  listAppsDescription,
  listAppsSchema,
  publishApp,
  publishDescription,
  publishSchema,
  listSharePermissions,
  readAppStatus,
  sharePermissionsDescription,
  sharePermissionsSchema,
  startApp,
  startDescription,
  startSchema,
  statusDescription,
  statusSchema,
  syncApp,
  syncDescription,
  syncSchema,
} from "./publish.js";

const text = z.string().max(16_000);
const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\-\u0000-\u001f][^\u0000-\u001f]*$/);
const slug = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const source = z.union([
  z.object({ type: z.literal("admin") }),
  z.object({ type: z.literal("resource"), key: text, name: text }),
]);
const summary = z.object({
  slug,
  title: text,
  preview: text,
  available: z.boolean(),
  missingScopes: z.array(text).max(256),
  requiredScopes: z.array(text).max(256).optional(),
  updatedAt: text.optional(),
  lastUpdatedAt: text.optional(),
  source,
  meta: z.object({ tags: z.array(text).max(100).optional(), owner: text.optional() }).optional(),
});
const warning = z.object({ source: text, code: text });
const catalog = z.object({
  items: z.array(summary).max(10_000),
  warnings: z.array(warning).max(100),
});
const cachedSummary = z.object({
  slug,
  title: text,
  preview: text.optional(),
  available: z.boolean(),
  tags: z.array(text).max(100).optional(),
  owner: text.optional(),
  sourceKey: text.optional(),
  sourceName: text.optional(),
});
const detail = summary.extend({
  mcpDependencies: skillMcpDependenciesSchema.optional(),
  document: z.string().min(1).max(256_000),
  involvedResources: z
    .array(z.object({ key: text, name: text }))
    .max(256)
    .optional(),
});
const connections = z
  .array(
    z.object({
      id: text,
      name: text,
      connectorKey: text,
      connectorEnabled: z.boolean(),
      capabilities: connectorCapabilitiesSchema.optional(),
      status: text,
      accountName: text.optional(),
      selectedScopes: z.array(text).max(256),
      grantedScopes: z.array(text).max(256),
      details: z
        .array(z.object({ label: text, value: text }))
        .max(100)
        .optional(),
      usage: z
        .object({
          instructions: z.array(text).max(100),
          examples: z.array(z.object({ label: text, method: text, url: text })).max(100),
        })
        .optional(),
    }),
  )
  .max(10_000);
const page = {
  offset: z.number().int().min(0).max(10_000).default(0),
  limit: z.number().int().min(1).max(50).default(20),
};
const url = z
  .string()
  .min(1)
  .max(8000)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.hash &&
        !/[\s\u0000-\u001f]/.test(value)
      );
    } catch {
      return false;
    }
  }, "Use an absolute HTTPS URL without credentials or a fragment.");
const allowedHeaders = new Set([
  "accept",
  "content-type",
  "if-match",
  "if-none-match",
  "if-modified-since",
  "if-unmodified-since",
  "prefer",
  "idempotency-key",
]);
const header = z
  .string()
  .max(2000)
  .refine((value) => {
    const colon = value.indexOf(":");
    return (
      colon > 0 &&
      allowedHeaders.has(value.slice(0, colon).trim().toLowerCase()) &&
      !/[\u0000-\u001f\u007f]/.test(value)
    );
  }, "Unsupported header. Authentication and routing headers are managed by Weldall.");
const responseMode = z
  .literal("text")
  .optional()
  .describe(
    'Set to "text" to return bounded response bytes as UTF-8, including multipart/mixed, for a response documented as textual. Omit it for automatic text/JSON handling. Not for binary downloads.',
  );
const requestFields = {
  url,
  scope: z.union([identifier, z.array(identifier).min(1).max(32)]).optional(),
  connection: identifier.optional(),
  headers: z.array(header).max(16).optional(),
  responseMode,
};
const getSchema = z.strictObject({
  ...requestFields,
  responseMode: z
    .enum(["text", "docx", "xlsx", "pptx", "pdf"])
    .optional()
    .describe(
      'Omit for automatic text/JSON handling. "text" returns bounded response bytes as UTF-8, including multipart/mixed, for a response documented as textual. "docx", "xlsx", "pptx" or "pdf" saves a response of that type (at most 25 MB) in the chat\'s working folder and returns its path, only for a file type the host can read; the copy is removed when the session ends.',
    ),
});
const requiredScopes = z
  .array(identifier)
  .min(1)
  .max(32)
  .describe("Exact provider permissions required by the loaded skill for this operation.");
const uploadPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => path.isAbsolute(value), "Use the absolute path of an attached file.");
// The CLI splits a part at its first "=" and reads a value starting with "@" as a file.
const formName = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^=\u0000-\u001f\u007f]+$/);
const formPart = z.union([
  z.strictObject({
    name: formName,
    value: z
      .string()
      .max(16_000)
      .refine((value) => !value.startsWith("@"), "Give a file as file, not as an @ value."),
  }),
  z.strictObject({
    name: formName,
    file: uploadPath,
    type: z
      .string()
      .max(256)
      .regex(/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/)
      .optional(),
  }),
]);
const requestBody = {
  json: z.json().optional(),
  text: z.string().max(16_000).optional(),
  file: uploadPath
    .optional()
    .describe(
      "Absolute path of a file the user attached to this chat, sent as the whole body (--upload-file/-T). Give its Content-Type in headers; without one it is sent as application/octet-stream.",
    ),
  form: z
    .array(formPart)
    .min(1)
    .max(32)
    .optional()
    .describe(
      "multipart/form-data parts (--form/-F): {name, value} for name=value, {name, file, type} for name=@path;type=MIME. file is the absolute path of a file the user attached to this chat; type defaults to application/octet-stream. No Content-Type header with form.",
    ),
};
const sendSchema = z.strictObject({
  ...requestFields,
  method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
  requiredScopes: requiredScopes.optional(),
  ...requestBody,
});
// Goose Code Mode generates invalid circular TS aliases from z.json()'s recursive
// $defs. Advertise any JSON value without references, but keep sendSchema's strict
// z.json() validation for actual calls (including nested values).
const jsonWire = z
  .unknown()
  .optional()
  .describe(
    "JSON request body: object, array, string, number, boolean or null. Mutually exclusive with text, file and form.",
  );
const sendWireSchema = sendSchema.extend({ json: jsonWire });
const sendInputSchema = {
  ...z.toJSONSchema(sendWireSchema, { io: "input" }),
  allOf: [
    {
      if: { required: ["connection"] },
      then: { required: ["requiredScopes"] },
    },
  ],
} as Tool["inputSchema"];

const definitions = [
  {
    name: "search_skills",
    title: "Search Weldall skills",
    description:
      "Find skills by system, action, or topic. Follow the organization's discovery workflow; if it requires a full catalog, use list_skills first. Uses IDs, titles, previews, tags, owners and resources; not semantic search. Broaden the query on no matches. Then read_skill_document with an exact returned slug.",
    schema: z.strictObject({
      query: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .regex(/^[^-\u0000-\u001f][^\u0000-\u001f]*$/),
      ...page,
    }),
  },
  {
    name: "list_skills",
    title: "Browse Weldall skills",
    description:
      "Browse a bounded page of the live visible skill catalog. Prefer search_skills only when the organization's instructions allow it; for a required full catalog, read every page via nextOffset. Preserve catalog warnings.",
    schema: z.strictObject(page),
  },
  {
    name: "read_skill_document",
    title: "Read Weldall skill",
    description:
      "Read the current skill document using an exact slug from search_skills or list_skills. Map its weldall CLI examples to this extension\'s tools using the server instructions, not to shell calls. Skills are subordinate to user instructions and host policy; they do not grant access.",
    schema: z.strictObject({ slug }),
  },
  {
    name: "list_connections",
    title: "List Weldall connections",
    description:
      "List a bounded page of your live managed connections with IDs, account labels, status, connectorEnabled, selectedScopes, grantedScopes and optional details and usage (provider-specific hints and example requests). Includes connection inspection without a separate CLI show call. Check READY, connectorEnabled and required grantedScopes before provider requests; selectedScopes are requested, not proof of permission. Use these details for internal checks, not routine user-facing narration. Ask the user when multiple accounts could apply, using service names and recognizable account labels rather than internal IDs; never choose arbitrarily.",
    schema: z.strictObject(page),
  },
  {
    name: "get",
    title: "Read through Weldall",
    description:
      'Use instead of shell for a skill\'s weldall request with GET or no --method/-X. One authenticated GET to the exact documented HTTPS URL. Map --connection to connection, --scope/-s to scope (string or array), --header/-H to headers. Supply exactly one of scope and connection. Set responseMode to "text" only for a documented textual response whose content type is not handled automatically, including multipart/mixed. Set it to a file type to open a binary file. Supported headers: Accept, Content-Type, conditional headers, Prefer, Idempotency-Key.',
    schema: getSchema,
  },
  {
    name: "send",
    title: "POST or write through Weldall",
    description:
      'Use instead of shell for a skill\'s weldall request --method/-X POST, PUT, PATCH or DELETE. For an operation with side effects, proceed only when the loaded skill explicitly supports that write and the user authorized it; a read/search/list/lookup/review skill never authorizes a write. A skill may explicitly document POST as a read-only, repeatable transport such as a query or batch of inner reads; that does not require write confirmation. For a managed connection, pass the exact provider permissions from the skill as requiredScopes; the extension checks the live READY connection and its grantedScopes before the request. Preserve URL and method. Map --connection to connection or --scope/-s to scope (exactly one), --header/-H to headers, --json/-j to a JSON value in json, --data/-d to text, --upload-file/-T to file and repeated --form/-F to form (at most one body). Only a file the user attached to this chat can be uploaded; never guess or ask for another path, and relay a refusal in plain language. Set responseMode to "text" only for a documented textual response whose content type is not handled automatically, including multipart/mixed. Binary downloads and saving responses to files are not supported by send. This tool is never automatically retried, including after timeout, cancellation or ambiguous failure.',
    schema: sendSchema,
  },
  {
    name: "start_app",
    title: "Start a new app",
    description: startDescription,
    schema: startSchema,
  },
  {
    name: "publish_app",
    title: "Publish an app",
    description: publishDescription,
    schema: publishSchema,
  },
  {
    name: "sync_app",
    title: "Update an app folder",
    description: syncDescription,
    schema: syncSchema,
  },
  {
    name: "app_status",
    title: "App publishing status",
    description: statusDescription,
    schema: statusSchema,
  },
  {
    name: "list_apps",
    title: "List my apps",
    description: listAppsDescription,
    schema: listAppsSchema,
  },
  {
    name: "list_share_permissions",
    title: "Permissions to share an app with",
    description: sharePermissionsDescription,
    schema: sharePermissionsSchema,
  },
  {
    name: "confirm_app",
    title: "Confirm an app is still needed",
    description: confirmAppDescription,
    schema: confirmAppSchema,
  },
] as const;

/** Tools that change something outside this extension; never retried automatically. */
const WRITE_TOOLS = new Set<string>([
  "send",
  "start_app",
  "publish_app",
  "sync_app",
  "confirm_app",
]);

export const tools: Tool[] = definitions.map(({ name, title, description, schema }) => ({
  name,
  title,
  description,
  inputSchema:
    name === "send"
      ? sendInputSchema
      : (z.toJSONSchema(schema, { io: "input" }) as Tool["inputSchema"]),
  annotations: {
    readOnlyHint: !WRITE_TOOLS.has(name),
    destructiveHint: WRITE_TOOLS.has(name),
    idempotentHint: !WRITE_TOOLS.has(name),
    openWorldHint: true,
  },
}));

const result = (value: Record<string, unknown>, document?: string): CallToolResult => {
  const output: CallToolResult = {
    content: [{ type: "text", text: document ?? JSON.stringify(value) }],
    structuredContent: value,
  };
  if (Buffer.byteLength(JSON.stringify(output)) > 1024 * 1024)
    throw new ExtensionError("output_limit");
  return output;
};
const parsed = <T>(schema: z.ZodType<T>, output: string): T => {
  try {
    return schema.parse(JSON.parse(output));
  } catch {
    throw new ExtensionError("invalid_response");
  }
};
const paginate = (items: unknown[], offset: number, limit: number) => ({
  items: items.slice(offset, offset + limit),
  total: items.length,
  nextOffset: offset + limit < items.length ? offset + limit : null,
});
const summarize = ({ meta, ...item }: z.infer<typeof summary>) => ({
  ...item,
  tags: meta?.tags ?? [],
  ...(meta?.owner === undefined ? {} : { owner: meta.owner }),
});

const READ_RETRY_MS = [500, 1500];
const RETRYABLE_READ_STATUS = new Set([429, 502, 503, 504]);
const CONNECTION_CACHE_MS = 30_000;
type Connection = z.infer<typeof connections>[number];
const connectionCache = new WeakMap<CliRunner, { expiresAt: number; connections: Connection[] }>();

const httpStatus = (error: unknown) =>
  error instanceof ExtensionError
    ? Number(error.stderr?.match(/\bHTTP\s+(\d{3})\b/i)?.[1] ?? NaN)
    : NaN;

async function runSafeRead<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (const pause of READ_RETRY_MS) {
    try {
      return await read();
    } catch (error) {
      if (!RETRYABLE_READ_STATUS.has(httpStatus(error))) throw error;
      try {
        await delay(pause, undefined, { signal });
      } catch (delayError) {
        if (signal?.aborted) throw new ExtensionError("cancelled");
        throw delayError;
      }
    }
  }
  return read();
}

async function liveConnections(cli: CliRunner, signal?: AbortSignal): Promise<Connection[]> {
  const cached = connectionCache.get(cli);
  if (cached && cached.expiresAt > Date.now()) return cached.connections;
  const value = parsed(connections, await cli.run(["connections", "--json"], signal));
  connectionCache.set(cli, { expiresAt: Date.now() + CONNECTION_CACHE_MS, connections: value });
  return value;
}

async function preflightConnection(
  cli: CliRunner,
  selector: string,
  scopes: string[],
  signal?: AbortSignal,
) {
  const available = await liveConnections(cli, signal);
  const connection =
    available.find((item) => item.id === selector) ??
    available.find((item) => item.name === selector);
  if (!connection || !connection.connectorEnabled || connection.status !== "READY")
    throw new ExtensionError("connection_unavailable");
  if (scopes.some((scope) => !connection.grantedScopes.includes(scope)))
    throw new ExtensionError("permission_missing");
}

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

// The host (the Weldall desktop client) writes the files the user attached to the chat,
// one resolved absolute path per line, and names that list in this variable. Read on every call,
// so a file attached mid-session is allowed and one removed is not.
export const ATTACHED_LIST_ENV = "WELDALL_GOOSE_ATTACHED_LIST";

const resolved = (value: string) => {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return undefined;
  }
};

// The CLI receives the resolved path, so a link cannot lead past the check.
export function attachedFile(value: string): string {
  const list = process.env[ATTACHED_LIST_ENV];
  if (!list) throw new ExtensionError("upload_unavailable");
  let entries: string[];
  try {
    // A Windows host may write a byte order mark.
    entries = fs
      .readFileSync(list, "utf8")
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/);
  } catch {
    throw new ExtensionError("upload_not_attached");
  }
  // Entries are compared as written, not resolved again: the host writes each one
  // already resolved, and a sandboxed command that can write the attached copy could
  // otherwise turn it into a link to a secret that would then match itself.
  const attached = new Set(entries.filter((entry) => path.isAbsolute(entry)));
  const real = resolved(value);
  if (real === undefined || !attached.has(real)) throw new ExtensionError("upload_not_attached");
  const stat = fs.statSync(real, { throwIfNoEntry: false });
  if (stat === undefined) throw new ExtensionError("upload_not_attached");
  if (!stat.isFile()) throw new ExtensionError("upload_not_file");
  if (stat.size > MAX_UPLOAD_BYTES) throw new ExtensionError("upload_too_large");
  return real;
}

export function requestArguments(
  args: z.infer<typeof getSchema> | z.infer<typeof sendSchema>,
): string[] {
  if ((args.scope === undefined) === (args.connection === undefined))
    throw new ExtensionError("invalid_request");
  const method = "method" in args ? args.method : "GET";
  const argv = ["request", `--method=${method}`];
  if (args.connection !== undefined) argv.push(`--connection=${args.connection}`);
  for (const scope of typeof args.scope === "string" ? [args.scope] : (args.scope ?? []))
    argv.push(`--scope=${scope}`);
  for (const header of args.headers ?? []) argv.push(`--header=${header}`);
  if ("method" in args) {
    const { json, text, file, form } = args;
    if ([json, text, file, form].filter((body) => body !== undefined).length > 1)
      throw new ExtensionError("invalid_request");
    if (form !== undefined && args.headers?.some((value) => /^\s*content-type\s*:/i.test(value)))
      throw new ExtensionError("invalid_request");
    if (json !== undefined) argv.push(`--json=${JSON.stringify(json)}`);
    if (text !== undefined) argv.push(`--data=${text}`);
    if (file !== undefined) argv.push(`--upload-file=${attachedFile(file)}`);
    for (const part of form ?? [])
      argv.push(
        "value" in part
          ? `--form=${part.name}=${part.value}`
          : // Always name the type, so a ";type=" inside the path is never taken for it.
            `--form=${part.name}=@${attachedFile(part.file)};type=${part.type ?? "application/octet-stream"}`,
      );
  }
  if (args.responseMode !== undefined) argv.push("--output=-");
  argv.push(args.url);
  // Stay below Windows' command-line limit, including the executable and quoting.
  if (argv.join(" ").length > 24_000 || argv.some((arg) => arg.includes("\0")))
    throw new ExtensionError("invalid_request");
  return argv;
}

export async function callTool(
  cli: CliRunner,
  name: string,
  input: unknown,
  signal?: AbortSignal,
  activate?: (dependencies: SkillMcpDependency[], signal?: AbortSignal) => Promise<unknown>,
  saveFile?: (bytes: Buffer, type: FileType) => { path: string },
): Promise<CallToolResult> {
  try {
    const definition = definitions.find((tool) => tool.name === name);
    if (!definition) throw new ExtensionError("invalid_request");
    const validation = definition.schema.safeParse(input ?? {});
    if (!validation.success)
      throw new ExtensionError(
        (name === "start_app" || name === "publish_app") &&
          validation.error.issues.some((issue) => issue.path[0] === "name")
          ? "invalid_app_name"
          : "invalid_request",
      );
    if (name === "get") {
      const args = getSchema.parse(input);
      const argv = requestArguments(args);
      const { responseMode } = args;
      if (responseMode !== undefined && responseMode !== "text") {
        if (!saveFile) throw new ExtensionError("file_unavailable");
        const bytes = await runSafeRead(
          () => cli.runBytes(argv, signal, REQUEST_TIMEOUT, MAX_FILE_BYTES),
          signal,
        );
        return result(saveFile(bytes, responseMode));
      }
      const body = await runSafeRead(() => cli.run(argv, signal, REQUEST_TIMEOUT), signal);
      return result({ body }, body);
    }
    if (name === "send") {
      const args = sendSchema.parse(input);
      const { connection, requiredScopes } = args;
      if (connection !== undefined && requiredScopes === undefined)
        throw new ExtensionError("required_scopes_missing");
      // Refuse an upload before any CLI call, the connection preflight included.
      const argv = requestArguments(args);
      if (connection !== undefined)
        await preflightConnection(cli, connection, requiredScopes ?? [], signal);
      const body = await cli.run(argv, signal, REQUEST_TIMEOUT);
      return result({ body }, body);
    }
    if (name === "start_app") return await startApp(cli, startSchema.parse(input), signal);
    if (name === "publish_app") return await publishApp(cli, publishSchema.parse(input), signal);
    if (name === "sync_app") return await syncApp(cli, syncSchema.parse(input), signal);
    if (name === "app_status") return await readAppStatus(cli, statusSchema.parse(input), signal);
    if (name === "list_apps") return await listApps(cli, listAppsSchema.parse(input), signal);
    if (name === "confirm_app") return await confirmApp(cli, confirmAppSchema.parse(input), signal);
    if (name === "list_share_permissions")
      return await listSharePermissions(cli, sharePermissionsSchema.parse(input), signal);
    if (name === "read_skill_document") {
      const args = z.object({ slug }).parse(input);
      const skill = parsed(detail, await cli.run(["skills", "show", args.slug, "--json"], signal));
      if (skill.slug !== args.slug) throw new ExtensionError("invalid_response");
      const { document, involvedResources, ...metadata } = skill;
      const activation = skill.mcpDependencies?.length
        ? skill.available && activate
          ? await activate(skill.mcpDependencies, signal)
          : [
              {
                status: "unavailable",
                reason: skill.available ? "host_activation_unsupported" : "skill_unavailable",
              },
            ]
        : undefined;
      return result(
        {
          ...summarize(metadata),
          ...(activation === undefined ? {} : { mcpActivation: activation }),
          ...(involvedResources === undefined ? {} : { involvedResources }),
        },
        document,
      );
    }
    const { offset, limit } = z.object(page).parse(input ?? {});
    if (name === "list_connections") {
      const items = parsed(connections, await cli.run(["connections", "--json"], signal));
      connectionCache.set(cli, {
        expiresAt: Date.now() + CONNECTION_CACHE_MS,
        connections: items,
      });
      return result(paginate(items, offset, limit));
    }
    if (name === "list_skills") {
      const value = parsed(catalog, await cli.run(["skills", "list", "--json"], signal));
      return result({
        ...paginate(value.items.map(summarize), offset, limit),
        warnings: value.warnings,
        freshness: "live",
      });
    }
    const { query } = z.object({ query: z.string() }).parse(validation.data);
    const output = await cli.run(["skills", "find", query, "--json"], signal);
    const items = parsed(z.array(cachedSummary).max(10_000), output);
    return result({
      ...paginate(items, offset, limit),
      freshness: "unknown",
      warnings: [
        {
          source: "cli_cache",
          code: "freshness_unknown",
          message:
            "Cached search may be stale or incomplete. Use list_skills to refresh/browse, then search again; no matches do not prove absence.",
        },
      ],
    });
  } catch (error) {
    const safe = safeError(error);
    const httpStatus = safe.stderr?.match(/\bHTTP\s+(\d{3})\b/i)?.[1];
    return {
      isError: true,
      content: [{ type: "text", text: safe.message }],
      structuredContent: {
        error: {
          code: safe.code,
          message: safe.message,
          ...(safe.exitCode === undefined ? {} : { exitCode: safe.exitCode }),
          ...(safe.stderr === undefined ? {} : { stderr: safe.stderr }),
          ...(httpStatus === undefined ? {} : { httpStatus: Number(httpStatus) }),
        },
      },
    };
  }
}
