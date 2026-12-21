import { isPlainAddress } from "../../core/lease-calls";
import type { LeaseRead, LeaseWrite } from "../../core/lease-policy";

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

const space = {
  target: "Space",
  link: (url: string) => `https://chat.google.com/room/${target(url)}`,
  // Needs chat.spaces.readonly or chat.spaces; a direct message has no name.
  name: (url: string) => ({
    url: `https://chat.googleapis.com/v1/spaces/${target(url)}`,
    path: ["displayName"],
  }),
};
const spreadsheet = {
  target: "Spreadsheet",
  link: (url: string) => `https://docs.google.com/spreadsheets/d/${target(url)}`,
  // Any scope that reads or writes the spreadsheet covers its title.
  name: (url: string) => ({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${target(url)}?fields=properties.title`,
    path: ["properties", "title"],
  }),
};
const eventId = /^[A-Za-z0-9_-]{1,1024}$/;
const mailId = /^[A-Za-z0-9]{1,64}$/;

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
    action: "Post messages under your name in Google Chat",
    about:
      "Everyone in this Chat space sees the message. A message that mentions someone is refused.",
    places: ["Space"],
    ...space,
    labels: { text: "Text" },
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
    action: "Change cells under your name in Google Sheets",
    about:
      "Everyone with access to the spreadsheet sees the values. The run fills the range shown here. A range of one cell, or one without an end, grows from there: the run can overwrite everything below and to the right of it.",
    places: ["Spreadsheet"],
    ...spreadsheet,
    labels: {
      "data[].range": "Cells",
      "data[].majorDimension": "Filled by",
      "data[].values": "Values",
      "data[].values[]": "Value",
      "data[].values[][]": "Value",
      valueInputOption: "Entered as",
    },
    formatting: { valueInputOption: ["RAW"] },
  },
  {
    method: "POST",
    url: "https://www.googleapis.com/calendar/v3/calendars/{fixed}/events",
    // No eventType: an absence event declines other people's meetings.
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
    action: "Create events in Google Calendar",
    about:
      "Everyone who can see this calendar sees the event. Guests listed here are invited, and Google may mail guests outside Google.",
    places: ["Calendar"],
    labels: {
      summary: "Title",
      description: "Description",
      location: "Place",
      "start.dateTime": "Starts",
      "start.date": "Starts on",
      "start.timeZone": "Start time zone",
      "end.dateTime": "Ends",
      "end.date": "Ends on",
      "end.timeZone": "End time zone",
      "attendees[].email": "Guest",
      "attendees[].optional": "Attendance optional",
      transparency: "Blocks time",
      visibility: "Visibility",
      colorId: "Color",
      recurrence: "Repeats",
      "recurrence[]": "Repeats",
    },
  },
  {
    method: "DELETE",
    url: "https://www.googleapis.com/calendar/v3/calendars/{fixed}/events/{id}",
    ids: eventId,
    keys: [],
    action: "Delete events in Google Calendar",
    about:
      "The event is deleted. If you organise it, it is cancelled for all its guests, and Google may tell them by mail.",
    places: ["Calendar", "Event"],
    any: "any event in this calendar",
  },
  {
    method: "POST",
    url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/{id}/trash",
    ids: mailId,
    // Google: "The request body must be empty."
    keys: [],
    action: "Move mails to the trash in Gmail",
    about: "The mail moves to your trash; only you see it.",
    places: ["Mail"],
    any: "any mail you can open",
  },
];

// Only options Google documents for the address: it may ignore any other, and the read with it.
const paging = { pageToken: "Next page", fields: "Fields" };

/** The common Google reads the confirmation page has a sentence for. */
export const googleLeaseReads: readonly LeaseRead[] = [
  {
    url: "https://sheets.googleapis.com/v4/spreadsheets/{fixed}/values/{id}",
    action: "Read cells in Google Sheets",
    places: ["Spreadsheet", "Cells"],
    any: "any range in this spreadsheet",
    ...spreadsheet,
    labels: {
      majorDimension: "Listed by",
      valueRenderOption: "Values shown as",
      dateTimeRenderOption: "Dates shown as",
      fields: "Fields",
    },
  },
  {
    // The cells come only with includeGridData or a field mask, which an option can set.
    url: "https://sheets.googleapis.com/v4/spreadsheets/{fixed}",
    action: "Read a spreadsheet in Google Sheets, up to all its sheets and cells",
    places: ["Spreadsheet"],
    ...spreadsheet,
    labels: { ranges: "Cells", includeGridData: "With cell contents", fields: "Fields" },
  },
  {
    url: "https://gmail.googleapis.com/gmail/v1/users/me/messages",
    action: "List the mails in your Gmail mailbox, by ID without their text",
    labels: {
      q: "Search",
      labelIds: "Gmail label",
      includeSpamTrash: "With spam and trash",
      maxResults: "Mails per page",
      ...paging,
    },
  },
  {
    url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/{id}",
    ids: mailId,
    action: "Read mails in Gmail, their text included",
    places: ["Mail"],
    any: "any mail in your mailbox",
    labels: { format: "Format", metadataHeaders: "Headers", fields: "Fields" },
  },
  {
    url: "https://www.googleapis.com/calendar/v3/calendars/{fixed}/events",
    action: "Read the events of a calendar in Google Calendar",
    places: ["Calendar"],
    labels: {
      q: "Search",
      timeMin: "From",
      timeMax: "Until",
      singleEvents: "Repeats listed one by one",
      showDeleted: "With deleted events",
      orderBy: "Sorted by",
      timeZone: "Time zone",
      maxResults: "Events per page",
      ...paging,
    },
  },
  {
    url: "https://www.googleapis.com/calendar/v3/calendars/{fixed}/events/{id}",
    ids: eventId,
    action: "Read events in Google Calendar",
    places: ["Calendar", "Event"],
    any: "any event in this calendar",
    labels: { timeZone: "Time zone", fields: "Fields" },
  },
  {
    url: "https://www.googleapis.com/drive/v3/files",
    action: "List your files in Google Drive, those in the trash included",
    labels: {
      q: "Search",
      corpora: "Searched in",
      driveId: "Shared drive",
      includeItemsFromAllDrives: "With shared drives",
      supportsAllDrives: "Supports shared drives",
      orderBy: "Sorted by",
      pageSize: "Files per page",
      ...paging,
    },
  },
  {
    // Long enough for a file's ID, and no word such as generateIds.
    url: "https://www.googleapis.com/drive/v3/files/{id}",
    ids: /^[A-Za-z0-9_-]{20,}$/,
    action: "Read files in Google Drive, their details or their content",
    places: ["File"],
    any: "any file you can open",
    labels: { alt: "Answer", supportsAllDrives: "Supports shared drives", fields: "Fields" },
  },
  {
    url: "https://chat.googleapis.com/v1/spaces/{fixed}/messages",
    action: "Read the messages in Google Chat",
    places: ["Space"],
    ...space,
    labels: {
      filter: "Filter",
      orderBy: "Sorted by",
      showDeleted: "With deleted messages",
      pageSize: "Messages per page",
      ...paging,
    },
  },
];
