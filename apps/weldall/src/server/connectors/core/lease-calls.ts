import { ConnectorError } from "../errors";
import { parseCanonicalHttps } from "./transport";

/** name -> the exact text a run sends for a fixed value; null when the value is computed at run time. */
export type LeaseQuery = Record<string, string | null>;

/**
 * One upstream call a connection lease allows. `*` in the path stands for one or more characters
 * other than `/`, but never for `delta` or for a part that begins with `$`, `graph.` or
 * `microsoft.graph.`.
 */
export type StoredLeaseCall = {
  method: string;
  url: string;
  dailyLimit: number;
  /** A GET fits one of these; `{}` is a call without a query. */
  queries?: LeaseQuery[];
  /** A write's body fits one of these templates, as the owner confirmed them. */
  bodies?: Record<string, unknown>[];
};

/**
 * One plain ASCII mail address: a page shows the string and the provider parses it, and only such
 * an address reads the same to both. A look-alike from another script reads as an address it is
 * not, and comments, quotes or a port are read by mail systems in ways the page does not show.
 */
export const isPlainAddress = (address: unknown): address is string =>
  typeof address === "string" &&
  address.length <= 254 &&
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(
    address,
  );

/** A free place: a template string that is a single expression, as the automation format writes it. */
export const SLOT = /^\s*\$\{(.+)\}\s*$/;

// JSON.parse reads 1e400 as Infinity, which JSON.stringify would forward as null.
const isValue = (value: unknown) =>
  typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fits(template: unknown, value: unknown, path: string, lists: readonly string[]): boolean {
  if (typeof template === "string" && SLOT.test(template))
    return (
      isValue(value) ||
      // Two levels at most: the rows and cells of a table.
      (lists.includes(path) &&
        Array.isArray(value) &&
        value.every((item) => isValue(item) || (Array.isArray(item) && item.every(isValue))))
    );
  if (Array.isArray(template))
    return (
      Array.isArray(value) &&
      value.length === template.length &&
      template.every((item, index) => fits(item, value[index], `${path}[]`, lists))
    );
  if (isObject(template)) {
    if (!isObject(value)) return false;
    // Own keys only: `in` would see the prototype, and JSON.parse makes `__proto__` an own key.
    const keys = Object.keys(template);
    const have = Object.keys(value);
    return (
      have.length === keys.length &&
      have.every((key) => Object.hasOwn(template, key)) &&
      keys.every((key) => fits(template[key], value[key], path ? `${path}.${key}` : key, lists))
    );
  }
  return template === value;
}

/** True when the body fits one of the templates; `lists` are paths at which a free place may hold a list. */
export function fitsLeaseBody(
  templates: unknown[],
  body: unknown,
  lists: readonly string[] = [],
): boolean {
  return templates.some((template) => fits(template, body, "", lists));
}

/**
 * The rule for text that a person confirms: control characters, line and paragraph separators,
 * format characters and every other character that renders as nothing by default, such as U+034F or
 * a Hangul filler. The soft hyphen and the two joiners pass, which emoji and many scripts need, and
 * so do variation selectors, which emoji and Japanese names need.
 */
export const HIDDEN_TEXT =
  /[\p{Cc}\p{Zl}\p{Zp}]|(?![\u00AD\u200C\u200D]|\p{Variation_Selector})[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

const visible = (text: unknown, max: number): text is string =>
  typeof text === "string" && text.length >= 1 && text.length <= max && !HIDDEN_TEXT.test(text);
// Escapes everything outside printable ASCII, so a refused name is readable in the answer.
const shown = (name: string) =>
  JSON.stringify(name.slice(0, 100)).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/**
 * A query name is printable ASCII without a space. Graph ignores an option it does not know, so a
 * name with an invisible or look-alike character would read like `$filter` on the confirmation
 * page while the read returns the whole collection.
 */
const QUERY_NAME = /^[\x21-\x7e]{1,100}$/;

/** Returns the queries a call stores: at least one for a GET, none for any other method. */
export function checkLeaseQueries(method: string, queries: unknown): LeaseQuery[] | undefined {
  const refuse = (rule: string) => new ConnectorError("invalid_request", rule);
  if (method !== "GET") {
    if (queries !== undefined) throw refuse("Only a read call names queries.");
    return undefined;
  }
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > 20)
    throw refuse("A read call names 1 to 20 queries.");
  const seen = new Set<string>();
  for (const entry of queries as unknown[]) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      Array.isArray(entry) ||
      Object.keys(entry).length > 20
    )
      throw refuse("A query is an object of at most 20 names.");
    for (const [name, value] of Object.entries(entry)) {
      // Prisma drops a __proto__ key between write and read, and with it a fixed option.
      if (!QUERY_NAME.test(name) || name === "__proto__")
        throw refuse(
          `The query name ${shown(name)} must be 1 to 100 printable ASCII characters without a space, and must not be __proto__.`,
        );
      if (value !== null && !(value === "" || visible(value, 1000)))
        throw refuse(
          `The value of ${shown(name)} must be null or text of at most 1000 characters without control, invisible or direction-changing characters.`,
        );
    }
    const key = JSON.stringify(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (seen.has(key)) throw refuse("A read call names the same query twice.");
    seen.add(key);
  }
  return queries as LeaseQuery[];
}

