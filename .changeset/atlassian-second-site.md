---
"@weldall/weldall": patch
"@weldall/cli": patch
---

Connect a second Atlassian site with the same account. `weldall connections connect` takes `--site company.atlassian.net` to name the site; without it Weldall binds the only approved site that has no connection yet. Existing connections keep working once their token covers more sites. A second connection to a site the same account already connected on that connector is now refused. A rejected authorization now says why, with a stable `failure.code` in `weldall connections status --json`.
