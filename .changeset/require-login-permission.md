---
"@weldall/weldall": minor
---

Login providers can admit only people with `weldall:login`: everyone else is refused at sign-in, and an open website session closes when the scope is removed. Off by default; automated installations set `WELDALL_INSTALL_OIDC_REQUIRE_LOGIN_PERMISSION=true`.
