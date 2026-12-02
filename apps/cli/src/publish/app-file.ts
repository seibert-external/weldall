import { isMap, isScalar, parseAllDocuments, visit } from "yaml";
import { z } from "zod";
import { printable } from "../git/printable.js";

/**
 * The app's marker file `weldall-app.yml`, as the registry reads it (`src/apps/definition.ts`
 * with the text rules of `src/text.ts` and the scope key of `src/config.ts` in the registry,
 * seibert-external/weldall-registry). `weldall app publish` checks it with exactly these rules
 * before anything is sent, so a file the registry would refuse after the merge (and with it stop
 * showing the app) never reaches the pull request.
 *
 * KEEP THE RULES EQUAL TO THE REGISTRY'S. No test can see both repositories: the cases in
 * `test/fixtures/app-file-cases.ts` are copied verbatim into the registry's
 * `test/fixtures/app-file-cases.ts`, and both test suites run them. When either side changes a
 * rule, change the other and the shared table together.
 *
 * Only the wording differs on purpose: the registry never repeats the file's content (its text
 * goes to an operator's log), while this check reads the person's own folder and names every
 * problem per field, unknown field names included, so an agent can fix the file.
 */
export const APP_FILE = "weldall-app.yml";
export const APP_FILE_VERSION = 1;

export const APP_FILE_LIMITS = {
  name: 120,
  description: 1_000,
  scopes: 20,
  url: 500,
  /** The whole file in bytes; larger files are not read. */
  fileBytes: 16_384,
} as const;

/** A scope key as Weldall writes it, e.g. `intranet:user` (the registry's `SCOPE_KEY_PATTERN`). */
const SCOPE_KEY_PATTERN = /^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/;
const SCOPE_KEY_MAX_LENGTH = 160;
/** Weldall's own permissions never open an app. */
export const WELDALL_SCOPE_PREFIX = "weldall:";

// Text rules: the registry's `src/text.ts`.
const controlCharacters = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const anyControlCharacter = /[\u0000-\u001f\u007f]/;
const invisibleCharacter =
  /[\u0080-\u009f\p{Zl}\p{Zp}\p{Co}\p{Cs}͏ᅟᅠ឴឵᠋-᠍᠏⠀ㅤﾠ\u{e0100}-\u{e01ef}]|[^\P{Cf}‌‍]/u;
/** A zero-width joiner may stand only where emoji need it: between two pictographs (`👩‍💻`). */
const beforeEmojiJoiner = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{fe0f}]$/u;
const pictograph = /^\p{Extended_Pictographic}$/u;
/**
 * Whether the text holds a zero-width non-joiner, or a zero-width joiner that is not between a
 * pictograph (or an emoji modifier or variation selector) and a pictograph. Judged code point by
 * code point, not with a lookbehind: Bun's lookbehind does not see a character outside the Basic
 * Multilingual Plane (every emoji), and the Weldall CLI runs this copy under Bun.
 */
const hasStrayJoiner = (value: string) => {
  const points = Array.from(value);
  return points.some(
    (point, index) =>
      point === "\u200c" ||
      (point === "\u200d" &&
        !(
          beforeEmojiJoiner.test(points[index - 1] ?? "") &&
          pictograph.test(points[index + 1] ?? "")
        )),
  );
};
const INVISIBLE_MESSAGE = "must not contain invisible or direction-changing characters";

const singleLine = (maximum: number) =>
  z
    .string()
    .transform((value) =>
      value
        .normalize("NFC")
        .replace(/\p{Zs}/gu, " ")
        .trim(),
    )
    .pipe(
      z
        .string()
        .min(1, "must not be empty")
        .max(maximum, `must be at most ${maximum} characters`)
        .refine((value) => !anyControlCharacter.test(value), "must not contain control characters")
        .refine(
          (value) => !invisibleCharacter.test(value) && !hasStrayJoiner(value),
          INVISIBLE_MESSAGE,
        ),
    );

const multiLine = (maximum: number) =>
  z
    .string()
    .transform((value) => value.replace(/\r\n?/g, "\n").trim())
    .pipe(
      z
        .string()
        .max(maximum, `must be at most ${maximum} characters`)
        .refine((value) => !controlCharacters.test(value), "must not contain control characters")
        .refine((value) => !invisibleCharacter.test(value), INVISIBLE_MESSAGE),
    );

const hasVisibleText = (value: string) => /[^\s‌‍]/u.test(value);
const unique = (values: string[]) => new Set(values).size === values.length;

