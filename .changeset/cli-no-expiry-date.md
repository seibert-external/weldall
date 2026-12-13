---
"@weldall/cli": patch
---

`weldall agents` and `weldall apps` leave out the expiry and review date of entries from a registry where nothing expires, instead of showing 9999-12-31.
