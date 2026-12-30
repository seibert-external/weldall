# Agent runner example

A small service that runs agents in the name of the people who handed them over, also while those people are away. It uses [agent delegations](https://github.com/seibert-external/weldall/blob/main/apps/docs/src/content/docs/agent-delegations.mdx): the person allows each agent in Weldall, and the service gets a short-lived ID-JAG of that person for each run.

There is no language model here. An agent of this example reads one address at a fixed interval and keeps the answer, which is enough to show and test the whole path.

| File             | Content                                                                             |
| ---------------- | ----------------------------------------------------------------------------------- |
| `src/agent.ts`   | What an agent is, and the hash that stands for its definition                       |
| `src/weldall.ts` | The link for the person, the search for the delegation, and one run                 |
| `src/runner.ts`  | The schedule, and what the service does about each of Weldall's reasons for refusal |
| `src/app.ts`     | The API for the owners of agents, protected like any other connected service        |

## Set up Weldall

The service needs two entries in Weldall. As a resource it accepts agents from people, and as a machine client it asks for their tokens. Another resource, here `expenses`, opens a right for it:

```yaml
scopes:
  agents_push:
    key: agents:push
    description: Hand agents over to the agent runner.

resources:
  agent_runner:
    key: agent-runner
    name: Agent Runner
    resourceIdentifier: https://agent-runner.example.com/api
    authorizationServer: https://agent-runner.example.com
    downstreamClientId: weldall-cli-at-agent-runner
    requestPrefixes: [https://agent-runner.example.com/api]
    scopes: [agents:push]
    # Other required fields omitted
  expenses:
    delegation:
      maxDays: 30
      agentServices: [agent-runner]
      scopes:
        expenses:read: { mode: read, says: "Read your expenses" }
    # Other required fields omitted

machines:
  agent_runner:
    clientId: agent-runner
    scopes: [weldall:delegations]
    # Name, public key and other required fields omitted
```

People need `weldall:login`, `weldall:delegate`, `agents:push` and the scopes their agents use.

## Run it

Generate an ES256 P-256 key pair, register the public key at the machine client, and start the service behind HTTPS:

```sh
pnpm --filter @weldall/sdk build
pnpm --filter @weldall/example-agent-runner build

export WELDALL_ISSUER=https://weldall.example.com
export PUBLIC_ORIGIN=https://agent-runner.example.com
export MACHINE_SIGNING_KID=agent-runner-2026
export MACHINE_SIGNING_PRIVATE_JWK='<private P-256 JWK JSON>'
export MACHINE_SIGNING_PUBLIC_JWK='<public P-256 JWK JSON>'
export RUN_EVERY_SECONDS=60
pnpm --filter @weldall/example-agent-runner start
```

`PORT` defaults to 8788, `RUN_EVERY_SECONDS` to one hour and `MACHINE_CLIENT_ID` to `agent-runner`.

Hand an agent over and open the link in the answer:

```sh
weldall request --scope agents:push -X POST --json '{
  "id": "expense-watch",
  "title": "Expense watch",
  "resource": "https://expenses.example.com/api",
  "scopes": ["expenses:read"],
  "url": "https://expenses.example.com/api/expenses"
}' https://agent-runner.example.com/api/agents
```

After you allowed the agent, the next interval runs it:

```sh
weldall request --scope agents:push https://agent-runner.example.com/api/agents/expense-watch
```

The answer contains the `status` (`waiting`, `active` or `stopped`) and the `lastRun`. Handing the same agent over again returns a new link, for example to extend the delegation. The earlier one keeps working until you allow the new one. A changed `resource`, `url` or list of scopes waits for your confirmation first.

## What a real service needs in addition

- **Storage.** Agents, results and the key for the service's own access tokens live in memory and are gone after a restart. `inMemory()` protects against replay in one process only.
- **A protected machine key.** Whoever has it can use every active delegation of the service. Keep it in a KMS or vault, separate from the process that runs agents.
- **Isolation.** An agent with a language model reads text that others wrote. Such text can try to steer it. Give the agent neither the run key nor the tokens, and limit the addresses it can reach.
- **One scheduler.** Two instances of this example would run every agent twice.
- **Clean-up.** When an owner deletes an agent, give its delegation back with `POST /api/machine/v1/agent-delegations/{id}/end`.
- **Messages.** Tell owners when an agent stopped or its delegation is about to expire.

## Tests

```sh
pnpm --filter @weldall/example-agent-runner test
```

The tests run the service next to a stand-in for Weldall and a resource server that uses the ordinary SDK. The end-to-end suite of this repository runs it against the real server.
