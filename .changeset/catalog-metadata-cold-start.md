---
"@weldall/weldall": patch
---

A catalog refresh waits up to 20 s for a resource's metadata, so a resource that scales to zero and is still starting no longer fails the refresh.
