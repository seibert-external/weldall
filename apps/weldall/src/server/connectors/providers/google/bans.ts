import { pathParts, type BanRules } from "../../core/agent-bans";
import { matchesSegment } from "../../core/lease-calls";
import { allowedOrigins } from "./urls";

// `*` also stands for a version in a ban, as in `v*`.
const VERSION = /^v[\d*][a-z\d*]*$/;
/** APIs whose addresses do not name them, by what the addresses start with instead. */
const API_OF = new Map([
  ["spreadsheets", "sheets"],
  ["documents", "docs"],
  ["spaces", "chat"],
  ["customers", "googleads"],
]);
/** Everything a connector offers that is not Gmail. A new API stays closed under `mail.send`. */
const OTHER_APIS = new Set([...API_OF.values(), "bigquery", "calendar", "drive", "tasks"]);

const PREFIXES = ["resumable", "upload", "download"];

/** The path without the prefixes for uploads and downloads, which lead to the same calls. */
function callParts(url: URL): string[] {
  const parts = pathParts(url);
  const first = parts.findIndex((part) => !PREFIXES.includes(part));
  return first < 0 ? [] : parts.slice(first);
}

/** What Drive v2 has calls of its own for, and v3 does with a change of the file. */
const DRIVE_V2_PARTS = /^(trash|untrash|touch|children|parents|properties)$/;

/** The name of the API first, whichever origin serves it, then its version, then the rest. */
function readParts(label: string, [...parts]: string[]): string[][] {
  const isNamed = parts[0] !== undefined && parts[0] !== "**" && !VERSION.test(parts[0]);
  const api = isNamed
    ? parts.shift()!
    : (API_OF.get(parts[1]?.split(":")[0] ?? "") ?? (label === "www" ? "?" : label));
  if (label === "www" && api === "?" && parts[0] === "**") return [parts];
  // Drive v2 deletes the same files as v3.
  if (parts[0] && VERSION.test(parts[0])) parts[0] = "v";
  else if (parts[0]?.includes("*") && parts[0] !== "**") parts[0] = "*";
  const known = parts.map((part, index) => {
    const before = parts[index - 1];
    if (part === "**") return part;
    if (before === "users" || part === "@default") return "?";
    // A project has a name and a number.
    if (before === "projects" && /^\d+$/.test(part)) return "?";
    if (api === "drive" && part === "teamdrives") return "drives";
    if (api === "drive" && before === "files" && part === "root") return "?";
    // Everyone's first calendar has their mail address; `primary` is a second name for it.
    if (before === "calendars" || before === "calendarlist")
      return part.includes("@") && !/[@.]calendar\.google\.com$/.test(part) ? "primary" : part;
    return part;
  });
  const [version, collection, file, part] = known;
  const isPartOfFile =
    api === "drive" && collection === "files" && part !== undefined && DRIVE_V2_PARTS.test(part);
  return [
    [api, ...known],
    [api, ...parts],
    // The file that goes into a folder stands in the content of the call.
    ...(isPartOfFile ? [[api, version!, collection, part === "children" ? "?" : file!]] : []),
  ];
}

const labelOf = (url: URL) => url.hostname.split(".")[0]!;
const readAddress = (url: URL) => readParts(labelOf(url), callParts(url));

/** Origins that serve a single API, whose addresses begin with its version. */
const UNNAMED = new Set(API_OF.values());

/** Whether an address can begin here, as far as `*` lets one tell: with an API or with a version. */
const canBegin = ([first, second]: string[]) =>
  first !== undefined &&
  second !== undefined &&
  (VERSION.test(first) ||
    /^[v\d*]+$/.test(first) ||
    (["gmail", ...OTHER_APIS].some((known) => matchesSegment(first, known, 0)) &&
      (VERSION.test(second) || second.includes("*"))));

/** In a ban, `*` as the first part can stand for the version, the name of the API or a prefix. */
function readBan(url: URL): string[][] {
  const label = labelOf(url);
  const parts = callParts(url);
  const isPrefix = (part: string) => PREFIXES.some((prefix) => matchesSegment(part, prefix, 0));
  const withoutPrefixes = [1, 2]
    .filter((count) => parts.slice(0, count).every(isPrefix))
    .map((count) => parts.slice(count))
    .filter(canBegin);
  return [parts, ...withoutPrefixes].flatMap(([first, ...rest]) => {
    if (!first?.includes("*") || first === "**" || VERSION.test(first))
      return [readParts(label, first === undefined ? [] : [first, ...rest])[0]!];
    // All origins but www already say which API it is.
    const api = label !== "www" && matchesSegment(first, label, 0) ? label : first;
    const canBeVersion = UNNAMED.has(label) || /^[v\d*]+$/.test(first);
    return [...(canBeVersion ? ["v1"] : []), ...(UNNAMED.has(label) ? [] : [api])].map(
      (start) => readParts(label, [start, ...rest])[0]!,
    );
  });
}

/** Drive v2 changes with PUT what v3 changes with PATCH. */
function sameMethods(method: string, url: URL): readonly string[] {
  const [[api], , asFile] = readAddress(url) as [string[], string[], string[]?];
  const isChange =
    api === "drive" &&
    (["PUT", "PATCH"].includes(method) || (asFile && method !== "GET" && method !== "HEAD"));
  return isChange ? [method, "PUT", "PATCH"] : [method];
}

const id = "[^/:;]+";
/**
 * The Gmail writes that send nothing, now or later, as Google documents them: drafts, labels, read
 * state, the trash, deleting, storing a mail in the own mailbox, and notifications for programs.
 */
const SILENT_WRITES: Readonly<Record<string, RegExp>> = Object.fromEntries(
  Object.entries({
    POST: `drafts|labels|messages|messages/batch(Modify|Delete)|(messages|threads)/${id}/(modify|trash|untrash)|watch|stop`,
    PUT: `(drafts|labels)/${id}`,
    PATCH: `labels/${id}`,
    DELETE: `(drafts|labels|messages|threads)/${id}`,
  }).map(([method, calls]) => [
    method,
    new RegExp(`^/((resumable/)?upload/)?gmail/v1/users/${id}/(${calls})$`),
  ]),
);

/**
 * Whether a call may send mail. In Gmail that is every write but the known silent ones: sending a
 * mail or a draft, forwarding, filters, automatic answers, aliases, delegates, and importing a mail,
 * which runs through the filters. The person's own addresses at www.googleapis.com count alike.
 */
function maySendMail(method: string, url: URL): boolean {
  if (method === "GET" || method === "HEAD") return false;
  const [[api, ...rest]] = readAddress(url) as [[string, ...string[]]];
  if (OTHER_APIS.has(api) && !rest.some((part) => /^gmail([.:]|$)/.test(part))) return false;
  return !SILENT_WRITES[method]?.test(decodeURIComponent(url.pathname));
}

export const googleBans: BanRules = {
  bases: [...allowedOrigins].map((origin) => `${origin}/`),
  actions: { "mail.send": maySendMail },
  readAddress,
  readBan,
  sameMethods,
  // Batches, and the calls that name a method instead of an address.
  carriesCalls: (url) => /^(batch|\$?rpc|google\..*)$/.test(callParts(url)[0] ?? ""),
};
