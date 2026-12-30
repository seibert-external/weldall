---
"@weldall/cli": minor
---

`weldall.yml` can open connectors and resources for agents that work while their owner is away. Both take a `delegation` block with the longest term and the agent services. `access: full` opens a connector, or every scope of a resource; `except` names what stays forbidden, such as sending mail, an address or a tool. Instead, a resource can open single scopes for reading or in full, each with a sentence that people read before they allow an agent, and name in `narrowedBy` the scopes that limit people there. `weldall plan` and `weldall up` list what a plan opens, and `up` applies it only with `--acknowledge-authority`, never with `--yes` alone. Weldall servers that do not support agent delegations are refused with a request to upgrade; manifests without the block work with them as before.
