---
"@weldall/weldall": patch
---

`/api/auth/oauth2/userinfo` is no longer rate limited per IP address. A company behind one address could use up the shared limit, and new chats then started without Weldall ("HTTP 429: Too many requests").
