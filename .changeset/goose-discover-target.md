---
"@weldall/goose": patch
---

`discover_integrations` says that every call needs `query` or a selector and that `catalogOnly` only works beside them. A call with neither now names the missing field instead of "Invalid tool arguments".
