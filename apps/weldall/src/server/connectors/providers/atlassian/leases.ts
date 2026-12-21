import { hasFreePlace, type LeaseRead, type LeaseWrite } from "../../core/lease-policy";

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
const anyIssue = "any issue you can see";

/** Text in Jira's document format, down to one paragraph; deeper parts show their raw path. */
const documentLabels = (path: string, label: string) => ({
  [path]: label,
  [`${path}.content[].content[].text`]: label,
  [`${path}.type`]: `${label}: format`,
  [`${path}.version`]: `${label}: format version`,
  [`${path}.content[].type`]: `${label}: block`,
  [`${path}.content[].content[].type`]: `${label}: part`,
});
/** A document of paragraphs of plain text. */
const documentFormatting = (path: string) => ({
  [`${path}.type`]: ["doc"],
  [`${path}.version`]: [1],
  [`${path}.content[].type`]: ["paragraph"],
  [`${path}.content[].content[].type`]: ["text"],
});
const issueFormatting = documentFormatting("fields.description");
const issueLabels = {
  "fields.project.key": "Project",
  "fields.project.id": "Project ID",
  "fields.issuetype.name": "Issue type",
  "fields.issuetype.id": "Issue type ID",
  "fields.summary": "Title",
  ...documentLabels("fields.description", "Description"),
  "fields.assignee.accountId": "Assignee's account ID",
  "fields.assignee.id": "Assignee's account ID",
  "fields.reporter.accountId": "Reporter's account ID",
  "fields.reporter.id": "Reporter's account ID",
  "fields.security.id": "Security level ID",
  "fields.security.name": "Security level",
  "fields.priority.name": "Priority",
  "fields.parent.key": "Parent issue",
  "fields.duedate": "Due date",
  "fields.labels[]": "Label",
  "transition.id": "Workflow step ID",
};
// The site stands under the account: an address at any other site is refused.
const site = "";
/** A page has no link: its address names the site by an ID. */
const page = {
  target: "Page",
  // Needs read:page:confluence.
  name: (url: string) => ({ url, path: ["title"] }),
};
const pageLabels = {
  spaceId: "Space ID",
  parentId: "Parent page ID",
  id: "Page ID",
  title: "Title",
  "body.value": "Text",
  "body.representation": "Text: format",
  status: "Status",
  ownerId: "Owner's account ID",
  "version.number": "Version",
  "version.message": "Version note",
};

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
    action: "Create issues under your name in Jira",
    places: [site],
    labels: issueLabels,
    formatting: issueFormatting,
    about: `Everyone who can see the project sees the issue. Jira tells its watchers and the people the project's notification settings name. ${widens} ${refused}`,
  },
  {
    method: "POST",
    url: `${jira}/${version}/issue/{id}/comment`,
    ids: issueId,
    keys: ["body", "visibility", "properties"],
    fixed: ["visibility"],
    check: noMention,
    action: "Comment on issues under your name in Jira",
    places: [site, "Issue"],
    labels: {
      ...documentLabels("body", "Text"),
      "visibility.type": "Visible to (kind)",
      "visibility.value": "Visible to",
      "visibility.identifier": "Visible to (ID)",
    },
    formatting: documentFormatting("body"),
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
    action: "Move issues on in their workflow under your name in Jira",
    places: [site, "Issue"],
    labels: issueLabels,
    formatting: issueFormatting,
    about: `The issue takes the workflow step shown here. ${watchers} ${widens} ${refused}`,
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
    action: "Change issues under your name in Jira",
    places: [site, "Issue"],
    labels: issueLabels,
    formatting: issueFormatting,
    about: `The fields shown here change. ${watchers} ${widens} ${refused}`,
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
    action: "Create pages under your name in Confluence",
    places: [site],
    labels: pageLabels,
    formatting: { "body.representation": ["storage"] },
    about: `Everyone who can see the space sees the page. ${refused}`,
  },
  {
    method: "PUT",
    url: `${pages}/{fixed}`,
    keys: ["id", "status", "title", "spaceId", "parentId", "ownerId", "body", "version"],
    // parentId moves the page, ownerId hands it to someone else, status restores a trashed page.
    fixed: ["id", "spaceId", "ownerId", "parentId", "status"],
    check: storagePage,
    action: "Change a page under your name in Confluence",
    places: [site, "Page"],
    ...page,
    labels: pageLabels,
    formatting: { "body.representation": ["storage"] },
    about: `Everyone who can see the page sees the new version. People who watch the page may be told about it. ${refused}`,
  },
];

// Only options Atlassian documents for the address.
const issueOptions = { fields: "Fields", expand: "Also reads", properties: "Properties" };

/** The common Jira and Confluence reads the confirmation page has a sentence for. */
export const atlassianLeaseReads: readonly LeaseRead[] = [
  ...([2, 3] as const).flatMap((version): LeaseRead[] => [
    {
      url: `${jira}/${version}/search/jql`,
      action: "Search the issues you can see in Jira",
      places: [site],
      labels: {
        jql: "Search (JQL)",
        maxResults: "Issues per page",
        nextPageToken: "Next page",
        ...issueOptions,
      },
    },
    {
      url: `${jira}/${version}/issue/{id}`,
      ids: issueId,
      action: "Read issues in Jira",
      places: [site, "Issue"],
      // GET .../issue/picker and .../issue/createmeta answer beside the issues.
      any: "any issue you can see, or Jira's suggestions and forms for issues",
      labels: issueOptions,
    },
  ]),
  {
    url: `${pages}/{fixed}`,
    action: "Read a page in Confluence",
    places: [site, "Page"],
    ...page,
    labels: { "body-format": "Text: format", version: "Version", status: "Status" },
  },
];
