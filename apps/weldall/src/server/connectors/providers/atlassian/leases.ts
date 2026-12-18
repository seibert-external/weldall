import type { LeasePolicy, LeaseWrite } from "../../core/lease-policy";

const jira = "https://api.atlassian.com/ex/jira/{fixed}/rest/api";
const pages = "https://api.atlassian.com/ex/confluence/{fixed}/wiki/api/v2/pages";

// An issue key or a numeric id, so that Jira's words beside them (bulk, picker, createmeta,
// archive, properties, ...) never stand where an issue does.
const issueId = /^([A-Z][A-Z0-9_]*-[1-9][0-9]*|[1-9][0-9]*)$/;

// `[~accountid:...]` in wiki markup, `<ri:user` with any attribute in Confluence's storage format,
// and an ADF node of type mention at any depth, whose id may name a team as well as a person.
const mentionText = /\[~|<ri:user/i;
const hasMention = (value: unknown): boolean =>
  typeof value === "string"
    ? mentionText.test(value)
    : typeof value === "object" &&
      value !== null &&
      ((value as { type?: unknown }).type === "mention" || Object.values(value).some(hasMention));

const watchers = "Watchers of the issue are notified.";

// `update` sets what `fields` sets, the assignee and a comment included, in any spelling of a
// person: it stays fixed as a whole.
const jiraWrites = (version: 2 | 3): LeaseWrite[] => [
  {
    method: "POST",
    url: `${jira}/${version}/issue`,
    keys: ["fields", "update"],
    fixed: ["fields.project", "fields.issuetype", "fields.assignee", "fields.reporter", "update"],
    mentions: true,
    about:
      "Everyone who can see the project sees the issue, created under your name. Jira tells its watchers and the people the project's notification settings name.",
  },
  {
    method: "POST",
    url: `${jira}/${version}/issue/{id}/comment`,
    ids: issueId,
    keys: ["body", "visibility", "properties"],
    fixed: ["visibility"],
    mentions: true,
    // A comment made through this API is public on a service desk request.
    about: `${watchers} On a service desk request the customer sees the comment.`,
    any: "any issue you can see",
  },
  {
    method: "POST",
    url: `${jira}/${version}/issue/{id}/transitions`,
    ids: issueId,
    keys: ["transition", "fields", "update"],
    fixed: ["transition", "fields.assignee", "update"],
    mentions: true,
    about: `The issue moves on in its workflow as shown below, under your name. ${watchers}`,
    any: "any issue you can see",
  },
  {
    method: "PUT",
    url: `${jira}/${version}/issue/{id}`,
    ids: issueId,
    keys: ["fields", "update"],
    fixed: ["fields.assignee", "fields.reporter", "fields.project", "fields.issuetype", "update"],
    mentions: true,
    about: `The fields shown below change, under your name. ${watchers}`,
    any: "any issue you can see",
  },
];

/** The Jira and Confluence writes a person can confirm for an automation. */
export const atlassianLeasePolicy: LeasePolicy = {
  writes: [
    ...jiraWrites(2),
    ...jiraWrites(3),
    {
      method: "POST",
      url: pages,
      // Storage format is text the mention rule reads; atlas_doc_format carries ADF as a string.
      required: { "body.representation": "storage" },
      keys: ["spaceId", "status", "title", "parentId", "body"],
      fixed: ["spaceId", "parentId", "status"],
      mentions: true,
      about: "Everyone who can see the space sees the page, created under your name.",
    },
    {
      method: "PUT",
      url: `${pages}/{fixed}`,
      required: { "body.representation": "storage" },
      keys: ["id", "status", "title", "spaceId", "parentId", "ownerId", "body", "version"],
      // parentId moves the page, ownerId hands it to someone else, status restores a trashed page.
      fixed: ["id", "spaceId", "ownerId", "parentId", "status"],
      mentions: true,
      about:
        "Everyone who can see the page sees the new version, saved under your name. People who watch the page are told about it.",
    },
  ],
  hasMention,
};
