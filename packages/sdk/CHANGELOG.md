# @weldall/sdk

## 0.22.0

### Minor Changes

- 57bbb93: Resources learn the display name of the person whose agent calls: `auth.identity.name`, from the new optional `name` claim of the ID-JAG and of the access token issued for it. It is only there to be shown. A name that is empty, longer than 200 characters or holds control or bidirectional formatting characters is left out and never makes a token invalid. It is also missing while Weldall itself is older than the claim. `issueIdJag` and `issueAccessToken` take an optional `name`.

## 0.21.0

### Minor Changes

- da02c4f: A client policy can set `replySuggestions`. With `true` a client that offers it shows up to three suggested replies after each answer, at one extra model call per round. Where groups disagree, `true` wins. The admin UI, the IaC manifest and its JSON schema accept the field. A server or CLI released before it refuses a policy that sets it: release the server and the CLI before applying such a policy.

## 0.20.0

### Minor Changes

- 21ef849: An MCP server may offer up to 200 tools instead of 100, and the CLI names the reason when Weldall rejects an MCP response.

## 0.19.0

### Minor Changes

- 5725d24: Connect any remote MCP server as a connector (`type: mcp`): administrators enter the server URL, OAuth scopes and, when the server offers no dynamic client registration, an OAuth client ID, its authorization server and a secret. Without a client ID, Weldall discovers the authorization server from the server's OAuth metadata. It always uses PKCE. The SDK exports `mcpServerConfigSchema`, and IaC manifests accept the new type on servers that advertise `mcp-server-v1`.

  MCP messages may now be nested 32 levels deep instead of 16, because real servers send tool schemas deeper than 16 levels. A CLI or SDK older than this release still rejects such tool lists.

  A CLI older than this release treats all generic MCP servers as one source in `weldall discover` and can answer a search for one server with the tools of another. Update the CLI everywhere before you connect more than one.

## 0.18.0

### Minor Changes

- 7cd73f7: An endpoint in `modelAccess` may name the `provider` the client sets up for it and its `models`, each with `name`, `context_limit` and `supports_vision`; both or neither. Clients offer these models beside every other model a person may choose, while `models` keeps making its list the only choice. When the default policy sets both, `models.provider` must be the endpoint's `provider` and `models.allowed` must contain each of its models; where a group's `models` does not, Weldall serves the endpoint without its own provider and models, so the group's list applies. The admin UI, the IaC manifest and its JSON schema accept the two fields. Clients released before them ignore them. A server or CLI released before them refuses a policy that sets them: release the server and the CLI, then apply the policy, then roll out the clients that rely on it.

## 0.17.0

### Minor Changes

- 9a89fbe: Allow IaC-managed machines to request short-lived workload identity tokens for external services. Configure `federationSubject` and use the SDK's `requestWorkloadIdentityToken` with the intended audience. The separate `/workloads` issuer reuses Weldall's signing key and JWKS; the discovery proxy can now serve its public metadata.

## 0.16.0

### Minor Changes

- fe6728a: The default client policy gets `modelAccess`, which replaces `modelKey` and tells clients how to reach the organization's models in one of three forms: the model app (`{ app }`), an endpoint with a key route that issues each person a key with their Weldall sign-in (`{ endpoint, api, credential: { route, scope } }`), or an endpoint where each person enters their own key (`{ endpoint, api, credential: "user" }`). `api` is `openai` or `anthropic`, and an optional `header` names the header that carries the key. The policy never holds a credential. Weldall accepts a key route only when an enabled resource supports its scope and accepts the route, and the scope is not a system scope; it checks this again when serving the policy and leaves `modelAccess` out if the resource is gone. Only the default policy may set it. The admin UI, the IaC manifest and its JSON schema accept the new field.

  `modelKey` stays accepted but not together with `modelAccess`, and a stored `modelKey` is served as the `modelAccess` it stands for. For clients that read only `modelKey`, `/api/me/policy` also serves `modelKey` where a `modelAccess` can be expressed in it. That derived field is removed once every supported desktop client and mobile app version reads `modelAccess`.

