# @weldall/goose

## 0.5.7

### Patch Changes

- 21ef849: An MCP server may offer up to 200 tools instead of 100, and the CLI names the reason when Weldall rejects an MCP response.

## 0.5.6

### Patch Changes

- 5725d24: `discover_integrations` says that a generic MCP server is found with a query, not by connector type. Tools of a connector name the connector in their description, so same-named tools of two servers can be told apart.

## 0.5.5

### Patch Changes

- 3473e52: `send` accepts the header `X-Atlassian-Token`, so files the user attached to the chat can be uploaded to a Jira issue. Before, the call failed as an invalid request.

## 0.5.4

### Patch Changes

- 57a0bd0: `discover_integrations` says that every call needs `query` or a selector and that `catalogOnly` only works beside them. A call with neither now says what is missing instead of "Invalid tool arguments".

## 0.5.3

### Patch Changes

- 8468563: `send` advertises a schema Anthropic models accept: no top-level `allOf`. A connection without `requiredScopes` is still refused.

## 0.5.2

### Patch Changes

- 9022f13: `discover_integrations` with a query and selectors in one call now discovers the selectors and ignores the query, instead of failing. Models often send both, and the failure showed as an error card in the chat.
- 72c3d0a: `send` with a `json` body given as serialized object or array text now sends the parsed value. Before, the provider received a JSON string literal, which Jira rejects as "Invalid request payload" when creating an issue.

## 0.5.1

### Patch Changes

- 4217ee0: The Weldall server and the discovery proxy are licensed under the Business Source License 1.1 from this release on: development, testing, staging and demonstration stay free, production use needs a commercial license from Seibert Products GmbH, and each version becomes Apache-2.0 four years after its release. Both images carry the license file. Earlier releases stay under FSL-1.1-ALv2. The Goose extension, the agent plugins, the examples and the schemas stay FSL-1.1-ALv2 and now ship that license file (the Goose extension had only a placeholder).
- 7d6aecd: `discover_integrations` with a query and selectors (resources, connector types or skills) in one call now fails as `invalid_request` instead of `cli_failed`, and the tool description says to use one or the other.

## 0.5.0

### Minor Changes

- c2a0a70: `send` uploads files the user attached to the chat: `file` sends one as the request body, `form` sends multipart parts. Uploads are allowed only for files listed in `WELDALL_GOOSE_ATTACHED_LIST`, which the host writes.
- 1118684: The agent can open Word, Excel, PowerPoint and PDF files from a connection and sees each connection's usage hints.

## 0.4.6

### Patch Changes

- ad95cb1: Queue CLI calls beyond the four that run at once instead of failing them with `busy`; up to sixteen calls wait, and the wait counts toward the call's timeout.

## 0.4.5

### Patch Changes

- d9ca3e5: Advertise `requiredScopes` as conditionally required for managed-connection sends, including read-only POST query transports, and return a specific error when it is missing.

## 0.4.4

### Patch Changes

- 9f34626: Retry transient credential-store and read-only provider failures, preflight managed-connection permissions before writes, and support skill-documented read-only POST transports.

## 0.4.3

### Patch Changes

- 12fa865: Preserve MCP App connectDomains in the bundled CLI validation schema so fetch-based PDF.js views work end to end. Keep object embeds blocked and remove obsolete object-origin forwarding; legacy objectDomains options remain accepted but ignored. Add a regression for connection metadata through authenticated native CLI reads.

## 0.4.2

### Patch Changes

- ab6b77e: Use focused integration discovery with activation as the default entry point when supported by the local CLI. Reuse active tools, reserve catalog-only discovery for explicit catalog requests, and retain the skill-search workflow for older CLIs.

## 0.4.1

### Patch Changes

- 1244f7a: Preserve validated MCP App connection and object CSP domains when Goose re-sanitizes native UI resources.

## 0.4.0

### Minor Changes

