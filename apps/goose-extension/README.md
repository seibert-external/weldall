# Weldall for Goose

Use Weldall skills and connected services in Goose through a local stdio MCP extension.

## Requirements

- Node.js 22.15 or newer.
- The local Weldall binary in PATH, logged in and supporting `organizationInstructions` in `weldall status --json`.

## Setup

Add a **Command-Line Extension** in Goose with a 660-second timeout (longer than the ten minutes starting or publishing an app may take):

```sh
npx -y @weldall/goose@0.1.0
```

Keep Code Mode disabled in Goose 1.51 so organization instructions reach the model.

## Shared discovery (development branch)

When the local CLI explicitly advertises `nativeDiscoveryVersion: 1` in `status --json`,
the extension exposes `discover_integrations({ resources: ["expenses"], connectorTypes:
["atlassian-mcp"], skills: ["expenses.review"] })`, or `{ query: "expenses" }`. It resolves through
the CLI and atomically publishes each successful source’s tools and ordinary resources, then
emits list-change notifications before returning instructions/outcomes. `catalogOnly: true`
does not activate. Ambiguity uses `select_mcp_connection` with an explicitly chosen offered ID.
`read_skill_document` uses this same resolver and reports incomplete dependencies.

For capable CLIs, the default workflow starts with focused discovery and activation, including
capability questions, unless organization instructions require another workflow. Already active
tools are reused directly; no preliminary skill search is needed. Reserve `catalogOnly: true` for
explicit catalog-only overviews without activation. Activation never authorizes writes. Older CLIs
retain the search-skills-first workflow.

Repeat a selection to refresh its catalog. `{ remove: ["resource:expenses", "connector:work"] }`
removes live handlers without forgetting the session’s account choice; removal cannot enable a
silent account switch. A detected identity/origin change clears old routes and requires fresh
discovery. Identical concurrent discovery coalesces; cancelling one waiter does not cancel others.

Discovered tools use readable names such as `native_list_expenses_<12-hex-suffix>` and
`mcp_search_<12-hex-suffix>`. The suffix distinguishes the source, identity, route and original
tool name; readable parts are sanitized and shortened to keep the full `weldall__`-prefixed
Goose name within 64 characters. Always use the advertised name rather than constructing one.

Bindings contain only routing metadata. Calls use the exact resource identity, catalog revision,
Weldall origin and principal; unknown names/URIs cannot establish routes. A new activation instance
starts empty, and a discovered identity/origin change invalidates the previous maps. Native
permission checks still happen at the resource; this is not a credential store.

Use the CLI and extension built from this branch for the preview. Older CLIs keep the existing
skill workflow and do not receive an unsupported discovery command. Existing connector skills
retain their exact selected tools unless an explicit whole-source selection broadens them.
New-form skills require a capable CLI/server and are rejected by older parsers, not silently
reported as fully activated.

The in-memory MCP tests verify notification ordering and immediate tool-list refresh. Stock
Goose, the white-label adapter, Code Mode and packaged-host behavior still need manual acceptance;
do not infer host/model refresh guarantees from the protocol tests alone.

## Native resource MCP Apps (development branch)

Native tools may reference an HTML/CSS view in `_meta.ui.resourceUri`. The extension checks that
the view exists in that source's catalog, preserves a source/session-local `ui://` URI, and routes
resource reads through the existing direct CLI path. Connector/connection UI metadata is still
stripped. Hosts without MCP Apps support continue to receive normal text tool results.

Before returning native UI HTML to Goose, the extension applies the SDK's HTML sanitizer
and restrictive document CSP. This covers text and base64 content, even when the provider changes
the MIME type. Assets remain bound to the registered resource origin; validated provider CSP connection
domains are forwarded into the second sanitizer pass. Objects stay blocked: use PDF.js/fetch/canvas,
not PDF plugins. CLI 0.22.1 or newer is required for `connectDomains`; 0.22.0 strips that metadata.
Provider inline code is removed and replaced with the SDK\'s CSP-hashed display bootstrap. Public
ES modules load only after a compatible host advertises `weldall/app-bridge`,
`weldall/display-only` or `weldall/resource-tool-calls` (version 1).
A catalog-level `_meta.ui.allowedTools` opts a view into calls to named tools of that same registered resource.
Every registered native HTML view receives an opaque handle for its own resource access, even when
its tool allowlist is empty. The extension generates the handle; provider metadata/HTML cannot supply it.

