---
"@weldall/weldall": minor
---

`POST /api/authorization/v1/check-scopes` now also accepts a verified Weldall `email` in place of `subject`. Unknown or unverified emails answer `404 not_found` exactly like an unknown subject; requests that send both fields or neither are rejected with `400 invalid_request`. The `error_description` of `400 invalid_request` for invalid bodies now reads "exactly one of subject or email and unique valid scopes are required".
