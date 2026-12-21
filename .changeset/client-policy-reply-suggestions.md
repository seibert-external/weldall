---
"@weldall/sdk": minor
"@weldall/weldall": minor
"@weldall/cli": minor
---

A client policy can set `replySuggestions`. With `true` a client that offers it shows up to three suggested replies after each answer, at one extra model call per round. Where groups disagree, `true` wins. The admin UI, the IaC manifest and its JSON schema accept the field. A server or CLI released before it refuses a policy that sets it: release the server and the CLI before applying such a policy.
