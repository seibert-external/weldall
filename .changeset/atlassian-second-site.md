---
"@weldall/weldall": patch
"@weldall/cli": patch
---

Connect a second Atlassian site with the same account: Weldall binds the new connection to the one allowed site that account has not connected yet, and existing connections keep working once their token covers more sites. A rejected authorization now tells why, for example that the site is not allowed for the connector, in `weldall connections connect` and `weldall connections status`.
