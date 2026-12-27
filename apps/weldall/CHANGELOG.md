# @weldall/weldall

## 0.34.1

### Patch Changes

- ba204af: The token and revocation endpoints stop reading a form as soon as it exceeds 64 KB, also when the request declares no length.
- fe42cf6: Refreshing a CLI session is more robust: a rotated refresh token ends the session only when the request proves possession of the device key, and two simultaneous refreshes no longer sign the user out on other devices.
- b64ed63: The token endpoint accepts a `grant_type` only in its exact spelling. Values with surrounding whitespace now get `unsupported_grant_type`.

## 0.34.0

### Minor Changes

- 57bbb93: ID-JAGs carry the display name of the person in the optional `name` claim, next to the verified email address. Resources can show who an agent works for before that person has ever signed in to them in a browser. Resources with an older SDK ignore the claim.

### Patch Changes

- Updated dependencies [57bbb93]
  - @weldall/sdk@0.22.0

## 0.33.1

### Patch Changes

- 5e08e31: Connecting an account without a signed-in browser now leads to the login and back to the same setup page. The setup and result pages no longer tell people to return to the CLI, since apps open them too.

## 0.33.0

### Minor Changes

- ee47be3: A Microsoft 365 connection lease can allow adding entries to a fixed SharePoint list, changing the columns of its entries with `PATCH`, and adding rows to a fixed Excel table. A column ending in `LookupId` stays fixed, an Excel text that starts with `=`, `+`, `-` or `@` is refused, and the confirmation page names the list and the workbook.

### Patch Changes

- 5c8e562: The start page tells admins that the first Microsoft connection needs a Microsoft admin to approve the shared app for their organization.

## 0.32.0

### Minor Changes

- 9ac5639: The audit log can go to your log collector and to auditors. `WELDALL_AUDIT_STDOUT=true` also writes every audit record to standard output as one JSON line. The new scope `weldall:audit` opens the log at `/audit` without administrator access. The log now records sign-ins, sign-ins that Weldall refuses after the login provider identified the person, and openings of the log itself. Refused connector requests name their cause in `errorCode`, and MCP records carry the email address and correlation ID.

### Patch Changes

- 8661c62: Microsoft 365 connectors remove the download addresses that work without a sign-in (`@microsoft.graph.downloadUrl`, `@content.downloadUrl`) from Graph's answers. Files are read through Weldall with `/contentStream`, as before.

## 0.31.0

### Minor Changes

- 6cc1642: `check-scopes` by `email` now also returns `subject`: the `sub` of the verified Weldall user with that address, or `null` without one, so a backend that stores people by `sub` can recognise them after a login that gave it only an email.

## 0.30.1

### Patch Changes

- 3071218: `/api/auth/oauth2/userinfo` is no longer rate limited per IP address. A company behind one address could use up the shared limit, and new chats then started without Weldall ("HTTP 429: Too many requests").

## 0.30.0

### Minor Changes

- bb082d8: The page that confirms a connection lease says in plain language what the automation may read and write, where, who sees it and until when. It names the spreadsheet, Chat space, Confluence page or Teams channel where the connection may look the name up, and keeps addresses and templates under technical details.

### Patch Changes

- ea59607: Atlassian connections only suggest Confluence and Jira requests that Atlassian accepts with the classic scopes: spaces and page content come from Confluence search, and the Jira example query is bounded to the last 30 days.

## 0.29.0

### Minor Changes

- 1641e24: Atlassian connectors can share one OAuth app across deployments through a callback relay, like Google connectors: `redirectUri` sends consent and code exchange through the relay with this deployment's host at the start of the OAuth state, optional `allowedEmailDomains` rejects accounts from other email domains, and `allowedCloudIds` is now optional, so without it any site the user grants is accepted. Changing `redirectUri` or `allowedEmailDomains` clears the stored client secret, and connector IaC configuration and the manifest JSON schema accept them.
- 9d8005a: Microsoft 365 connectors can allow `ChannelMessage.Send` and `ChatMessage.Send`. A connection lease can then allow a text message to a fixed Teams channel or a fixed chat, as plain text or as html of escaped text joined by `<br>`; the confirmation page links the channel or the chat in Teams.

### Patch Changes

