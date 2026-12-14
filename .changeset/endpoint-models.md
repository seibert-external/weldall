---
"@weldall/sdk": minor
"@weldall/weldall": minor
"@weldall/cli": minor
---

An endpoint in `modelAccess` may name the `provider` the client sets up for it and its `models`, each with `name`, `context_limit` and `supports_vision`; both or neither. Clients offer these models beside every other model a person may choose, while `models` keeps making its list the only choice. When both are set, `models.provider` must be the endpoint's `provider`. The admin UI, the IaC manifest and its JSON schema accept the two fields. Clients released before them ignore them.
