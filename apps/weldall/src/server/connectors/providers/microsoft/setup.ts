import { z } from "zod";
import { ConnectorError } from "../../errors";
import type { MicrosoftConfig } from "./config";
import type { ScopeDescriptor } from "../../display";

export const scopeCatalog: ScopeDescriptor[] = [
  {
    id: "openid",
    label: "Identify your Microsoft account",
    description: "Required to verify the account and prevent account switching on reconnect.",
    group: "Identity",
    required: true,
  },
  {
    id: "profile",
    label: "View your basic profile",
    description: "Required to read the account's stable ID and sign-in name.",
    group: "Identity",
    required: true,
  },
  {
    id: "offline_access",
    label: "Keep access while offline",
    description: "Required to renew access without asking you to sign in again.",
    group: "Identity",
    required: true,
  },
  {
    id: "User.Read",
    label: "View your user profile",
    description: "Read your own profile.",
    group: "Identity",
    required: true,
  },
  {
    id: "Files.Read",
    label: "Read your files",
    description: "Read the files in your own OneDrive.",
    group: "Files",
    required: false,
  },
  {
    id: "Files.Read.All",
    label: "Read all files you can access",
    description: "Read all files you can access in OneDrive and SharePoint.",
    group: "Files",
    required: false,
  },
  {
    id: "Files.ReadWrite",
    label: "Read and write your files",
    description: "Read, upload and change the files in your own OneDrive.",
    group: "Files",
    required: false,
  },
  {
    id: "Files.ReadWrite.All",
    label: "Read and write all files you can access",
    description: "Read, upload and change all files you can access in OneDrive and SharePoint.",
    group: "Files",
    required: false,
  },
  {
    id: "Sites.Read.All",
    label: "Read all sites you can access",
    description: "Read documents, lists and pages in all SharePoint sites you can access.",
    group: "SharePoint",
    required: false,
  },
  {
    id: "Sites.Selected",
    label: "Read and write selected sites",
    description:
      "Access only the SharePoint sites an administrator granted to this app, with the role granted per site.",
    group: "SharePoint",
    required: false,
  },
  {
    id: "Mail.Read",
    label: "Read your mail",
    description: "Read messages, folders and attachments in your mailbox.",
    group: "Outlook",
    required: false,
  },
  {
    id: "Mail.ReadWrite",
    label: "Read and draft mail",
    description: "Read mail and create or change drafts. Does not allow sending.",
    group: "Outlook",
    required: false,
  },
  {
    id: "Mail.Send",
    label: "Send mail",
    description: "Send mail, replies and forwards as you. Recipients get them right away.",
    group: "Outlook",
    required: false,
  },
  {
    id: "Calendars.Read",
    label: "View your calendars",
    description: "Read your calendars and their events.",
    group: "Outlook",
    required: false,
  },
  {
    id: "Calendars.ReadWrite",
    label: "Read and edit events",
    description:
      "Read your calendars, and create, change and cancel events. Attendees get invitations and updates right away.",
    group: "Outlook",
    required: false,
  },
  {
    id: "Team.ReadBasic.All",
    label: "View your teams",
    description: "Read the names and descriptions of the teams you belong to.",
    group: "Teams",
    required: false,
  },
  {
    id: "Channel.ReadBasic.All",
    label: "View channels",
    description: "Read the names and descriptions of the channels in your teams.",
    group: "Teams",
    required: false,
  },
  {
    id: "Chat.Read",
    label: "Read your chats",
    description: "Read your 1:1, group and meeting chats and their messages.",
    group: "Teams",
    required: false,
  },
  {
    id: "ChatMessage.Send",
    label: "Send chat messages",
    description:
      "Send messages as you in your 1:1, group and meeting chats. Everyone in the chat gets them right away.",
    group: "Teams",
    required: false,
  },
  {
    id: "ChannelMessage.Read.All",
    label: "Read channel messages",
    description:
      "Read messages and replies in the channels you can access. Requires admin consent.",
    group: "Teams",
    required: false,
  },
  {
    id: "ChannelMessage.Send",
    label: "Post channel messages",
    description:
      "Post messages and replies as you in the channels of your teams. Everyone in the channel sees them right away.",
    group: "Teams",
    required: false,
  },
  {
    id: "OnlineMeetings.Read",
    label: "View your meetings",
    description:
      "Read the details of your Teams meetings, for example to find one by its join link.",
    group: "Meetings",
    required: false,
  },
  {
    id: "OnlineMeetingTranscript.Read.All",
    label: "Read meeting transcripts",
    description:
      "Read the transcripts of the Teams meetings you can access. Needs View your meetings to find a meeting. Requires admin consent.",
    group: "Meetings",
    required: false,
  },
  {
    id: "Tasks.Read",
    label: "Read your tasks",
    description: "Read your Planner plans and tasks and your To Do lists.",
    group: "Tasks",
    required: false,
  },
  {
    id: "Tasks.ReadWrite",
    label: "Read and edit tasks",
    description:
      "Read and change your Planner plans, buckets and tasks, including checklists and links, and your To Do lists and tasks, including shared ones. Planner can notify assignees.",
    group: "Tasks",
    required: false,
  },
];
/** Scopes that let Graph accept changes; any of them makes a connector a write connector. */
export const writeScopes = [
  "Files.ReadWrite",
  "Files.ReadWrite.All",
  "Sites.Selected",
  "Mail.ReadWrite",
  "Mail.Send",
  "Calendars.ReadWrite",
  "ChatMessage.Send",
  "ChannelMessage.Send",
  "Tasks.ReadWrite",
];
export const requiredScopes = scopeCatalog.filter((s) => s.required).map((s) => s.id);
/** Canonicalizes scope sets without aliases or inferred permissions. */
export const canonicalizeScopes = (scopes: readonly string[]) => [...new Set(scopes)].sort();
// Covers the required scopes plus every combinable optional one, with headroom.
export const scopeSetSchema = z
  .array(z.string().min(1).max(160))
  .max(32)
  .transform(canonicalizeScopes);