- 23ca217: Atlassian connectors report their connections' account IDs to Atlassian every 7 days and delete the connections of closed accounts.
- 92eaacf: /start no longer sends admins to add Atlassian (Rovo MCP) when no Atlassian connector exists; it shows "Needs your own app" like the other systems.

## 0.28.0

### Minor Changes

- 07f1025: Trusted backends can work with directory groups and identify people by email.

  - New `GET /api/directory/v1/list-groups` (machine-only scope `weldall:groups-list`) lists, searches or resolves groups of the enabled group providers by `providerKey` and `groupId`. A failing provider is reported in `unavailableProviders`; when every queried provider fails, the answer is `503`.
  - New `POST /api/authorization/v1/check-groups` (machine-only scope `weldall:groups-check`) answers whether a person is a member of up to 100 groups, from the same cached directory lookup as scope evaluation. An account the provider reports as inactive (disabled, or an Entra ID guest) counts as a member of no group; Entra ID group IDs are compared and returned in lowercase. It fails closed with `503` when a requested provider cannot be evaluated or the account is ambiguous.
  - `POST /api/authorization/v1/check-scopes` now also accepts `email` instead of `subject`. It answers which of the requested scopes Weldall would currently grant the person with that address in a token; no Weldall user is required. Existing `subject` requests behave as before, except that the `error_description` of `400 invalid_request` for an invalid body now reads "exactly one of subject or email and unique valid scopes are required".
  - Both new scopes are system scopes that only machine clients can receive, and the authorization server metadata advertises the endpoints as `weldall_group_list` and `weldall_group_check`. A machine client with these scopes or `weldall:subject-scopes-check` can learn group names and the memberships or scope entitlements of any email, so grant them only to trusted backends. A resource that has a verified access token should rely on the scopes in that token instead.

- 14a2b39: Connection leases for Microsoft 365 move onto a list of writes, as for Google and Jira and Confluence: sending a mail, now with each recipient a plain address and no name, and creating an event in the person's own calendar. The code `lease_recipient_denied` is gone: a mail to other recipients answers `lease_call_denied`.

### Patch Changes

- d85d716: Changing a Google connector's redirect URI or allowed email domains now counts as changing its OAuth client, so the stored client secret is cleared and existing connections must be removed first.

## 0.27.0

### Minor Changes

- b451e65: Connection leases for Jira and Confluence connectors: reads as for the other providers, and writes from a fixed list with the body held to the confirmed template.
- 00951b5: A connection lease can cover several connections: one request, one confirmation, revoked together. Roll this release out to every instance before leases over several connections are requested: an instance of the previous release shows and decides only the first connection of such a lease.
- c580fc2: Connection leases for Google connectors: reads as for Microsoft 365, and writes from a fixed list with the body held to the confirmed template. For Microsoft 365 leases: a leased call forwards only `accept` and `content-type` besides the provider's authorization, so `ConsistencyLevel` and `Prefer` no longer reach Graph; a call the provider's own address rules refuse is now refused when the lease is requested, with the provider's code (`invalid_method`, `invalid_target`) instead of `lease_call_denied`; a stale or mismatched connection is reported then too (`invalid_scopes`, `grant_mismatch`); and a refusal from the per-call checks carries the prefix `Call <n> (...)`.

## 0.26.0

### Minor Changes

- da02c4f: A client policy can set `replySuggestions`. With `true` a client that offers it shows up to three suggested replies after each answer, at one extra model call per round. Where groups disagree, `true` wins. The admin UI, the IaC manifest and its JSON schema accept the field. A server or CLI released before it refuses a policy that sets it: release the server and the CLI before applying such a policy.

### Patch Changes

- Updated dependencies [da02c4f]
  - @weldall/sdk@0.21.0

## 0.25.0

### Minor Changes

- b74b4ad: Google connectors can share one OAuth client across deployments through a relay on another host: set `redirectUri` to the relay's address, and Weldall uses it for consent and code exchange and puts its own host at the start of the OAuth state. Optional `allowedEmailDomains` accepts only Google accounts whose email domain is one of these and revokes the tokens of any other account. Editing such a connector in the administration UI keeps both fields, and `/start` shows admins the client ID to trust in the Google Admin console. Accept both fields in connector IaC configuration and the manifest JSON schema.

## 0.24.1

### Patch Changes

- a8f5383: A catalog refresh waits up to 20 s for a resource's metadata, so a resource that scales to zero and is still starting no longer fails the refresh.

