import { fold, pathParts, type BanRules } from "../../core/agent-bans";
import { matchesSegment } from "../../core/lease-calls";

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
const IN_ITEM_BY_PATH = /\/(driveitem|filesfolder):(?:\/.*?(?::(?=\/|$)|$)|$)/;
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
    .replace(IN_ITEM_BY_PATH, "/$1")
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

const inDrive = "(?:drive|drives/[^/]+)";
/**
 * The shortest of several ways to the same folder, file, list entry, calendar or site, step by step.
 * `(?!\\*\\*)` keeps the end of a ban.
 */
const SHORTER: readonly (readonly [RegExp, string])[] = (
  [
    // The content of a mail or a photo.
    ["/\\$value$", ""],
    // What is behind a link, and the folder of a channel.
    ["^shares/[^/]+/(?:driveitem|root|list/items/[^/]+/driveitem)(?=/|$)", "drives/?/items/?"],
    ["^shares/[^/]+/items/(?!\\*\\*)", "drives/?/items/"],
    ["^shares/[^/]+/permission(?=/|$)", "drives/?/items/?/permissions/?"],
    ["^shares/[^/]+/listitem(?=/|$)", "sites/?/lists/?/items/?"],
    ["^shares/[^/]+/list/drive(?=/|$)", "drives/?"],
    ["^shares/[^/]+/list(?=/|$)", "sites/?/lists/?"],
    ["^shares/[^/]+/site(?=/|$)", "sites/?"],
    ["^.*/filesfolder(?=/|$)", "drives/?/items/?"],
    ["/(?:items/[^/]+|root)(?:/children/[^/]+)*/children/(?!\\*\\*)([^/]+)", "/items/$1"],
    [`(^|/)(${inDrive})/(?:root|special/(?!\\*\\*)[^/]+)(?=/|$)`, "$1$2/items/?"],
    [`(^|/)(${inDrive})/(?:bundles|following)/(?!\\*\\*)([^/]+)`, "$1$2/items/$3"],
    // A file, its entry in the list of the library, and back.
    ["(?:/listitem/driveitem|/driveitem/listitem)+(?=/|$)", ""],
    [`(^|/)(${inDrive})/list/items/[^/]+/driveitem(?=/|$)`, "$1$2/items/?"],
    [`(^|/)(${inDrive})(?:/list/drive)+(?=/|$)`, "$1$2"],
    [`(^|/)(lists/[^/]+)(?:/${inDrive}/list)+(?=/|$)`, "$1$2"],
    [`(^|/)(lists/[^/]+)/${inDrive}/items/[^/]+/listitem(?=/|$)`, "$1$2/items/?"],
    [`(^|/)(${inDrive})/items/[^/]+/listitem(?=/|$)`, "$1$2/list/items/?"],
    ["^(sites/[^/]+)/lists/[^/]+/items/[^/]+/driveitem(?=/|$)", "$1/drive/items/?"],
    // From anywhere else, such as an activity, nobody can tell where they are.
    ["^.*/driveitem(?=/|$)", "drives/?/items/?"],
    ["^.*/listitem(?=/|$)", "sites/?/lists/?/items/?"],
    ["(^|/)mailfolders/(?:[^/]+/childfolders/)+(?!\\*\\*)", "$1mailfolders/"],
    ["/itemat/[^/]+", "/?"],
    // An invitation names its event, and an event the calendar that it is in.
    ["^users/\\?/(?:mailfolders/[^/]+/)?messages/[^/]+/event(?=/|$)", "users/?/events/?"],
    [
      "^(users/\\?|groups/[^/]+)/(?:.*/)?(?:events|calendarview|instances|exceptionoccurrences)/[^/]+/calendar(?=/|$)",
      "$1/calendars/?",
    ],
    ["^(?:groups/[^/]+/|users/\\?/followed)?sites/(?:[^/]+/sites/)*(?!\\*\\*)", "sites/"],
    // The id of a site has three parts: host, collection and site. Anything else is another name for
    // it, as the title is one of a list.
    ["^sites/(?![^/]*\\*|(?:[^/,]+,){2}[^/,]+(?:/|$))[^/]+", "sites/?"],
    ["^sites/[^/]+/getbypath/[^/]+", "sites/?"],
    ["^(sites/[^/]+/lists)/(?!\\*|[\\da-f-]{36}(?:/|$))[^/]+", "$1/?"],
  ] as const
).map(([pattern, shorter]) => [new RegExp(pattern, "g"), shorter]);

function shortened(path: string): string {
  // Each round takes the outermost way off, and nobody needs many of them.
  for (let round = 0; round < 10; round++) {
    const before = path;
    for (const [pattern, shorter] of SHORTER) path = path.replace(pattern, shorter);
    if (path === before) return path;
  }
  throw new Error("The address goes in circles.");
}