## 0.15.0

### Minor Changes

- 3c3e456: Resources can publish shared agents. The new `agents` option takes a provider whose `load({ cursor })` answers one page of agents (at most 500 agents and 2 MiB, `nextCursor` while more follow) and an optional `api` (`{ endpoint, scope }`) that says where clients keep and share agents at the resource. With it, the resource metadata names `weldall_agents_endpoint` (and `weldall_agents_api`), and the new `agents` handler serves `/.well-known/weldall-agents` to a single-use assertion of type `weldall-agents+jwt` whose `purpose` claim is `agents:read` (a JWT claim, not an OAuth scope); Hono's `registerRoutes` mounts it. Agent publication requires a replay store. The contracts are exported as Zod schemas with their types: `publishedAgentSchema`, `agentCatalogPageSchema`, `agentApiSchema` and `parseAgentCatalogPage` for the catalog, and `agentListSchema` (`AgentList`, `AgentSummary`, `AgentRegistry`, `AgentAudienceScope`, `AgentWarning`) for the answer of Weldall's `GET /api/me/agents`.

## 0.14.0

### Minor Changes

- 70ef87d: The client policy schemas accept `homeSkills`, the skill slugs the client pins on its home screen, and the default policy accepts `modelKey`, the `https` route from which the client fetches the user's personal model key. A new `DefaultClientPolicy` type describes the default policy.
- 51f34a0: The client policy schemas accept a boolean `sandbox` field.

## 0.13.0

### Minor Changes

- 2955f1d: Export the client policy document schemas (`clientPolicySchema`, `defaultClientPolicySchema`), their types and `CLIENT_POLICY_APPROVAL_MODES`, so servers and clients validate a policy against the same definition.

## 0.12.2

### Patch Changes

- 03f1d7f: Simplify the MCP display API by removing unused options and streamline its documentation.

## 0.12.1

### Patch Changes

- 12fa865: Preserve MCP App connectDomains in the bundled CLI validation schema so fetch-based PDF.js views work end to end. Keep object embeds blocked and remove obsolete object-origin forwarding; legacy objectDomains options remain accepted but ignored. Add a regression for connection metadata through authenticated native CLI reads.

## 0.12.0

### Minor Changes

- 22c772f: Allow MCP App resources to declare validated CSP `connectDomains` and `objectDomains` for direct browser network access and embeds.

## 0.11.0

### Minor Changes

- 04837c5: Add optional native MCP serving with existing DPoP authentication and explicit discovery/operation scopes. Unify bounded resource, connector-type, query and skill discovery behind the CLI, with session-local extension publication, explicit account continuation and additive whole-source dependencies. Preserve HTTP and shipped exact-tool dependency semantics. Include the Expenses reference resource with native tools/resources, a whole-resource review skill, matching development seed, and user/machine authorization tests. Load the native MCP runtime lazily to preserve standalone startup under the pinned Bun compiler. Cache native discovery metadata in bounded server memory for 60 seconds and validated catalogs in owner-only CLI files for five minutes, while retaining live authorization and revision checks. Add native MCP Apps: a TypeScript resource helper with source-bound asset CSP, native-only UI metadata transport, session-local UI references, and a sanitized Expenses view. Add HTML injection and framework-independent browser exports for sizing and configurable fullscreen/PiP. Public same-origin ES modules require an enforced display-only or resource-bound bridge. Add per-view tool allowlists, a browser call helper and host-bound extension dispatch with live authorization; unsupported clients fail closed. Expose typed browser APIs for chat messages, future-turn model context, own-resource listing/reads, external links, user-confirmed downloads, logs, display/lifecycle events and capability-aware sampling. The desktop wires supported host actions without dropping source isolation, scope checks or the network sandbox; model actions triggered by chat are distinct from direct allowlisted UI calls. The Expenses UI demonstrates non-persistent approve/deny previews. Provider inline code, connector Apps and cross-resource UI calls remain unsupported. This remains development work: Task 1's parity, performance, installed-host/next-model and real-pilot acceptance gates must close before release; no minimum published version is claimed.