- 04837c5: Add optional native MCP serving with existing DPoP authentication and explicit discovery/operation scopes. Unify bounded resource, connector-type, query and skill discovery behind the CLI, with session-local extension publication, explicit account continuation and additive whole-source dependencies. Preserve HTTP and shipped exact-tool dependency semantics. Include the Expenses reference resource with native tools/resources, a whole-resource review skill, matching development seed, and user/machine authorization tests. Load the native MCP runtime lazily to preserve standalone startup under the pinned Bun compiler. Cache native discovery metadata in bounded server memory for 60 seconds and validated catalogs in owner-only CLI files for five minutes, while retaining live authorization and revision checks. Add native MCP Apps: a TypeScript resource helper with source-bound asset CSP, native-only UI metadata transport, session-local UI references, and a sanitized Expenses view. Add HTML injection and framework-independent browser exports for sizing and configurable fullscreen/PiP. Public same-origin ES modules require an enforced display-only or resource-bound bridge. Add per-view tool allowlists, a browser call helper and host-bound extension dispatch with live authorization; unsupported clients fail closed. Expose typed browser APIs for chat messages, future-turn model context, own-resource listing/reads, external links, user-confirmed downloads, logs, display/lifecycle events and capability-aware sampling. The desktop wires supported host actions without dropping source isolation, scope checks or the network sandbox; model actions triggered by chat are distinct from direct allowlisted UI calls. The Expenses UI demonstrates non-persistent approve/deny previews. Provider inline code, connector Apps and cross-resource UI calls remain unsupported. This remains development work: Task 1's parity, performance, installed-host/next-model and real-pilot acceptance gates must close before release; no minimum published version is claimed.

## 0.3.0

### Minor Changes

- 65e5205: Add Atlassian MCP connections, private DPoP broker APIs, CLI/SDK access and skill-dependency activation. Credentials remain server-side; calls are not retried automatically. Deploy the matching migrations/server before updating clients. Configuration, authorization, host compatibility and limitations are documented in the MCP reference.

### Patch Changes

- 65e5205: Add scope-shared Atlassian service-account connections with UI-only encrypted keys, stable identifiers and live user/machine authorization. Personal OAuth remains owner-only. SDK calls use DPoP, enforce bounds and do not retry automatically.

## 0.2.1

### Patch Changes

- 9aa34ee: Add an explicit text response mode for bounded textual responses with content types such as `multipart/mixed`, allowing Gmail batch results to be returned inline without enabling binary downloads or file output.

## 0.2.0

### Minor Changes

- 07ea2fe: Add the standalone `@weldall/goose` stdio MCP package with skill search, catalog browsing, skill documents, connections, and separate read/write tools. It delegates to the local Weldall binary in PATH without shipping binaries or handling credentials. It uses the existing JSON commands and returns bounded, ANSI-cleaned stderr diagnostics with exit codes.

  Advertise reference-free input schemas for Goose Code Mode while retaining strict runtime JSON validation. Include connection IDs, connector enabled state, requested/granted scopes and optional details in `list_connections`, avoiding a separate shell inspection while preserving pagination and explicit field filtering.

  Teach Goose to map CLI examples in unchanged skill documents to MCP calls, including method/body/header flags, connection selection and explicit unsupported-operation boundaries. Keep routine internal details out of user-facing responses; explain account choices and access problems in plain language without hiding failures or uncertainty. This is agent guidance, not enforcement over other host tools.

  Add `organizationInstructions` to CLI `status --json`: the live text, an empty string when unconfigured, or null when loading fails. Load this field before MCP startup and include it unchanged in the host prompt. Preserve organization-specific discovery/routing rules while mapping CLI syntax to MCP calls. Older CLIs without the field and unavailable/malformed context fail visibly rather than starting without organization context; an updated local CLI is required.

  Stock-Goose acceptance and npm/MCP Registry publication are separate release gates; the White-Label client is unchanged.
