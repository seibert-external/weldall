---
"@weldall/goose": patch
---

`send` advertises a schema Anthropic models accept: no top-level `allOf`. A connection without `requiredScopes` is still refused.
