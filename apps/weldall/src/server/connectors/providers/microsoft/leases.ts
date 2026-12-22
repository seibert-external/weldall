import { isPlainAddress } from "../../core/lease-calls";
import { hasFreePlace, type LeaseRead, type LeaseWrite } from "../../core/lease-policy";

const graph = "https://graph.microsoft.com/v1.0";
const recipientLists = ["toRecipients", "ccRecipients", "bccRecipients"];
// Graph also takes from, sender, replyTo, attachments and headers in a message: a sender, a reply
// address or a file the page would not name.
const messageKeys = ["subject", "body", "importance", ...recipientLists];

const holdsOnly = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));
// The rule Graph's own types set, so that no member of these holds more than a text.
const texts = (value: unknown, keys: readonly string[]): value is Record<string, string> =>
  holdsOnly(value, keys) && Object.values(value).every((text) => typeof text === "string");
const optionalText = (value: unknown) => value === undefined || typeof value === "string";
const textBody = (value: unknown) =>
  value === undefined ||
  (texts(value, ["contentType", "content"]) && Object.keys(value).length === 2);
const time = (value: unknown) => value === undefined || texts(value, ["dateTime", "timeZone"]);

/**
 * The page shows each recipient or guest as text: only one plain address reads as the person
 * Microsoft writes to, and no name beside it can read like another address.
 */
const addressed = (
  list: unknown,
  beside: readonly string[] = [],
): list is Record<string, unknown>[] =>
  Array.isArray(list) &&
  list.every(
    (entry) =>
      holdsOnly(entry, ["emailAddress", ...beside]) &&
      holdsOnly(entry.emailAddress, ["address"]) &&
      isPlainAddress(entry.emailAddress.address),
  );

function checkMail({ message, saveToSentItems }: Record<string, unknown>) {
  if (saveToSentItems !== undefined && saveToSentItems !== true)
    return "saveToSentItems may only be true.";
  if (message === undefined) return "a mail needs a message.";
  if (!holdsOnly(message, messageKeys)) return `message holds only ${messageKeys.join(", ")}.`;
  if (!optionalText(message.subject)) return "message.subject is a text.";
  if (!optionalText(message.importance)) return "message.importance is a text.";
  if (!textBody(message.body)) return "message.body holds contentType and content, each a text.";
  let count = 0;
  for (const key of recipientLists) {
    const list = message[key];
    if (list === undefined) continue;
    if (!addressed(list))
      return `each ${key}[] is an emailAddress with one plain ASCII address and nothing else.`;
    count += list.length;
  }
  return count ? undefined : "a mail names at least one recipient.";
}

function checkEvent({ attendees, location, body, subject, start, end }: Record<string, unknown>) {
  // A guest of type resource books a room.
  if (
    attendees !== undefined &&
    !(
      addressed(attendees, ["type"]) &&
      attendees.every(
        ({ type }) => type === undefined || type === "required" || type === "optional",
      )
    )
  )
    return "each attendees[] is an emailAddress with one plain ASCII address and at most type, required or optional.";
  // A place's mail address invites a room; its name alone names nobody, so it may be computed.
  if (location !== undefined && !(texts(location, ["displayName"]) && "displayName" in location))
    return "location holds only displayName, a text.";
  if (!optionalText(subject)) return "subject is a text.";
  if (!textBody(body)) return "body holds contentType and content, each a text.";
  if (!time(start)) return "start holds only dateTime and timeZone, each a text.";
  if (!time(end)) return "end holds only dateTime and timeZone, each a text.";
  return undefined;
}

/**
 * A mention needs `mentions`, an attachment `attachments` or `hostedContents`; the body takes
 * none of them. `text` keeps markup in the content from showing as formatting, a link or an image,
 * and `html` with no tag but `<br>` adds only line breaks.
 */