const scopeKey = z
  .string()
  .max(SCOPE_KEY_MAX_LENGTH, `must be at most ${SCOPE_KEY_MAX_LENGTH} characters`)
  .regex(
    SCOPE_KEY_PATTERN,
    "must be a permission key as Weldall writes it, such as team:name (lower case, one colon)",
  );

/** Whether a permission can be written in `scopes`: a scope key, and not one of Weldall's own. */
export const isShareableScope = (scope: string) =>
  scope.length <= SCOPE_KEY_MAX_LENGTH &&
  SCOPE_KEY_PATTERN.test(scope) &&
  !scope.startsWith(WELDALL_SCOPE_PREFIX);

/**
 * A link to the running app, judged by its structure and normalised here instead of by the
 * runtime's URL parser: Node and Bun disagree on some host names (Bun refuses `xn--a.example`),
 * and the Weldall CLI (built with Bun) must judge the file exactly as the registry (Node) does.
 * Accepted: `https://`, a host of ASCII letters, digits and hyphens in dot-separated labels (or a
 * plain IPv4 address), an optional port, and a path, query and fragment of URL characters only.
 * Stored with scheme and host in lower case, without the default port, and with `/` for an empty
 * path; nothing else is rewritten.
 */
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_PART = /^(?:0|[1-9][0-9]{0,2})$/;
const URL_TAIL = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*$/;
export function normaliseAppUrl(value: string): { href: string } | { problem: string } {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value);
  if (!scheme) return { problem: "must be an absolute URL" };
  if (scheme[1]!.toLowerCase() !== "https") return { problem: "must use https" };
  const rest = value.slice(scheme[0].length);
  if (!rest.startsWith("//")) return { problem: "must be an absolute URL" };
  const afterSlashes = rest.slice(2);
  const end = afterSlashes.search(/[/?#]/);
  const authority = end === -1 ? afterSlashes : afterSlashes.slice(0, end);
  const tail = end === -1 ? "" : afterSlashes.slice(end);
  if (authority.includes("@")) return { problem: "must not contain credentials" };
  const [hostText = "", port, ...more] = authority.split(":");
  const host = hostText.toLowerCase();
  const labels = host.split(".");
  if (more.length || host.length > 253 || !labels.every((label) => HOST_LABEL.test(label)))
    return { problem: "must name a host of ASCII letters, digits, hyphens and dots" };
  // A last label of digits (or 0x...) makes URL parsers read the host as an IPv4 address.
  if (
    /^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels.at(-1)!) &&
    !(labels.length === 4 && labels.every((part) => IPV4_PART.test(part) && Number(part) <= 255))
  )
    return { problem: "must name a host name or a plain IPv4 address" };
  if (port !== undefined && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65_535))
    return { problem: "must have a port between 1 and 65535, or none" };
  if (!URL_TAIL.test(tail))
    return { problem: "must contain only URL characters after the host (encode others with %)" };
  const path = tail.startsWith("/") ? tail : `/${tail}`;
  return {
    href: `https://${host}${port === undefined || port === "443" ? "" : `:${port}`}${path}`,
  };
}

/** A link to the running app: see {@link normaliseAppUrl}; stored as normalised there. */
const appUrl = z
  .string()
  .trim()
  .max(APP_FILE_LIMITS.url, `must be at most ${APP_FILE_LIMITS.url} characters`)
  .refine((value) => !/[\s\u0000-\u001f\u007f-\u009f]/.test(value), "must not contain spaces")
  .transform((value, context) => {
    const url = normaliseAppUrl(value);
    if ("problem" in url) {
      context.addIssue({ code: "custom", message: url.problem });
      return z.NEVER;
    }
    return url.href;
  })
  .pipe(z.string().max(APP_FILE_LIMITS.url, `must be at most ${APP_FILE_LIMITS.url} characters`));

const appFileSchema = z
  .object({
    version: z.literal(APP_FILE_VERSION, `must be the number ${APP_FILE_VERSION}`),
    name: singleLine(APP_FILE_LIMITS.name),
    description: multiLine(APP_FILE_LIMITS.description).refine(hasVisibleText, "must not be empty"),
    scopes: z
      .array(
        scopeKey.refine(
          (scope) => !scope.startsWith(WELDALL_SCOPE_PREFIX),
          "Weldall's own permissions do not share an app",
        ),
        "must be a list of permission keys",
      )
      .max(APP_FILE_LIMITS.scopes, `must hold at most ${APP_FILE_LIMITS.scopes} permissions`)
      .refine(unique, "must be unique")
      .default([])
      .transform((scopes) => [...scopes].sort()),
    url: appUrl.optional(),
  })
  .strict();
