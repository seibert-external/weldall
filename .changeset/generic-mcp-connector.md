---
"@weldall/weldall": minor
"@weldall/sdk": minor
"@weldall/cli": minor
---

Connect any remote MCP server as a connector (`type: mcp`): administrators enter the server URL, OAuth scopes and, when the server offers no dynamic client registration, an OAuth client ID, its authorization server and a secret. Without a client ID, Weldall discovers the authorization server from the server's OAuth metadata. It always uses PKCE. The SDK exports `mcpServerConfigSchema`, and IaC manifests accept the new type on servers that advertise `mcp-server-v1`.

MCP messages may now be nested 32 levels deep instead of 16, because real servers send tool schemas deeper than 16 levels. A CLI or SDK older than this release still rejects such tool lists.

A CLI older than this release treats all generic MCP servers as one source in `weldall discover` and can answer a search for one server with the tools of another. Update the CLI everywhere before you connect more than one.
