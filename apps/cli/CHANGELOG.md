# @weldall/cli

## 0.37.0

### Minor Changes

- 1641e24: Atlassian connectors can share one OAuth app across deployments through a callback relay, like Google connectors: `redirectUri` sends consent and code exchange through the relay with this deployment's host at the start of the OAuth state, optional `allowedEmailDomains` rejects accounts from other email domains, and `allowedCloudIds` is now optional, so without it any site the user grants is accepted. Changing `redirectUri` or `allowedEmailDomains` clears the stored client secret, and connector IaC configuration and the manifest JSON schema accept them.
- 9d8005a: Microsoft 365 connectors in a workspace file may allow `ChannelMessage.Send` and `ChatMessage.Send`.

## 0.36.1

### Patch Changes

- 00951b5: `connections leases` shows the connector beside each lease, and `connections lease-revoke` says that it revokes the leases requested together with the lease, too.

## 0.36.0

### Minor Changes

- da02c4f: A client policy can set `replySuggestions`. With `true` a client that offers it shows up to three suggested replies after each answer, at one extra model call per round. Where groups disagree, `true` wins. The admin UI, the IaC manifest and its JSON schema accept the field. A server or CLI released before it refuses a policy that sets it: release the server and the CLI before applying such a policy.

## 0.35.3

### Patch Changes

- b74b4ad: Google connectors can share one OAuth client across deployments through a relay on another host: set `redirectUri` to the relay's address, and Weldall uses it for consent and code exchange and puts its own host at the start of the OAuth state. Optional `allowedEmailDomains` accepts only Google accounts whose email domain is one of these and revokes the tokens of any other account. Editing such a connector in the administration UI keeps both fields, and `/start` shows admins the client ID to trust in the Google Admin console. Accept both fields in connector IaC configuration and the manifest JSON schema.

## 0.35.2

### Patch Changes

- acc5abc: Offer the Google Drive per-file permission (`drive.file`) on Google connectors, so a connection can create files and, together with `drive.readonly`, copy existing templates into a chosen folder. Full Drive access stays unavailable. Accept the scope in connector IaC configuration and the manifest JSON schema.

## 0.35.1

### Patch Changes

- 21ef849: An MCP server may offer up to 200 tools instead of 100, and the CLI names the reason when Weldall rejects an MCP response.

## 0.35.0

### Minor Changes

- 5725d24: Connect any remote MCP server as a connector (`type: mcp`): administrators enter the server URL, OAuth scopes and, when the server offers no dynamic client registration, an OAuth client ID, its authorization server and a secret. Without a client ID, Weldall discovers the authorization server from the server's OAuth metadata. It always uses PKCE. The SDK exports `mcpServerConfigSchema`, and IaC manifests accept the new type on servers that advertise `mcp-server-v1`.

  MCP messages may now be nested 32 levels deep instead of 16, because real servers send tool schemas deeper than 16 levels. A CLI or SDK older than this release still rejects such tool lists.

  A CLI older than this release treats all generic MCP servers as one source in `weldall discover` and can answer a search for one server with the tools of another. Update the CLI everywhere before you connect more than one.

### Patch Changes

- d21a0f8: Offer the Google Tasks permission (`tasks`) on Google connectors and allow the Google Tasks API origin, so a connection can read and edit the person's tasks. Accept the scope in connector IaC configuration and the manifest JSON schema.

## 0.34.0

### Minor Changes

- 7cd73f7: An endpoint in `modelAccess` may name the `provider` the client sets up for it and its `models`, each with `name`, `context_limit` and `supports_vision`; both or neither. Clients offer these models beside every other model a person may choose, while `models` keeps making its list the only choice. When the default policy sets both, `models.provider` must be the endpoint's `provider` and `models.allowed` must contain each of its models; where a group's `models` does not, Weldall serves the endpoint without its own provider and models, so the group's list applies. The admin UI, the IaC manifest and its JSON schema accept the two fields. Clients released before them ignore them. A server or CLI released before them refuses a policy that sets them: release the server and the CLI, then apply the policy, then roll out the clients that rely on it.

### Patch Changes

- 3878dbc: Issuer discovery waits up to 30 seconds instead of 5, so the first sign-in works against a server that starts on its first request.

## 0.33.0

### Minor Changes

