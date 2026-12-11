---
"@weldall/sdk": minor
"@weldall/weldall": minor
"@weldall/cli": minor
---

The default client policy gets `modelAccess`, which replaces `modelKey` and tells clients how to reach the organization's models in one of three forms: the model app (`{ app }`), an endpoint with a key route that issues each person a key with their Weldall sign-in (`{ endpoint, api, credential: { route, scope } }`), or an endpoint where each person enters their own key (`{ endpoint, api, credential: "user" }`). `api` is `openai` or `anthropic`, and an optional `header` names the header that carries the key. The policy never holds a credential. Weldall accepts a key route only when an enabled resource supports its scope and accepts the route, and the scope is not a system scope; it checks this again when serving the policy and leaves `modelAccess` out if the resource is gone. Only the default policy may set it. The admin UI, the IaC manifest and its JSON schema accept the new field.

`modelKey` stays accepted but not together with `modelAccess`, and a stored `modelKey` is served as the `modelAccess` it stands for. For clients that read only `modelKey`, `/api/me/policy` adds a derived `modelKey` when `modelAccess` is an `openai` endpoint at `<route origin>/v1` without `header` and a route under `/launcher/v1/weldall` with scope `llm-proxy:key`. That derived field is removed once every supported desktop client and mobile app version reads `modelAccess`.
