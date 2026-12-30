---
"@weldall/weldall": patch
---

Several calls through the same connection at the same time no longer fail with `503 connector_unavailable` before anything was sent. Weldall tries again until each of them is counted. When dozens of calls collide, single ones can still miss their turn: they answer `429 rate_limit` with `Retry-After`, were not sent and can be repeated.
