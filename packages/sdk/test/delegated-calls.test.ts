import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  DelegationRefusedError,
  WeldallAuthError,
  connectorFetch,
  createWeldallMcpClient,
  generateEs256KeyPair,
  inMemory,
  listDelegatedConnections,
  verifyStrictDpop,
  type DpopKeyPair,
} from "../src/index.js";

const issuer = "https://weldall.example.com";
const events = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const run = { delegationId: "6f0c2a4e", runId: "run-42", definitionHash: "a".repeat(64) };
let key: DpopKeyPair;

beforeAll(async () => {
  key = await generateEs256KeyPair();
});

type Fetcher = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
const caller = (fetcher: Fetcher) => ({
  issuer,
  accessToken: "machine-token",
  key,
  run,
  fetch: fetcher as typeof fetch,
});
const call = (
  fetcher: Fetcher,
  change: Partial<Parameters<typeof connectorFetch>[0]> = {},
): Promise<Response> =>
  connectorFetch({
    ...caller(fetcher),
    connectorKey: "google",
    connection: "work",
    url: events,
    ...change,
  });
/** An answer of Weldall itself, as its routes send it. */
const refusal = (code: string, status: number, headers: Record<string, string> = {}) =>
  Response.json(
    { error: code, error_description: "Private text" },
    { status, headers: { "x-weldall-error": code, ...headers } },
  );
const caught = (promise: Promise<unknown>) => promise.catch((error: unknown) => error);

/** Whoever calls proves the machine's key for exactly this request, and names the run. */
async function assertAgentRequest(url: string | URL | Request, init: RequestInit | undefined) {
  const headers = new Headers(init?.headers);
  await verifyStrictDpop(headers.get("dpop")!, {
    method: init!.method!,
    url: String(url),
    accessToken: "machine-token",
    replay: inMemory({ suppressWarning: true }),
    expectedJkt: key.jkt,
  });
  expect(Object.fromEntries(headers)).toMatchObject({
    authorization: "DPoP machine-token",
    "x-weldall-delegation": run.delegationId,
    "x-weldall-run": run.runId,
    "x-weldall-definition-hash": run.definitionHash,
  });
  return headers;
}

