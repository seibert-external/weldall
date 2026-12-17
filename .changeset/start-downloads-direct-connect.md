---
"@weldall/weldall": minor
---

Connection setup continues straight to the provider when there is nothing to choose, with optional permissions as preselected (people no longer untick them there), and falls back to the form if that fails. `/start` can offer per-platform app downloads through the new optional `WELDALL_CLIENT_DOWNLOADS` (JSON array of `os`, optional `arch` and `label`, HTTPS `url`): the visitor's platform is the main button, the others are listed below. Without it the single `WELDALL_CLIENT_DOWNLOAD_URL` button stays.