The host keeps the handle out of the iframe and injects it into `call_resource_ui_tool`, an app-only
dispatcher hidden from the model. Every tool dispatch checks the current resource binding and allowlist,
then uses the existing CLI issuer/subject/revision/resource guards and live scope authorization.
The app-only `read_resource_ui_resource` dispatcher lists the bound catalog (no URI) or reads a known
upstream URI of that exact binding. Foreign/local-routed URIs and caller-supplied routing are rejected.
UI-initiated reads never mint or expose new host handles.
At most 128 view handles are retained; evicted or replaced bindings require a fresh view read.
Native MCP calls are never retried. Goose's existing Auto-mode requirement remains in force; no Rust changes
or general-purpose App permission changes are needed.

Ordinary UI-linked tools remain model-only. The desktop enables chat, future-turn context, resource reads,
links, user-confirmed downloads, logs and lifecycle actions through the SDK. Direct discovery/connector/
foreign-resource calls and arbitrary HTTP fetching remain unavailable. Chat messages can trigger model
actions using any of the chat's tools: the UI allowlist does not constrain subsequent model actions.
Older extensions/clients have no usable resource binding and fail closed. Other Goose extensions retain
their existing bridge. See the SDK README for capability negotiation and host-specific limitations.

See [the Expenses demo](../expenses/README.md#show-the-demo-ui-in-goose) for the first UI.
Restart the branch extension after rebuilding. The MCP integration tests cover metadata and HTML
transport; actual iframe rendering in an installed Goose remains a separate acceptance check.

## Starting and publishing apps (development branch)

Seven tools let the agent start, publish and look after the person's own apps through the
organization's app registry. Each runs the installed CLI's `weldall app …` command (or, for
`list_share_permissions`, `weldall scopes`) with `--json`
and adds nothing of its own: choosing the registry, creating the app, merging, pushing through the
registry's git route and credentials stay in the CLI (see "Publishing an app" in the CLI README).

| Tool                     | CLI command   | Inputs                                                                                                                                               |
| ------------------------ | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start_app`              | `app start`   | `folder` (new or empty), `template`, `name`, `description`, `share?`, `url?`, `registry?`                                                            |
| `publish_app`            | `app publish` | `folder`; for a folder without an app `name`, `description`, `share?`, `url?`, `template?`; `registry?`, `title?`, `body?`, `resolve?`, `decisions?` |
| `sync_app`               | `app sync`    | `folder`, `resolve?`, `decisions?`                                                                                                                   |
| `app_status`             | `app status`  | `folder`, or `appId` with `registry?`                                                                                                                |
| `list_apps`              | `app list`    | `registry?`                                                                                                                                          |
| `confirm_app`            | `app confirm` | `appId` with `registry?`, or `folder`                                                                                                                |
| `list_share_permissions` | `scopes`      | none                                                                                                                                                 |

A new app starts with `start_app`: the registry hands out a template's content only as a new
app's repository, so the app is created at the start and its repository is fetched into the new
folder, which then records its template and app. The agent builds there and later calls
`publish_app` with the folder alone. The registry has no list of its templates, so the agent asks
the person (an unknown name is answered with `unknown_template`, whose message names the available
ones).

Who sees an app is the list `scopes` in the folder's `weldall-app.yml` (or `share` when the app is
created). `list_share_permissions` lists the permissions the person holds that an app can be shared
with; the tool texts tell the agent to propose one from it, let the person choose, never make up a
permission name, and publish a change of who sees the app only after the person confirmed it.
When a publish changes the file, `weldall app publish` checks the change under the registry's rules
before it sends anything and stops with `app_file_invalid` (`data.problems`, per field),
`app_file_removed`, `app_file_scope_not_held` (`data.scopes.notHeld` and `data.scopes.held`) or
`app_file_scope_unverifiable`. `app_status` passes on `reviews[].bot` (true, false, or null for an
author the Git host does not identify), `requestedReviewers` and `reviewSummary` when the registry
reports them. Its summary never counts an approval by a bot or an unknown author as a person's,
relies on `reviewSummary` rather than the 30 reviews shown, and makes no statement about who has
not approved when reviews are missing; against a registry without these fields it says nothing about
bots.

Every value is passed as one `--option=value` argument without a shell (an app id is a positional
argument whose pattern never starts with `-`); folders must be absolute paths, decision paths
relative to the folder. Results carry `outcome`, `summary` and `nextSteps` built from fixed text,
counts and states, plus `data` with everything that comes from the repository, the registry, the
organization's Git or other people: file paths, conflict details, notices, warnings, links, review
texts, reviewer and check names, app names, and the CLI's message and hint. `data` is bounded (at
most 200 entries per list with an `omitted` count, length-limited texts), stripped of control,
bidirectional and zero-width characters, and links other than HTTPS are dropped.

On `conflict` and `refused` nothing is published and the result is not an error: `nextSteps` names
the way forward (`resolve`, then one decision per file in `data.conflict.files`, which the person
makes; remove a refused file or add it to `.gitignore`). Each conflicted file carries its
`position`, its allowed `choices`, `markers` (edit them away before choosing `folder`) and
`pathAltered`; a decision names the file by `path` or by `position` (passed as `--decide-at`),
the latter required when cleaning changed the shown path. `pull_request_not_opened` means the change was sent but its pull
request is missing (`published: false`, `sent: true`); publishing again opens it without pushing
again. A CLI error returns `error.cliCode` (only codes the tool knows; any other, such as a registry's own,
is `other` with the code in `error.data.code`) with fixed `nextSteps` for known codes (`login`,
`publishing_not_set_up`, `scope_missing`, `template_missing`, `app_details_missing`,
`reviewer_team_access_missing`, …) and the CLI's message and hint under `error.data`. When Weldall
lists several registries, the CLI never picks one: `registry_ambiguous` returns
`error.data.registries` with each registry's `key`, `name`, `origin` and `state` (`usable`,
`permission_missing` with the `permission`, `not_publishing`, `has_app`, `not_used`), and the agent
asks the person, then calls again with `registry`. The registry's warnings (for example a reviewer
team that could not be requested) are in `data.warnings` with a fixed next step.

`name`, `description`, `share` and `url` only count when the app is created; a later publish
reports them as unused, and the app's name, description, sharing and link change through
`weldall-app.yml` in a pull request. An app name starting with `-` is refused before the CLI runs
(`invalid_app_name`). A result too large for the host after a publish succeeded keeps its outcome
and shortens its lists, saying so; the app commands may print up to 12 MB.

Starting or publishing may take up to ten minutes (creating the app, then a push of up to about
five minutes), so the Goose extension timeout must be longer: 660 seconds, as in Setup. A timeout,
cancellation or oversized output is reported as `publish_interrupted` or `start_interrupted`: these
tools are never retried automatically, and the same call continues where the interrupted one
stopped. A CLI without `weldall app` (or without one of its commands or options) yields
`cli_outdated` with a request to update the CLI; the other tools keep working. A Weldall server that
lists no registries yields `publishing_not_set_up`.

## Textual response content types

The `get` and `send` tools normally parse text and JSON responses automatically. For an endpoint
documented to return textual bytes with another content type, such as Gmail's `multipart/mixed`
batch response, set `responseMode` to `text`. The response is returned inline under the extension's
existing output limits.

## Opening files from a connection

`get` with `responseMode` `docx`, `xlsx`, `pptx` or `pdf` saves the response in the chat's working
folder, which Goose names with each call, and returns its path. Limits are 25 MB per file and 100 MB
per session (one extension process); files unchanged since are removed when the session ends.

## File uploads

`send` takes at most one body: `json`, `text`, `file` or `form`.

- `file`: absolute path of a file sent as the whole body (`--upload-file`). Without a
  `Content-Type` header the CLI sends `application/octet-stream`.
- `form`: multipart parts (`--form`), each `{ name, value }` for a text field or
  `{ name, file, type? }` for a file. `type` defaults to `application/octet-stream`. A name
  must not contain `=`, a text value must not start with `@`, and no `Content-Type` header is
  allowed.

Only files the user attached to the chat can be uploaded. The host sets
`WELDALL_GOOSE_ATTACHED_LIST` to the path of a file it writes, with one resolved absolute path
per line. The extension reads that list on every call. A path to upload must resolve, links
included, to a regular file of at most 100 MB whose resolved path equals a line of the list as
written; list lines are not resolved again, so a listed file later replaced by a link does not
match. The CLI receives the resolved path. Otherwise `send` refuses before the CLI runs. Without
the variable, as in stock Goose, every upload is refused.

## Request retries and managed connections

The `get` tool may retry a read after HTTP 429, 502, 503 or 504 with bounded backoff. The `send`
tool is never retried, including when a skill documents POST as a repeatable read-only transport or
when the outcome is ambiguous. Before a managed-connection send, pass the exact provider
permissions documented by the loaded skill as `requiredScopes`; the selected connection must be
enabled, `READY`, and grant every required permission. A missing or unavailable connection stops
the request before it is sent.