## 0.24.0

### Minor Changes

- acc5abc: Offer the Google Drive per-file permission (`drive.file`) on Google connectors, so a connection can create files and, together with `drive.readonly`, copy existing templates into a chosen folder. Full Drive access stays unavailable. Accept the scope in connector IaC configuration and the manifest JSON schema.

## 0.23.1

### Patch Changes

- 4084f6b: Connection setup shows its page again before every provider sign-in, so people can tick or untick the optional permissions Weldall offers.
- Updated dependencies [21ef849]
  - @weldall/sdk@0.20.0

## 0.23.0

### Minor Changes

- 5725d24: Connect any remote MCP server as a connector (`type: mcp`): administrators enter the server URL, OAuth scopes and, when the server offers no dynamic client registration, an OAuth client ID, its authorization server and a secret. Without a client ID, Weldall discovers the authorization server from the server's OAuth metadata. It always uses PKCE. The SDK exports `mcpServerConfigSchema`, and IaC manifests accept the new type on servers that advertise `mcp-server-v1`.

  MCP messages may now be nested 32 levels deep instead of 16, because real servers send tool schemas deeper than 16 levels. A CLI or SDK older than this release still rejects such tool lists.

  A CLI older than this release treats all generic MCP servers as one source in `weldall discover` and can answer a search for one server with the tools of another. Update the CLI everywhere before you connect more than one.

- d21a0f8: Offer the Google Tasks permission (`tasks`) on Google connectors and allow the Google Tasks API origin, so a connection can read and edit the person's tasks. Accept the scope in connector IaC configuration and the manifest JSON schema.
- a99a21e: Connection setup continues straight to the provider when there is nothing to choose, with optional permissions as preselected (people no longer untick them there), and falls back to the form if that fails. `/start` can offer per-platform app downloads through the new optional `WELDALL_CLIENT_DOWNLOADS` (JSON array of `os`, optional `arch` and `label`, HTTPS `url`): the visitor's platform is the main button, the others are listed below. Without it the single `WELDALL_CLIENT_DOWNLOAD_URL` button stays.

### Patch Changes

- Updated dependencies [5725d24]
  - @weldall/sdk@0.19.0

## 0.22.2

### Patch Changes

- 7e09b2b: The start page drops the example question step and ends after connecting one account.

## 0.22.1

### Patch Changes

- f2dbe3f: Group memberships are kept for 30 seconds per person and provider configuration, so requests no longer wait on the directory each time. Removing someone from a group or deactivating them in the directory takes effect within 30 seconds.

## 0.22.0

### Minor Changes

- 3d11635: New people land on `/start` after signing in: administrators prepare their systems, then everyone installs the Weldall app, connects one account and copies a first question. `/` leads there until the app is signed in and one account is connected, then to the skills.
- a36c69c: Renew the OpenBao token at startup and then daily, so a periodic token no longer expires while Weldall runs.

### Patch Changes

- 5995253: A proxied connection request resolves group memberships twice instead of up to five times (authentication, then connection access), and listing connections once instead of twice. Each lookup's duration is logged.

## 0.21.0

### Minor Changes

- 7cd73f7: An endpoint in `modelAccess` may name the `provider` the client sets up for it and its `models`, each with `name`, `context_limit` and `supports_vision`; both or neither. Clients offer these models beside every other model a person may choose, while `models` keeps making its list the only choice. When the default policy sets both, `models.provider` must be the endpoint's `provider` and `models.allowed` must contain each of its models; where a group's `models` does not, Weldall serves the endpoint without its own provider and models, so the group's list applies. The admin UI, the IaC manifest and its JSON schema accept the two fields. Clients released before them ignore them. A server or CLI released before them refuses a policy that sets them: release the server and the CLI, then apply the policy, then roll out the clients that rely on it.

### Patch Changes

- Updated dependencies [7cd73f7]
  - @weldall/sdk@0.18.0

## 0.20.0

### Minor Changes