- 537a417: Mirror automations: resources accept `automationDiscoveryEnabled` in IaC. Weldall then reads the resource's automation catalog with its other catalogs and shows the automations a person may see through one of their scopes on the new Automations page and in `GET /api/me/automations`. Weldall runs none of them.
- 983ba68: Prepare connection leases: connectors accept `leases: { maxDays }` in IaC (at most 365 days; omitted means off), and the machine-only system scope `weldall:automations` can be granted to one machine.
- 8ee8e3f: Request, confirm and revoke connection leases: `weldall connections lease-request`, `leases` and `lease-revoke`, a browser page where the owner confirms or declines the stored calls, and an admin page that lists and revokes active leases. Confirming, declining and revoking a lease write `connector.lifecycle` audit events. Each read call names the queries the automation sends, and the page lists them. Text a person confirms refuses control and invisible characters; query names are printable ASCII.

## 0.32.0

### Minor Changes

- 359aa0f: Error answers of the connector routes carry their code in `x-weldall-error`, `429` `rate_limit` carries `Retry-After`, and a call that another call's token refresh overtakes after the credentials were read answers `409` `connection_unavailable` where it answered `403` `connection_denied`. A failed CLI request names the error code of the answer, `<label> failed with HTTP <status> (<code>): <description>`, and prefers `x-weldall-error` over the code in the body.

### Patch Changes

- e38a898: Agents and apps from a registry where nothing expires show no expiry or review date instead of 9999-12-31: in `weldall agents` and `weldall apps`, on the agent and app pages, and in the admin tables, which say "Never".

## 0.31.0

### Minor Changes

- 0370204: Let Microsoft 365 connectors create and change Planner tasks: offer `Tasks.ReadWrite`, including in IaC.

## 0.30.0

### Minor Changes

- 9a89fbe: Allow IaC-managed machines to request short-lived workload identity tokens for external services. Configure `federationSubject` and use the SDK's `requestWorkloadIdentityToken` with the intended audience. The separate `/workloads` issuer reuses Weldall's signing key and JWKS; the discovery proxy can now serve its public metadata.

## 0.29.2

### Patch Changes

- f52964e: The standalone CLI no longer cuts output short when stdout is a pipe. A reader slower than the CLI, such as `weldall request … | jq` or `| tee`, used to receive only the first 64 KiB of a larger response, without an error. Output now goes through the stream, which waits for the reader.

  `weldall request` now prints the complete body of a failed response to stdout, as it prints a successful one, and still exits with status 1. Agents see the whole error document, for example the current state a `409 Conflict` returns, instead of a stderr line cut at 400 characters. With `--output <path>` the file is left untouched and the body goes to stdout.

- a723d0f: `weldall skills find --help` shows generic examples instead of a specific HR product.

## 0.29.1

### Patch Changes

- 9983064: `weldall request --upload-file` and file parts of `--form` no longer crash the Windows binary after the request was sent. The CLI now reads the file into memory before sending it.

## 0.29.0

### Minor Changes

- fe6728a: The default client policy gets `modelAccess`, which replaces `modelKey` and tells clients how to reach the organization's models in one of three forms: the model app (`{ app }`), an endpoint with a key route that issues each person a key with their Weldall sign-in (`{ endpoint, api, credential: { route, scope } }`), or an endpoint where each person enters their own key (`{ endpoint, api, credential: "user" }`). `api` is `openai` or `anthropic`, and an optional `header` names the header that carries the key. The policy never holds a credential. Weldall accepts a key route only when an enabled resource supports its scope and accepts the route, and the scope is not a system scope; it checks this again when serving the policy and leaves `modelAccess` out if the resource is gone. Only the default policy may set it. The admin UI, the IaC manifest and its JSON schema accept the new field.

  `modelKey` stays accepted but not together with `modelAccess`, and a stored `modelKey` is served as the `modelAccess` it stands for. For clients that read only `modelKey`, `/api/me/policy` also serves `modelKey` where a `modelAccess` can be expressed in it. That derived field is removed once every supported desktop client and mobile app version reads `modelAccess`.

### Patch Changes

- 649105e: Connect a second Atlassian site with the same account. `weldall connections connect` takes `--site company.atlassian.net` to name the site; without it Weldall binds the only site allowed for the connector that has no connection yet. Existing connections keep working once their token covers more sites. A second connection to a site the same account already connected on that connector is now refused. A rejected authorization now says why, with a stable `failure.code` in `weldall connections status --json`.

## 0.28.0

### Minor Changes

- c88354b: Let Microsoft 365 connectors read Teams meeting transcripts and Planner: offer `OnlineMeetings.Read`, `OnlineMeetingTranscript.Read.All` and `Tasks.Read`, including in IaC.