export const selectionSchema = z.object({ scopes: scopeSetSchema }).strict();

/**
 * Lists offered scopes. All are required because Entra issues every permission consented for the
 * application, so a narrower personal choice could not be honored.
 */
export function listOfferedScopes(config: Pick<MicrosoftConfig, "allowedScopes">) {
  return scopeCatalog
    .filter((s) => s.required || config.allowedScopes.includes(s.id))
    .map((s) => ({ ...s, required: true }));
}
/** Canonical set every connection must select and be granted under the current policy. */
export function listOfferedScopeIds(config: Pick<MicrosoftConfig, "allowedScopes">) {
  return canonicalizeScopes(listOfferedScopes(config).map(({ id }) => id));
}
/** Validates owner consent against the current administrator policy. */
export function validateSelectedScopes({
  config,
  selected,
}: {
  config: Pick<MicrosoftConfig, "allowedScopes">;
  selected: string[];
}) {
  const offered = listOfferedScopeIds(config);
  if (JSON.stringify(canonicalizeScopes(selected)) !== JSON.stringify(offered))
    throw new ConnectorError(
      "invalid_scopes",
      "Approve all permissions this connector offers. Reconnect if they changed.",
    );
  return offered;
}
/** Rejects unknown scopes, an empty offered set, and sets that void the Sites.Selected limit. */
export function validateConnectorScopeConfig(config: MicrosoftConfig) {
  if (config.allowedScopes.some((id) => !scopeCatalog.some((s) => !s.required && s.id === id)))
    throw new ConnectorError("invalid_scopes", "Unknown Microsoft permission.");
  if (!config.allowedScopes.length)
    throw new ConnectorError("invalid_scopes", "Allow at least one API permission.");
  if (
    config.allowedScopes.includes("Sites.Selected") &&
    config.allowedScopes.some((id) =>
      ["Files.Read.All", "Files.ReadWrite.All", "Sites.Read.All"].includes(id),
    )
  )
    throw new ConnectorError(
      "invalid_scopes",
      "Sites.Selected cannot be combined with Files.*.All or Sites.*.All permissions, which reach every site.",
    );
}