- 537a417: Mirror automations: resources accept `automationDiscoveryEnabled` in IaC. Weldall then reads the resource's automation catalog with its other catalogs and shows the automations a person may see through one of their scopes on the new Automations page and in `GET /api/me/automations`. Weldall runs none of them.
- 983ba68: Prepare connection leases: connectors accept `leases: { maxDays }` in IaC (at most 365 days; omitted means off), and the machine-only system scope `weldall:automations` can be granted to one machine.
- dc7c0a5: The connector proxy accepts calls from the automations machine on a confirmed connection lease: it forwards only calls on the lease's list, within their daily limit, with the token of the person who granted the lease. `GET /api/machine/v1/connection-leases` answers the machine its confirmed leases for one automation. Each leased call writes a `connector.request` audit event that names owner, lease, automation and run.
- 8ee8e3f: Request, confirm and revoke connection leases: `weldall connections lease-request`, `leases` and `lease-revoke`, a browser page where the owner confirms or declines the stored calls, and an admin page that lists and revokes active leases. Confirming, declining and revoking a lease write `connector.lifecycle` audit events. Each read call names the queries the automation sends, and the page lists them. Text a person confirms refuses control and invisible characters; query names are printable ASCII.

### Patch Changes

- 0a4f746: "Open in client" on an agent page uses the URL scheme in `WELDALL_CLIENT_URL_SCHEME`, so an instance whose people use a branded desktop client opens that one. Defaults to `weldall-desktop`.

## 0.19.1

### Patch Changes

- 0343e43: The share dialog offers only audiences a registry can check, so saving no longer fails with `scope_not_checkable`.

## 0.19.0

### Minor Changes

- 359aa0f: Error answers of the connector routes carry their code in `x-weldall-error`, `429` `rate_limit` carries `Retry-After`, and a call that another call's token refresh overtakes after the credentials were read answers `409` `connection_unavailable` where it answered `403` `connection_denied`. A failed CLI request names the error code of the answer, `<label> failed with HTTP <status> (<code>): <description>`, and prefers `x-weldall-error` over the code in the body.

### Patch Changes

- e38a898: Agents and apps from a registry where nothing expires show no expiry or review date instead of 9999-12-31: in `weldall agents` and `weldall apps`, on the agent and app pages, and in the admin tables, which say "Never".

## 0.18.0

### Minor Changes

- 0370204: Let Microsoft 365 connectors create and change Planner tasks: offer `Tasks.ReadWrite`, including in IaC.

### Patch Changes

- 49fb0da: App cards in the directory no longer cut off their tags when they wrap to a second line; the app's icon sits in the title row as on agent cards. The app page has the layout of the agent page: a card with a back link, the icon, the purpose and "Open app", and the details in a side card. The agent page has "Open in client", which opens the agent on the Agents page of the desktop client, and says where to find it there. Long badges on detail pages wrap inside their pill, and the agent's first message no longer sits right under its instructions.

## 0.17.0

### Minor Changes

- 9a89fbe: Allow IaC-managed machines to request short-lived workload identity tokens for external services. Configure `federationSubject` and use the SDK's `requestWorkloadIdentityToken` with the intended audience. The separate `/workloads` issuer reuses Weldall's signing key and JWKS; the discovery proxy can now serve its public metadata.

### Patch Changes

- Updated dependencies [9a89fbe]
  - @weldall/sdk@0.17.0

## 0.16.1

### Patch Changes

- a723d0f: Automatic skill gradients use Weldall's own lilac and lavender accent instead of a vendor corporate palette.

## 0.16.0

### Minor Changes

- fe6728a: The default client policy gets `modelAccess`, which replaces `modelKey` and tells clients how to reach the organization's models in one of three forms: the model app (`{ app }`), an endpoint with a key route that issues each person a key with their Weldall sign-in (`{ endpoint, api, credential: { route, scope } }`), or an endpoint where each person enters their own key (`{ endpoint, api, credential: "user" }`). `api` is `openai` or `anthropic`, and an optional `header` names the header that carries the key. The policy never holds a credential. Weldall accepts a key route only when an enabled resource supports its scope and accepts the route, and the scope is not a system scope; it checks this again when serving the policy and leaves `modelAccess` out if the resource is gone. Only the default policy may set it. The admin UI, the IaC manifest and its JSON schema accept the new field.

  `modelKey` stays accepted but not together with `modelAccess`, and a stored `modelKey` is served as the `modelAccess` it stands for. For clients that read only `modelKey`, `/api/me/policy` also serves `modelKey` where a `modelAccess` can be expressed in it. That derived field is removed once every supported desktop client and mobile app version reads `modelAccess`.