### Patch Changes

- 6a885ef: `weldall validate`, `plan` and `up` no longer reject a workspace because a string contains `&`, `*` or `!` before a letter, such as a URL with `&endDateTime=` or Markdown `**bold**` in a skill. The check now looks for real YAML anchors, aliases and tags.

## 0.27.0

### Minor Changes

- 5581f61: Grant scopes and the client policy to Microsoft Entra ID groups: the new group provider adapter `entra-id` reads groups and a person's transitive memberships from Microsoft Graph with an app registration's client secret (application permissions `User.Read.All` and `GroupMember.Read.All`). Only enabled member accounts that were not invited from another directory receive group scopes. Administrators choose the adapter under **Group providers**; IaC declares it with `adapterType: entra-id`, `tenantId` and `clientId`, and the secret is provisioned in the UI as for other providers.
- 0fb41fd: Let Microsoft 365 connectors send mail and change calendar events: offer `Mail.Send` and `Calendars.ReadWrite`, including in IaC. Forwarding a meeting invitation now needs one of them. Weldall rejects sharing calendars.

## 0.26.0

### Minor Changes

- 8687344: `weldall apps` lists the apps the signed-in person owns or that are shared with a permission they hold: one line per app with its ID, name, link, owner, repository, the scopes it is shared with, its creation date, and its review date (`review by`, `review due soon, by` within the days the app's resource names, or `review due since` once it has passed; a flag only), followed by a line with its purpose (`--json` for the full entries, including `expiringSoonDays`). A server that predates app discovery is reported as such.

  IaC manifests accept `appDiscoveryEnabled` on a resource. It is sent only when it is `true`, so manifests without it keep their digest and keep working against servers that predate app discovery.

- b7e8990: Let Microsoft 365 connectors read Microsoft Teams: offer `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `Chat.Read` and `ChannelMessage.Read.All`, including in IaC.

## 0.25.0

### Minor Changes

- 3c3e456: `weldall agents` lists the shared agents the signed-in person owns or that are shared with a permission they hold: one line per agent with its ID, name, owner, the scopes it is shared with, and its creation and expiry dates, followed by a line with its purpose (`--json` for the full entries, including the agent registries and the scopes the person can share with). A server that predates agent discovery is reported as such.

  IaC manifests accept `agentDiscoveryEnabled` on a resource. It is sent only when it is `true`, so manifests without it keep their digest and keep working against servers that predate agent discovery.

- 9c69642: Add Microsoft 365 connectors: per-person read access to Microsoft Graph v1.0 for files, SharePoint, mail and calendars through a single-tenant Entra app. Support the `microsoft` connector type in IaC.
- fc2847a: Let Microsoft 365 connectors write: offer `Files.ReadWrite`, `Files.ReadWrite.All`, `Sites.Selected` and `Mail.ReadWrite`, including in IaC. Read-only Microsoft connectors pass only `GET`, `HEAD` and search, and every Microsoft connector rejects `DELETE`, `permanentDelete` and mail moves.

## 0.24.1

### Patch Changes

- b037f66: Sign the Windows standalone executable (`weldall.exe` in the `windows-x64` zip) with Authenticode through Azure Artifact Signing in the release workflow. Until now it shipped unsigned, which Windows Smart App Control blocks.

## 0.24.0

### Minor Changes

- 51f34a0: IaC manifests accept `sandbox` in `cli.policy` and in a group assignment's `policy`.

### Patch Changes

- 70ef87d: `weldall validate`, `weldall plan` and `weldall up` accept `homeSkills` in client policies and `modelKey` in `cli.policy`.

## 0.23.0

### Minor Changes

- 2955f1d: Add `weldall policy`, which prints the client policy that applies to the signed-in account and falls back to the last policy it loaded when the live load fails. `weldall status --json` gains a `policy` field, which is `null` when the server has no policy endpoint.

## 0.22.3

### Patch Changes

- 293e3a5: Offer the Google Ads permission (`adwords`) on Google connectors and allow the Google Ads API origin, so a connection can query Google Ads accounts. Google has no read-only Ads permission. Accept the scope in connector IaC configuration and the manifest JSON schema.
- 87f06cb: Offer Google Chat permissions on Google connectors to list spaces (`chat.spaces.readonly`), read messages (`chat.messages.readonly`) and send messages (`chat.messages.create`), and allow the Chat API origin. Editing or deleting messages and managing spaces or members stay unavailable. Accept the scopes in connector IaC configuration and the manifest JSON schema.
- e3234c0: Offer Google Drive read-only (`drive.readonly`), Google Sheets (`spreadsheets`) and Google Docs (`documents`) permissions on Google connectors, and allow the Sheets and Docs API origins, so a connection can list and read Drive files and read and edit spreadsheets and documents. Full Drive access stays unavailable. Accept the scopes in connector IaC configuration and the manifest JSON schema.

## 0.22.2

### Patch Changes

- e873bb8: Fix `weldall login` on Windows: store the session as UTF-8 bytes so it fits the 2560-byte Credential Manager limit.
- bfa9e7f: Fix `weldall login` leaving the browser on "127.0.0.1 refused to connect" after Approve: the loopback keeps answering a repeated callback request until login has finished.

## 0.22.1

### Patch Changes

- 12fa865: Preserve MCP App connectDomains in the bundled CLI validation schema so fetch-based PDF.js views work end to end. Keep object embeds blocked and remove obsolete object-origin forwarding; legacy objectDomains options remain accepted but ignored. Add a regression for connection metadata through authenticated native CLI reads.

## 0.22.0

### Minor Changes

- 04837c5: Add optional native MCP serving with existing DPoP authentication and explicit discovery/operation scopes. Unify bounded resource, connector-type, query and skill discovery behind the CLI, with session-local extension publication, explicit account continuation and additive whole-source dependencies. Preserve HTTP and shipped exact-tool dependency semantics. Include the Expenses reference resource with native tools/resources, a whole-resource review skill, matching development seed, and user/machine authorization tests. Load the native MCP runtime lazily to preserve standalone startup under the pinned Bun compiler. Cache native discovery metadata in bounded server memory for 60 seconds and validated catalogs in owner-only CLI files for five minutes, while retaining live authorization and revision checks. Add native MCP Apps: a TypeScript resource helper with source-bound asset CSP, native-only UI metadata transport, session-local UI references, and a sanitized Expenses view. Add HTML injection and framework-independent browser exports for sizing and configurable fullscreen/PiP. Public same-origin ES modules require an enforced display-only or resource-bound bridge. Add per-view tool allowlists, a browser call helper and host-bound extension dispatch with live authorization; unsupported clients fail closed. Expose typed browser APIs for chat messages, future-turn model context, own-resource listing/reads, external links, user-confirmed downloads, logs, display/lifecycle events and capability-aware sampling. The desktop wires supported host actions without dropping source isolation, scope checks or the network sandbox; model actions triggered by chat are distinct from direct allowlisted UI calls. The Expenses UI demonstrates non-persistent approve/deny previews. Provider inline code, connector Apps and cross-resource UI calls remain unsupported. This remains development work: Task 1's parity, performance, installed-host/next-model and real-pilot acceptance gates must close before release; no minimum published version is claimed.

### Patch Changes

- 04837c5: Preserve the existing macOS Keychain item during token refresh and profile updates, avoiding session loss when an update fails or is interrupted. Keep explicit login ownership migration and separate npm/standalone credential namespaces unchanged.

## 0.21.1

### Patch Changes

- 166a650: Accept all three supported BigQuery scopes in Google connector IaC configuration and the manifest JSON schema, fixing validation of imported connectors.

## 0.21.0

### Minor Changes

- 65e5205: Add Atlassian MCP connections, private DPoP broker APIs, CLI/SDK access and skill-dependency activation. Credentials remain server-side; calls are not retried automatically. Deploy the matching migrations/server before updating clients. Configuration, authorization, host compatibility and limitations are documented in the MCP reference.
- 65e5205: Add public-only IaC configuration/import for shared connections and group/login providers, with UI-only credentials, disabled drafts and plan-bound login-authority approval. Preserve credentials during import and protect the last active login provider. Back up the database and deploy migrations with the matching server before updating clients. An unfinished sign-in from before the upgrade must be started again; existing sessions remain valid.

### Patch Changes

- 65e5205: Add scope-shared Atlassian service-account connections with UI-only encrypted keys, stable identifiers and live user/machine authorization. Personal OAuth remains owner-only. SDK calls use DPoP, enforce bounds and do not retry automatically.

## 0.20.1

### Patch Changes

- 7a3caa8: Open the server-hosted completion page after a successful browser login.
- 07ea2fe: Add the standalone `@weldall/goose` stdio MCP package with skill search, catalog browsing, skill documents, connections, and separate read/write tools. It delegates to the local Weldall binary in PATH without shipping binaries or handling credentials. It uses the existing JSON commands and returns bounded, ANSI-cleaned stderr diagnostics with exit codes.

  Advertise reference-free input schemas for Goose Code Mode while retaining strict runtime JSON validation. Include connection IDs, connector enabled state, requested/granted scopes and optional details in `list_connections`, avoiding a separate shell inspection while preserving pagination and explicit field filtering.

  Teach Goose to map CLI examples in unchanged skill documents to MCP calls, including method/body/header flags, connection selection and explicit unsupported-operation boundaries. Keep routine internal details out of user-facing responses; explain account choices and access problems in plain language without hiding failures or uncertainty. This is agent guidance, not enforcement over other host tools.

  Add `organizationInstructions` to CLI `status --json`: the live text, an empty string when unconfigured, or null when loading fails. Load this field before MCP startup and include it unchanged in the host prompt. Preserve organization-specific discovery/routing rules while mapping CLI syntax to MCP calls. Older CLIs without the field and unavailable/malformed context fail visibly rather than starting without organization context; an updated local CLI is required.

  Stock-Goose acceptance and npm/MCP Registry publication are separate release gates; the White-Label client is unchanged.

## 0.20.0

### Minor Changes

- e364eda: Make connector discovery show which providers are connected and point human and agent output to provider-specific usage hints. Remove the specialized offset-pagination options from `weldall request`; callers now follow each provider's pagination instructions with explicit requests.

### Patch Changes

- 667628f: Keep managed connections usable when an upstream endpoint rejects a request with HTTP 401, add safe Atlassian diagnostics, and support selectable granular scopes for every Jira, Jira Software, Jira Service Management, and Confluence route accepted by the connector.

## 0.19.0

### Minor Changes

- 5bf763c: Add Atlassian Cloud connectors for Jira and Confluence, with mandatory site allowlists, resource-level OAuth setup, and rotating offline credentials. Support Atlassian connector policy in IaC and provider-owned site metadata in connection details. Show provider-generated request examples and pagination guidance in human, JSON, and agent-oriented CLI output. Allow local cancellation cleanup when a provider does not support remote revocation, with an explicit warning.

## 0.18.0

### Minor Changes

- eecb200: Support OpenBao Transit envelope encryption for managed connectors and accept OPENBAO in declarative manifests. Keep OpenBao availability scoped to credential operations rather than administration or startup.

## 0.17.0

### Minor Changes

- 0d18dd8: Add owner-managed Google connections for Gmail and Calendar, with encrypted server-side credential storage, administrator configuration through the UI and IaC, and CLI commands to connect, inspect, reconnect, disconnect, and proxy requests through Weldall.

  Existing CLI workflows, including connector-free IaC, remain compatible with servers that do not support connectors. Connector commands and connector IaC declarations require the updated server.

## 0.16.0

### Minor Changes

- a8111a1: Add `--agentic` to `scopes`, `skills show`, and `skills find`, alongside `skills list`, and produce every `--agentic` payload with the format's reference encoder, `@toon-format/toon`, in place of the CLI's own. The output is TOON: `scopes` declares the assigned scopes inline and one row per resource, `skills show` writes one object and drops the duplicated skill body along with the fields an agent does not act on, and `skills find` writes a table of exactly what the local cache holds. As on `skills list`, the shape is not a contract and `--json` cannot be combined with it.

## 0.15.0

### Minor Changes

- 6c10a61: Hide the IaC commands (`init`, `validate`, `plan`, `up`, `import`, `unmanage`, `state`) from `weldall --help` and the bare `weldall` output unless a machine client is configured. They authenticate with `WELDALL_M2M_*`, so a browser login alone never makes them usable. The commands stay runnable while hidden.

### Patch Changes

- 80344af: Remove test-only credential, preferences, browser, HTTP bridge, and runtime hooks from published npm and standalone CLI artifacts. E2E coverage now uses explicitly instrumented test builds instead.

## 0.14.1

### Patch Changes

- 47b60d1: Keep standalone credentials separate from npm sessions and update the signed binary instructions.

## 0.14.0

### Minor Changes

- 9c2b3a7: Add `weldall skills list --agentic`, a TOON rendering of the visible catalog for agents to read. The header declares the row count, so an agent that reads a truncated catalog can tell. The shape is deliberately unstable and is not a substitute for `--json`.

## 0.13.0

### Minor Changes

- 12af225: Store the saved session through the operating system's credential service in-process on every runtime, including the standalone macOS executable, which previously went through `/usr/bin/security`. On macOS the keychain item is now created by the CLI itself, so only the Weldall executable can read it without a prompt; the standalone build is re-signed after compiling so the darwin-x64 executable gets a valid code identity too. After upgrading from an npm install or an older standalone build on macOS, run `weldall login` once more.

### Patch Changes

- 1358d09: Sign the macOS standalone executables with the Seibert Developer ID certificate and notarize them with Apple in the release workflow. Gatekeeper now runs a downloaded `weldall` binary without a warning, so the `xattr -d com.apple.quarantine` step is gone from the install instructions, and the saved session stays readable across CLI upgrades because the keychain trusts the signing identity rather than one specific build.

## 0.12.0

### Minor Changes

- f5fb616: Improve agent skill discovery and knowledge-base search steering. The CLI now caches and searches skill catalog previews, handles multi-word queries by ranking term overlap, and gives actionable fallback guidance when no cached skill matches. The Starlight integration now centers excerpts on literal query matches and lets site owners customize the generated search skill's opening discovery description.

## 0.11.2

### Patch Changes

- 1932dd0: Include the failed response body in `weldall request` errors: field errors from the facade (for example `sort: Invalid option: expected one of asc|desc`) now reach the agent instead of a bare `failed with HTTP 400` status line.

## 0.11.1

### Patch Changes

- f96499e: Add a once-daily, stderr-only notice when a newer `@weldall/cli` version is available, with the upgrade command matching your install method (npm or standalone).

## 0.11.0

### Minor Changes

- 4f9a993: Make help strictly local, cache validated discovery and signing keys, reuse verified access sessions, prepare resource authorization once per process, add bounded offset pagination with JSON Lines output, and add cached skill search and positional skill aliases.

## 0.10.0

### Minor Changes

- 2ae041c: Support the optional `skills.meta.appearance` field in skill catalogs and IaC manifests, with validation for its string record shape.

## 0.9.1

### Patch Changes

- d987bcd: Display assigned scopes directly in CLI access output instead of replacing them with potentially misleading permission descriptions.

## 0.9.0

### Minor Changes

- 16b8064: Add complete Ubuntu, macOS, and Windows CLI support plus self-contained standalone release assets. Initial standalone assets are unsigned and should be verified with the published SHA-256 checksums.

## 0.8.0

### Minor Changes

- 43587f9: Add native Weldall YAML infrastructure-as-code commands for scopes, resources, machine clients, administrator-managed skills, and assignments, with committed lockfile state, atomic planning/apply workflows, and Linux packaging with optional macOS Keychain support.

## 0.7.0

### Minor Changes

- 6aaeaa2: Add native Weldall YAML infrastructure-as-code commands, committed lockfile state, atomic planning/apply workflows, and Linux packaging with optional macOS Keychain support.

## 0.6.0

### Minor Changes

- 4c89941: Render human-facing CLI output with Ink using bordered, color-coded account, access, skill, configuration, notice, and help panels. Root help stacks the Weldall account, organization instructions, and capped scope and skill previews while preserving plain machine-readable output.

## 0.5.0

### Minor Changes

- 27eddb1: Add authenticated resource skill publication, persisted Weldall discovery, source metadata, partial catalog warnings, and extensible skill visibility values.

### Patch Changes

- e33b4e0: Show only API names in the status output's available APIs section.

## 0.4.1

### Patch Changes

- 62f4673: Require explicit approval for every native CLI login, make cross-process credential locking race-safe, and preserve rotated refresh credentials before follow-up validation.

  Harden SDK error responses, authorization-server metadata, replay classification, request-target matching, and published security guidance.

## 0.4.0

### Minor Changes

- 97a3552: Carry Weldall-verified email claims through ID-JAG exchange into downstream access tokens and expose them in the SDK authentication context.
- 0edef3d: Add streaming raw and multipart file uploads plus binary-safe, atomic response downloads to `weldall request`.

## 0.3.0

### Minor Changes

- 27ac58e: Render compact framed CLI context, cache administrator instructions, and distinguish all assigned scopes from permissions exposed by enabled APIs.

## 0.2.1

### Patch Changes

- aa7d279: Replace the animated CLI header with a centered Weldall wordmark and agent-focused introduction.

## 0.2.0

### Minor Changes

- f4c413e: Publish the macOS CLI through npm as @weldall/cli.
