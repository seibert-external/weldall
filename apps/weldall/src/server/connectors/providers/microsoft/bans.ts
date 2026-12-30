import { pathParts, type BanRules } from "../../core/agent-bans";

/**
 * `messages('1')` is `messages/1` and `delta()` is `delta`. A key with another name than `id`, as in
 * `groups(uniqueName='staff')`, does not say which id it stands for.
 */
const splitKey = (part: string): string[] => {
  const [, name, argument] = /^([^(]+)\((.*)\)$/.exec(part) ?? [];
  if (name === undefined) return [part];
  const [, keyName, key] = /^(?:(\w+)=)?'(.*)'$/.exec(argument!) ?? [];
  if (keyName && keyName !== "id") return [name, "?"];
  const id = key?.replaceAll("''", "'") ?? argument;
  return id ? [name, id] : [name];
};

// A file by its path stands between two colons: `root:/folder/name.txt:/content`.
const DRIVE_ITEM_BY_PATH =
  /((?:^|\/)(?:drive|drives\/[^/]+|shares\/[^/]+|driveitem)\/)(?:root|items\/[^/]+|special\/[^/]+):(?:\/.*?(?::(?=\/|$)|$)|$)/;
const SITE_BY_PATH = /((?:^|\/)sites\/)[^/]+:(?:\/.*?(?::(?=\/|$)|$)|$)/;
const unknownItem = (found: string, before: string, item = "?") =>
  `${before}${item}${found.endsWith("/**") ? "/**" : ""}`;

/** Graph takes the tenant before the resource, by an alias, its id or a domain. */
const TENANT =
  /^(?:myorganization|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[^/.]+(?:\.[^/.]+)+)\/(?=.)/;

/** The path after the version, with ids as parts of their own and without names chosen by people. */
const plainPath = (url: URL): string =>
  pathParts(url)
    .slice(1)
    .flatMap(splitKey)
    .join("/")
    .replace(TENANT, "")
    .replace(DRIVE_ITEM_BY_PATH, (found, before) => unknownItem(found, before, "items/?"))
    .replace(SITE_BY_PATH, (found, before) => unknownItem(found, before))
    .replace(/^(?:me|(?:users|directoryobjects)\/(?!\*\*)[^/]+)(?=\/|$)/, "users/?");

const QUALIFIED = /^(?:microsoft\.)?graph\.(?:.*\.)?/;

/** `/a/microsoft.graph.type/b` is `/a/b`; at the end it names an action or narrows a list. */
function withoutNamespace(path: string): string[] {
  const parts = path.split("/");
  const last = parts.pop()!;
  const before = parts.filter((part) => !QUALIFIED.test(part));
  const name = last.replace(QUALIFIED, "");
  return [[...before, name], ...(name === last ? [] : [before])].map((found) => found.join("/"));
}

/** One of several ways to the same folder, file or site. */
const shortened = (path: string): string =>
  path
    .replace(/(^|\/)mailfolders\/(?:[^/]+\/childfolders\/)+(?!\*\*)/, "$1mailfolders/")
    .replace(
      /\/(?:items\/[^/]+|root)(?:\/children\/[^/]+)*\/children\/(?!\*\*)([^/]+)/,
      "/items/$1",
    )
    .replace(/((?:^|\/)(?:drive|drives\/[^/]+))\/(?:root|special\/[^/*]+)(?=\/|$)/, "$1/items/?")
    .replace(
      /((?:^|\/)(?:drive|drives\/[^/]+))\/(?:bundles|following)\/(?!\*\*)([^/]+)/,
      "$1/items/$2",
    )
    .replace(/\/itemat\/[^/]+/g, "/?")
    .replace(
      /^(?:groups\/[^/]+\/|users\/\?\/followed)?sites\/(?:[^/]+\/sites\/)*(?!\*\*)/,
      "sites/",
    )
    // The id of a site has three parts: host, collection and site. Anything else is another name for
    // it, as the title is one of a list.
    .replace(/^sites\/(?![^/]*\*|(?:[^/,]+,){2}[^/,]+(?:\/|$))[^/]+/, "sites/?")
    .replace(/^sites\/[^/]+\/getbypath\/[^/]+/, "sites/?")
    .replace(/^(sites\/[^/]+\/lists)\/(?!\*|[\da-f-]{36}(?:\/|$))[^/]+/, "$1/?");

const calendars = ["", "/calendar", "/calendars/?", "/calendargroups/?/calendars/?"];
const owners = ["", "users/?/", "groups/?/", "sites/?/", "sites/?/lists/?/"];
const ownDrive = ["drive$1", "users/?/drive$1", "users/?/drives/?$1"];
const onlineMeetings = ["users/?/onlinemeetings$1", "communications/onlinemeetings$1"];

/**
 * Where else Graph knows what stands at an address, in steps that build on each other. Its reference
 * lists most of these addresses with the call itself. What the address says about the site, team or
 * drive stays; an id says nothing about the mail folder, calendar or plan around it, so these are `?`.
 */
const SAME_THING: readonly (readonly [RegExp, readonly string[]])[][] = [
  [
    [/^(sites\/[^/]+)\/items\/[^/]+(\/.*)?$/, ["$1/lists/?/items/?$2", "$1/drive/items/?$2"]],
    [/^users\/\?\/teamwork\/associatedteams\/([^/]+)\/team(\/.*)?$/, ["teams/$1$2"]],
    [/^(?:users\/\?|communications)\/onlinemeetings(\/.*)?$/, onlineMeetings],
    [/^(.*)\/workbook\/worksheets\/[^/]+\/tables(\/.*)?$/, ["$1/workbook/tables$2"]],
    [/^(.*)\/workbook\/tables(\/.*)?$/, ["$1/workbook/worksheets/?/tables$2"]],
  ],
  [
    // A file by a link, by the folder of a channel, by its entry in a list, and that entry by it.
    [/^shares\/[^/]+\/(?:driveitem|root)(\/.*)?$/, ["drives/?/items/?$1"]],
    [/^shares\/[^/]+\/(items\/.*)$/, ["drives/?/$1"]],
    [/^.*\/filesfolder(\/.*)?$/, ["drives/?/items/?$1"]],
    [/^(?:.*\/)?drives?\/(?:.*\/)?items\/[^/]+\/listitem(\/.*)?$/, ["sites/?/lists/?/items/?$1"]],
    [/^(?:.*\/)?(?:drive|drives\/[^/]+)\/list(\/.*)?$/, ["sites/?/lists/?$1"]],
    [/^(sites\/[^/]+)\/lists\/[^/]+\/items\/[^/]+\/driveitem(\/.*)?$/, ["$1/drive/items/?$2"]],
    [/^(sites\/[^/]+)\/lists\/[^/]+\/items\/[^/]+(\/.*)?$/, ["$1/drive/items/?/listitem$2"]],
    [/^(.*\/)primarychannel(\/.*)?$/, ["$1channels/?$2"]],
    [/^(.*\/)(?:all|incoming)channels(\/.*)?$/, ["$1channels$2"]],
  ],
  [
    // A drive by its id can be anyone's, but the first one of a person, group or site is known.
    [
      /^(?:.*\/)?drives\/([^/]+)(\/.*)?$/,
      owners.flatMap((owner) => [`${owner}drives/$1$2`, `${owner}drive$2`]),
    ],
    [/^(?:users\/\?\/)?drive(\/.*)?$/, ["drives/?$1", ...ownDrive]],
    [
      /^(groups\/[^/]+)\/drive(\/.*)?$/,
      ["$1/drives/?$2", "drives/?$2", "sites/?/drive$2", "sites/?/drives/?$2"],
    ],
    [
      /^(sites\/[^/]+)(?:\/lists\/[^/]+)?\/drive(\/.*)?$/,
      ["$1/drive$2", "$1/drives/?$2", "$1/lists/?/drive$2", "drives/?$2", "groups/?/drive$2"],
    ],
    // The drive of a person belongs to a site of its own, whose host name ends in `-my`.
    [/^sites\/(?:\?|[^/]*-my\.[^/]*)\/drive(\/.*)?$/, ownDrive],
    [
      /^(users\/\?|groups\/[^/]+)\/(?:calendar\/|calendars\/[^/]+\/|calendargroups\/[^/]+\/calendars\/[^/]+\/)?(?:events|calendarview)(?:\/[^/]+\/(?:instances|exceptionoccurrences)(?=\/))?(\/.*)?$/,
      calendars.flatMap((calendar) => [`$1${calendar}/events$2`, `$1${calendar}/calendarview$2`]),
    ],
    [
      /^users\/\?\/(?:mailfolders\/[^/]+\/)?messages(\/.*)?$/,
      ["users/?/messages$1", "users/?/mailfolders/?/messages$1"],
    ],
    [/^(?:users\/\?\/)?chats(\/.*)?$/, ["chats$1", "users/?/chats$1"]],
    [
      /^(?:teams\/([^/]+)|users\/\?\/joinedteams\/([^/]+)|groups\/([^/]+)\/team)(\/.*)?$/,
      ["teams/$1$2$3$4", "users/?/joinedteams/$1$2$3$4", "groups/$1$2$3/team$4"],
    ],
    [
      /^(?:users\/\?\/|groups\/[^/]+\/)?planner\/(?:(?:plans|buckets)\/[^/]+\/)*((?:plans|buckets|tasks)(?:\/.*)?)$/,
      ["", "/plans/?", "/buckets/?", "/plans/?/buckets/?"].flatMap((parent) =>
        ["", "users/?/", "groups/?/"].map((owner) => `${owner}planner${parent}/$1`),
      ),
    ],
  ],
  [[/^sites\/(.*)$/, ["groups/?/sites/$1", "users/?/followedsites/$1"]]],
];

function readAddress(url: URL): string[][] {
  const found = new Set(withoutNamespace(plainPath(url)).map(shortened));
  for (const step of SAME_THING)
    for (const path of [...found])
      for (const [pattern, others] of step)
        if (pattern.test(path)) for (const other of others) found.add(path.replace(pattern, other));
  return [...found].map((path) => path.split("/").filter(Boolean));
}

/**
 * What lies beside mail, by the part after the person, group or version, each with the parts that
 * lead back to mail from there: a file knows its author, a chat its members, and a calendar forwards
 * its events by mail. Whatever a new permission of the connector reaches stays closed until it
 * stands here.
 */
const NOT_MAIL = new Map<string, RegExp>([
  ...["drive", "drives", "shares", "sites", "followedsites"].map(
    (area) => [area, /^((created|lastmodified)byuser|sendmail)$/] as const,
  ),
  ...["chats", "joinedteams", "team", "teams"].map(
    (area) => [area, /^(user|group|(created|lastmodified)byuser|sendmail)$/] as const,
  ),
  ...["calendar", "calendargroups", "calendars", "calendarview", "events"].map(
    (area) => [area, /^(forward|item|sendmail)/] as const,
  ),
  ["planner", /^sendmail$/],
  ["todo", /^sendmail$/],
]);

const message = "(mailfolders/[^/]+/(childfolders/[^/]+/)*)?messages/[^/]+";
/** The writes in a mailbox that send nothing, and the reads that Graph only offers as POST. */
const SILENT_WRITES: Readonly<Record<string, RegExp>> = Object.fromEntries(
  Object.entries({
    POST: `messages|${message}/(createreply|createreplyall|createforward|attachments|attachments/createuploadsession)|mailfolders|mailfolders/[^/]+/(childfolders|updateallmessagesreadstate)|findmeetingtimes|getmailtips`,
    PATCH: `${message}|mailfolders/[^/]+`,
    DELETE: `${message}(/attachments/[^/]+)?|mailfolders/[^/]+`,
  }).map(([method, calls]) => [method, new RegExp(`^(${calls})$`)]),
);

/**
 * Whether a call may send mail: every write in a mailbox but the known silent ones, so also rules,
 * automatic answers and whatever Graph adds. Mail to a group is written as a thread. Invitations and
 * sharing notices, which Microsoft sends by itself, are not meant.
 */
function maySendMail(method: string, url: URL): boolean {
  if (method === "GET" || method === "HEAD") return false;
  const path = plainPath(url);
  if (path === "search/query") return false;
  const [, inMailbox, rest] = /^(?:(users\/\?)|groups\/[^/]+)?\/?(.*)$/.exec(path)!;
  if (inMailbox && SILENT_WRITES[method]?.test(rest!)) return false;
  const [area, ...below] = rest!.split("/") as [string, ...string[]];
  const back = NOT_MAIL.get(area);
  return !back || below.some((part) => back.test(part.replace(QUALIFIED, "")));
}

export const microsoftBans: BanRules = {
  bases: ["https://graph.microsoft.com/v1.0/"],
  actions: { "mail.send": maySendMail },
  readAddress,
  // `$batch`, `$query`, `$entity` and `$crossjoin` name the real call somewhere else, and a slash
  // between brackets separates parts for some readers only.
  carriesCalls: (url) =>
    plainPath(url)
      .split("/")
      .some(
        (part) =>
          (part.startsWith("$") && !["$value", "$count", "$ref"].includes(part)) ||
          part.includes("(") !== part.includes(")"),
      ),
};
