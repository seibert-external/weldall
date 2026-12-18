import { isPlainAddress } from "../../core/lease-calls";
import type { LeaseWrite } from "../../core/lease-policy";

/** The fixed space or spreadsheet: the segment after `/v1/spaces/` or `/v4/spreadsheets/`. */
const target = (url: string) => new URL(url).pathname.split("/")[3];

// `<users/...>` and Google's tag form `<chat-user ...>` notify someone the file does not name,
// `<users/all>` the whole space.
const mention = /<users\/|<chat-user/i;
const hasMention = (value: unknown): boolean =>
  typeof value === "string"
    ? mention.test(value)
    : typeof value === "object" && value !== null && Object.values(value).some(hasMention);

/**
 * The page shows each guest as text: only one plain address reads as the guest Google invites, and
 * no name beside it can read like another address.
 */
function checkGuests(attendees: unknown) {
  if (attendees === undefined) return undefined;
  if (!Array.isArray(attendees)) return "attendees is a list of guests.";
  for (const guest of attendees) {
    if (typeof guest !== "object" || guest === null || !isPlainAddress(guest.email))
      return "each attendees[].email must be one plain ASCII mail address.";
    const extra = Object.keys(guest).find((key) => !["email", "optional"].includes(key));
    if (extra !== undefined) return `an attendee does not take ${JSON.stringify(extra)}.`;
  }
  return undefined;
}

/** The Google writes a person can confirm for an automation. */
export const googleLeaseWrites: readonly LeaseWrite[] = [
  {
    method: "POST",
    url: "https://chat.googleapis.com/v1/spaces/{fixed}/messages",
    // Under a person's sign-in Google documents a message as text only; other fields point
    // elsewhere (a thread, a message quoted from another space, a private viewer) or change how
    // the text is read.
    keys: ["text"],
    check: (body) => (hasMention(body) ? "The body holds a mention." : undefined),
    about:
      "Everyone in this Chat space sees the message, posted under your name. A message that mentions someone is refused.",
    link: (url) => `https://chat.google.com/room/${target(url)}`,
  },
  {
    method: "POST",
    url: "https://sheets.googleapis.com/v4/spreadsheets/{fixed}/values:batchUpdate",
    keys: ["valueInputOption", "data"],
    fixed: ["data[].range"],
    lists: ["data[].values"],
    // RAW keeps a value from becoming a formula.
    check: (body) =>
      Object.hasOwn(body, "valueInputOption") && body.valueInputOption === "RAW"
        ? undefined
        : 'the body must set valueInputOption to "RAW".',
    // A range of one cell takes as many rows and columns as the values hold.
    about:
      "Everyone with access to the spreadsheet sees the values, changed under your name. The run fills the range shown below. A range of one cell, or one without an end, grows from there: the run can overwrite everything below and to the right of it.",
    link: (url) => `https://docs.google.com/spreadsheets/d/${target(url)}`,
  },
  {
    method: "POST",
    url: "https://www.googleapis.com/calendar/v3/calendars/{fixed}/events",
    // No eventType: an absence event declines other people's meetings. A list of what is
    // allowed needs no knowledge of a second spelling.
    keys: [
      "summary",
      "description",
      "location",
      "start",
      "end",
      "attendees",
      "reminders",
      "transparency",
      "visibility",
      "colorId",
      "recurrence",
    ],
    // Attendees get an invitation, so they stand in the file like mail recipients.
    fixed: ["attendees"],
    check: ({ attendees }) => checkGuests(attendees),
    about:
      "Everyone who can see this calendar sees the event. Guests listed below are invited, and Google may mail guests outside Google.",
  },
  {
    method: "DELETE",
    url: "https://www.googleapis.com/calendar/v3/calendars/{fixed}/events/{id}",
    ids: /^[A-Za-z0-9_-]{1,1024}$/,
    keys: [],
    about:
      "The event is deleted. If you organise it, it is cancelled for all its guests, and Google may tell them by mail.",
    any: "any event in this calendar",
  },
  {
    method: "POST",
    url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/{id}/trash",
    ids: /^[A-Za-z0-9]{1,64}$/,
    // Google: "The request body must be empty."
    keys: [],
    about: "The mail moves to your trash; only you see it.",
    any: "any mail you can open",
  },
];
