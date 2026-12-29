import { db, ensureSystemScopes } from "@weldall/db";
import {
  createDpopProof,
  generateEs256KeyPair,
  requestMachineToken,
  type DpopKeyPair,
} from "@weldall/sdk";
import { WELDALL_ISSUER, WELDALL_RESOURCE } from "../src/server/oauth/constants.js";

/** Test machine client that calls Weldall's machine APIs with real DPoP-bound machine tokens. */
export interface TestMachine {
  id: string;
  clientId: string;
  key: DpopKeyPair;
  token(scopes: string[]): Promise<string>;
  request(input: {
    method: "GET" | "POST";
    url: string;
    token: string;
    body?: unknown;
  }): Promise<Request>;
}

/** Signing keys and the system scopes a machine API test needs; call once in `beforeAll`. */
export async function prepareMachineApiEnvironment(runId: string, actorId: string) {
  const issuerKey = await generateEs256KeyPair();
  Object.assign(process.env, {
    BETTER_AUTH_SECRET: "test-better-auth-secret-at-least-32-characters",
    WELDALL_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 12).toString("base64"),
    WELDALL_SIGNING_PRIVATE_JWK: JSON.stringify(issuerKey.privateJwk),
    WELDALL_SIGNING_PUBLIC_JWK: JSON.stringify(issuerKey.publicJwk),
    WELDALL_SIGNING_KID: `machine-api-signing-${runId}`,
  });
  await ensureSystemScopes(db, actorId);
}

export async function createTestMachine(input: {
  clientId: string;
  actorId: string;
  scopeKeys: string[];
  resourceIds?: string[];
}): Promise<TestMachine> {
  const key = await generateEs256KeyPair();
  const scopes = await db.scope.findMany({
    where: { key: { in: input.scopeKeys } },
    select: { id: true },
  });
  const { createMachineClient } = await import("../src/server/machines/service.js");
  const machine = await createMachineClient(
    {
      clientId: input.clientId,
      name: `Test machine ${input.clientId}`,
      key: { kid: "current", publicJwk: key.publicJwk },
      access: { resourceIds: input.resourceIds ?? [], scopeIds: scopes.map(({ id }) => id) },
    },
    { id: input.actorId, requestId: `create-machine-${input.clientId}` },
  );
  return {
    id: machine.id,
    clientId: input.clientId,
    key,
    async token(scopes) {
      return (
        await requestMachineToken({
          issuer: WELDALL_ISSUER,
          clientId: input.clientId,
          resource: WELDALL_RESOURCE,
          scopes,
          kid: "current",
          key,
          fetch: facadeFetch,
        })
      ).accessToken;
    },
    async request({ method, url, token, body }) {
      const proof = await createDpopProof({ ...key, method, url, accessToken: token });
      return new Request(url, {
        method,
        headers: {
          authorization: `DPoP ${token}`,
          dpop: proof,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    },
  };
}

/** Sends token requests to the facade of this process. */
export async function facadeFetch(input: string | URL | Request, init?: RequestInit) {
  const request = input instanceof Request ? input : new Request(input, init);
  const { tokenFacade } = await import("../src/server/oauth/facade.js");
  return tokenFacade(request);
}

/** A JSON response in the shape the management-api-v1 group provider interface returns. */
export function providerJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
