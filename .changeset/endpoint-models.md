---
"@weldall/sdk": minor
"@weldall/weldall": minor
"@weldall/cli": minor
---

An endpoint in `modelAccess` may name the `provider` the client sets up for it and its `models`, each with `name`, `context_limit` and `supports_vision`; both or neither. Clients offer these models beside every other model a person may choose, while `models` keeps making its list the only choice. When the default policy sets both, `models.provider` must be the endpoint's `provider` and `models.allowed` must contain each of its models; where a group's `models` does not, Weldall serves the endpoint without its own provider and models, so the group's list applies. The admin UI, the IaC manifest and its JSON schema accept the two fields. Clients released before them ignore them. A server or CLI released before them refuses a policy that sets them: release the server and the CLI, then apply the policy, then roll out the clients that rely on it.
