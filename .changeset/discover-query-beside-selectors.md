---
"@weldall/goose": patch
---

`discover_integrations` with a query and selectors in one call now discovers the selectors and ignores the query, instead of failing. Models often send both, and the failure showed as an error card in the chat.