### Patch Changes

- 649105e: Connect a second Atlassian site with the same account. `weldall connections connect` takes `--site company.atlassian.net` to name the site; without it Weldall binds the only site allowed for the connector that has no connection yet. Existing connections keep working once their token covers more sites. A second connection to a site the same account already connected on that connector is now refused. A rejected authorization now says why, with a stable `failure.code` in `weldall connections status --json`.
- Updated dependencies [fe6728a]
  - @weldall/sdk@0.16.0

## 0.15.0

### Minor Changes

- c88354b: Let Microsoft 365 connectors read Teams meeting transcripts and Planner: offer `OnlineMeetings.Read`, `OnlineMeetingTranscript.Read.All` and `Tasks.Read`, including in IaC.

### Patch Changes

- f0c98d0: `weldall up` no longer fails with an internal error when a concurrent change conflicts with the apply: the server retries, and answers 409 `CONFLICT` if the conflict persists.

## 0.14.0

### Minor Changes

- 5581f61: Grant scopes and the client policy to Microsoft Entra ID groups: the new group provider adapter `entra-id` reads groups and a person's transitive memberships from Microsoft Graph with an app registration's client secret (application permissions `User.Read.All` and `GroupMember.Read.All`). Only enabled member accounts that were not invited from another directory receive group scopes. Administrators choose the adapter under **Group providers**; IaC declares it with `adapterType: entra-id`, `tenantId` and `clientId`, and the secret is provisioned in the UI as for other providers.
- 0fb41fd: Let Microsoft 365 connectors send mail and change calendar events: offer `Mail.Send` and `Calendars.ReadWrite`, including in IaC. Forwarding a meeting invitation now needs one of them. Weldall rejects sharing calendars.

### Patch Changes

- 94905db: Atlassian connections accept Confluence scopes that Atlassian leaves out of the site's accessible-resources list, such as read:folder and read:hierarchical-content.

## 0.13.0

### Minor Changes

