import {
  JWT_DPOP_GRANT,
  createDelegationRequest,
  createDpopProof,
  generateEs256KeyPair,
  requestDelegatedIdJag,
  requestMachineToken,
  type DpopKeyPair,
} from "@weldall/sdk";
import { decodeJwt } from "jose";
import { z } from "zod";
import type { Agent } from "./runner.js";

/** How this service authenticates at Weldall. */
export interface Machine {
  clientId: string;
  kid: string;
  key: DpopKeyPair;
}

/** How long a person allows an agent. Administrators can set a shorter limit for each resource. */
const DAYS = 30;
const TIMEOUT_MS = 10_000;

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

const fetchInTime: typeof fetch = (input, init) =>
  fetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });

/** A server that Weldall gave the run a token for did not accept it. */
export class ResourceError extends Error {}

/** Everything this service does with agent delegations. */
export function connectWeldall(issuer: string, machine: Machine) {
  const credentials = { issuer, ...machine, fetch: fetchInTime };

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
        rights: [{ resource: agent.resource, scopes: agent.scopes }],
        days: DAYS,
      });
      return confirmUrl;
    },

    /** The id of the delegation that lets the agent run, if there is one. */
    async findDelegation(agent: Agent): Promise<string | undefined> {
      const { accessToken } = await requestMachineToken({
        ...credentials,
        resource: `${issuer}/api`,
        scopes: ["weldall:delegations"],
      });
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

    /** One run: reads the address of the agent in the name of its owner. */
    async readAsOwner(agent: Agent, delegationId: string, runId: string): Promise<unknown> {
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
      if (!response.ok) throw new ResourceError(`resource token refused with ${response.status}`);
      const { access_token: accessToken } = tokenSchema.parse(await response.json());
      return getJson(agent.url, accessToken, runKey);
    },
  };
}

async function getJson(url: string, accessToken: string, key: DpopKeyPair): Promise<unknown> {
  const response = await fetchInTime(url, {
    headers: {
      accept: "application/json",
      authorization: `DPoP ${accessToken}`,
      dpop: await createDpopProof({ ...key, method: "GET", url, accessToken }),
    },
  });
  if (!response.ok) throw new ResourceError(`request refused with ${response.status}`);
  return response.json();
}
