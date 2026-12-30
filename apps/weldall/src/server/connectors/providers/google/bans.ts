import { pathParts, type BanRules } from "../../core/agent-bans";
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

/** The path without the prefixes for uploads and downloads, which lead to the same calls. */
function callParts(url: URL): string[] {
  const parts = pathParts(url);
  const first = parts.findIndex((part) => !/^(resumable|upload|download)$/.test(part));
  return first < 0 ? [] : parts.slice(first);
}

/** The name of the API first, whichever origin serves it, then its version, then the rest. */
function readAddress(url: URL): string[][] {
  const [label] = url.hostname.split(".") as [string];
  const parts = callParts(url);
  const isNamed = parts[0] !== undefined && parts[0] !== "**" && !VERSION.test(parts[0]);
  const api = isNamed
    ? parts.shift()!
    : (API_OF.get(parts[1]?.split(":")[0] ?? "") ?? (label === "www" ? "?" : label));
  if (label === "www" && api === "?" && parts[0] === "**") return [parts];
  // Drive v2 deletes the same files as v3.
  if (parts[0] && VERSION.test(parts[0])) parts[0] = "v";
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
  return [
    [api, ...known],
    [api, ...parts],
  ];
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
  // Batches, and the calls that name a method instead of an address.
  carriesCalls: (url) => /^(batch|\$?rpc|google\..*)$/.test(callParts(url)[0] ?? ""),
};
