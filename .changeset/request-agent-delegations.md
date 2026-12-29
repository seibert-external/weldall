---
"@weldall/sdk": minor
---

Services that run agents for people can use agent delegations. `createDelegationRequest` signs the request that a person opens to allow an agent, and `requestDelegatedIdJag` gets an ID-JAG of that person for one run, bound to the key of the run. A refusal is a `DelegatedGrantError` that carries Weldall's reason and, when Weldall cannot answer right now, the seconds to wait. Resource servers need no change: they receive the same ID-JAG as before.
