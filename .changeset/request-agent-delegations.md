---
"@weldall/sdk": minor
---

Services that run agents for people can use agent delegations. `createDelegationRequest` signs the request that a person opens to allow an agent; it names scopes at connected services, connectors, or both. `listDelegatedConnections` and `connectorFetch` call Google, Microsoft 365, Jira and Confluence through the connections that the person chose, and `createWeldallMcpClient` does the same for MCP servers when it gets the `run` of the agent. `requestDelegatedIdJag` gets an ID-JAG of the person for one run, bound to the key of the run. A refusal is a `DelegationRefusedError` that carries Weldall's reason and, when Weldall cannot answer right now, the seconds to wait. No request is repeated on its own. Resource servers need no change: they receive the same ID-JAG as before.
