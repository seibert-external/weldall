import { beforeAll, describe, expect, it, vi } from "vitest";
import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import {
  AGENT_DELEGATION_GRANT,
  DelegationRefusedError,
  ID_JAG_TOKEN_TYPE,
  WeldallAuthError,
  createDelegationRequest,
  generateEs256KeyPair,
  inMemory,
  requestDelegatedIdJag,
  verifyStrictDpop,
  type DpopKeyPair,
} from "../src/index.js";

const issuer = "https://weldall.example.com";
const resource = "https://goals.example.com/api";
const definitionHash = "a".repeat(64);
let machineKey: DpopKeyPair;
let runKey: DpopKeyPair;

beforeAll(async () => {
  machineKey = await generateEs256KeyPair();
  runKey = await generateEs256KeyPair();
});

describe("the request that a person opens", () => {
  const request = (change: Partial<Parameters<typeof createDelegationRequest>[0]> = {}) =>
    createDelegationRequest({
      issuer,
      clientId: "agent-runner",
      kid: "a1",
      privateJwk: machineKey.privateJwk,
      subject: "usr_alice",
      agent: { id: "monday-report", title: "Monday report", definitionHash },
      rights: [{ resource, scopes: ["goals:read"] }],
      days: 90,
      ...change,
    });

  it("signs what the person decides about and links to Weldall", async () => {
    const { request: jwt, confirmUrl } = await request({ now: 1_000, jti: "request-1" });
    expect(confirmUrl).toBe(`${issuer}/delegations/start?request=${jwt}`);
    expect(decodeProtectedHeader(jwt)).toEqual({
      alg: "ES256",
      typ: "weldall-delegation-request+jwt",
      kid: "a1",
    });
    const { payload } = await jwtVerify(jwt, await importJWK(machineKey.publicJwk, "ES256"), {
      currentDate: new Date(1_000_000),
    });
    expect(payload).toEqual({
      iss: "agent-runner",
      sub: "usr_alice",
      aud: issuer,
      iat: 1_000,
      exp: 1_000 + 15 * 60,
      jti: "request-1",
      agent: { id: "monday-report", title: "Monday report", definition_hash: definitionHash },
      rights: [{ resource, scopes: ["goals:read"] }],
      days: 90,
    });
  });

  it("signs a request for connectors only", async () => {
    const { request: jwt } = await request({ rights: undefined, connectors: ["google", "jira"] });
    const claims = decodeJwt(jwt);
    expect(claims).toMatchObject({ connectors: ["google", "jira"] });
    expect(claims).not.toHaveProperty("rights");
    // Both together, and nothing about connectors where none is meant.
    expect(decodeJwt((await request({ connectors: ["google"] })).request)).toMatchObject({
      rights: [{ resource, scopes: ["goals:read"] }],
      connectors: ["google"],
    });
    expect(decodeJwt((await request({ connectors: [] })).request)).not.toHaveProperty("connectors");
  });

  it("signs as much as a link carries", async () => {
    const { request: many } = await request({
      days: 365,
      rights: [
        { resource, scopes: Array.from({ length: 100 }, (_, index) => `goals:area-${index}:read`) },
      ],
      connectors: Array.from({ length: 50 }, (_, index) => `connector-${index}`),
    });
    expect(many.length).toBeLessThan(6_000);
  });

  it("gives every request an id of its own", async () => {
    const ids = await Promise.all([1, 2].map(async () => decodeJwt((await request()).request).jti));
    expect(new Set(ids).size).toBe(2);
  });

  it("refuses what Weldall would refuse", async () => {
    const agent = { id: "monday-report", title: "Monday report", definitionHash };
    for (const change of [
      { subject: "" },
      { agent: { ...agent, id: "two words" } },
      { agent: { ...agent, title: " " } },
      { agent: { ...agent, title: "x".repeat(201) } },
      { agent: { ...agent, definitionHash: "abc" } },
      { days: 0 },
      { days: 366 },
      { days: 1.5 },
      { rights: [] },
      { rights: undefined, connectors: [] },
      { connectors: ["google", "google"] },
      { connectors: ["Google Workspace"] },
      { connectors: Array.from({ length: 51 }, (_, index) => `connector-${index}`) },
      { rights: [{ resource, scopes: Array.from({ length: 101 }, (_, index) => `g:${index}`) }] },
      {
        rights: Array.from({ length: 51 }, (_, index) => ({
          resource: `${resource}/${index}`,
          scopes: ["a"],
        })),
      },
      { rights: [{ resource, scopes: [] }] },
      { rights: [{ resource, scopes: ["goals:read", "goals:read"] }] },
      {
        rights: [resource, resource].map((entry) => ({ resource: entry, scopes: ["goals:read"] })),
      },
      {
        // Each count is fine, but no link carries them together.
        rights: Array.from({ length: 10 }, (_, index) => ({
          resource: `${resource}/${index}`,
          scopes: Array.from({ length: 20 }, (_, scope) => `goals:read-${scope}-${"x".repeat(40)}`),
        })),
      },
    ])
      await expect(request(change), JSON.stringify(change).slice(0, 200)).rejects.toThrow(
        TypeError,
      );
  });
});

