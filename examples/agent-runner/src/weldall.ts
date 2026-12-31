import {
  JWT_DPOP_GRANT,
  connectorFetch,
  createDelegationRequest,
  createDpopProof,
  generateEs256KeyPair,
  listDelegatedConnections,
  requestDelegatedIdJag,
  requestMachineToken,
  type DpopKeyPair,
} from "@weldall/sdk";
import { decodeJwt } from "jose";
import { z } from "zod";
import type { Caller, Reader } from "./agent.js";
import type { Agent } from "./runner.js";

/** How this service authenticates at Weldall. */
export interface Machine {
  clientId: string;
  kid: string;
  key: DpopKeyPair;
}

/** How long a person allows an agent. Administrators can set a shorter limit for each service. */
const DAYS = 30;
const TIMEOUT_MS = 10_000;
/** Weldall itself waits up to 30 seconds for a provider. Giving up earlier hides what happened. */
const PROVIDER_TIMEOUT_MS = 40_000;

const delegationsSchema = z.object({
  delegations: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      person: z.object({ id: z.string() }),
      definitionHash: z.string(),
    }),
  ),
});
const tokenSchema = z.object({ access_token: z.string().min(1), token_type: z.literal("DPoP") });

const fetchWithin =
  (milliseconds: number): typeof fetch =>
  (input, init) =>
    fetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(milliseconds) });
const fetchInTime = fetchWithin(TIMEOUT_MS);

/** A connected service or a provider did not do what the run asked for. */
export class ServiceError extends Error {}

/** Everything this service does with agent delegations. */
export function connectWeldall(issuer: string, machine: Machine) {
  const credentials = { issuer, ...machine, fetch: fetchInTime };

  /** Lets this service ask Weldall about its agents, and call connectors for them. */
  const machineToken = async () =>
    (
      await requestMachineToken({
        ...credentials,
        resource: `${issuer}/api`,
        scopes: ["weldall:delegations"],
      })
    ).accessToken;

  return {
    /** The link with which the owner of the agent allows it. Give it to nobody else. */
    async confirmLink(agent: Agent): Promise<string> {
      const { confirmUrl } = await createDelegationRequest({
        issuer,
        clientId: machine.clientId,
        kid: machine.kid,
        privateJwk: machine.key.privateJwk,
        subject: agent.owner,
        agent: { id: agent.id, title: agent.title, definitionHash: agent.definitionHash },
        ...("connector" in agent
          ? { connectors: [agent.connector] }
          : { rights: [{ resource: agent.resource, scopes: agent.scopes }] }),
        days: DAYS,
      });
      return confirmUrl;
    },

    /** The id of the delegation that lets the agent run, if there is one. */
    async findDelegation(agent: Agent): Promise<string | undefined> {
      const accessToken = await machineToken();
      // Other people may use the same agent id, and the list holds a limited number of delegations.
      const filter = new URLSearchParams({ agentId: agent.id, personId: agent.owner });
      const url = `${issuer}/api/machine/v1/agent-delegations?${filter}`;
      const { delegations } = delegationsSchema.parse(await getJson(url, accessToken, machine.key));
      return delegations.find(
        ({ status, person, definitionHash }) =>
          status === "ACTIVE" &&
          // Whoever allowed it must be the owner, and the agent may have changed since.
          person.id === agent.owner &&
          definitionHash === agent.definitionHash,
      )?.id;
    },

    /** One run in the name of the owner. */
    run: (agent: Agent, delegationId: string, runId: string): Promise<unknown> =>
      "connector" in agent
        ? callConnector(agent, delegationId, runId)
        : readService(agent, delegationId, runId),
  };

  /** Reads the address of the agent with a token that the service itself issues. */
  async function readService(
    agent: Agent & Reader,
    delegationId: string,
    runId: string,
  ): Promise<unknown> {
    // A key for this run alone. It never leaves memory, and the tokens are worthless without it.
    const runKey = await generateEs256KeyPair();
    const { idJag } = await requestDelegatedIdJag({
      ...credentials,
      runKey,
      delegationId,
      runId,
      definitionHash: agent.definitionHash,
      resource: agent.resource,
      scopes: agent.scopes,
    });
    // The ID-JAG itself names the only server that accepts it, so it is sent nowhere else.
    const tokenEndpoint = new URL("/oauth/token", String(decodeJwt(idJag).aud)).href;
    const response = await fetchInTime(tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: await createDpopProof({ ...runKey, method: "POST", url: tokenEndpoint }),
      },
      body: new URLSearchParams({ grant_type: JWT_DPOP_GRANT, assertion: idJag }),
    });
    if (!response.ok) throw new ServiceError(`resource token refused with ${response.status}`);
    const { access_token: accessToken } = tokenSchema.parse(await response.json());
    return getJson(agent.url, accessToken, runKey);
  }

  /** Sends the request of the agent through the connection that its owner chose. */
  async function callConnector(
    agent: Agent & Caller,
    delegationId: string,
    runId: string,
  ): Promise<unknown> {
    const caller = {
      issuer,
      accessToken: await machineToken(),
      key: machine.key,
      run: { delegationId, runId, definitionHash: agent.definitionHash },
    };
    const connections = await listDelegatedConnections({ ...caller, fetch: fetchInTime });
    const connection = connections.find(({ connectorKey }) => connectorKey === agent.connector);
    if (!connection) throw new ServiceError("no connection of the agent works at the moment");
    const { method, url, body } = agent.call;
    // Never repeated within a run: after a lost answer the provider may have done what was asked.
    const response = await connectorFetch({
      ...caller,
      fetch: fetchWithin(PROVIDER_TIMEOUT_MS),
      connectorKey: agent.connector,
      connection: connection.id,
      method,
      url,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new ServiceError(`provider answered with ${response.status}`);
    // Some answers, such as those to DELETE, are empty.
    return response.json().catch(() => null);
  }
}

async function getJson(url: string, accessToken: string, key: DpopKeyPair): Promise<unknown> {
  const response = await fetchInTime(url, {
    headers: {
      accept: "application/json",
      authorization: `DPoP ${accessToken}`,
      dpop: await createDpopProof({ ...key, method: "GET", url, accessToken }),
    },
  });
  if (!response.ok) throw new ServiceError(`request refused with ${response.status}`);
  return response.json();
}