## 0.10.0

### Minor Changes

- 65e5205: Add Atlassian MCP connections, private DPoP broker APIs, CLI/SDK access and skill-dependency activation. Credentials remain server-side; calls are not retried automatically. Deploy the matching migrations/server before updating clients. Configuration, authorization, host compatibility and limitations are documented in the MCP reference.
- 65e5205: Add scope-shared Atlassian service-account connections with UI-only encrypted keys, stable identifiers and live user/machine authorization. Personal OAuth remains owner-only. SDK calls use DPoP, enforce bounds and do not retry automatically.

## Unreleased

- Add a bounded, non-retrying DPoP MCP client for shared connections, with connector/connection discovery, tools, resources, calls and reads.

## 0.9.0

### Minor Changes

- f5fb616: Improve agent skill discovery and knowledge-base search steering. The CLI now caches and searches skill catalog previews, handles multi-word queries by ranking term overlap, and gives actionable fallback guidance when no cached skill matches. The Starlight integration now centers excerpts on literal query matches and lets site owners customize the generated search skill's opening discovery description.

## 0.8.0

### Minor Changes

- 9e737d9: Extend `@weldall/sdk/starlight` with a protected `GET /api/content` endpoint (configurable via `contentPath`, default `/api/content`) that returns full page markdown as `{ path, title, description, content, subject }`, with raw bodies persisted to `.weldall-search/documents.json` at build and copied into the build output. Also allow site owners to customize the generated `search` skill via `weldallSearch(host, { skills: { search: { title?, content?, extraRules? } } })`, with overrides persisted to `.weldall-search/config.json`. The generated skill now documents both the search and page-read commands and their response shapes.

## 0.7.0

### Minor Changes

- 34d9797: Add `@weldall/sdk/starlight`: a Starlight/Astro integration that exposes a Weldall-SDK-authenticated full-text search endpoint (`/api/search`) over the site's own MDX content. It indexes the content at build time with configurable language-specific Orama stemming and stop-word removal, protects the endpoint with DPoP + a `search:read`-style scope, and publishes a skill catalog so Weldall auto-discovers the `search` skill. The interface mirrors `initWeldall(host, options)`. Orama and gray-matter are optional peer dependencies, loaded lazily, so the core SDK footprint is unchanged.

## 0.6.0

### Minor Changes

- 2ae041c: Support the optional `skills.meta.appearance` field in skill catalogs and IaC manifests, with validation for its string record shape.

## 0.5.0

### Minor Changes

- ac4d043: Allow resource servers to retrieve Weldall authorization-server metadata and signing keys through a dedicated discovery proxy while retaining canonical issuer validation.

## 0.4.0

### Minor Changes

- 2b79697: Add private-key machine client credentials with independent resource/scope access selection and DPoP-bound target verification.

## 0.3.0

### Minor Changes

- 27eddb1: Add authenticated resource skill publication, persisted Weldall discovery, source metadata, partial catalog warnings, and extensible skill visibility values.

## 0.2.1

### Patch Changes

- 62f4673: Require explicit approval for every native CLI login, make cross-process credential locking race-safe, and preserve rotated refresh credentials before follow-up validation.

  Harden SDK error responses, authorization-server metadata, replay classification, request-target matching, and published security guidance.

## 0.2.0

### Minor Changes

- 97a3552: Carry Weldall-verified email claims through ID-JAG exchange into downstream access tokens and expose them in the SDK authentication context.

## 0.1.0

### Minor Changes

- 3971089: Publish the framework-neutral Weldall resource-server SDK with Hono, Next.js, and Astro adapters.
