---
"@weldall/weldall": patch
---

`weldall up` no longer fails with an internal error when a concurrent change conflicts with the apply. The server retries the apply, and if the conflict persists it answers with HTTP 409 `CONFLICT`, so the apply can simply be run again.
