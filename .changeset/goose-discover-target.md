---
"@weldall/goose": patch
---

`discover_integrations` says that every call needs `query` or a selector and that `catalogOnly` only works beside them. A call with neither now says what is missing instead of "Invalid tool arguments".
