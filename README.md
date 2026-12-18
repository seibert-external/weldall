<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/weldall-logo-on-dark.svg" />
    <img alt="Weldall CLI" src="docs/assets/weldall-logo.svg" width="364" height="50" />
  </picture>
</div>

<p align="center">
  <strong>Serve AI-agent skills centrally and connect company resources to the right people, groups, and machines.</strong>
</p>

<p align="center">
  <a href="https://weldall.ai">weldall.ai</a>
</p>

<p align="center">
  <a href="https://github.com/seibert-external/weldall/blob/main/LICENSE"><img alt="License: BUSL-1.1" src="https://img.shields.io/badge/license-BUSL--1.1-blue.svg" /></a>
  <a href="https://datatracker.ietf.org/doc/html/draft-ietf-oauth-identity-assertion-authz-grant-04"><img alt="ID-JAG" src="https://img.shields.io/badge/OAuth-ID--JAG-8b5cf6" /></a>
  <a href="https://datatracker.ietf.org/doc/html/draft-parecki-oauth-jwt-dpop-grant-01"><img alt="JWT DPoP Grant" src="https://img.shields.io/badge/OAuth-JWT%20DPoP%20Grant-8b5cf6" /></a>
  <a href="https://www.rfc-editor.org/rfc/rfc9449.html"><img alt="RFC 9449 DPoP" src="https://img.shields.io/badge/RFC-9449%20DPoP-2563eb" /></a>
  <a href="https://www.rfc-editor.org/rfc/rfc8252.html"><img alt="RFC 8252" src="https://img.shields.io/badge/RFC-8252%20Native%20Apps-2563eb" /></a>
  <a href="https://docs.weldall.ai"><img alt="Docs" src="https://img.shields.io/badge/docs-docs.weldall.ai-6366f1" /></a>
  <a href="https://seibert.link/weldalldiscord"><img alt="Join our Discord" src="https://img.shields.io/badge/chat-Discord-5865F2?logo=discord&logoColor=white" /></a>
</p>

<p align="center">
  Want help installing Weldall CLI? We set it up on your servers for free.
  <a href="https://seibert.link/freeweldallsetuphelp">Promotional Video (80 secs)</a>
</p>

---

<img src="docs/assets/seibert-group-team-overlay.png" alt="The Seibert/Media group team" width="1280" />

## What is Weldall CLI?

Weldall CLI is a central access layer between **employees with their agents (like Claude, Copilot, pi, Open Code, ...)** on one side and **company APIs and skills** on the other. It defines, in one place:

1. **Which capabilities agents may use** — published as _skills_ in a central catalog.
2. **Who gets them** — per person, per group, or per machine, configured in the UI or in YAML files.
3. **Where they apply** — each _resource_ (a service or API) defines its own supported permissions and request scope.

Capabilities are defined centrally by administrators. Agents discover what they are allowed to do via the Weldall CLI. Each employee's agent gets its own skill set from the catalog, so you steer what your agents can do centrally and roll out the same workflows consistently across the company.

