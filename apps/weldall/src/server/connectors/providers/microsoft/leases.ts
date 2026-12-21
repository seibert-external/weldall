import { isPlainAddress } from "../../core/lease-calls";
import type { LeaseWrite } from "../../core/lease-policy";

const graph = "https://graph.microsoft.com/v1.0";
const recipientLists = ["toRecipients", "ccRecipients", "bccRecipients"];
// Graph also takes from, sender, replyTo, attachments and headers in a message: a sender, a reply
// address or a file the page would not name.
const messageKeys = ["subject", "body", "importance", ...recipientLists];

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const holdsOnly = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  isMap(value) && Object.keys(value).every((key) => keys.includes(key));

/**
 * The page shows each recipient or guest as text: only one plain address reads as the person
 * Microsoft writes to, and no name beside it can read like another address.
 */
const isAddressed = (entry: unknown, beside: readonly string[] = []) =>
  holdsOnly(entry, ["emailAddress", ...beside]) &&
  holdsOnly(entry.emailAddress, ["address"]) &&
  isPlainAddress(entry.emailAddress.address);

function checkMail(body: Record<string, unknown>) {
  // A mail sent in the person's name keeps its copy in their Sent Items.
  if (Object.hasOwn(body, "saveToSentItems") && body.saveToSentItems !== true)
    return "saveToSentItems may only be true.";
  const { message } = body;
  if (!isMap(message)) return "message is a map.";
  const extra = Object.keys(message).find((key) => !messageKeys.includes(key));
  if (extra !== undefined) return `message does not take ${JSON.stringify(extra)}.`;
  if (message.body !== undefined && !holdsOnly(message.body, ["contentType", "content"]))
    return "message.body takes only contentType and content.";
  let count = 0;
  for (const key of recipientLists) {
    const list = message[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `${key} is a list.`;
    if (!list.every((entry) => isAddressed(entry)))
      return `each ${key}[] is an emailAddress with one plain ASCII address and nothing else.`;
    count += list.length;
  }
  return count ? undefined : "a mail names at least one recipient.";
}

function checkEvent({ attendees, location, body }: Record<string, unknown>) {
  if (attendees !== undefined) {
    if (!Array.isArray(attendees)) return "attendees is a list.";
    // A guest of type resource books a room.
    if (
      !attendees.every(
        (guest) =>
          isAddressed(guest, ["type"]) &&
          (!Object.hasOwn(guest, "type") || ["required", "optional"].includes(guest.type)),
      )
    )
      return "each attendees[] is an emailAddress with one plain ASCII address and at most type, required or optional.";
  }
  // A place's mail address invites a room; its name alone names nobody, so it may be computed.
  if (location !== undefined && !holdsOnly(location, ["displayName"]))
    return "location takes only displayName.";
  if (body !== undefined && !holdsOnly(body, ["contentType", "content"]))
    return "body takes only contentType and content.";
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
    about: "The recipients below get the mail from you; a copy lies in your sent items.",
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
    about: "The event stands in your calendar. The guests below are invited by mail at once.",
  },
];
