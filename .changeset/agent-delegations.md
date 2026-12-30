---
"@weldall/weldall": minor
---

A person can let an agent work in their name while they are away. A service that runs agents authenticates with its own machine key and gets an ordinary ID-JAG of the person for one run, valid for 60 seconds and bound to the key of that run. It covers only the scopes that the person allowed for this agent, that an administrator opened for agents in the manifest, and that the person holds at that moment. Connected services need no change. Every issued and refused token is recorded with the person, the service, the delegation and the run. The service reads the state of its delegations and gives them back at `/api/machine/v1/agent-delegations`. Servers announce the feature as `agent-delegation-v1`.

The person opens a link from that service, reads what the agent may do and until when, and allows or declines it. The new page "Running in your name" in the account menu lists all agents and connection leases of the person, each with a button to end it. Administrators see all delegations under "Agent delegations", end them, open the history of each in the audit log, and halt an agent service, a resource or a single right at once. A halt survives `weldall up`, also when the manifest replaces what is halted. Administrators cannot allow an agent for anyone.

Nothing changes until an administrator grants the new system scopes `weldall:delegations` to a machine and `weldall:delegate` to people, and opens at least one scope of a resource.
