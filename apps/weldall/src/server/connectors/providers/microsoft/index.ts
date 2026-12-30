import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { ConnectorError, RejectedProviderCredentials } from "../../errors";
import type { ConnectorProvider } from "../../provider";
import { microsoftSecretsSchema, parseMicrosoftConfiguration } from "./config";
import {
  listOfferedScopeIds,
  listOfferedScopes,
  scopeCatalog,
  selectionSchema,
  validateSelectedScopes,
  writeScopes,
} from "./setup";
import {
  buildMicrosoftAuthorizationUrl,
  completeMicrosoftAuthorization,
  credentialsSchema,
  refreshMicrosoftCredentials,
} from "./oauth";
import { parseMicrosoftGrant, validateMicrosoftGrant } from "./credentials";
import { resolveMicrosoftUpstreamUrl } from "./urls";
import { removeDownloadAddresses } from "./responses";
import { leaseRules } from "../../core/lease-policy";
import { microsoftBans } from "./bans";
import { microsoftLeaseReads, microsoftLeaseWrites, microsoftReadAny } from "./leases";

const attemptSchema = z
  .object({ verifier: z.string().min(32), nonce: z.string().min(32) })
  .strict();
/** Generates unpredictable OAuth state, nonce, or PKCE verifier material. */
const generateRandomToken = () => randomBytes(32).toString("base64url");
const buildClient = ({ config, secrets }: { config: unknown; secrets: unknown }) => {
  const { tenantId, clientId } = parseMicrosoftConfiguration(config);
  return { tenantId, clientId, ...microsoftSecretsSchema.parse(secrets) };
};