export type AppFile = z.output<typeof appFileSchema>;

const FIELDS = Object.keys(appFileSchema.shape);

/** One problem of the file: `field` is a field (`scopes.0` for an entry) or `file` for the whole. */
export interface AppFileProblem {
  field: string;
  message: string;
}
export type AppFileResult =
  { valid: true; app: AppFile } | { valid: false; problems: AppFileProblem[] };

const MAX_PROBLEMS = 20;
const invalid = (message: string): AppFileResult => ({
  valid: false,
  problems: [{ field: "file", message }],
});

const fieldList = () => `version ${APP_FILE_VERSION} knows ${FIELDS.join(", ")}`;
/** An unknown field, named so an agent can fix it; `share` is the mistake agents make. */
const unknownField = (key: unknown): AppFileProblem => {
  const name = typeof key === "string" ? printable(key, 60) : null;
  return {
    field: name ?? "file",
    message:
      name === "share"
        ? `unknown field: who sees the app is the list "scopes" (${fieldList()})`
        : `unknown field (${fieldList()})`,
  };
};

function describeIssues(error: z.ZodError): AppFileProblem[] {
  return error.issues.slice(0, MAX_PROBLEMS).map((issue) => {
    const [field, ...rest] = issue.path;
    const where =
      typeof field === "string" && FIELDS.includes(field)
        ? [field, ...rest.filter((part) => typeof part === "number")].join(".")
        : "file";
    const missing =
      issue.code === "invalid_type" && (issue as { input?: unknown }).input === undefined;
    return { field: where, message: missing ? "is missing" : issue.message };
  });
}

/** The problems in one line: `field: problem; field: problem`. */
export const describeAppFileProblems = (problems: readonly AppFileProblem[]) =>
  problems.map(({ field, message }) => `${field}: ${message}`).join("; ");

/**
 * Reads the bytes of a marker file under the registry's rules (see above). Never throws. Valid and
 * invalid are decided exactly as the registry decides them; for an invalid file every problem
 * found is listed (the registry stops at the first kind of problem; validity is the same).
 */
export function readAppFile(bytes: Uint8Array): AppFileResult {
  if (bytes.byteLength > APP_FILE_LIMITS.fileBytes)
    return invalid(`the file is larger than ${APP_FILE_LIMITS.fileBytes} bytes`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return invalid("the file is not UTF-8 text");
  }
  let documents;
  try {
    documents = parseAllDocuments(text, {
      version: "1.2",
      schema: "core",
      merge: false,
      uniqueKeys: true,
      stringKeys: true,
      strict: true,
      prettyErrors: false,
    });
  } catch {
    return invalid("the file is not valid YAML");
  }
  const list = Array.isArray(documents) ? documents : [documents];
  if (list.length === 0) return invalid("the file is empty");
  if (list.length > 1) return invalid("the file must hold exactly one YAML document");
  const document = list[0]!;
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) {
    const where = problem.linePos?.[0];
    return invalid(
      `the file is not valid YAML (${problem.code}${where ? ` at line ${where.line}` : ""})`,
    );
  }
  let extended = false;
  visit(document, {
    Alias: () => {
      extended = true;
      return visit.BREAK;
    },
    Node: (_key, node) => {
      if (node.anchor || node.tag) {
        extended = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  if (extended) return invalid("the file must not use YAML anchors, aliases or tags");
  // Keys are checked on the parsed document: in an object `__proto__` would set the prototype
  // instead of a field. Unknown ones are taken out before the rest is read, so their problems and
  // those of the known fields are reported together.
  const contents = document.contents;
  const problems: AppFileProblem[] = [];
  if (isMap(contents)) {
    const known = contents.items.filter(
      ({ key }) => isScalar(key) && typeof key.value === "string" && FIELDS.includes(key.value),
    );
    for (const { key } of contents.items)
      if (!known.some((item) => item.key === key))
        problems.push(unknownField(isScalar(key) ? key.value : undefined));
    contents.items = known;
  }
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 0 });
  } catch {
    return invalid("the file is not valid YAML");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalid("the file must be a YAML map with the fields version, name and description");
  const parsed = appFileSchema.safeParse(value);
  if (!parsed.success) problems.push(...describeIssues(parsed.error));
  if (problems.length) return { valid: false, problems: problems.slice(0, MAX_PROBLEMS) };
  return parsed.success ? { valid: true, app: parsed.data } : invalid("the file is invalid");
}
