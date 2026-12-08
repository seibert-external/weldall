---
"@weldall/weldall": patch
---

`weldall up` no longer fails with an internal error when a concurrent change conflicts with the apply: the server retries, and answers 409 `CONFLICT` if the conflict persists.
