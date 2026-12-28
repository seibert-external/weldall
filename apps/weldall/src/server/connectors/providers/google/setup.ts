import { z } from "zod";
import { ConnectorError } from "../../errors";
import type { GoogleConfig } from "./config";
import type { ScopeDescriptor } from "../../display";
const google = "https://www.googleapis.com/auth/";
export const scopeCatalog: ScopeDescriptor[] = [
  {
    id: "openid",
    label: "Identify your Google account",
    description: "Required to verify the account and prevent account switching on reconnect.",
    group: "Identity",
    required: true,
  },
  {
    id: `${google}userinfo.email`,
    label: "View your email address",
    description: "Required to display the verified account associated with this connection.",
    group: "Identity",
    required: true,
  },
  {
    id: `${google}gmail.readonly`,
    label: "Read your mail",
    description: "Read messages, threads, labels and attachments.",
    group: "Gmail",
    required: false,
  },
  {
    id: `${google}gmail.send`,
    label: "Send mail",
    description: "Send mail as your Google account.",
    group: "Gmail",
    required: false,
  },
  {
    id: `${google}gmail.modify`,
    label: "Read and modify mail",
    description:
      "Allows all operations Google authorizes with this scope, including reading and sending mail.",
    group: "Gmail",
    required: false,
  },
  {
    id: `${google}calendar.readonly`,
    label: "View calendars",
    description: "Read calendars and their events.",
    group: "Calendar",
    required: false,
  },
  {
    id: `${google}calendar.events`,
    label: "Read and edit events",
    description: "Read, create, update and delete calendar events.",
    group: "Calendar",
    required: false,
  },
  {
    id: `${google}calendar`,
    label: "Manage calendars and events",
    description:
      "Allows all calendar operations Google authorizes, including operations covered by narrower permissions.",
    group: "Calendar",
    required: false,
  },
  {
    id: `${google}bigquery.readonly`,
    label: "View BigQuery data",
    description: "View data and metadata in Google BigQuery, including running read-only queries.",
    group: "BigQuery",
    required: false,
  },
  {
    id: `${google}bigquery.insertdata`,
    label: "Insert BigQuery data",
    description: "Insert rows into Google BigQuery tables.",
    group: "BigQuery",
    required: false,
  },
  {
    id: `${google}bigquery`,
    label: "Manage BigQuery data",
    description: "View and manage data in Google BigQuery.",
    group: "BigQuery",
    required: false,
  },
  {
    id: `${google}drive.file`,
    label: "Create and copy Drive files",
    description:
      "Create Drive files, and change, share or delete only the files created with this app, not the rest of your Drive.",
    group: "Drive",
    required: false,
  },
  {
    id: `${google}drive.readonly`,
    label: "View your Drive files",
    description:
      "List, read and download all files in your Drive, including files shared with you.",
    group: "Drive",
    required: false,
  },
  {
    id: `${google}spreadsheets`,
    label: "Read and edit spreadsheets",
    description: "Read, create and change all Google Sheets spreadsheets you can access.",
    group: "Sheets",
    required: false,
  },
  {
    id: `${google}documents`,
    label: "Read and edit documents",
    description: "Read, create and change all Google Docs documents you can access.",
    group: "Docs",
    required: false,
  },
  {
    id: `${google}presentations`,
    label: "Read and edit presentations",
    description: "Read, create and change all Google Slides presentations you can access.",
    group: "Slides",
    required: false,
  },
  {
    id: `${google}forms.body`,
    label: "Read and edit forms",
    description:
      "Read, create and change all Google Forms forms you can access, without their responses.",
    group: "Forms",
    required: false,
  },
  {
    id: `${google}forms.responses.readonly`,
    label: "Read form responses",
    description: "Read all responses to the Google Forms forms you can access.",
    group: "Forms",
    required: false,
  },
  {
    id: `${google}chat.spaces.readonly`,
    label: "View your Chat spaces",
    description: "List and view the Google Chat spaces and conversations you are in.",
    group: "Chat",
    required: false,
  },
  {
    id: `${google}chat.messages.readonly`,
    label: "Read your Chat messages",
    description: "Read messages and reactions in all Google Chat spaces you are in.",
    group: "Chat",
    required: false,
  },
  {
    id: `${google}chat.messages.create`,
    label: "Send Chat messages",
    description: "Send Google Chat messages as you in spaces you are in.",
    group: "Chat",
    required: false,
  },
  {
    id: `${google}adwords`,
    label: "Manage your Google Ads accounts",
    description:
      "View and change all Google Ads accounts you can access. Google offers no read-only Ads permission.",
    group: "Google Ads",
    required: false,
  },
  {
    id: `${google}tasks`,
    label: "Read and edit your tasks",
    description: "Read, create, change and delete your Google Tasks and task lists.",
    group: "Tasks",
    required: false,
  },
  {
    id: `${google}contacts.readonly`,
    label: "View your contacts",
    description: "Read your Google Contacts.",
    group: "Contacts",
    required: false,
  },
  {
    id: `${google}contacts`,
    label: "Read and edit your contacts",
    description: "Read, create, change and permanently delete your Google Contacts.",
    group: "Contacts",
    required: false,
  },
];
export const requiredScopes = scopeCatalog.filter((s) => s.required).map((s) => s.id);
/** Canonicalizes scope sets without aliases or inferred permissions. */
export const canonicalizeScopes = (scopes: readonly string[]) => [...new Set(scopes)].sort();
// Covers every scope in the catalog, with headroom.
export const scopeSetSchema = z
  .array(z.string().min(1).max(160))
  .max(32)
  .transform(canonicalizeScopes);
export const selectionSchema = z.object({ scopes: scopeSetSchema }).strict();
export type GoogleSelection = z.infer<typeof selectionSchema>;

/** Lists offered scopes; groups are display labels only. */
export function listAvailableScopes(config: Pick<GoogleConfig, "allowedScopes">) {
  return scopeCatalog.filter((s) => s.required || config.allowedScopes.includes(s.id));
}
/** Validates owner consent against the current administrator policy. */
export function validateSelectedScopes({
  config,
  selected,
}: {
  config: Pick<GoogleConfig, "allowedScopes">;
  selected: string[];
}) {
  const ids = new Set(listAvailableScopes(config).map((scope) => scope.id));
  if (selected.some((s) => !ids.has(s)) || requiredScopes.some((s) => !selected.includes(s)))
    throw new ConnectorError(
      "invalid_scopes",
      "Select the required identity permissions and only administrator-allowed permissions.",
    );
  if (!selected.some((scope) => !requiredScopes.includes(scope)))
    throw new ConnectorError("invalid_scopes", "Select at least one API permission.");
  return canonicalizeScopes(selected);
}
/** Rejects unknown scopes and defaults outside the administrator's offered set. */
export function validateConnectorScopeConfig(config: GoogleConfig) {
  if (
    config.allowedScopes.some((id) => !scopeCatalog.some((s) => !s.required && s.id === id)) ||
    config.defaultScopes.some((s) => !config.allowedScopes.includes(s))
  )
    throw new ConnectorError(
      "invalid_scopes",
      "Unknown Google scope or default scope not allowed.",
    );
  if (!config.allowedScopes.length)
    throw new ConnectorError("invalid_scopes", "Allow at least one API permission.");
}
