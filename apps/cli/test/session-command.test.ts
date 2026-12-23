import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import { decodeJwt } from "jose";
import { generateEs256KeyPair, type ResourceRegistryEntry } from "@weldall/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WeldallConfig } from "../src/config.js";
import { CliError } from "../src/errors.js";
import { runSession } from "../src/session-command.js";
import { withCredentialLock } from "../src/storage/lock.js";

const ORIGIN = "https://expenses.example";
const BASE = new URL(`${ORIGIN}/api`);
const config = {
  issuer: "https://weldall.example",
  scopes: "https://weldall.example/api/me/scopes",
  token: "https://weldall.example/api/auth/oauth2/token",
} as WeldallConfig;
const resource: ResourceRegistryEntry = {
  key: "expenses",
  name: "Expenses",
  resourceIdentifier: `${ORIGIN}/api`,
  authorizationServer: ORIGIN,
  downstreamClientId: "weldall-cli-at-expenses",
  requestPrefixes: [`${ORIGIN}/api`],
  supportedScopes: ["expenses:read", "expenses:write"],
  grantedScopes: ["expenses:read", "expenses:write"],
};

const state = vi.hoisted(() => ({
  session: null as any,
  home: "",
  /** The credential store of this machine, and how often it was asked. */
  stored: null as unknown,
  reads: 0,
}));
// The credential lock lies in the home folder.
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: () => state.home,
}));
vi.mock("../src/storage/keychain.js", () => ({
  keychain: {
    get: async () => {
      state.reads++;
      if (state.stored instanceof Error) throw state.stored;
      return state.stored;
    },
  },
}));
vi.mock("../src/services/auth.js", () => ({
  withAccess: async (_config: unknown, operation: (session: unknown) => Promise<unknown>) => {
    if (state.session instanceof Error) throw state.session;
    return operation(state.session);
  },
}));
vi.mock("../src/oauth/session.js", () => ({
  validateIdJagResponse: async () => "assertion",
  refresh: async () => undefined,
}));

const signedIn = (subject: string) => ({ version: 2, accessSession: { subject } });
/** What another command does here while it holds the credential lock, as each sign-in does. */
const elsewhere = (change: () => void) => withCredentialLock(config.issuer, async () => change());

interface Call {
  url: URL;
  token: string;
  proof: string;
  init: RequestInit;
}
let answerApi: (call: Call) => Response | Promise<Response>;
let calls: Call[];
let registry: ResourceRegistryEntry[];
let exchanges: number;
let expiresIn: number;
let exchangeError: string | undefined;

beforeEach(async () => {
  state.home = mkdtempSync(join(tmpdir(), "weldall-session-"));
  state.stored = signedIn("user");
  state.reads = 0;
  calls = [];
  registry = [resource];
  exchanges = 0;
  expiresIn = 600;
  exchangeError = undefined;
  answerApi = () => Response.json({ ok: true });
  state.session = {
    accessToken: "weldall-access-token",
    subject: "user",
    credentials: { ...(await generateEs256KeyPair()), refreshToken: "refresh-token" },
  };
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    if (url.toString() === config.scopes) return Response.json(registry);
    if (url.toString() === config.token)
      return exchangeError
        ? Response.json({ error: exchangeError }, { status: 400 })
        : Response.json({});
    if (url.pathname === "/oauth/token")
      return Response.json({
        token_type: "DPoP",
        access_token: `token-${++exchanges}`,
        expires_in: expiresIn,
      });
    const headers = new Headers(init.headers);
    const call = {
      url,
      init,
      token: headers.get("authorization")!.replace("DPoP ", ""),
      proof: headers.get("dpop")!,
    };
    calls.push(call);
    return answerApi(call);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(state.home, { recursive: true, force: true });
});