/** The decoded name and value pairs of a query, in order. `+` stays a plus. */
function parseQuery(search: string): [string, string][] {
  if (!search) return [];
  return search
    .slice(1)
    .split("&")
    .map((pair) => {
      const at = pair.includes("=") ? pair.indexOf("=") : pair.length;
      return [decodeURIComponent(pair.slice(0, at)), decodeURIComponent(pair.slice(at + 1))];
    });
}

/** Every name known, every fixed name present with exactly its text, no name twice. */
function fitsQuery(pairs: [string, string][], entry: LeaseQuery) {
  const names = pairs.map(([name]) => name);
  return (
    new Set(names).size === names.length &&
    pairs.every(
      ([name, value]) => Object.hasOwn(entry, name) && (entry[name] ?? value) === value,
    ) &&
    Object.entries(entry).every(([name, text]) => text === null || names.includes(name))
  );
}

/**
 * The address with its query rebuilt from the checked pairs, so that no difference between this
 * parser and Microsoft's can let through a query that was not checked.
 */
export function rebuildLeaseQuery(url: URL) {
  url.search = parseQuery(url.search)
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join("&");
}

/**
 * Linear time: a regular expression with several `*` in one segment backtracks exponentially, and
 * the caller chooses the segment. The leftmost place for each fixed part is the right one. Each `*`
 * takes at least `least` characters.
 */
export function matchesSegment(pattern: string, segment: string, least = 1) {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === segment;
  const last = parts.pop()!;
  if (!segment.startsWith(parts[0]!)) return false;
  let at = parts[0]!.length;
  for (const part of parts.slice(1)) {
    const found = segment.indexOf(part, at + least);
    if (found < at + least) return false;
    at = found + part.length;
  }
  return segment.length - last.length >= at + least && segment.endsWith(last);
}

// Graph reads these in an ID position as the whole collection or as a cast of it (graph. is the
// alias of the namespace).
const notAnId = /^(\$|delta(\(|$)|(microsoft\.)?graph\.)/i;

/** Returns the index of the first call that allows the request, or -1. Only GET may carry a query. */
export function matchLeaseCall(calls: StoredLeaseCall[], method: string, upstreamUrl: URL): number {
  let url: URL;
  try {
    // An encoded slash would let one placeholder value reach several segments upstream. Dot
    // segments are already resolved in href, so the normalized path is what gets matched.
    url = parseCanonicalHttps(upstreamUrl.href);
  } catch {
    return -1;
  }
  const path = url.pathname.split("/");
  // parseCanonicalHttps has decoded the whole address once, so every pair decodes.
  const pairs = parseQuery(url.search);
  return calls.findIndex((call) => {
    const allowed = new URL(call.url);
    const pattern = allowed.pathname.split("/");
    return (
      call.method === method &&
      allowed.origin === url.origin &&
      (method === "GET"
        ? (call.queries ?? []).some((entry) => fitsQuery(pairs, entry))
        : !url.href.includes("?")) &&
      pattern.length === path.length &&
      pattern.every(
        (segment, index) =>
          matchesSegment(segment, path[index]!) &&
          !(segment.includes("*") && notAnId.test(decodeURIComponent(path[index]!))),
      )
    );
  });
}