function checkTeamsMessage({ body }: Record<string, unknown>) {
  if (!holdsOnly(body, ["contentType", "content"]) || Object.keys(body).length !== 2)
    return "body holds exactly contentType and content.";
  if (body.contentType !== "text" && body.contentType !== "html")
    return 'body.contentType is "text" or "html", written in the file.';
  if (typeof body.content !== "string") return "body.content is a text.";
  // Also in an expression: the check cannot tell a template from a run, and a computed place
  // takes any text at run time, so skipping expression-shaped text would pass `${<a href=...>}`.
  // A numbered reference could spell a fixed text the page does not show as readable, so `&`
  // starts only a reference jq's @html writes; jq writes the apostrophe as &apos; since 1.8 and
  // as &#39; before, so both are taken.
  if (
    body.contentType === "html" &&
    (body.content.replaceAll("<br>", "").includes("<") ||
      /&(?!(lt|gt|amp|quot|apos|#39);)/.test(body.content))
  )
    return "with html, body.content holds no < other than in <br> and no & other than in &lt; &gt; &amp; &quot; &apos; &#39;; escape computed text, as jq's @html does.";
  return undefined;
}

/** The id at a place of the address, decoded once; each link encodes it again for its place. */
const idAt = (url: string, index: number) =>
  decodeURIComponent(new URL(url).pathname.split("/")[index]!);

const chatLink = (url: string) => {
  // Microsoft documents the link with : and @ as they are.
  const segment = encodeURIComponent(idAt(url, 3)).replaceAll("%3A", ":").replaceAll("%40", "@");
  return `https://teams.microsoft.com/l/chat/${segment}/conversations`;
};

// The word channel stands where Teams expects the channel's name, which Teams ignores.
const channelLink = (url: string) =>
  `https://teams.microsoft.com/l/channel/${encodeURIComponent(idAt(url, 5))}/channel?groupId=${encodeURIComponent(idAt(url, 3))}`;

const channel = {
  target: "Channel",
  link: channelLink,
  // Needs Channel.ReadBasic.All.
  name: (url: string) => ({ url: url.replace(/\/messages$/, ""), path: ["displayName"] }),
};
// Every team has a channel of the same name, such as General: the ID tells them apart.
const team = "Team ID";

// The page shows an address, not the members of a group or the room it may stand for.
const behind =
  "An address can stand for a group or a room; this page cannot show who is behind it.";

const messageLabels = { "body.content": "Text", "body.contentType": "Text: format" };

/** In a Graph read a `*` can also select a function, such as search under a drive item. */
export const microsoftReadAny =
  "any one part of the address the automation computes: a collection's name, an ID or a function such as search(q='x'), but never delta, a part that begins with $ or delta(, or a type cast such as microsoft.graph.user";

// A person column and a lookup column take the number of a person or of an entry of another list
// under `<Column>LookupId`; computed, a run would choose whom the entry names. Graph does not
// document whether column names are case-sensitive, so any letter case counts.
const LOOKUP_COLUMN = /lookupid$/i;

function fixedLookups(columns: Record<string, unknown>, path: string): string | undefined {
  const name = Object.keys(columns).find(
    (column) => LOOKUP_COLUMN.test(column) && hasFreePlace(columns[column]),
  );
  return name === undefined
    ? undefined
    : `${path}${name} must be fixed in the file, not a placeholder.`;
}

function checkNewEntry({ fields }: Record<string, unknown>): string | undefined {
  if (typeof fields !== "object" || fields === null || Array.isArray(fields))
    return "the body needs fields, a map of columns.";
  return fixedLookups(fields as Record<string, unknown>, "fields.");
}

// The address up to the list or the file: it cuts after eight segments, so a rule whose list or file
// sits at another depth, or whose site id is not one segment, needs its own cut.
const targetOf = (url: string) => url.split("/", 8).join("/");
const named = (target: string, field: string) => ({
  target,
  name: (url: string) => ({ url: targetOf(url), path: [field] }),
});
const sharePointList = named("List", "displayName");
const workbook = named("Workbook", "name");

// Excel reads a text that starts with +, - or = as a formula, as Google does without RAW, and one
// that starts with @ too (it stores it as a formula). A number is no text, so -5 passes.
const formula = (value: unknown): boolean =>
  typeof value === "string"
    ? /^[=+\-@]/.test(value)
    : typeof value === "object" && value !== null && Object.values(value).some(formula);

function checkRows({ values }: Record<string, unknown>): string | undefined {
  if (values === undefined) return "the body needs values, a list of rows.";
  if (formula(values))
    return "a text in values must not start with =, +, - or @: Excel reads it as a formula.";
  return undefined;
}

/** The Microsoft 365 writes a person can confirm for an automation. */
export const microsoftLeaseWrites: readonly LeaseWrite[] = [
  {
    method: "POST",
    url: `${graph}/me/sendMail`,
    keys: ["message", "saveToSentItems"],
    fixed: ["message.toRecipients", "message.ccRecipients", "message.bccRecipients"],
    check: checkMail,
    action: "Send mails from you in Outlook",
    labels: {
      "message.toRecipients[].emailAddress.address": "To",
      "message.ccRecipients[].emailAddress.address": "Cc",
      "message.bccRecipients[].emailAddress.address": "Bcc, hidden from the others",
      "message.subject": "Subject",
      "message.body.content": "Text",
      "message.body.contentType": "Text: format",
      "message.importance": "Importance",
      saveToSentItems: "Copy in your sent items",
    },
    // Graph takes either spelling.
    formatting: { "message.body.contentType": ["text", "Text"] },
    about: `The mail is sent from you to the recipients shown here; a copy is kept in your sent items. ${behind}`,
  },
  {
    method: "POST",
    // Only the person's own calendar: a calendar shared with them can belong to someone else.
    url: `${graph}/me/events`,
    // No online meeting, series or organizer: each would reach people or places the page does not name.
    keys: [
      "subject",
      "body",
      "start",
      "end",
      "location",
      "attendees",
      "isAllDay",
      "showAs",
      "sensitivity",
      "isReminderOn",
      "reminderMinutesBeforeStart",
    ],
    // Graph invites every guest by mail and cannot be told not to, so guests stand in the file.
    fixed: ["attendees"],
    check: checkEvent,
    action: "Create events in your Outlook calendar",
    labels: {
      subject: "Title",
      "body.content": "Text",
      "body.contentType": "Text: format",
      "start.dateTime": "Starts",
      "start.timeZone": "Start time zone",
      "end.dateTime": "Ends",
      "end.timeZone": "End time zone",
      "location.displayName": "Place",
      "attendees[].emailAddress.address": "Guest",
      "attendees[].type": "Attendance",
      isAllDay: "All day",
      showAs: "Shown as",
      sensitivity: "Sensitivity",
      isReminderOn: "Reminder",
      reminderMinutesBeforeStart: "Reminder, minutes before",
    },
    formatting: { "body.contentType": ["text", "Text"] },
    about: `The event is created in your calendar; people with access to your calendar may see it. Guests named here are invited by mail at once. ${behind}`,
  },
  {
    method: "POST",
    url: `${graph}/teams/{fixed}/channels/{fixed}/messages`,
    keys: ["body"],
    check: checkTeamsMessage,
    action: "Post messages under your name in Microsoft Teams",
    places: [team, "Channel"],
    ...channel,
    labels: messageLabels,
    formatting: { "body.contentType": ["text"] },
    about:
      "Everyone in the channel sees the message, also who joins later. A channel can be shared with people outside your organization. Apps and workflows that read this channel receive it too. The message is text with line breaks at most: the automation cannot add formatting, a link or image tag, a mention or an attachment.",
  },
  {
    method: "POST",
    url: `${graph}/chats/{fixed}/messages`,
    keys: ["body"],
    check: checkTeamsMessage,
    action: "Send messages under your name in a Microsoft Teams chat",
    places: ["Chat"],
    target: "Chat",
    labels: messageLabels,
    formatting: { "body.contentType": ["text"] },
    about:
      "Everyone in this chat gets the message from you, and people added later may see it; a chat with one person is a direct message to them. A chat can include people outside your organization. Apps and workflows that read this chat receive it too. The message is text with line breaks at most: the automation cannot add formatting, a link or image tag, a mention or an attachment.",
    link: chatLink,
  },
  {
    method: "POST",
    url: `${graph}/sites/{fixed}/lists/{fixed}/items`,
    keys: ["fields"],
    check: checkNewEntry,
    action: "Add entries to a SharePoint list",
    places: ["Site", "List"],
    ...sharePointList,
    about:
      "Each entry is added under your name. Everyone who can see the list sees it; alerts and flows on the list may notify people.",
  },
  {
    method: "PATCH",
    url: `${graph}/sites/{fixed}/lists/{fixed}/items/{id}/fields`,
    ids: /^[1-9][0-9]{0,9}$/,
    // Graph takes the columns at the top of the body (a fieldValueSet): no list of keys can know them.
    keys: "named in the file",
    check: (body) => fixedLookups(body, ""),
    action: "Change entries in a SharePoint list",
    places: ["Site", "List", "Entry"],
    any: "any entry in this list",
    ...sharePointList,
    about:
      "Only the fields shown here change, under your name; the entry's other fields stay as they are. Everyone who can see the list sees the change; alerts and flows on the list may notify people.",
  },
  {
    method: "POST",
    // One form of address: /drives/{drive}/items/{item} serves OneDrive and sites alike.
    url: `${graph}/drives/{fixed}/items/{fixed}/workbook/tables/{fixed}/rows/add`,
    // No index: rows go at the end, where they move no other row.
    keys: ["values"],
    lists: ["values"],
    check: checkRows,
    action: "Add rows to a table in an Excel workbook",
    places: ["Drive ID", "Workbook", "Table"],
    ...workbook,
    labels: { values: "Rows", "values[]": "Row", "values[][]": "Cell" },
    about:
      "Rows are added at the end of this table. Everyone who can open the workbook sees them; formulas and charts that use the table update. A text that starts with =, +, - or @ is refused, so the automation writes values, never a formula.",
  },
];

const list = { $select: "Fields", $expand: "Also reads", $orderby: "Sorted by" };
const odata = {
  $filter: "Filter",
  ...list,
  $top: "Entries per page",
  $skip: "Entries skipped",
  $skiptoken: "Next page",
};
// An Exchange ID: longer than any of Graph's words in its place, such as delta.
const itemId = /^[A-Za-z0-9_=-]{16,}$/;

/**
 * The common Microsoft 365 reads the confirmation page has a sentence for. An option has a label
 * only where Microsoft documents it for the address, since Graph ignores one it does not know; a
 * page size or page token may be ignored without widening the read.
 */
export const microsoftLeaseReads: readonly LeaseRead[] = [
  {
    url: `${graph}/me/messages`,
    action:
      "Read the mails in your Outlook mailbox, also deleted ones unless the search or filter leaves them out",
    labels: { $search: "Search", ...odata },
  },
  {
    url: `${graph}/me/messages/{id}`,
    ids: itemId,
    action: "Read mails in Outlook, their text included",
    places: ["Mail"],
    any: "any mail in your mailbox",
    labels: { $select: "Fields", $expand: "Also reads" },
  },
  {
    url: `${graph}/me/events`,
    action: "Read the events in your Outlook calendar",
    labels: odata,
  },
  {
    url: `${graph}/me/calendarView`,
    action: "Read the events of a time span in your Outlook calendar",
    labels: {
      startDateTime: "From",
      endDateTime: "Until",
      $select: "Fields",
      $top: "Entries per page",
      $skip: "Entries skipped",
    },
  },
  {
    url: `${graph}/sites/{fixed}/lists/{fixed}/items`,
    action: "Read the entries of a SharePoint list",
    places: ["Site", "List"],
    labels: {
      $filter: "Filter",
      $expand: "Also reads",
      $top: "Entries per page",
      $skiptoken: "Next page",
    },
  },
  {
    url: `${graph}/drives/{fixed}/items/{fixed}/children`,
    action: "List the files in a folder in OneDrive or SharePoint",
    places: ["Drive ID", "Folder ID"],
    labels: { ...list, $top: "Entries per page", $skiptoken: "Next page" },
  },
  {
    url: `${graph}/drives/{fixed}/items/{fixed}/content`,
    action: "Read the content of a file in OneDrive or SharePoint",
    places: ["Drive ID", "File ID"],
  },
  {
    url: `${graph}/teams/{fixed}/channels/{fixed}/messages`,
    action: "Read the messages in a Microsoft Teams channel",
    places: [team, "Channel"],
    ...channel,
    labels: { $top: "Messages per page", $expand: "Also reads", $skiptoken: "Next page" },
  },
];
