---
"@weldall/sdk": minor
---

Resources learn the display name of the person whose agent calls: `auth.identity.name`, from the new optional `name` claim of the ID-JAG and of the access token issued for it. It is only there to be shown. A name that is empty, longer than 200 characters or holds control or bidirectional formatting characters is left out and never makes a token invalid. It is also missing while Weldall itself is older than the claim. `issueIdJag` and `issueAccessToken` take an optional `name`.
