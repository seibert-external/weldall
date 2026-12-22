---
"@weldall/weldall": minor
---

`check-scopes` by `email` now also returns `subject`: the `sub` of the verified Weldall user with that address, or `null` without one, so a backend that stores people by `sub` can recognise them after a login that gave it only an email.
