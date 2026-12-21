---
"@weldall/weldall": minor
"@weldall/cli": patch
---

Atlassian connectors can share one OAuth app across deployments through a callback relay, like Google connectors: `redirectUri` sends consent and code exchange through the relay with this deployment's host at the start of the OAuth state, optional `allowedEmailDomains` rejects accounts from other email domains, and `allowedCloudIds` is now optional, so without it any site the user grants is accepted. Changing `redirectUri` or `allowedEmailDomains` clears the stored client secret, and connector IaC configuration and the manifest JSON schema accept them.