/** Microsoft owns policy and token shapes; core receives only opaque validated values. */
export const microsoftProvider = {
  type: "microsoft",
  parseConfiguration: parseMicrosoftConfiguration,
  parseSecrets: (value) => microsoftSecretsSchema.parse(value),
  /** Binds existing connections to both the tenant and the application. */
  getConfigurationIdentity(value) {
    const { tenantId, clientId } = parseMicrosoftConfiguration(value);
    return `${tenantId}/${clientId}`;
  },
  /** Offers provider-owned scope descriptions, never executable authorization claims. */
  describeSetup({ config, previousSelection }) {
    const parsed = parseMicrosoftConfiguration(config);
    return {
      scopes: listOfferedScopes(parsed),
      defaultScopes: parsed.allowedScopes,
      ...(previousSelection === undefined
        ? {}
        : { selection: selectionSchema.parse(previousSelection) }),
    };
  },
  /** Projects validated provider state for display without exposing private token material. */
  describeConnection({ selection, grant }) {
    const selectedScopes = selectionSchema.parse(selection).scopes;
    const grantedScopes = [...parseMicrosoftGrant(grant).scopes];
    const displayedScopes = new Set([...selectedScopes, ...grantedScopes]);
    return {
      selectedScopes,
      grantedScopes,
      usage: {
        instructions: [
          "Microsoft Graph base: https://graph.microsoft.com/v1.0/",
          "Download files with /contentStream instead of /content, which redirects to another host and fails.",
          "Follow @odata.nextLink for the next page.",
          ...(grantedScopes.some((scope) => writeScopes.includes(scope))
            ? [
                "Writes are limited to 10 MB per request. DELETE is not supported.",
                ...(grantedScopes.some(
                  (scope) => scope.startsWith("Files.ReadWrite") || scope === "Sites.Selected",
                )
                  ? [
                      "Upload new files with PUT .../items/{parent-id}:/{name}:/content?@microsoft.graph.conflictBehavior=fail so nothing is overwritten.",
                      "Replace a file only with an If-Match header carrying the eTag you read before.",
                    ]
                  : []),
                ...(grantedScopes.includes("Mail.ReadWrite")
                  ? [
                      "Create mail drafts with POST /me/messages or POST /me/messages/{id}/createReply.",
                    ]
                  : []),
                grantedScopes.includes("Mail.Send")
                  ? "Send mail with POST /me/sendMail or a draft with POST /me/messages/{id}/send; answer with POST /me/messages/{id}/reply, /replyAll or /forward. Recipients get it right away."
                  : "Sending mail is not supported.",
                ...(grantedScopes.includes("Calendars.ReadWrite")
                  ? [
                      "Create events with POST /me/events and change them with PATCH /me/events/{id}; attendees get invitations and updates right away.",
                      "Cancel an event you organize with POST /me/events/{id}/cancel; answer invitations with POST /me/events/{id}/accept, /tentativelyAccept or /decline.",
                    ]
                  : []),
                ...(grantedScopes.includes("ChannelMessage.Send")
                  ? [
                      "Post to a channel with POST /teams/{team-id}/channels/{channel-id}/messages, reply with POST .../messages/{message-id}/replies; everyone in the channel sees it right away.",
                    ]
                  : []),
                ...(grantedScopes.includes("ChatMessage.Send")
                  ? [
                      "Send to a chat with POST /chats/{chat-id}/messages; everyone in the chat gets it right away.",
                    ]
                  : []),
                ...(grantedScopes.includes("Tasks.ReadWrite")
                  ? [
                      "Create Planner tasks with POST /planner/tasks (planId, title, optional bucketId and assignments); Planner can notify assignees.",
                      "Change a Planner task with PATCH /planner/tasks/{id}, or its description and checklist with PATCH /planner/tasks/{id}/details; each needs an If-Match header carrying the @odata.etag of that resource, read with GET on the same URL.",
                    ]
                  : []),
              ]
            : ["This connection is read-only: only GET, HEAD and POST /v1.0/search/query."]),
          ...(scopeCatalog.some(
            ({ id, group }) =>
              group === "Teams" && !writeScopes.includes(id) && grantedScopes.includes(id),
          )
            ? [
                "Teams: GET /me/joinedTeams, /teams/{team-id}/channels, /me/chats, /chats/{chat-id}/messages, /teams/{team-id}/channels/{channel-id}/messages?$expand=replies.",
                "Teams messages: $top at most 50; write spaces in $filter and $orderby as %20; filter chat messages by lastModifiedDateTime gt {time}.",
                'Search Teams messages with POST /v1.0/search/query and entityTypes ["chatMessage"] only.',
              ]
            : []),
          ...(scopeCatalog.some(
            ({ id, group }) => group === "Meetings" && grantedScopes.includes(id),
          )
            ? [
                "Meetings: find a Teams meeting by its join link (onlineMeeting.joinUrl of a calendar event) with GET /me/onlineMeetings?$filter=JoinWebUrl%20eq%20'{URL-encoded join link}'.",
                "Transcripts: GET /me/onlineMeetings/{meeting-id}/transcripts, then .../transcripts/{transcript-id}/content as WebVTT; on 403 SpeakerAttributionNotAllowed send Accept: application/vnd.microsoft.graph.transcript+text.",
              ]
            : []),
          ...(grantedScopes.some((scope) => scope === "Tasks.Read" || scope === "Tasks.ReadWrite")
            ? [
                "Planner: GET /me/planner/tasks, /me/planner/plans, /planner/plans/{plan-id}/tasks, /planner/tasks/{task-id}/details. To Do: GET /me/todo/lists.",
              ]
            : []),
        ],
        examples: [
          { label: "Current user", method: "GET", url: "https://graph.microsoft.com/v1.0/me" },
        ],
      },
      scopeLabels: Object.fromEntries(
        scopeCatalog
          .filter(({ id }) => displayedScopes.has(id))
          .map(({ id, label }) => [id, label]),
      ),
    };
  },
  /** Every connection uses the administrator's full set. */
  buildInitialSelection({ config }) {
    return { scopes: listOfferedScopeIds(parseMicrosoftConfiguration(config)) };
  },
  /** Owner consent covers exactly the administrator's offered set. */
  validateSetupInput({ config, value }) {
    return {
      scopes: validateSelectedScopes({
        config: parseMicrosoftConfiguration(config),
        selected: selectionSchema.parse(value).scopes,
      }),
    };
  },
  /** Binds consent to fresh state, nonce, and PKCE. */
  async beginAuthorization({ config, selection, secrets, callbackUrl }) {
    const parsed = parseMicrosoftConfiguration(config);
    microsoftSecretsSchema.parse(secrets);
    const scopes = validateSelectedScopes({
      config: parsed,
      selected: selectionSchema.parse(selection).scopes,
    });
    const state = generateRandomToken(),
      verifier = generateRandomToken(),
      nonce = generateRandomToken();
    return {
      state,
      attempt: { verifier, nonce },
      url: buildMicrosoftAuthorizationUrl({
        tenantId: parsed.tenantId,
        clientId: parsed.clientId,
        redirectUri: callbackUrl,
        state,
        nonce,
        challenge: createHash("sha256").update(verifier).digest("base64url"),
        selected: scopes,
      }),
    };
  },
  /** Accepts only verified account identity and exact scope equality. */
  async completeAuthorization({ config, secrets, selection, callback, attempt, callbackUrl }) {
    const code = callback.get("code");
    if (!code) throw new ConnectorError("invalid_callback", "Authorization code missing.");
    const result = await completeMicrosoftAuthorization({
      client: buildClient({ config, secrets }),
      input: {
        code,
        redirectUri: callbackUrl,
        ...attemptSchema.parse(attempt),
      },
    });
    try {
      return {
        ...result,
        grant: validateMicrosoftGrant({
          config,
          selection,
          credentials: result.credentials,
          grant: { scopes: result.credentials.grantedScopes },
        }),
      };
    } catch {
      throw new RejectedProviderCredentials({ credentials: result.credentials });
    }
  },
  parseCredentials: (value) => credentialsSchema.parse(value),
  parseGrant: parseMicrosoftGrant,
  needsRefresh: (value) => credentialsSchema.parse(value).expiresAt <= Date.now() + 60_000,
  /** Checks both sides of rotation so neither reduced nor expanded consent becomes executable. */
  async refreshCredentials({ config, secrets, selection, credentials, previousGrant }) {
    validateMicrosoftGrant({ config, selection, credentials, grant: previousGrant });
    const next = await refreshMicrosoftCredentials({
      client: buildClient({ config, secrets }),
      previous: credentialsSchema.parse(credentials),
    });
    try {
      return {
        credentials: next,
        grant: validateMicrosoftGrant({
          config,
          selection,
          credentials: next,
          grant: { scopes: next.grantedScopes },
        }),
      };
    } catch {
      throw new RejectedProviderCredentials({ credentials: next });
    }
  },
  /** Microsoft has no separately discoverable resource binding; local exact reconciliation is sufficient. */
  async ensureGrantCurrent({ config, selection, credentials, previousGrant }) {
    return validateMicrosoftGrant({ config, selection, credentials, grant: previousGrant });
  },
  // Entra has no per-application token revocation; revoking all of a user's sessions is not targeted.
  async disconnectGrant() {
    return { status: "unsupported", remediationUrl: "https://myapps.microsoft.com" };
  },
  /** Rechecks exact consent before restricting the target to Microsoft Graph v1.0. */
  resolveUpstreamUrl({ requestedUrl, method, config, selection, grant }) {
    const parsed = parseMicrosoftConfiguration(config);
    const requested = validateSelectedScopes({
      config: parsed,
      selected: selectionSchema.parse(selection).scopes,
    });
    if (JSON.stringify(requested) !== JSON.stringify(parseMicrosoftGrant(grant).scopes))
      throw new ConnectorError("grant_mismatch", "Provider grant differs from the request.");
    return resolveMicrosoftUpstreamUrl({
      requestedUrl,
      method,
      scopes: requested,
    });
  },
  leases: leaseRules(microsoftLeaseWrites, microsoftLeaseReads, microsoftReadAny),
  bans: microsoftBans,
  /** Only the adapter adds provider authorization; method overrides are removed. */
  buildUpstreamRequest({ credentials, request, signal }) {
    const headers = new Headers(request.headers);
    headers.delete("x-http-method-override");
    headers.set("authorization", `Bearer ${credentialsSchema.parse(credentials).accessToken}`);
    return {
      method: request.method,
      headers,
      ...(request.body === undefined ? {} : { body: Buffer.from(request.body) }),
      redirect: "error",
      signal,
    };
  },
  filterResponse: removeDownloadAddresses,
} satisfies ConnectorProvider;
