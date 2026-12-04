---
"@weldall/weldall": minor
"@weldall/sdk": minor
"@weldall/cli": minor
---

Connect any remote MCP server as a connector (`type: mcp`): administrators enter the server URL, OAuth scopes and, when the server offers no dynamic client registration, an OAuth client ID and secret. Weldall discovers the authorization server from the server's OAuth metadata and always uses PKCE. The SDK exports `mcpServerConfigSchema`, and IaC manifests accept the new type on servers that advertise `mcp-server-v1`.
