import {
  AGENT_DELEGATION_GRANT,
  JWT_DPOP_GRANT,
  createDpopProof,
  generateEs256KeyPair,
  inMemory,
  issueIdJag,
  verifyStrictDpop,
  type DpopKeyPair,
} from "@weldall/sdk";
import { initWeldall, type WeldallVariables } from "@weldall/sdk/hono";
import { Hono } from "hono";
import { decodeJwt } from "jose";
import { vi } from "vitest";
import { createAgentRunner } from "../src/app.js";

export const WELDALL = "https://weldall.example.com";
export const RUNNER = "https://runner.example.com";
export const GOALS = "https://goals.example.com";
export const RUN_EVERY_SECONDS = 60;

/** The people of these tests: Weldall user id and address. */
const people = { alice: "alice@example.com", bob: "bob@example.com" };
export type Person = keyof typeof people;

export interface Delegation {
  id: string;
  agentId: string;
  status: "OPEN" | "ACTIVE" | "ENDED";
  person: { id: string };
  definitionHash: string;
}

/**
 * The runner next to a stand-in for Weldall and to a resource server that uses the ordinary SDK.
 * All of them talk through `fetch`, which only reaches these three.
 */
export async function createWorld() {
  const [issuerKey, machineKey, goalsKey] = await Promise.all([
    generateEs256KeyPair(),
    generateEs256KeyPair(),
    generateEs256KeyPair(),
  ]);
  const issuerKid = "weldall-test";

  const idJag = (
    person: Person,
    at: { origin: string; clientId: string },
    scopes: string[],
    jkt: string,
  ) =>
    issueIdJag({
      issuer: WELDALL,
      subject: person,
      email: people[person],
      audience: at.origin,
      clientId: at.clientId,
      resource: `${at.origin}/api`,
      scopes,
      jkt,
      kid: issuerKid,
      privateJwk: issuerKey.privateJwk,
    });

  const weldall = {
    delegations: [] as Delegation[],
    /** Refuses the next grants with this answer. */
    refusal: undefined as { reason: string; status: number; retryAfter?: number } | undefined,
    /** The claims of every signed grant request, and the key of its proof. */
    grants: [] as { claims: Record<string, unknown>; jkt: string }[],
    lookups: 0,
    /** What the owner chose for the agent, as `GET /api/me/connections` lists it. */
    connections: [] as { id: string; connectorKey: string }[],
    /** Every call through a connector: how the provider and Weldall see it. */
    calls: [] as { connector: string; method: string; body: string; headers: Headers }[],
    /** What the provider answers. */
    provider: { status: 200, body: { id: "event-1" } as unknown },
  };
  const refused = () => {
    const { reason, status, retryAfter } = weldall.refusal!;
    return new Response(JSON.stringify({ error: "invalid_grant" }), {
      status,
      headers: {
        "x-weldall-error": reason,
        ...(retryAfter ? { "retry-after": String(retryAfter) } : {}),
      },
    });
  };
  /** As Weldall does it: the machine token with a proof of the machine's key for this very call. */
  const isAgentCall = async (request: Request) => {
    const { jkt } = await verifyStrictDpop(request.headers.get("dpop")!, {
      method: request.method,
      url: request.url,
      accessToken: "machine-token",
      replay: "disabled",
    });
    return (
      request.headers.get("authorization") === "DPoP machine-token" &&
      jkt === machineKey.jkt &&
      weldall.delegations.some(({ id }) => id === request.headers.get("x-weldall-delegation"))
    );
  };
  const goalsClient = { origin: GOALS, clientId: "weldall-cli-at-goals" };
  const weldallApp = new Hono()
    .get("/.well-known/oauth-authorization-server", (c) =>
      c.json({ issuer: WELDALL, jwks_uri: `${WELDALL}/jwks` }),
    )
    .get("/jwks", (c) =>
      c.json({ keys: [{ ...issuerKey.publicJwk, kid: issuerKid, alg: "ES256", use: "sig" }] }),
    )
    .post("/api/auth/oauth2/token", async (c) => {
      const form = new URLSearchParams(await c.req.text());
      if (form.get("grant_type") === "client_credentials")
        return c.json({
          access_token: "machine-token",
          token_type: "DPoP",
          expires_in: 300,
          scope: form.get("scope"),
        });
      if (form.get("grant_type") !== AGENT_DELEGATION_GRANT)
        return c.json({ error: "unsupported_grant_type" }, 400);
      const claims = decodeJwt(form.get("client_assertion")!);
      const { jkt } = await verifyStrictDpop(c.req.header("dpop")!, {
        method: "POST",
        url: `${WELDALL}/api/auth/oauth2/token`,
        replay: "disabled",
      });
      weldall.grants.push({ claims, jkt });
      if (weldall.refusal) return refused();
      const delegation = weldall.delegations.find(({ id }) => id === claims.weldall_delegation)!;
      return c.json({
        access_token: await idJag(
          delegation.person.id as Person,
          goalsClient,
          String(claims.scope).split(" "),
          jkt,
        ),
        issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
        token_type: "N_A",
        expires_in: 60,
        scope: claims.scope,
      });
    })
    .get("/api/machine/v1/agent-delegations", (c) => {
      weldall.lookups += 1;
      if (c.req.header("authorization") !== "DPoP machine-token") return c.json({}, 401);
      const { agentId, personId } = c.req.query();
      const found = weldall.delegations.filter(
        (delegation) =>
          delegation.agentId === agentId && (!personId || delegation.person.id === personId),
      );
      return c.json({ delegations: found.slice(0, 200), truncated: found.length > 200 });
    })
    .get("/api/me/connections", async (c) => {
      if (!(await isAgentCall(c.req.raw))) return c.json({}, 401);
      return c.json(
        weldall.connections.map((connection) => ({
          name: "work",
          accountName: "alice@example.com",
          capabilities: ["http"],
          status: "READY",
          ...connection,
        })),
      );
    })
    .all("/connectors/:key", async (c) => {
      if (!(await isAgentCall(c.req.raw))) return c.json({}, 401);
      if (weldall.refusal) return refused();
      const { method, headers } = c.req.raw;
      weldall.calls.push({
        connector: c.req.param("key"),
        method,
        body: await c.req.text(),
        headers,
      });
      const { status, body } = weldall.provider;
      return new Response(JSON.stringify(body), { status });
    });

  // A connected service as it is today. It knows nothing about agents.
  const goals = initWeldall(WELDALL, {
    resource: `${GOALS}/api`,
    publicOrigin: GOALS,
    clientId: goalsClient.clientId,
    supportedScopes: ["goals:read"],
    signingKey: { kid: "goals", privateJwk: goalsKey.privateJwk, publicJwk: goalsKey.publicJwk },
    replayStore: inMemory({ suppressWarning: true }),
  });
  const goalsApp = new Hono<{ Variables: WeldallVariables }>();
  goals.registerRoutes(goalsApp);
  goalsApp.get("/api/goals", goals.protect({ scopes: ["goals:read"] }), (c) => {
    const { identityType, subject } = goals.getAuth(c);
    return c.json({ goals: ["Ship it"], identityType, subject });
  });

  const { app: runnerApp, runner } = await createAgentRunner({
    issuer: WELDALL,
    publicOrigin: RUNNER,
    runEverySeconds: RUN_EVERY_SECONDS,
    machine: { clientId: "agent-runner", kid: "runner-1", key: machineKey },
  });

  const apps = new Map<string, { request: Hono["request"] }>([
    [WELDALL, weldallApp],
    [GOALS, goalsApp as unknown as Hono],
    [RUNNER, runnerApp as unknown as Hono],
  ]);
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const target = apps.get(new URL(request.url).origin);
    if (!target) throw new Error(`Unexpected request to ${request.url}`);
    return target.request(request);
  });

  /** Calls the runner the way `weldall request --scope agents:push` does for a person. */
  async function call(person: Person, path: string, body?: unknown): Promise<Response> {
    const deviceKey = await generateEs256KeyPair();
    const tokenEndpoint = `${RUNNER}/oauth/token`;
    const assertion = await idJag(
      person,
      { origin: RUNNER, clientId: "weldall-cli-at-agent-runner" },
      ["agents:push"],
      deviceKey.jkt,
    );
    const granted = await fetch(tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: await createDpopProof({ ...deviceKey, method: "POST", url: tokenEndpoint }),
      },
      body: new URLSearchParams({ grant_type: JWT_DPOP_GRANT, assertion }),
    });
    const { access_token: accessToken } = (await granted.json()) as { access_token: string };
    return callWith(accessToken, deviceKey, path, body);
  }

  async function callWith(
    accessToken: string,
    key: DpopKeyPair,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const url = `${RUNNER}${path}`;
    const method = body === undefined ? "GET" : "POST";
    return fetch(url, {
      method,
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop: await createDpopProof({ ...key, method, url, accessToken }),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  return { weldall, runner, issuerKey, issuerKid, machineKey, call, callWith };
}