/** A running session: `send` writes a line to it, `next` reads one from it. */
const start = (output = new PassThrough(), scopes = ["expenses:read"]) => {
  const input = new PassThrough();
  const done = runSession(config, BASE, scopes, input, output);
  done.catch(() => {});
  const lines = (async function* () {
    let text = "";
    for await (const chunk of output) {
      text += String(chunk);
      for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n")) {
        yield JSON.parse(text.slice(0, at)) as Record<string, unknown>;
        text = text.slice(at + 1);
      }
    }
  })();
  return {
    input,
    output,
    done,
    send: (message: unknown) => input.write(`${JSON.stringify(message)}\n`),
    next: async () => (await lines.next()).value as Record<string, unknown>,
  };
};

/** A response body the test writes to by hand. */
const openBody = (signal?: AbortSignal | null) => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (value) => void (controller = value) });
  signal?.addEventListener("abort", () => controller.error(signal.reason));
  return {
    response: new Response(body),
    write: (text: string) => controller.enqueue(new TextEncoder().encode(text)),
    close: () => controller.close(),
    fail: () => controller.error(new TypeError("terminated")),
  };
};

describe("weldall session", () => {
  it("signs in once and sends every request with a proof of its own", async () => {
    const session = start();
    expect(await session.next()).toEqual({ ready: true });
    session.send({ id: 1, method: "POST", path: "/items/a?draft=1", json: { amount: 1 } });
    expect(await session.next()).toEqual({ id: 1, status: 200, body: { ok: true } });
    answerApi = () => new Response(null, { status: 204 });
    session.send({ id: 2, method: "GET", path: "/items" });
    expect(await session.next()).toEqual({ id: 2, status: 204, body: null });

    expect(exchanges).toBe(1);
    expect(calls[0]!.url.toString()).toBe(`${ORIGIN}/api/items/a?draft=1`);
    expect(calls[0]!.init.body).toBe('{"amount":1}');
    const [first, second] = calls.map(({ proof }) => decodeJwt(proof));
    expect(first!.htm).toBe("POST");
    expect(second!.htm).toBe("GET");
    expect(first!.jti).not.toBe(second!.jti);

    session.input.end();
    await session.done;
  });

  it("hands on the status and body of a refused request", async () => {
    answerApi = () => Response.json({ error: "not_found" }, { status: 404 });
    const session = start();
    await session.next();
    session.send({ id: 1, method: "GET", path: "/items/a" });
    expect(await session.next()).toEqual({ id: 1, status: 404, body: { error: "not_found" } });
    session.input.end();
  });

  it("answers other requests while a stream is open, and streams line by line", async () => {
    const open = openBody();
    answerApi = ({ url }) => (url.pathname === "/api/events" ? open.response : Response.json(1));
    const session = start();
    await session.next();
    session.send({ id: 1, method: "GET", path: "/events", stream: true });
    expect(await session.next()).toEqual({ id: 1, status: 200 });
    open.write('{"a":"\u2028');
    session.send({ id: 2, method: "GET", path: "/items" });
    expect(await session.next()).toEqual({ id: 2, status: 200, body: 1 });
    open.write('"}\n\nlast');
    expect(await session.next()).toEqual({ id: 1, line: '{"a":"\u2028"}' });
    expect(await session.next()).toEqual({ id: 1, line: "" });
    open.close();
    expect(await session.next()).toEqual({ id: 1, line: "last" });
    expect(await session.next()).toEqual({ id: 1, end: true });
    session.input.end();
  });

  it("ends a cancelled or broken stream and reports a request without an answer", async () => {
    let open!: ReturnType<typeof openBody>;
    answerApi = ({ init }) => (open = openBody(init.signal)).response;
    const session = start();
    await session.next();
    session.send({ id: 1, method: "GET", path: "/events", stream: true });
    await session.next();
    session.send({ cancel: 1 });
    expect(await session.next()).toEqual({ id: 1, end: true, error: "cancelled" });
    session.send({ id: 2, method: "GET", path: "/events", stream: true });
    await session.next();
    open.fail();
    expect(await session.next()).toEqual({ id: 2, end: true, error: "network_error" });
    answerApi = () => Promise.reject(new TypeError("fetch failed"));
    session.send({ id: 3, method: "GET", path: "/items" });
    expect(await session.next()).toEqual({ id: 3, error: "network_error" });
    session.input.end();
  });

  it("requests nothing outside the base URL", async () => {
    const session = start();
    await session.next();
    const outside = ["/../admin", "/items/../../admin", "/%2e%2e/admin", "/..\\admin"];
    for (const [id, path] of outside.entries()) {
      session.send({ id, method: "GET", path });
      expect(await session.next()).toEqual({ id, error: "outside_base_url" });
    }
    for (const path of ["items", "@evil.example/", "https://evil.example/", "/a%2fb", "/a#b"]) {
      session.send({ id: 9, method: "GET", path });
      expect(await session.next()).toEqual({ id: 9, error: "invalid_request" });
    }
    session.input.write("not json\n");
    expect(await session.next()).toEqual({ id: null, error: "invalid_request" });
    expect(calls).toHaveLength(0);
    session.input.end();
  });

  it.each([
    ["behind the requests while the token is still good", 541_000, "token-1"],
    ["before the requests once it is not", 596_000, "token-2"],
  ])("renews once for parallel requests, %s", async (_name, later, token) => {
    const session = start();
    await session.next();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + later });
    for (const id of [1, 2, 3]) session.send({ id, method: "GET", path: "/items" });
    for (let i = 0; i < 3; i++) expect(await session.next()).toMatchObject({ status: 200 });
    expect(calls.map((call) => call.token)).toEqual([token, token, token]);
    await vi.waitFor(() => expect(exchanges).toBe(2));
    session.send({ id: 4, method: "GET", path: "/items" });
    await session.next();
    expect(calls.at(-1)!.token).toBe("token-2");
    expect(exchanges).toBe(2);
    session.input.end();
  });

  it("goes on with a good token when Weldall cannot be reached", async () => {
    const session = start();
    await session.next();
    state.session = new TypeError("fetch failed");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 541_000 });
    session.send({ id: 1, method: "GET", path: "/items" });
    expect(await session.next()).toMatchObject({ id: 1, status: 200 });
    session.input.end();
  });

  it("renews once after a 401 and hands on a second one", async () => {
    answerApi = ({ token }) => new Response(null, { status: token === "token-1" ? 401 : 204 });
    const session = start();
    await session.next();
    session.send({ id: 1, method: "GET", path: "/items" });
    expect(await session.next()).toEqual({ id: 1, status: 204, body: null });
    answerApi = () => new Response(null, { status: 401 });
    session.send({ id: 2, method: "GET", path: "/items" });
    expect(await session.next()).toEqual({ id: 2, status: 401, body: null });
    expect(calls).toHaveLength(4);
    session.input.end();
  });

  it.each([
    [
      "signed_out",
      () => (state.session = new CliError("You are not logged in", { code: "signed_out" })),
    ],
    ["signed_out", () => (exchangeError = "invalid_grant")],
    ["account_changed", () => (state.session = { ...state.session, subject: "someone else" })],
    ["scope_not_granted", () => (registry = [{ ...resource, grantedScopes: [] }])],
  ])("ends with an error on %s", async (code, change) => {
    const open = openBody();
    answerApi = ({ url, init }) => {
      if (url.pathname !== "/api/events") return new Response(null, { status: 401 });
      init.signal!.addEventListener("abort", () => open.fail());
      return open.response;
    };
    const session = start();
    await session.next();
    session.send({ id: 1, method: "GET", path: "/events", stream: true });
    await session.next();
    change();
    session.send({ id: 2, method: "GET", path: "/items" });
    expect(await session.next()).toEqual({ id: 2, error: code });
    expect(await session.next()).toEqual({ id: 1, end: true, error: "cancelled" });
    expect(await session.next()).toEqual({ error: code });
    await expect(session.done).rejects.toMatchObject({ code, exitCode: 1 });
  });

  it("says why it cannot begin", async () => {
    registry = [{ ...resource, grantedScopes: ["expenses:read"] }];
    const session = start(undefined, ["expenses:read", "expenses:write"]);
    expect(await session.next()).toEqual({ error: "scope_not_granted" });
    await expect(session.done).rejects.toMatchObject({ code: "scope_not_granted" });
  });

  describe("while nothing is asked", () => {
    const checks = async () => {
      await vi.advanceTimersByTimeAsync(2_500);
      // The look at the folder and the lock are real.
      await new Promise((resolve) => setTimeout(resolve, 100));
    };
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }));

    it.each([
      ["signed_out", () => (state.stored = null)],
      ["account_changed", () => (state.stored = signedIn("someone else"))],
    ])("ends within 5 s on %s here, without a request", async (code, change) => {
      const open = openBody();
      answerApi = ({ init }) => {
        init.signal!.addEventListener("abort", () => open.fail());
        return open.response;
      };
      const session = start();
      await session.next();
      session.send({ id: 1, method: "GET", path: "/events", stream: true });
      await session.next();
      await elsewhere(change);
      const requests = vi.spyOn(globalThis, "fetch");
      await checks();
      expect(await session.next()).toEqual({ id: 1, end: true, error: "cancelled" });
      expect(await session.next()).toEqual({ error: code });
      await expect(session.done).rejects.toMatchObject({ code, exitCode: 1 });
      expect(requests).not.toHaveBeenCalled();
    });

    it("asks the credential store only after a command that may have changed it", async () => {
      const session = start();
      await session.next();
      for (let i = 0; i < 5; i++) await checks();
      expect(state.reads).toBe(0);
      // The same person again, and credentials in the middle of a renewal.
      for (const stored of [signedIn("user"), { version: 2 }]) {
        await elsewhere(() => (state.stored = stored));
        state.reads = 0;
        for (let i = 0; i < 3; i++) await checks();
        expect(state.reads).toBe(1);
      }
      session.send({ id: 1, method: "GET", path: "/items" });
      expect(await session.next()).toMatchObject({ id: 1, status: 200 });
      session.input.end();
      await session.done;
    });

    it("still notices a sign-out when the credential store could not be read at first", async () => {
      const session = start();
      await session.next();
      await elsewhere(() => (state.stored = new Error("locked")));
      await checks();
      state.stored = null;
      await checks();
      expect(await session.next()).toEqual({ error: "signed_out" });
      await expect(session.done).rejects.toMatchObject({ code: "signed_out" });
    });
  });

  it("stays when a renewal fails for another reason", async () => {
    answerApi = ({ token }) => new Response(null, { status: token === "token-1" ? 401 : 204 });
    const session = start();
    await session.next();
    const signedIn = state.session;
    state.session = new TypeError("fetch failed");
    session.send({ id: 1, method: "GET", path: "/items" });
    expect(await session.next()).toEqual({ id: 1, error: "network_error" });
    state.session = signedIn;
    session.send({ id: 2, method: "GET", path: "/items" });
    expect(await session.next()).toMatchObject({ id: 2, status: 204 });
    session.input.end();
  });

  it("stops reading a stream while nobody takes its output", async () => {
    let produced = 0;
    answerApi = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => {
            produced++;
            controller.enqueue(new TextEncoder().encode(`${"x".repeat(1024)}\n`));
          },
        }),
      );
    const output = new PassThrough({ highWaterMark: 8 * 1024 });
    const input = new PassThrough();
    const done = runSession(config, BASE, ["expenses:read"], input, output);
    input.write('{"id":1,"method":"GET","path":"/events","stream":true}\n');
    await vi.waitFor(() => expect(produced).toBeGreaterThan(3));
    for (let i = 0; i < 200; i++) await turn();
    expect(produced).toBeLessThan(30);
    input.end();
    await done;
  });
});
