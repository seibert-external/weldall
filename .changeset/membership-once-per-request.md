---
"@weldall/weldall": patch
---

A proxied connection request resolves group memberships twice instead of up to five times (authentication, then connection access), and listing connections once instead of twice. Each lookup's duration is logged.
