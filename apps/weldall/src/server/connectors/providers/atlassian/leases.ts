import { hasFreePlace, type LeaseWrite } from "../../core/lease-policy";

const jira = "https://api.atlassian.com/ex/jira/{fixed}/rest/api";
const pages = "https://api.atlassian.com/ex/confluence/{fixed}/wiki/api/v2/pages";

// An issue key or a numeric id, so that Jira's words beside them (bulk, picker, createmeta,
// archive, properties, ...) never stand where an issue does.
const issueId = /^([A-Z][A-Z0-9_]*-[1-9][0-9]*|[1-9][0-9]*)$/;

// `[~accountid:...]` in wiki markup, a user element in Confluence's storage format, and an ADF node
// of type mention at any depth, whose id may name a team as well as a person. The prefix of an XML
// element is only an alias, so any `:user` element and any namespace declaration count.
const mentionText = /\[~|<[\w.-]*:user\b|xmlns/i;
const hasMention = (value: unknown): boolean =>
  typeof value === "string"
    ? mentionText.test(value)
    : typeof value === "object" &&
      value !== null &&
      ((value as { type?: unknown }).type === "mention" || Object.values(value).some(hasMention));

const noMention = (body: Record<string, unknown>) =>
  hasMention(body) ? "The body holds a mention." : undefined;

// Storage format is text the mention rule reads; atlas_doc_format carries ADF as a string, and
// Confluence's nested form has no representation at this place.
function storagePage(body: Record<string, unknown>) {
  const page = body.body as Record<string, unknown> | undefined;
  if (page?.representation !== "storage")
    return 'the body must set body.representation to "storage".';
  if (Object.keys(page).some((key) => key !== "representation" && key !== "value"))
    return "body holds only representation and value.";
  // A map could carry a serialised document past the mention rule.
  if (typeof page.value !== "string") return "body.value must be a text.";
  return noMention(body);
}

// Jira Cloud names a user by accountId or id, also in a custom field that holds people (request
// participants, approvers), so a computed one lets a run choose whom the issue addresses.
function computedIdentity(value: unknown, path: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  for (const [key, item] of Object.entries(value)) {
    const at = Array.isArray(value) ? `${path}[]` : `${path}.${key}`;
    if ((key === "accountId" || key === "id") && hasFreePlace(item))
      return `${at} must be fixed in the file, not a placeholder.`;
    const found = computedIdentity(item, at);
    if (found) return found;
  }
  return undefined;
}
const issueCheck = (body: Record<string, unknown>) =>
  computedIdentity(body.fields, "fields") ?? noMention(body);

const watchers = "Watchers of the issue are notified.";
// Weldall cannot know a site's custom fields, so the page says what a computed one can do.
const widens =
  "A computed custom field can widen who sees the issue, for example the organizations a service desk request is shared with.";
const refused = "A text that mentions someone is refused.";
const anyIssue = "any issue you can see whose key fits the address";

// `update` sets what `fields` sets, the assignee and a comment included, in any spelling of a
// person: it stays fixed as a whole.
const jiraWrites = (version: 2 | 3): LeaseWrite[] => [
  {
    method: "POST",
    url: `${jira}/${version}/issue`,
    keys: ["fields", "update"],
    fixed: [
      "fields.project",
      "fields.issuetype",
      "fields.assignee",
      "fields.reporter",
      "fields.security",
      "update",
    ],
    check: issueCheck,
    about: `Everyone who can see the project sees the issue, created under your name. Jira tells its watchers and the people the project's notification settings name. ${widens} ${refused}`,
  },
  {
    method: "POST",
    url: `${jira}/${version}/issue/{id}/comment`,
    ids: issueId,
    keys: ["body", "visibility", "properties"],
    fixed: ["visibility"],
    check: noMention,
    about: `${watchers} On a service desk request the customer sees the comment unless it is marked internal. ${refused}`,
    any: anyIssue,
  },
  {
    method: "POST",
    url: `${jira}/${version}/issue/{id}/transitions`,
    ids: issueId,
    keys: ["transition", "fields", "update"],
    fixed: ["transition", "fields.assignee", "fields.reporter", "fields.security", "update"],
    check: issueCheck,
    about: `The issue moves on in its workflow as shown below, under your name. ${watchers} ${widens} ${refused}`,
    any: anyIssue,
  },
  {
    method: "PUT",
    url: `${jira}/${version}/issue/{id}`,
    ids: issueId,
    keys: ["fields", "update"],
    fixed: [
      "fields.assignee",
      "fields.reporter",
      "fields.project",
      "fields.issuetype",
      "fields.security",
      "update",
    ],
    check: issueCheck,
    about: `The fields shown below change, under your name. ${watchers} ${widens} ${refused}`,
    any: anyIssue,
  },
];

/** The Jira and Confluence writes a person can confirm for an automation. */
export const atlassianLeaseWrites: readonly LeaseWrite[] = [
  ...jiraWrites(2),
  ...jiraWrites(3),
  {
    method: "POST",
    url: pages,
    keys: ["spaceId", "status", "title", "parentId", "body"],
    fixed: ["spaceId", "parentId", "status"],
    check: storagePage,
    about: `Everyone who can see the space sees the page, created under your name. ${refused}`,
  },
  {
    method: "PUT",
    url: `${pages}/{fixed}`,
    keys: ["id", "status", "title", "spaceId", "parentId", "ownerId", "body", "version"],
    // parentId moves the page, ownerId hands it to someone else, status restores a trashed page.
    fixed: ["id", "spaceId", "ownerId", "parentId", "status"],
    check: storagePage,
    about: `Everyone who can see the page sees the new version, saved under your name. People who watch the page may be told about it. ${refused}`,
  },
];