describe("a call of an agent through a connector", () => {
  it("names the run and the connection and passes on what the provider gets", async () => {
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      expect(String(url)).toBe(`${issuer}/connectors/google`);
      const headers = await assertAgentRequest(url, init);
      expect(Object.fromEntries(headers)).toMatchObject({
        "x-weldall-connection": "work",
        "x-weldall-upstream-url": events,
        "content-type": "application/json",
        prefer: "minimal",
      });
      expect(init).toMatchObject({ method: "POST", body: '{"summary":"Review"}' });
      return Response.json({ id: "event-1" }, { status: 201 });
    });
    const response = await call(fetcher, {
      method: "post",
      headers: { "content-type": "application/json", prefer: "minimal" },
      body: '{"summary":"Review"}',
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "event-1" });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("reads without a body and never lets other headers name the run", async () => {
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      await assertAgentRequest(url, init);
      expect(init?.method).toBe("GET");
      expect(init).not.toHaveProperty("body");
      return new Response("ok");
    });
    await call(fetcher, {
      headers: {
        authorization: "Bearer other",
        dpop: "other",
        "x-weldall-delegation": "other",
        "x-weldall-run": "other",
      },
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("returns what the provider answers, also when the provider refuses", async () => {
    for (const status of [400, 403, 404, 429, 503]) {
      const fetcher = vi.fn<Fetcher>(async () => new Response("from the provider", { status }));
      const response = await call(fetcher);
      expect(response.status).toBe(status);
      expect(await response.text()).toBe("from the provider");
      expect(fetcher, "no request is repeated").toHaveBeenCalledOnce();
    }
  });

  it("tells a refusal of Weldall from an answer of the provider", async () => {
    const ended = await caught(call(async () => refusal("delegation_ended", 403)));
    expect(ended).toBeInstanceOf(DelegationRefusedError);
    expect(ended).toMatchObject({
      code: "delegation_ended",
      status: 403,
      delegationReason: "delegation_ended",
      retryAfter: undefined,
    });
    expect((ended as Error).message).not.toContain("Private text");
    expect(
      await caught(
        call(async () => refusal("directory_unavailable", 503, { "retry-after": "30" })),
      ),
    ).toMatchObject({ delegationReason: "directory_unavailable", status: 503, retryAfter: 30 });
    // Not about the agent: a person gets the same code.
    expect(
      await caught(call(async () => refusal("rate_limit", 429, { "retry-after": "12" }))),
    ).toMatchObject({
      code: "rate_limit",
      status: 429,
      delegationReason: undefined,
      retryAfter: 12,
    });
  });

  it("refuses unusable input before it sends anything", async () => {
    const fetcher = vi.fn<Fetcher>();
    for (const change of [
      { issuer: "http://weldall.example.com" },
      { connectorKey: "../api/me" },
      { connectorKey: "" },
      { connection: "" },
      { accessToken: "" },
      { run: { ...run, delegationId: "" } },
      { run: { ...run, runId: "two words" } },
      { run: { ...run, definitionHash: "ABC" } },
    ])
      await expect(call(fetcher, change), JSON.stringify(change)).rejects.toThrow(TypeError);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("the connections of an agent", () => {
  const connection = {
    id: "connection-1",
    name: "work",
    accountName: "alice@example.com",
    connectorKey: "google",
    capabilities: ["http"],
    status: "READY",
  };

  it("lists what the person chose, without what a newer server adds", async () => {
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      expect(String(url)).toBe(`${issuer}/api/me/connections`);
      expect(init?.method).toBe("GET");
      await assertAgentRequest(url, init);
      return Response.json([{ ...connection, requestCount: 3 }]);
    });
    await expect(listDelegatedConnections(caller(fetcher))).resolves.toEqual([connection]);
  });

  it("names the reason of a refusal and accepts no other answer", async () => {
    expect(
      await caught(
        listDelegatedConnections(caller(async () => refusal("confirmation_required", 403))),
      ),
    ).toMatchObject({ delegationReason: "confirmation_required" });
    const proxy = await caught(
      listDelegatedConnections(caller(async () => new Response("<html>", { status: 502 }))),
    );
    expect(proxy).toBeInstanceOf(DelegationRefusedError);
    expect(proxy).toMatchObject({ code: "server_error", status: 502, delegationReason: undefined });
    for (const answer of [new Response("<html>"), Response.json([{ ...connection, id: 1 }])])
      expect(await caught(listDelegatedConnections(caller(async () => answer)))).toMatchObject({
        constructor: WeldallAuthError,
        code: "server_error",
        status: 500,
      });
  });
});

describe("the MCP client for an agent", () => {
  it("names the run on every request, and only for an agent", async () => {
    const seen: string[] = [];
    const fetcher: Fetcher = async (url, init) => {
      seen.push(new URL(String(url)).pathname);
      await assertAgentRequest(url, init);
      return Response.json(
        String(url).endsWith("/call") ? { content: [{ type: "text", text: "ok" }] } : [],
      );
    };
    const client = createWeldallMcpClient(caller(fetcher));
    await client.listConnections();
    await client.callTool({
      connectorKey: "tickets",
      connection: "work",
      name: "create",
      arguments: { title: "Review" },
    });
    expect(seen).toEqual(["/api/me/mcp/connections", "/api/me/mcp/connectors/tickets/call"]);

    const { run: _run, ...machine } = caller(async (_url, init) => {
      const names = [...new Headers(init?.headers).keys()];
      expect(names.filter((name) => name.startsWith("x-weldall-"))).toEqual([]);
      return Response.json([]);
    });
    await createWeldallMcpClient(machine).listConnections();
    expect(() =>
      createWeldallMcpClient({ ...caller(fetcher), run: { ...run, runId: "" } }),
    ).toThrow(TypeError);
  });

  it("says why an agent was refused and when to ask again", async () => {
    const list = (answer: Response) =>
      caught(createWeldallMcpClient(caller(async () => answer)).listConnections());
    expect(
      await list(refusal("directory_unavailable", 503, { "retry-after": "30" })),
    ).toMatchObject({
      code: "request_failed",
      status: 503,
      delegationReason: "directory_unavailable",
      retryAfter: 30,
    });
    expect(await list(refusal("connection_denied", 403))).toMatchObject({
      code: "request_failed",
      status: 403,
      delegationReason: undefined,
    });
  });
});
