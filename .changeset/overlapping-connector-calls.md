---
"@weldall/weldall": patch
---

Several calls through the same connection at the same time no longer fail with `503 connector_unavailable` before anything was sent. Weldall tries again until each of them is counted.