const calendars = ["", "/calendar", "/calendars/?", "/calendargroups/?/calendars/?"];
const owners = ["", "users/?/", "groups/?/", "sites/?/", "sites/?/lists/?/"];
const ownDrive = ["drive$1", "users/?/drive$1", "users/?/drives/?$1"];
const onlineMeetings = ["users/?/onlinemeetings$1", "communications/onlinemeetings$1"];
const calendarGroups = ["", "calendargroups/?/"];
/** A file and its entry in the list of its library are one thing, as a whole and in these parts. */
const OF_BOTH =
  "((?:/(?:activities|analytics|createlink|getactivitiesbyinterval|permissions|versions)(?:/.*)?)?)";

/**
 * Where else Graph knows what stands at an address, in steps that build on each other. Its reference
 * lists most of these addresses with the call itself. What the address says about the site, team or
 * drive stays; an id says nothing about the mail folder, calendar or plan around it, so these are `?`.
 */
const SAME_THING: readonly (readonly [RegExp, readonly string[]])[][] = [
  [
    [/^(sites\/[^/]+)\/items\/[^/]+(\/.*)?$/, ["$1/lists/?/items/?$2", "$1/drive/items/?$2"]],
    [/^users\/\?\/teamwork\/associatedteams\/([^/]+)\/team(\/.*)?$/, ["teams/$1$2"]],
    [/^users\/\?\/teamwork\/installedapps\/[^/]+\/chat(\/.*)?$/, ["chats/?$1"]],
    [/^(?:users\/\?|communications)\/onlinemeetings(\/.*)?$/, onlineMeetings],
    [/^(.*)\/workbook\/worksheets\/[^/]+\/tables(\/.*)?$/, ["$1/workbook/tables$2"]],
    [/^(.*)\/workbook\/tables(\/.*)?$/, ["$1/workbook/worksheets/?/tables$2"]],
  ],
  [
    // An entry in the list of a library by its file, and that file by it.
    [/^(?:.*\/)?drives?\/(?:.*\/)?items\/[^/]+\/listitem(\/.*)?$/, ["sites/?/lists/?/items/?$1"]],
    [/^(?:.*\/)?(?:drive|drives\/[^/]+)\/list(\/.*)?$/, ["sites/?/lists/?$1"]],
    [/^(sites\/[^/]+)\/lists\/[^/]+\/items\/[^/]+(\/.*)?$/, ["$1/drive/items/?/listitem$2"]],
    [new RegExp(`^(sites/[^/]+)/lists/[^/]+/items/[^/]+${OF_BOTH}$`), ["$1/drive/items/?$2"]],
    [new RegExp(`^((?:.*/)?${inDrive})/list/items/[^/]+${OF_BOTH}$`), ["$1/items/?$2"]],
    [/^(sites\/[^/]+)\/lists\/[^/]+(\/.*)?$/, ["$1/drive/list$2"]],
    [/^(.*\/)primarychannel(\/.*)?$/, ["$1channels/?$2"]],
    [/^(.*\/)channels\/[^/]+(\/.*)?$/, ["$1primarychannel$2"]],
    [/^(.*\/)pinnedmessages\/[^/]+\/message(\/.*)?$/, ["$1messages/?$2"]],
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
      [
        "$1/drives/?$2",
        "drives/?$2",
        "sites/?/drive$2",
        "sites/?/drives/?$2",
        "sites/?/lists/?/drive$2",
      ],
    ],
    [
      /^(sites\/[^/]+)(?:\/lists\/[^/]+)?\/drive(\/.*)?$/,
      [
        "$1/drive$2",
        "$1/drives/?$2",
        "$1/lists/?/drive$2",
        "drives/?$2",
        "groups/?/drive$2",
        "groups/?/drives/?$2",
      ],
    ],
    // The drive of a person belongs to a site of its own, whose host name ends in `-my`.
    [/^sites\/(?:\?|[^/]*-my\.[^/]*)(?:\/lists\/[^/]+)?\/drive(\/.*)?$/, ownDrive],
    // The first calendar has an id as well.
    [
      /^(users\/\?|groups\/[^/]+)\/calendar(\/.*)?$/,
      calendarGroups.map((group) => `$1/${group}calendars/?$2`),
    ],
    [
      /^(users\/\?|groups\/[^/]+)\/(?:calendargroups\/[^/]+\/)?calendars\/([^/]+)(\/.*)?$/,
      ["$1/calendar$3", ...calendarGroups.map((group) => `$1/${group}calendars/$2$3`)],
    ],
    [
      /^users\/\?\/(?:calendargroups\/[^/]+\/)?calendars$/,
      calendarGroups.map((group) => `users/?/${group}calendars`),
    ],
    [
      /^(users\/\?|groups\/[^/]+)\/(?:calendar\/|calendars\/[^/]+\/|calendargroups\/[^/]+\/calendars\/[^/]+\/)?(?:events|calendarview)(?:\/[^/]+\/(?:instances|exceptionoccurrences)(?=\/))?(\/.*)?$/,
      calendars.flatMap((calendar) => [`$1${calendar}/events$2`, `$1${calendar}/calendarview$2`]),
    ],
    [
      /^users\/\?\/(?:mailfolders\/[^/]+\/)?messages(\/.*)?$/,
      ["users/?/messages$1", "users/?/mailfolders/?/messages$1"],
    ],
    [
      /^(groups\/[^/]+)\/(?:conversations\/[^/]+\/)?threads(\/.*)?$/,
      ["$1/threads$2", "$1/conversations/?/threads$2"],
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
  [
    // Back to the entry only here, where a file in someone's own drive has not become one of a site.
    [new RegExp(`^((?:.*/)?${inDrive})/items/[^/]+${OF_BOTH}$`), ["$1/list/items/?$2"]],
    [new RegExp(`^(sites/[^/]+)/drive/items/[^/]+${OF_BOTH}$`), ["$1/lists/?/items/?$2"]],
  ],
  [[/^sites\/(.*)$/, ["groups/?/sites/$1", "users/?/followedsites/$1"]]],
];

const partsOf = (path: string) => path.split("/").filter(Boolean);

function everyAddress(path: string): string[][] {
  const found = new Set(withoutNamespace(path).flatMap((way) => [way, shortened(way)]));
  for (const step of SAME_THING)
    for (const path of [...found])
      for (const [pattern, others] of step)
        if (pattern.test(path)) for (const other of others) found.add(path.replace(pattern, other));
  return [...found].map(partsOf);
}

/** What a ban names can be in someone's own drive: an entry behind a link, or their personal site. */
const OWN_DRIVE: readonly (readonly [RegExp, string])[] = [
  [/^sites\/\?\/lists\/\?\/(?=items\/\?)/, "drives/?/list/"],
  [/^sites\/[^/]*-my\.[^/]*\/(?:(?:lists\/[^/]+\/)?drive|drives\/[^/]+)(?=\/|$)/, "users/?/drive"],
  [/^sites\/[^/]*-my\.[^/]*\/lists\/[^/]+(?=\/|$)/, "users/?/drive/list"],
];

/** In a ban, `*` at the start can stand for the person, and also for the tenant before the resource. */
function readBan(url: URL): string[][] {
  const path = plainPath(url);
  const [first = "", ...rest] = path.split("/");
  const ways = [path];
  if (first.includes("*") && first !== "**" && matchesSegment(first, "me", 0))
    ways.push(["users/?", ...rest].join("/"), ...(first === "*" ? [rest.join("/")] : []));
  const found = ways
    .map((way) => withoutNamespace(way)[0]!)
    .flatMap((way) => [way, shortened(way)])
    .flatMap((way) => [way, ...OWN_DRIVE.map(([pattern, own]) => way.replace(pattern, own))]);
  return [...new Set(found)].map(partsOf);
}

/** The parts of an option of a query between these signs, unless they stand in brackets or quotes. */
function splitOutside(text: string, sign: "," | ";"): string[] {
  const parts = [""];
  let depth = 0;
  let quoted = false;
  for (const char of text) {
    if (char === "'") quoted = !quoted;
    else if (!quoted && char === "(") depth++;
    else if (!quoted && char === ")") depth--;
    if (depth < 0) break;
    if (char === sign && !quoted && !depth) parts.push("");
    else parts[parts.length - 1] += char;
  }
  if (depth || quoted) throw new Error("The option does not end.");
  return parts;
}

const isExpand = (name: string) => /^\s*\$?expand\s*$/.test(name);

/** What `items(expand=fields),columns` names, as the ways to it: `items`, `items/fields`, `columns`. */
const expandedWays = (value: string): string[][] =>
  splitOutside(value, ",").flatMap((item) => {
    const [, name, options = ""] = /^\s*([^()\s]+)\s*(?:\((.*)\))?\s*$/s.exec(item) ?? [];
    if (!name) throw new Error("Not an expand option.");
    const way = name.split("/");
    const below = splitOutside(options, ";").flatMap((option) => {
      const [key, ...rest] = option.split("=");
      return isExpand(key!) ? expandedWays(rest.join("=")) : [];
    });
    return [way, ...below.map((more) => [...way, ...more])];
  });

/** Names of what there are many of. Graph has them in the plural, but for these. */
const MANY = /s$|^(\*|children|calendarview|following)$/;

/** The way on from an address: past an id if many things stand there. */
function toOne(parts: readonly string[]): string[] {
  const areMany = parts.reduce((many, part) => !many && MANY.test(part), false);
  return areMany ? [...parts, "?"] : [...parts];
}

const MAX_EXPANDED = 50;

/** `$expand` makes a call read what is below its address as well. */
function readsAlong(url: URL): string[][] {
  const ways = url.search
    .slice(1)
    .split("&")
    .map((option) => fold(decodeURIComponent(option.replaceAll("+", " "))))
    .flatMap((option) => {
      const [name, ...value] = option.split("=");
      return isExpand(name!) ? expandedWays(value.join("=")) : [];
    });
  if (ways.flat().length > MAX_EXPANDED) throw new Error("Expands too much.");
  const start = partsOf(plainPath(url));
  return (
    ways
      .map((way) => way.reduce((at, part) => [...toOne(at), part], start))
      .flatMap((at) => [at, toOne(at)])
      // `$expand=*` names everything that is there.
      .flatMap((at) => everyAddress(at.map((part) => (part === "*" ? "?" : part)).join("/")))
  );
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
  readAddress: (url) => everyAddress(plainPath(url)),
  readBan,
  readsAlong,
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
