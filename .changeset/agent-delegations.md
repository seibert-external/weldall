---
"@weldall/weldall": minor
---

A person can let an agent work in their name while they are away, with full access if they and an administrator want that. A service that runs agents authenticates with its own machine key and works for the person in two ways. Through connectors and MCP servers the agent uses the connections that the person chose for it and can do everything there that the person can do, now and with their rights at that moment; the credentials stay in Weldall. At connected services it gets an ordinary ID-JAG of the person for one run, valid for 60 seconds and bound to the key of that run, with scopes that read or write; services need no change for that. Every call through a connector and every issued or refused token is recorded with the person, the service, the delegation and the run. The service reads the state of its delegations and gives them back at `/api/machine/v1/agent-delegations`. Servers announce the feature as `agent-delegation-v1`.

The person opens a link from that service, reads what the agent may do and until when, chooses the connections, and allows or declines it. The page says plainly when an agent can change, send and delete without asking again, and names what administrators forbid. A person without a connection can connect their account from this page and comes back to it. The new page "Running in your name" in the account menu lists all agents and connection leases of the person, each with a button to end it.

Administrators open connectors, whole resources or single scopes in the manifest, for up to 365 days, and can forbid single actions there: sending mail through Google or Microsoft 365, an address with its method, or a tool. They see all delegations under "Agent delegations", end them, open the history of each in the audit log, and halt an agent service, a connector, a resource or a single right at once. A halt survives `weldall up`, also when the manifest replaces what is halted. Administrators cannot allow an agent for anyone.

Nothing changes until an administrator grants the new system scopes `weldall:delegations` to a machine and `weldall:delegate` to people, and opens at least one connector or resource.
