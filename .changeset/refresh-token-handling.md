---
"@weldall/weldall": patch
---

Refreshing a CLI session is more robust: a rotated refresh token ends the session only when the request proves possession of the device key, and two simultaneous refreshes no longer sign the user out on other devices.
