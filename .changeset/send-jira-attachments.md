---
"@weldall/goose": patch
---

`send` accepts the header `X-Atlassian-Token`, so files the user attached to the chat can be uploaded to a Jira issue. Before, the call failed as an invalid request.
