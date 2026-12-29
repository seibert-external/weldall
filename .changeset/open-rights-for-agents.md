---
"@weldall/cli": minor
---

`weldall.yml` can open rights for agents. A resource takes a `delegation` block with the longest term, the agent services and one sentence per scope that people read before they allow an agent. `weldall plan` and `weldall up` list what a plan opens, and `up` applies it only with `--acknowledge-authority`, never with `--yes` alone. Weldall servers that do not support agent delegations are refused with a request to upgrade; manifests without the block work with them as before.