describe("the ID-JAG for a run", () => {
  const answer = {
    access_token: "signed.id.jag",
    issued_token_type: ID_JAG_TOKEN_TYPE,
    token_type: "N_A",
    expires_in: 60,
    scope: "goals:list goals:read",
  };
  const call = (
    fetcher: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
    change: Partial<Parameters<typeof requestDelegatedIdJag>[0]> = {},
  ) =>
    requestDelegatedIdJag({
      issuer,
      clientId: "agent-runner",
      kid: "a1",
      key: machineKey,
      runKey,
      delegationId: "6f0c2a4e",
      runId: "run-42",
      definitionHash,
      resource,
      scopes: ["goals:read", "goals:list"],
      fetch: fetcher as typeof fetch,
      ...change,
    });

  it("puts everything that decides into the signed assertion and proves the run key", async () => {
    const endpoint = `${issuer}/api/auth/oauth2/token`;
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(endpoint);
      expect(init?.redirect).toBe("error");
      const form = new URLSearchParams(String(init?.body));
      expect([...form.keys()].sort()).toEqual([
        "client_assertion",
        "client_assertion_type",
        "client_id",
        "grant_type",
      ]);
      expect(form.get("grant_type")).toBe(AGENT_DELEGATION_GRANT);
      const assertion = form.get("client_assertion")!;
      expect(decodeProtectedHeader(assertion)).toEqual({
        alg: "ES256",
        typ: "client-authentication+jwt",
        kid: "a1",
      });
      const { payload } = await jwtVerify(
        assertion,
        await importJWK(machineKey.publicJwk, "ES256"),
      );
      expect(payload).toEqual({
        iss: "agent-runner",
        sub: "agent-runner",
        aud: issuer,
        iat: expect.any(Number),
        exp: payload.iat! + 60,
        jti: expect.any(String),
        cnf: { jkt: runKey.jkt },
        weldall_delegation: "6f0c2a4e",
        weldall_run_id: "run-42",
        weldall_definition_hash: definitionHash,
        resource,
        scope: "goals:read goals:list",
      });
      await verifyStrictDpop(new Headers(init?.headers).get("dpop")!, {
        method: "POST",
        url: endpoint,
        replay: inMemory({ suppressWarning: true }),
        expectedJkt: runKey.jkt,
      });
      return Response.json(answer);
    });
    await expect(call(fetcher)).resolves.toEqual({
      idJag: "signed.id.jag",
      expiresIn: 60,
      scope: "goals:list goals:read",
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("tells the service why it got no token and when to ask again", async () => {
    const refused = await call(async () =>
      Response.json(
        { error: "temporarily_unavailable", error_description: "later" },
        {
          status: 503,
          headers: { "x-weldall-error": "directory_unavailable", "retry-after": "30" },
        },
      ),
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DelegationRefusedError);
    expect(refused).toBeInstanceOf(WeldallAuthError);
    expect(refused).toMatchObject({
      code: "temporarily_unavailable",
      status: 503,
      delegationReason: "directory_unavailable",
      retryAfter: 30,
    });
  });

  it("invents no reason where the server names none", async () => {
    // A server without the grant, or one behind a proxy that answers with a page.
    const older = await call(async () =>
      Response.json({ error: "unsupported_grant_type" }, { status: 400 }),
    ).catch((error: unknown) => error);
    expect(older).toMatchObject({ code: "unsupported_grant_type", status: 400 });
    const proxy = await call(
      async () =>
        new Response("<html>", {
          status: 502,
          headers: { "x-weldall-error": "Bad Gateway!", "retry-after": "Wed, 21 Oct 2026" },
        }),
    ).catch((error: unknown) => error);
    expect(proxy).toMatchObject({ code: "server_error", status: 502 });
    for (const error of [older, proxy] as DelegationRefusedError[]) {
      expect(error.delegationReason).toBeUndefined();
      expect(error.retryAfter).toBeUndefined();
    }
  });

  it("refuses an answer that is no ID-JAG", async () => {
    for (const change of [
      { access_token: "" },
      { issued_token_type: "urn:ietf:params:oauth:token-type:access_token" },
      { expires_in: 0 },
      { expires_in: 3_600 },
      { scope: undefined },
    ])
      await expect(
        call(async () => Response.json({ ...answer, ...change })),
        JSON.stringify(change),
      ).rejects.toMatchObject({ code: "server_error", status: 500 });
  });

  it("refuses unusable input before it signs anything", async () => {
    const fetcher = vi.fn();
    for (const change of [
      { runKey: machineKey },
      { delegationId: "" },
      { runId: "two words" },
      { definitionHash: "ABC" },
      { resource: "http://goals.example.com/api" },
      { scopes: [] },
    ])
      await expect(call(fetcher, change), Object.keys(change)[0]).rejects.toThrow(TypeError);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
