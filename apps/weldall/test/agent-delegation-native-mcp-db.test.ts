import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createDpopProof,
  generateEs256KeyPair,
  initWeldall,
  inMemory,
  JWT_DPOP_GRANT,
  requestDelegatedIdJag,
} from "@weldall/sdk";
import { createNativeMcp } from "@weldall/sdk/mcp/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WELDALL_ISSUER } from "../src/server/oauth/constants.js";
import {
  createDelegationWorld,
  type DelegationWorld,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world.js";
import { facadeFetch, type TestMachine } from "./machine-api-client.js";

let world: DelegationWorld;
let service: TestMachine;
let goals: TestResource;
let alice: TestPerson;
let [read, write, ownTeam] = ["", "", ""];
/** The tool that changes something, with what the service knows about the caller. */
const written = vi.fn<(caller: { subject: string; scopes: string[] }, title: string) => void>();
let server: ReturnType<typeof initWeldall>;

beforeAll(async () => {
  world = await createDelegationWorld("deleg-native");
  [read, write, ownTeam] = ["read", "write", "own-team"].map(world.scope) as [
    string,
    string,
    string,
  ];
  service = await world.agentService("agent-runner");
  goals = await world.resource("goals", {
    scopes: ["read", "write", "own-team"],
    agentServices: [service.clientId],
    full: true,
    narrowedBy: ["own-team"],
  });
  alice = await world.person("alice", [read, write, ownTeam]);

  const key = await generateEs256KeyPair();
  server = initWeldall(WELDALL_ISSUER, {
    resource: goals.identifier,
    publicOrigin: goals.authorizationServer,
    clientId: goals.downstreamClientId,
    supportedScopes: [read, write, ownTeam],
    signingKey: { kid: "goals", ...key },
    replayStore: inMemory({ suppressWarning: true }),
    mcp: createNativeMcp({
      path: "/api/mcp",
      description: "Goals",
      discoveryScopes: [read],
      tools: [
        {
          name: "create-goal",
          scopes: [write],
          inputSchema: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          },
          async handler({ title }, { auth }) {
            written({ subject: auth.subject, scopes: [...auth.scopes].sort() }, String(title));
            return { content: [{ type: "text", text: "created" }] };
          },
        },
      ],
    }),
  });
  // What the service asks Weldall for: where its keys are, and the keys.
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const jwks = `${WELDALL_ISSUER}/jwks`;
    return Response.json(
      url === jwks
        ? {
            keys: [
              {
                ...(JSON.parse(process.env.WELDALL_SIGNING_PUBLIC_JWK!) as object),
                kid: process.env.WELDALL_SIGNING_KID,
                use: "sig",
                alg: "ES256",
              },
            ],
          }
        : { issuer: WELDALL_ISSUER, jwks_uri: jwks },
    );
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await world.remove();
});

/** One run of an agent, from Weldall's token endpoint to the MCP server of the connected service. */
async function connect(delegationId: string, scopes: string[]) {
  const runKey = await generateEs256KeyPair();
  const { idJag } = await requestDelegatedIdJag({
    issuer: WELDALL_ISSUER,
    clientId: service.clientId,
    kid: "current",
    key: service.key,
    runKey,
    delegationId,
    runId: "run-42",
    definitionHash: "a".repeat(64),
    resource: goals.identifier,
    scopes,
    fetch: facadeFetch as typeof fetch,
  });
  const tokenEndpoint = `${goals.authorizationServer}/oauth/token`;
  const answer = await server.handlers.token(
    new Request(tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: await createDpopProof({ ...runKey, method: "POST", url: tokenEndpoint }),
      },
      body: new URLSearchParams({ grant_type: JWT_DPOP_GRANT, assertion: idJag }),
    }),
  );
  expect(answer.status).toBe(200);
  const { access_token: accessToken } = (await answer.json()) as { access_token: string };
  const endpoint = `${goals.authorizationServer}/api/mcp`;
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    async fetch(_url, init) {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      headers.set("authorization", `DPoP ${accessToken}`);
      headers.set("dpop", await createDpopProof({ ...runKey, method, url: endpoint, accessToken }));
      return server.handlers.mcp(new Request(endpoint, { ...init, headers }));
    },
  });
  const client = new Client({ name: "agent", version: "1" });
  await client.connect(transport as Parameters<Client["connect"]>[0]);
  return client;
}

describe("MCP servers of connected services", () => {
  it("calls a writing tool with the scopes of the service", async () => {
    const delegationId = await world.delegation({
      owner: alice,
      service,
      rights: [{ resource: goals, scopes: [read, write], mode: "FULL" }],
    });
    const call = { name: "create-goal", arguments: { title: "Fewer meetings" } };

    const client = await connect(delegationId, [read, write]);
    await expect(client.callTool(call)).resolves.toMatchObject({ content: [{ text: "created" }] });
    // The service sees Alice, with the scope that limits her although nobody asked for it.
    expect(written.mock.calls).toEqual([
      [{ subject: alice.id, scopes: [read, write, ownTeam].sort() }, "Fewer meetings"],
    ]);
    await client.close();

    // A run that asked for reading only cannot write.
    const reader = await connect(delegationId, [read]);
    await expect(reader.listTools()).resolves.toMatchObject({ tools: [{ name: "create-goal" }] });
    await expect(reader.callTool(call)).rejects.toThrow("scope");
    expect(written).toHaveBeenCalledOnce();
    await reader.close();
  });
});
