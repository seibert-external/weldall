---
"@weldall/weldall": minor
"@weldall/cli": patch
---

Google connectors can share one OAuth client across deployments through a relay on another host: set `redirectUri` to the relay's address, and Weldall uses it for consent and code exchange and puts its own host at the start of the OAuth state. Optional `allowedEmailDomains` accepts only Google accounts from these domains or their subdomains and revokes the tokens of any other account. Editing such a connector in the administration UI keeps both fields, and `/start` shows admins the client ID to trust in the Google Admin console. Accept both fields in connector IaC configuration and the manifest JSON schema.
