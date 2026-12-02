---
"@weldall/goose": patch
---

`get` with a file type puts the saved file on the host's list of attached files (`WELDALL_GOOSE_ATTACHED_LIST`), so the desktop client can fill it as a template and `send` can upload it.
