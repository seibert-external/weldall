---
"@weldall/weldall": patch
---

Changing a Google connector's redirect URI or allowed email domains now counts as changing its OAuth client, so the stored client secret is cleared and existing connections must be removed first.
