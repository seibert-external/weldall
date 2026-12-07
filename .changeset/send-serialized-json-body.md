---
"@weldall/goose": patch
---

`send` with a `json` body given as serialized object or array text now sends the parsed value. Before, the provider received a JSON string literal, which Jira rejects as "Invalid request payload" when creating an issue.