- 8687344: Resources can publish apps. A resource has a new switch, "Discover apps from this resource" (`appDiscoveryEnabled`, off by default, independent of skill and agent discovery). When it is on, Weldall reads the `weldall_apps_endpoint` named in the resource metadata with every catalog refresh (signed assertion of type `weldall-apps+jwt` with the JWT claim `purpose` set to `apps:read`, which is not an OAuth scope; paged with `cursor`) and keeps a read-only copy: name, purpose, owner (if the resource reports one), the scopes the app is shared with, its repository (if it has one), the link where it runs (if any), and its created, last changed and review dates. An app past the review date the resource set is flagged "Review due" and is listed and linked as before. A page of the catalog may say within how many days before that date an app counts as due soon (`expiringSoonDays`, 1 to 365, the same on every page; pages that disagree give no value): Weldall keeps it with the apps, marks those apps "review due soon" in the directory and on their page, and answers it with each app in `GET /api/me/apps` (`null` when the resource names none). Top-level fields of an app page that Weldall does not know are ignored, so a resource can add one before Weldall knows it; agent pages stay strict. Links and repository URLs must be https URLs without credentials. The app side of a refresh has its own status, like the agent side: when the apps cannot be read or stored, the skills and agents are refreshed all the same and the last copy of the apps is kept for up to a day; a failure of the agents never affects the apps and vice versa. An app that fails validation is left out and counted (`apps_skipped`). The new `GET /api/me/apps` returns the apps the signed-in person owns or holds any one of the app's scopes for; Weldall's own system scopes never open an app, and an app without owner and scopes is seen by administrators only. Administrators see every discovered app under "Apps" (purpose, owner, email, shared with, resource, repository, link, catalog status, created, last changed, review date), and the resource page and list show the app discovery status, count and reload them. People find their apps on a new "Apps" tab of the directory, shown while a resource has app discovery switched on, with a page per app and an "Open app" link. Existing resources are unaffected.
- ff30a94: Administrators set the client policy in the admin UI on the new Client policies page: the default and the policy of each group assignment. A person's page shows their merged client policy.
- 81b517d: The server can complete its first installation from `WELDALL_INSTALL_*` environment variables, without the browser form at `/setup`. A provider installed this way keeps its issuer, discovery URL, client and allowed email domains.
- b7e8990: Let Microsoft 365 connectors read Microsoft Teams: offer `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `Chat.Read` and `ChannelMessage.Read.All`, including in IaC.

### Patch Changes

- 4217ee0: The Weldall server and the discovery proxy are licensed under the Business Source License 1.1 from this release on: development, testing, staging and demonstration stay free, production use needs a commercial license from Seibert Products GmbH, and each version becomes Apache-2.0 four years after its release. Both images carry the license file. Earlier releases stay under FSL-1.1-ALv2. The Goose extension, the agent plugins, the examples and the schemas stay FSL-1.1-ALv2 and now ship that license file (the Goose extension had only a placeholder).

## 0.12.0

### Minor Changes

- 3c3e456: Resources can publish shared agents. A resource has a new switch, "Discover agents from this resource" (`agentDiscoveryEnabled`, off by default, independent of skill discovery). When it is on, Weldall reads the `weldall_agents_endpoint` named in the resource metadata with every catalog refresh (signed assertion of type `weldall-agents+jwt` with the JWT claim `purpose` set to `agents:read`, which is not an OAuth scope; paged with `cursor`) and keeps a copy. The agent side of a refresh has its own status: when the agents cannot be read or stored (no agent endpoint in the metadata, endpoint unreachable, assertion refused, malformed page, every published agent invalid, a write error), the skills are refreshed all the same, the last copy of the agents is kept for up to a day, and the resource list and page show the agent status next to the skill status; a resource that discovers only agents takes the agent status as its own, and a failed agent read there is retried like a failed refresh. An agent that fails validation (including values Weldall cannot store) is left out and counted, and the rest is stored; administrators see the count on the resource page and as an `agents_skipped` warning. Fields of an agent that Weldall does not know are ignored, so a resource can add fields without its agents being left out. Each agent carries `createdAt` and `expiresAt` as the resource reports them. The new `GET /api/me/agents` returns the agents the signed-in person owns or holds any one of the agent's scopes for; Weldall's own system scopes never open an agent. An owner keeps seeing their agent after losing one of its scopes, and the remaining holders of that scope keep seeing it until the share is withdrawn at the resource. The agent page of the directory now also schedules the catalog refresh. Administrators see the discovered agents under "Shared agents" (who shared what with which scopes, created, last changed and expiry dates, and the status of the copy each comes from, without the agents' instructions), and the resource page counts and reloads them. People find the agents shared with them on a new "Agents" tab of the directory, shown while a resource has agent discovery switched on: cards filtered by who shared, resource and permission, and a page per agent with its instructions, starter questions, skills and connections, and its created, last changed and expiry dates. Existing resources are unaffected.
- 9c69642: Add Microsoft 365 connectors: per-person read access to Microsoft Graph v1.0 for files, SharePoint, mail and calendars through a single-tenant Entra app. Support the `microsoft` connector type in IaC.
- fc2847a: Let Microsoft 365 connectors write: offer `Files.ReadWrite`, `Files.ReadWrite.All`, `Sites.Selected` and `Mail.ReadWrite`, including in IaC. Read-only Microsoft connectors pass only `GET`, `HEAD` and search, and every Microsoft connector rejects `DELETE`, `permanentDelete` and mail moves.

### Patch Changes

- 9a3729f: `GET /api/brand-icons/<slug>` draws the logo in the brand's color, so a client can read the color with the logo.
- 6475558: Refresh the web UI to match the Weldall website: the current Weldall logo and favicon, brand colors, card-based admin tables and detail pages, consistent 36px controls, skill cards with tags, a reworked skill detail page with an always-visible copyable prompt, and skill icon tiles with a searchable icon and brand picker that derives gradients from a single color or the exact brand color.
- Updated dependencies [3c3e456]
  - @weldall/sdk@0.15.0

## 0.11.0

### Minor Changes

- 3dfdc68: Sign in with Microsoft Entra ID: a login provider with a tenant-bound Entra ID v2.0 issuer now accepts members of that tenant whose email Entra ID marks as verified with the `xms_edov` claim, and rejects guest accounts. The login page, the provider test and the installer explain these rejections instead of showing the generic error. Setup is described in the new Entra ID guide.

## 0.10.0

### Minor Changes

- b24525b: Every change to a client policy, on a group assignment or the default in the `cli` block, now writes a `client_policy.updated` audit event. It records which fields changed and SHA-256 digests of the old and new policy, never the policy content.
- 70ef87d: Client policies can set `homeSkills`, and the default policy (`cli.policy`) can set `modelKey`. `GET /api/me/policy` serves every group's pins in group order, then the default's, without duplicates, and the default's `modelKey` as is.
- 51f34a0: A client policy can set `sandbox`. With `sandbox: true` a client that offers the sandbox keeps a chat's shell commands and file tools inside the chat's project folder. Where groups disagree, `false` wins.

### Patch Changes

- Updated dependencies [70ef87d]
- Updated dependencies [51f34a0]
  - @weldall/sdk@0.14.0

## 0.9.1

### Patch Changes

- f5e567b: Fix server authentication issues involving profile images and OAuth client registration. Update Next.js, sharp, and Zod in the server image.

## 0.9.0

### Minor Changes

- 2955f1d: Group assignments and the CLI settings can now carry a client policy. A policy sets the approval mode, extensions, shell access and allowed models, and a group policy can add instructions. Set it with IaC under `groupAssignments.<name>.policy` and `cli.policy`. The new `GET /api/me/policy` endpoint returns the caller's merged policy, and `GET /api/me/cli` appends the caller's group instructions to the organization appendix.

### Patch Changes

- 5a7f46c: Forward `X-Atlassian-Token` on Atlassian connections, so Jira attachment uploads no longer fail with "XSRF check failed".
- Updated dependencies [2955f1d]
  - @weldall/sdk@0.13.0

## 0.8.0

### Minor Changes

- 293e3a5: Offer the Google Ads permission (`adwords`) on Google connectors and allow the Google Ads API origin, so a connection can query Google Ads accounts. Google has no read-only Ads permission. Accept the scope in connector IaC configuration and the manifest JSON schema.
- 87f06cb: Offer Google Chat permissions on Google connectors to list spaces (`chat.spaces.readonly`), read messages (`chat.messages.readonly`) and send messages (`chat.messages.create`), and allow the Chat API origin. Editing or deleting messages and managing spaces or members stay unavailable. Accept the scopes in connector IaC configuration and the manifest JSON schema.
- e3234c0: Offer Google Drive read-only (`drive.readonly`), Google Sheets (`spreadsheets`) and Google Docs (`documents`) permissions on Google connectors, and allow the Sheets and Docs API origins, so a connection can list and read Drive files and read and edit spreadsheets and documents. Full Drive access stays unavailable. Accept the scopes in connector IaC configuration and the manifest JSON schema.

## 0.7.4

### Patch Changes

- 1024e7e: Navigate only once after Approve or Deny on the CLI consent page, so browsers no longer cancel and resend the login callback.

## 0.7.3

### Patch Changes

- Updated dependencies [03f1d7f]
  - @weldall/sdk@0.12.2

## 0.7.2

### Patch Changes

- Updated dependencies [12fa865]
  - @weldall/sdk@0.12.1

## 0.7.1

### Patch Changes

- Updated dependencies [22c772f]
  - @weldall/sdk@0.12.0

## 0.7.0

### Minor Changes

- 04837c5: Add optional native MCP serving with existing DPoP authentication and explicit discovery/operation scopes. Unify bounded resource, connector-type, query and skill discovery behind the CLI, with session-local extension publication, explicit account continuation and additive whole-source dependencies. Preserve HTTP and shipped exact-tool dependency semantics. Include the Expenses reference resource with native tools/resources, a whole-resource review skill, matching development seed, and user/machine authorization tests. Load the native MCP runtime lazily to preserve standalone startup under the pinned Bun compiler. Cache native discovery metadata in bounded server memory for 60 seconds and validated catalogs in owner-only CLI files for five minutes, while retaining live authorization and revision checks. Add native MCP Apps: a TypeScript resource helper with source-bound asset CSP, native-only UI metadata transport, session-local UI references, and a sanitized Expenses view. Add HTML injection and framework-independent browser exports for sizing and configurable fullscreen/PiP. Public same-origin ES modules require an enforced display-only or resource-bound bridge. Add per-view tool allowlists, a browser call helper and host-bound extension dispatch with live authorization; unsupported clients fail closed. Expose typed browser APIs for chat messages, future-turn model context, own-resource listing/reads, external links, user-confirmed downloads, logs, display/lifecycle events and capability-aware sampling. The desktop wires supported host actions without dropping source isolation, scope checks or the network sandbox; model actions triggered by chat are distinct from direct allowlisted UI calls. The Expenses UI demonstrates non-persistent approve/deny previews. Provider inline code, connector Apps and cross-resource UI calls remain unsupported. This remains development work: Task 1's parity, performance, installed-host/next-model and real-pilot acceptance gates must close before release; no minimum published version is claimed.

### Patch Changes

- 42dab21: Cache validated MCP tool catalogs in bounded process-local memory for five minutes. Warm discovery avoids upstream sessions and warm calls skip repeated tool listing, while retaining live authorization, quotas, audit checks and fresh invocation sessions. Add safe phase timings and independently cancellable shared discovery.
- Updated dependencies [04837c5]
  - @weldall/sdk@0.11.0

## 0.6.0

### Minor Changes

- 65e5205: Add Atlassian MCP connections, private DPoP broker APIs, CLI/SDK access and skill-dependency activation. Credentials remain server-side; calls are not retried automatically. Deploy the matching migrations/server before updating clients. Configuration, authorization, host compatibility and limitations are documented in the MCP reference.
- 65e5205: Add public-only IaC configuration/import for shared connections and group/login providers, with UI-only credentials, disabled drafts and plan-bound login-authority approval. Preserve credentials during import and protect the last active login provider. Back up the database and deploy migrations with the matching server before updating clients. An unfinished sign-in from before the upgrade must be started again; existing sessions remain valid.
- 65e5205: Add scope-shared Atlassian service-account connections with UI-only encrypted keys, stable identifiers and live user/machine authorization. Personal OAuth remains owner-only. SDK calls use DPoP, enforce bounds and do not retry automatically.

### Patch Changes

- Updated dependencies [65e5205]
- Updated dependencies [65e5205]
  - @weldall/sdk@0.10.0

## 0.5.3

### Patch Changes

- 7a3caa8: Improve account connection setup and OAuth completion pages with provider branding, collapsible permission selection, and styled result states.

## 0.5.2

### Patch Changes

- 667628f: Keep managed connections usable when an upstream endpoint rejects a request with HTTP 401, add safe Atlassian diagnostics, and support selectable granular scopes for every Jira, Jira Software, Jira Service Management, and Confluence route accepted by the connector.

## 0.5.1

### Patch Changes

- aa02432: Publish the Weldall server as a Docker image. Each `@weldall/weldall` release is now built, tested against a clean PostgreSQL, and published to Docker Hub as `x.y.z`, `x.y`, `latest` and the commit SHA.

## 0.5.0

### Minor Changes

- 5bf763c: Add Atlassian Cloud connectors for Jira and Confluence, with mandatory site allowlists, resource-level OAuth setup, and rotating offline credentials. Support Atlassian connector policy in IaC and provider-owned site metadata in connection details. Show provider-generated request examples and pagination guidance in human, JSON, and agent-oriented CLI output. Allow local cancellation cleanup when a provider does not support remote revocation, with an explicit warning.

## 0.4.0

### Minor Changes

- be0d54f: Add a read-only `/statistics` page for anyone holding the new system scope `weldall:statistics`. It shows org-wide usage over the last 24 hours, 7, 30 or 90 days: active people with the change from the previous period, token exchanges by resource, the people who retrieved each skill and the number of machine clients. `weldall:administer` does not include the scope, and the page remembers the last interval in a cookie.

## 0.3.0

### Minor Changes

- eecb200: Support OpenBao Transit envelope encryption for managed connectors and accept OPENBAO in declarative manifests. Keep OpenBao availability scoped to credential operations rather than administration or startup.

## 0.2.0

### Minor Changes

- 0d18dd8: Add owner-managed Google connections for Gmail and Calendar, with encrypted server-side credential storage, administrator configuration through the UI and IaC, and CLI commands to connect, inspect, reconnect, disconnect, and proxy requests through Weldall.

  Existing CLI workflows, including connector-free IaC, remain compatible with servers that do not support connectors. Connector commands and connector IaC declarations require the updated server.

## 0.1.0

### Minor Changes

- 3d7f7b7: Version the Weldall server as a release unit. The app stays private on npm; `changeset publish` creates a `@weldall/weldall@x.y.z` Git tag and GitHub release, and the Docker image release builds from that tag.
