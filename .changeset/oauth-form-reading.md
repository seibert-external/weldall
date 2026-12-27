---
"@weldall/weldall": patch
---

The token and revocation endpoints stop reading a form as soon as it exceeds 64 KB, also when the request declares no length.