Built-in [managed connections](apps/cli/README.md#managed-connections) add owner-only Google Workspace, Jira, Confluence, and Microsoft 365 access: provider tokens stay encrypted on Weldall, and users approve the configured permissions during setup. Non-secret connector settings and the immutable envelope-provider choice support both the admin UI and IaC.

The **agent never sees an access token.** The local CLI keeps credentials in the operating system's secure credential store and sends short-lived, device-bound (DPoP) requests itself. Captured tokens cannot be replayed on another machine, and every granted or denied request is recorded for audit.

<p align="center">
  <img src="docs/assets/screenshot-skills.png" alt="The central skill catalog shows which capabilities exist" width="720" />
</p>

## Who is this for?

- **You run a company (or an IT department)** and a couple of vibe coders are building important apps for it. Instead of letting them sprinkle API tokens all over the place, you get one place to see what those apps can touch and to revoke it again.
- **You serve AI-agent skills centrally** — a federated skill directory, so what your systems can do lives in one catalog. Everyone gets their own directory, based on their permissions.
- **You connect different services to different groups** — some scopes for one team, other scopes for another, all without editing code.
- **You run your own identity provider** — users sign in through the SSO they already use; machines authenticate as their own registered identities, and groups can come from LDAP or Active Directory.
- **You build internal APIs** and don't want to roll your own auth for every one — there are drop-in resource-server SDKs for TypeScript (Fetch, Hono, Next.js, Astro) and Python (FastAPI, Django).

<div align="center">
  <img src="docs/assets/weldall-chat.gif" alt="Demo: an employee asks their agent to show all company employees via the Weldall CLI" width="480" />
</div>

## A reference implementation of modern OAuth

Weldall CLI is a reference implementation of the next generation of OAuth for agentic applications: it uses DPoP-bound API requests and ID-JAGs to reduce the risk of credential leaks.

| Specification                                                                                                                                   | What it provides                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ID-JAG — Identity Assertion JWT Authorization Grant](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-identity-assertion-authz-grant-04) | The authorization server issues a short-lived identity assertion for a specific resource, client, scope set, and device — the core grant that lets an agent act without holding a token. |
| [JWT Authorization Grant with DPoP](https://datatracker.ietf.org/doc/html/draft-parecki-oauth-jwt-dpop-grant-01)                                | The downstream authorization server verifies the DPoP proof against the ID-JAG assertion's key binding and exchanges it for an access token bound to the same key.                       |
| [RFC 9449 — DPoP (Demonstrating Proof of Possession)](https://www.rfc-editor.org/rfc/rfc9449.html)                                              | Sender-constrained tokens: a stolen token is useless on another machine.                                                                                                                 |
| [RFC 8252 — OAuth 2.0 for Native Apps](https://www.rfc-editor.org/rfc/rfc8252.html)                                                             | Browser-based sign-in for the CLI, with explicit consent.                                                                                                                                |
| [RFC 7636 — PKCE](https://www.rfc-editor.org/rfc/rfc7636.html)                                                                                  | Protects the native authorization code exchange.                                                                                                                                         |
| [RFC 9700 — OAuth Security Best Current Practice](https://www.rfc-editor.org/rfc/rfc9700.html)                                                  | Applied throughout the authorization server and client.                                                                                                                                  |

## Quick start

### Install the local CLI

```sh
npm install --global @weldall/cli@latest
weldall --version
weldall config set-issuer https://weldall.example.com
weldall login
```

Standalone binaries (no Node.js required) are available for Linux x64, Windows x64, and macOS from the [releases page](https://github.com/seibert-external/weldall/releases).

### Stock Goose extension

[`@weldall/goose`](apps/goose-extension/README.md) exposes skill search, skill documents, connections, and separate read/write tools over local stdio MCP. It delegates authentication to the local Weldall binary in PATH; it never installs a CLI or reads credentials itself. See the package README for local branch testing, version-pinned installation and compatibility requirements.

### A typical inspection flow

```sh
weldall status          # who am I, what can I do?
weldall whoami --json
weldall scopes          # which scopes are granted?
weldall skills find expense
weldall skills list     # browse all visible capabilities
weldall skills expenses.review
```

### Make an authenticated request

```sh
weldall request --scope expenses:read \
  https://expenses.example.com/api/expenses
```

Every request requires an absolute HTTPS URL and at least one `--scope`; the CLI checks the target against the registered resources before sending anything.

## What's in the box

The [Expenses demo](apps/expenses/README.md) demonstrates HTTP and native MCP reads, scoped tools, protected resources and skill-driven activation, with a local walkthrough and permission-denial tests.

| Workspace                                 | Purpose                                                                                         |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [`@weldall/weldall`](apps/weldall/)       | The Next.js authorization server and administration UI.                                         |
| [`@weldall/cli`](apps/cli/)               | Cross-platform CLI: IaC, interactive OAuth login, capability discovery, authenticated requests. |
| [`@weldall/goose`](apps/goose-extension/) | Stock Goose stdio MCP server using the local Weldall binary.                                    |
| [`@weldall/sdk`](packages/sdk/)           | TypeScript resource-server SDK for Fetch, Hono, Next.js, and Astro.                             |
| [`weldall-sdk`](packages/python-sdk/)     | Python resource-server SDK for framework-neutral use, FastAPI, and Django.                      |
| [`@weldall/dev-idp`](apps/dev-idp/)       | A local-only OpenID Connect provider for development.                                           |
| [`@weldall/expenses`](apps/expenses/)     | A demo resource server protected by the SDK.                                                    |
| [`@weldall/docs`](apps/docs/)             | The documentation site (German and English).                                                    |
| [`@weldall/db`](packages/db/)             | The Prisma database package and migrations.                                                     |

## Compatibility

Weldall works with any agent that can invoke the CLI. We recommend the open-source agents we use every day:

| <img src="apps/docs/src/assets/compatibility/openwork.svg" width="22" height="22" align="center" /> [OpenWork](https://openworklabs.com) | <img src="apps/docs/src/assets/compatibility/pi.svg" width="22" height="22" align="center" /> [Pi](https://pi.dev) |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Desktop app                                                                                                                              | Terminal agent                                                                                                     |

[Claude Code](https://docs.anthropic.com/en/docs/claude-code), [OpenCode](https://opencode.ai), [Codex CLI](https://developers.openai.com/codex/), and [Gemini CLI](https://github.com/google-gemini/gemini-cli) can also invoke the CLI.

Runs on <img src="apps/docs/src/assets/compatibility/apple.svg" width="16" height="16" align="center" /> macOS (Apple Silicon + Intel), <img src="apps/docs/src/assets/compatibility/windows8.svg" width="16" height="16" align="center" /> Windows (x64), and <img src="apps/docs/src/assets/compatibility/linux.svg" width="16" height="16" align="center" /> Linux (x64).

Works with every OIDC provider:

<p align="center">
  <img src="apps/docs/src/assets/providers/google.svg" alt="Google Workspace" height="28" />
  <img src="apps/docs/src/assets/providers/entra-id.svg" alt="Microsoft Entra ID" height="28" />
  <img src="apps/docs/src/assets/providers/okta.svg" alt="Okta" height="28" />
  <img src="apps/docs/src/assets/providers/auth0.svg" alt="Auth0" height="28" />
  <img src="apps/docs/src/assets/providers/keycloak.svg" alt="Keycloak" height="28" />
  <img src="apps/docs/src/assets/providers/authentik.svg" alt="authentik" height="28" />
  <img src="apps/docs/src/assets/providers/openid.svg" alt="OpenID Connect" height="28" />
</p>

Vendor names and logos are trademarks of their respective owners and indicate interoperability only.

## Deployment encryption

Weldall encrypts application secrets, including connector OAuth client secrets, with `WELDALL_CREDENTIAL_ENCRYPTION_KEY`. For user connection credentials, you choose how encryption keys are managed when you create the connector:

- `LOCAL_ENV` uses `WELDALL_CONNECTOR_KEK`, a separate key shared by all local connectors. It encrypts the individual data keys that Weldall generates for each credential write.
- `OPENBAO` uses OpenBao Transit instead. Set `WELDALL_OPENBAO_HOST` and `WELDALL_OPENBAO_TOKEN` on the server. OpenBao creates a `weldall-connector-<uuid>` key for each connector on first use. Weldall only contacts it to encrypt or decrypt connection data and never rotates or deletes these keys itself.

Both local deployment keys must be canonical base64 encodings of 32 bytes. Keep them unchanged and back them up securely, separate from the database backups. Losing or replacing a key makes the secrets encrypted with it unreadable. This encryption protects against a stolen database, not an attacker who also controls the Weldall server or its environment.

See [setup](apps/docs/src/content/docs/weldall-setup.md) and [connectors](apps/docs/src/content/docs/connectors.md) for configuration and backup guidance.

## Documentation

Full documentation lives at **[docs.weldall.ai](https://docs.weldall.ai)**

- [Compatibility](apps/docs/src/content/docs/compatibility.mdx) — recommended agents and supported operating systems.
- [A complete agent run](apps/docs/src/content/docs/agent-run.mdx) — the protocol walkthrough.
- [Security model and OAuth standards](apps/docs/src/content/docs/oauth-security.mdx) — DPoP, ID-JAG, and the protocol's security guarantees.
- [How to integrate a service](apps/docs/src/content/docs/service-configuration.md) — protect your API with the SDK.
- [Machine authentication](apps/docs/src/content/docs/machine-authentication.mdx) — machines as first-class identities.
- [Group providers](apps/docs/src/content/docs/group-provider-http-interface.md) — read groups and memberships from LDAP or Active Directory environments.
- [`@weldall/sdk` reference](packages/sdk/README.md) — TypeScript route protection, skill catalogs, framework adapters.
- [`weldall-sdk` reference](packages/python-sdk/README.md) — Python core, FastAPI/Django adapters, and machine client.
- [Local development](apps/docs/src/content/docs/local-development.md) — set up the full stack on your machine.

## Screenshots

![Resource registry](docs/assets/screenshot-resources.png)

_Register downstream services and control where each scope may be used._

![Users](docs/assets/screenshot-users.png)

_Manage who can sign in; identities are verified through the company SSO._

![Audit logs](docs/assets/screenshot-audit.png)

_Every granted or denied request is recorded, so administrators can trace who asked for what._

## License

The Weldall server and platform are licensed under the Business Source License 1.1 (BUSL-1.1, see [LICENSE](LICENSE)). Development, testing, staging and demonstration are free. Production use, including a pilot in which people do their actual work with real business data, requires a commercial license from Seibert Products GmbH: weldall@seibert.group. Each version converts to Apache-2.0 four years after its release.

`apps/cli`, `apps/goose-extension`, `packages/sdk`, `packages/python-sdk`, `packages/agent-plugin`, `examples` and `schemas` are licensed under FSL-1.1-ALv2 (Functional Source License, see the LICENSE file in each directory): free to use, modify, and distribute for any purpose other than offering it as a competing commercial service, converting to Apache-2.0 two years after each release.

Versions released before `@weldall/weldall` 0.13.0 and `@weldall/discovery-proxy` 0.1.2 remain available under FSL-1.1-ALv2.
