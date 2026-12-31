# Agent runner example

A small service that runs agents in the name of the people who handed them over, also while those people are away. It uses [agent delegations](https://github.com/seibert-external/weldall/blob/main/apps/docs/src/content/docs/agent-delegations.mdx): the person allows each agent in Weldall, and the service acts for them, but never gets their credentials.

There is no language model here. An agent of this example does one thing at a fixed interval and keeps the answer, which is enough to show and test both ways to work for a person:

- It **reads one address of a connected service**. For each run the service gets a short-lived ID-JAG of the person.
- It **sends one request through a connector**, such as Google, with a connection of the person. Weldall adds the credentials, so the agent can do there whatever the person can do.

| File             | Content                                                                             |
| ---------------- | ----------------------------------------------------------------------------------- |
| `src/agent.ts`   | What an agent is, and the hash that stands for its definition                       |
| `src/weldall.ts` | The link for the person, the search for the delegation, and one run of each kind    |
| `src/runner.ts`  | The schedule, and what the service does about each of Weldall's reasons for refusal |
| `src/app.ts`     | The API for the owners of agents, protected like any other connected service        |

## Set up Weldall

The service needs two entries in Weldall. As a resource it accepts agents from people, and as a machine client it asks for their tokens. Another resource, here `expenses`, opens a right for it, and a connector, here `google`, opens for its agents, but lets none of them send mail:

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

connectors:
  google:
    delegation: { access: full, except: [mail.send], maxDays: 30, agentServices: [agent-runner] }
    # Other required fields omitted

machines:
  agent_runner:
    clientId: agent-runner
    scopes: [weldall:delegations]
    # Name, public key and other required fields omitted
```

People need `weldall:login`, `weldall:delegate`, `agents:push`, the scopes their agents use and those that the connector requires.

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

Hand an agent over and open the link in the answer. This one reads at a service:

```sh
weldall request --scope agents:push -X POST --json '{
  "id": "expense-watch",
  "title": "Expense watch",
  "resource": "https://expenses.example.com/api",
  "scopes": ["expenses:read"],
  "url": "https://expenses.example.com/api/expenses"
}' https://agent-runner.example.com/api/agents
```

This one writes through your Google connection, which you choose on the page behind the link:

```sh
weldall request --scope agents:push -X POST --json '{
  "id": "focus-time",
  "title": "Focus time",
  "connector": "google",
  "call": {
    "method": "POST",
    "url": "https://www.googleapis.com/calendar/v3/calendars/primary/events",
    "body": {
      "summary": "Focus time",
      "start": { "dateTime": "2027-01-11T09:00:00Z" },
      "end": { "dateTime": "2027-01-11T10:00:00Z" }
    }
  }
}' https://agent-runner.example.com/api/agents
```

After you allowed the agent, the next interval runs it:

```sh
weldall request --scope agents:push https://agent-runner.example.com/api/agents/expense-watch
```

The answer contains the `status` (`waiting`, `active` or `stopped`) and the `lastRun`. Handing the same agent over again returns a new link, for example to extend the delegation. The earlier one keeps working until you allow the new one. An agent that changed in anything but its title waits for your confirmation first.

## What a real service needs in addition

- **Storage.** Agents, results and the key for the service's own access tokens live in memory and are gone after a restart. `inMemory()` protects against replay in one process only.
- **A protected machine key.** Whoever has it can use every active delegation of the service. Keep it in a KMS or vault, separate from the process that runs agents.
- **Isolation.** An agent with a language model reads text that others wrote. Such text can talk it into something, and with a connector or a writing scope also into something that cannot be undone. Give the agent neither the keys nor the tokens, and limit what it can call.
- **No blind repetition.** This example sends its request in every interval. A real agent has to know what it did already, above all when an answer was lost: the provider may have done what it was asked.
- **One scheduler.** Two instances of this example would run every agent twice.
- **Clean-up.** When an owner deletes an agent, give its delegation back with `POST /api/machine/v1/agent-delegations/{id}/end`.
- **Messages.** Tell owners when an agent stopped or its delegation is about to expire.

## Tests

```sh
pnpm --filter @weldall/example-agent-runner test
```

The tests run the service next to a stand-in for Weldall and its connectors and a resource server that uses the ordinary SDK. The end-to-end suite of this repository runs it against the real server.
