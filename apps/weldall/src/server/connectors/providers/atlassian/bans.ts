import { pathParts, type BanRules } from "../../core/agent-bans";

/** What two APIs call the same part of a page, a space or an issue. `""` is the thing itself. */
type Names = readonly (readonly [string, string])[];

/** The other name for what stands at `rest`, below something that both APIs know. */
const inOther = (names: Names, from: 0 | 1, rest: string): string[] =>
  names.flatMap((pair) => {
    const name = pair[from];
    const other = pair[from === 0 ? 1 : 0];
    if (rest !== name && (!name || !rest.startsWith(`${name}/`))) return [];
    // A property has a key in one version and a number in the other. v1 creates and finds one at its
    // key, v2 without it.
    return name.startsWith("propert")
      ? [other, `${other}/?`]
      : [`${other}${rest.slice(name.length)}`];
  });

/** Confluence v1 has one collection for all that v2 keeps apart. Both use the same ids. */
const CONTENT = [
  ...["pages", "blogposts", "footer-comments", "inline-comments", "comments", "attachments"],
  ...["custom-content", "whiteboards", "databases", "folders", "embeds"],
];
const IN_CONTENT: Names = [
  ["", ""],
  ["", "title"],
  ["label", "labels"],
  ["property", "properties"],
  ["version", "versions"],
  ["descendant", "descendants"],
  ["child", "children"],
  ["child/page", "children"],
  ["child/page", "direct-children"],
  ["child/comment", "children"],
  ["child/comment", "footer-comments"],
  ["child/comment", "inline-comments"],
  ["child/attachment", "attachments"],
];
const IN_SPACE: Names = [
  ["", ""],
  ["content", "pages"],
  ["content", "blogposts"],
  ["content/page", "pages"],
  ["content/blogpost", "blogposts"],
  ["label", "labels"],
  ["property", "properties"],
  ["permission", "permissions"],
];
/** An issue in Jira, and as a request of its service desk. */
const IN_ISSUE: Names = [
  ["", ""],
  ["comment", "comment"],
  ["transitions", "transition"],
  ["attachments", "attachment"],
];

const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("/");

/** The other addresses in Confluence of what is at this one, below `/wiki`. */
function inConfluence(path: string): string[] {
  const [, collection = "", id, rest = ""] =
    /^(?:rest\/api|api\/v)\/([^/]+)(?:\/([^/]+)(?:\/(.*))?)?$/.exec(path) ?? [];
  // v1 creates a property at its key or without one.
  const [property] = /^rest\/api\/(content|space)\/[^/]+\/property(?=\/|$)/.exec(path) ?? [];
  const properties = property ? [property, `${property}/?`] : [];
  if (path.startsWith("api/v/")) {
    if (CONTENT.includes(collection))
      return id
        ? [
            ...inOther(IN_CONTENT, 1, rest).map((more) => join("rest/api/content", id, more)),
            ...(collection === "attachments"
              ? [join("rest/api/content/?/child/attachment", id, rest)]
              : []),
          ]
        : ["rest/api/content", "rest/api/content/search"];
    // A space has a key in v1 and a number in v2.
    if (collection === "spaces")
      return id
        ? inOther(IN_SPACE, 1, rest).map((more) => join("rest/api/space/?", more))
        : ["rest/api/space"];
    if (collection === "tasks") return [join("rest/api/inlinetasks", id ?? "search", rest)];
    return [];
  }
  if (collection === "content") {
    // Both change or delete the page that they name.
    if (id && /^(pagetree$|move\/)/.test(rest)) {
      const page = `rest/api/content/${id}`;
      return [page, ...inConfluence(page)];
    }
    const [, attachment] = /^child\/attachment\/(.+)$/.exec(rest) ?? [];
    return [
      ...properties,
      ...CONTENT.flatMap((type) =>
        id
          ? inOther(IN_CONTENT, 0, rest).map((more) => join("api/v", type, id, more))
          : [`api/v/${type}`],
      ),
      ...(id === "search" ? CONTENT.map((type) => `api/v/${type}`) : []),
      ...(attachment ? [`api/v/attachments/${attachment}`, `rest/api/content/${attachment}`] : []),
    ];
  }
  if (collection === "space")
    return id
      ? [...properties, ...inOther(IN_SPACE, 0, rest).map((more) => join("api/v/spaces/?", more))]
      : ["api/v/spaces"];
  if (collection === "inlinetasks" && id)
    return [id === "search" ? "api/v/tasks" : join("api/v/tasks", id, rest)];
  return [];
}

/** The other addresses in Jira of an issue and what belongs to it, below `/rest`. */
function inJira(path: string): string[] {
  const [, api, id, rest = ""] =
    /^((?:api|agile)\/v\/issue|servicedeskapi\/request)(?:\/([^/]+)(?:\/(.*))?)?$/.exec(path) ?? [];
  if (!api) return [];
  if (api === "servicedeskapi/request")
    return inOther(IN_ISSUE, 1, rest).map((more) => join("api/v/issue", id, more));
  return [
    ...inOther(IN_ISSUE, 0, rest).map((more) => join("servicedeskapi/request", id, more)),
    join(api === "api/v/issue" ? "agile/v/issue" : "api/v/issue", id, rest),
  ];
}

/**
 * `/ex/{product}/{site}/…` with every version of an API read as one, and then the same thing in the
 * other APIs of the product. Confluence v1 has no version in its addresses, at `/wiki/rest/api`.
 */
function readAddress(url: URL): string[][] {
  const path = pathParts(url)
    .join("/")
    .replace(
      /^(ex\/jira\/[^/]+\/rest\/(?:api|agile)|ex\/[^/]+\/[^/]+\/wiki\/api)\/(?!\*\*)[^/]+(?=\/|$)/,
      "$1/v",
    )
    // Jira takes the number of an issue or a project as well, which does not say where it belongs.
    .replace(/\/(issue|project|request)\/\d+(?=\/|$)/g, "/$1/?");
  const [, base, product, rest] =
    /^(ex\/(jira|confluence)\/[^/]+\/(?:rest|wiki))\/(.+)$/.exec(path) ?? [];
  const others = !base ? [] : product === "jira" ? inJira(rest!) : inConfluence(rest!);
  return [path, ...others.map((other) => `${base}/${other}`)].map((found) => found.split("/"));
}

export const atlassianBans: BanRules = {
  bases: ["https://api.atlassian.com/ex/jira/", "https://api.atlassian.com/ex/confluence/"],
  actions: {},
  readAddress,
  readBan: (url) => readAddress(url).slice(0, 1),
  carriesCalls: () => false,
};
