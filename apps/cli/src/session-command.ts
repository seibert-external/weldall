import { define } from "gunshi";
import { normalizeRequestTarget } from "@weldall/sdk";
import { HTTP_METHODS } from "./commands.js";
import { resolveWeldallConfig, type WeldallConfig } from "./config.js";
import { CliError, SIGN_IN_ERROR_CODES } from "./errors.js";
import { isRecord, responseValue } from "./http.js";
import { prepareResourceClient, type PreparedResourceClient } from "./services/resources.js";
import { SessionManager } from "./services/session-manager.js";
import { credentialLockMark } from "./storage/lock.js";

/** From here on a new token is fetched while requests still go out with the old one. */
const RENEW_BEFORE_MS = 60_000;
/** A request must not start with a token that expires on the way. */
const EXPIRES_SOON_MS = 5_000;
const PREPARE_TIMEOUT_MS = 30_000;
const CHECK_SIGN_IN_MS = 2_000;

interface SessionRequest {
  id: number;
  method: string;
  url: string;
  json?: unknown;
  stream: boolean;
}

/** An error the program on the other end reads by its code. */
class RequestError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** Splits at line feeds only: readline would also split at U+2028, which JSON may contain. */
async function* textLines(source: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of source) {
    const parts = decoder.decode(chunk, { stream: true }).split("\n");
    parts[0] = pending + parts[0];
    pending = parts.pop()!;
    yield* parts;
  }
  if (pending) yield pending;
}

const parseBase = (value: string): URL => {
  let url: URL;
  try {
    url = normalizeRequestTarget(value);
  } catch (error) {
    throw new CliError("The base URL must be an absolute HTTPS URL", { cause: error });
  }
  if (url.search) throw new CliError("The base URL must not have a query");
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
};

const parseRequest = (base: URL, input: Record<string, unknown>): SessionRequest => {
  const { id, method, path, json, stream } = input;
  if (
    typeof id !== "number" ||
    typeof method !== "string" ||
    !HTTP_METHODS.has(method) ||
    typeof path !== "string" ||
    !path.startsWith("/")
  )
    throw new RequestError("invalid_request");
  const prefix = base.pathname === "/" ? "" : base.pathname;
  let url: URL;
  try {
    // Resolves dot segments, so what is compared below is what is requested.
    url = normalizeRequestTarget(`${base.origin}${prefix}${path}`);
  } catch {
    throw new RequestError("invalid_request");
  }
  if (url.origin !== base.origin || !url.pathname.startsWith(`${prefix}/`))
    throw new RequestError("outside_base_url");
  return {
    id,
    method,
    url: url.toString(),
    stream: stream === true,
    ...(json === undefined ? {} : { json }),
  };
};

/**
 * Keeps one authorized client for many requests. It is renewed before its token expires and once
 * when the resource refuses the token, always for the person the session started with.
 */
async function openResourceSession(config: WeldallConfig, base: URL, scopes: string[]) {
  let subject: string | undefined;
  const prepare = async () => {
    // Bounds the preparation only: the client would pass a timeout signal on to every request.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PREPARE_TIMEOUT_MS);
    try {
      const prepared = await prepareResourceClient(config, base, scopes, {
        signal: controller.signal,
        ...(subject === undefined ? {} : { expectedSubject: subject }),
      });
      subject = prepared.subject;
      const left = prepared.expiresAt - Date.now();
      return { prepared, renewAt: prepared.expiresAt - Math.min(RENEW_BEFORE_MS, left / 2) };
    } finally {
      clearTimeout(timer);
    }
  };
  let mark = await credentialLockMark();
  let client = await prepare();
  let renewing: Promise<typeof client> | undefined;
  const renew = () =>
    (renewing ??= prepare()
      .then((next) => (client = next))
      .finally(() => (renewing = undefined)));

  const current = async () => {
    if (Date.now() < client.renewAt) return client;
    const renewed = renew();
    if (Date.now() >= client.prepared.expiresAt - EXPIRES_SOON_MS) return renewed;
    // A failure shows again when the token is needed.
    renewed.catch(() => {});
    return client;
  };

  return {
    async request(input: Parameters<PreparedResourceClient["request"]>[0]): Promise<Response> {
      const send = async (used: typeof client) => {
        try {
          return await used.prepared.request({ ...input, keepErrorBody: true });
        } catch (error) {
          if (error instanceof CliError && error.response) return error.response;
          throw error;
        }
      };
      const used = await current();
      const response = await send(used);
      if (response.status !== 401) return response;
      // Another request may have renewed it in the meantime.
      return send(client === used ? await renew() : client);
    },
    /** Throws once somebody signed out or in on this machine and the person is another. */
    async checkSignIn() {
      const now = await credentialLockMark();
      if (now === mark) return;
      const before = mark;
      // Before the look, so what changes during it is seen next time.
      mark = now;
      try {
        await new SessionManager(config).assertSignedIn(client.prepared.subject);
      } catch (error) {
        // Nothing was learned from a store that could not be read: look again.
        mark = before;
        throw error;
      }
    },
    /** A renewal rotates the stored refresh token; ending in the middle would sign the person out. */
    settled: async () => void (await renewing?.catch(() => {})),
  };
}

const sessionEndCodes = new Set<string>(SIGN_IN_ERROR_CODES);

const errorCode = (error: unknown): string => {
  if (error instanceof RequestError) return error.code;
  if (error instanceof CliError) return error.code ?? "authorization_failed";
  return "network_error";
};

/**
 * Answers the requests read from `input` until it ends. Each one gets exactly one last message:
 * its answer, the end of its stream or an error. When the session itself cannot begin or is over,
 * the last line is an error without an id, and this rejects.
 */
export async function runSession(
  config: WeldallConfig,
  base: URL,
  scopes: string[],
  input: AsyncIterable<Uint8Array>,
  output: NodeJS.WritableStream,
): Promise<void> {
  const stop = new AbortController();
  let failure: unknown;
  const end = (error?: unknown) => {
    failure ??= error;
    stop.abort();
  };
  let drained: Promise<void> | undefined;
  const write = async (value: unknown) => {
    if (output.write(`${JSON.stringify(value)}\n`) || stop.signal.aborted) return;
    // The reader is behind: whoever writes waits, and with it the response it reads from.
    // Under Node that reaches the server; Bun's fetch reads a response ahead without a limit.
    drained ??= new Promise<void>((resolve) => {
      const done = () => {
        output.off("drain", done);
        stop.signal.removeEventListener("abort", done);
        drained = undefined;
        resolve();
      };
      output.once("drain", done);
      stop.signal.addEventListener("abort", done);
    });
    await drained;
  };
  // Nobody reads the answers any more.
  output.on("error", () => end());

  const fail = async (error: unknown): Promise<never> => {
    await write({ error: errorCode(error) });
    throw error;
  };
  const session = await openResourceSession(config, base, scopes).catch(fail);
  await write({ ready: true });
  const checking = setInterval(() => {
    session.checkSignIn().catch((error: unknown) => {
      // Anything else, such as a locked credential store, is looked at again.
      if (sessionEndCodes.has(errorCode(error))) end(error);
    });
  }, CHECK_SIGN_IN_MS);
  stop.signal.addEventListener("abort", () => clearInterval(checking));

  const running = new Map<number, AbortController>();
  const answer = async (message: Record<string, unknown>) => {
    const id = typeof message.id === "number" ? message.id : null;
    const cancel = new AbortController();
    if (id !== null) running.set(id, cancel);
    const signal = AbortSignal.any([stop.signal, cancel.signal]);
    let streaming = false;
    try {
      const { url, method, stream, json } = parseRequest(base, message);
      const response = await session.request({ url, method, json, signal });
      if (!stream) {
        await write({ id, status: response.status, body: await responseValue(response) });
        return;
      }
      streaming = true;
      await write({ id, status: response.status });
      if (response.body)
        // Async iterable in Node and Bun; the DOM types do not say so.
        for await (const line of textLines(response.body as unknown as AsyncIterable<Uint8Array>)) {
          signal.throwIfAborted();
          await write({ id, line });
        }
      await write({ id, end: true });
    } catch (error) {
      const code = signal.aborted ? "cancelled" : errorCode(error);
      await write({ id, ...(streaming ? { end: true } : {}), error: code });
      if (sessionEndCodes.has(code)) end(error);
    } finally {
      if (id !== null) running.delete(id);
    }
  };

  const answers = new Set<Promise<void>>();
  const read = async () => {
    for await (const line of textLines(input)) {
      if (!line.trim()) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        message = undefined;
      }
      if (isRecord(message) && typeof message.cancel === "number") {
        running.get(message.cancel)?.abort();
        continue;
      }
      const pending = answer(isRecord(message) ? message : {}).finally(() =>
        answers.delete(pending),
      );
      answers.add(pending);
    }
  };
  await Promise.race([
    read(),
    new Promise<void>((resolve) => stop.signal.addEventListener("abort", () => resolve())),
  ]);
  end();
  await session.settled();
  await Promise.all(answers);
  if (failure !== undefined) await fail(failure);
}

export const sessionCommand = define({
  name: "session",
  description: "Keep one sign-in open for many requests, for programs (JSON lines on stdin/stdout)",
  args: {
    url: {
      type: "positional",
      required: true,
      description: "Base HTTPS URL; only paths below it can be requested",
    },
    scope: {
      type: "string",
      short: "s",
      multiple: true,
      required: true,
      description: "Permission to request; repeat for more than one",
    },
  },
  examples: "weldall session --scope expenses:read https://expenses.example/api",
  run: async (context) => {
    const base = parseBase(context.values.url);
    const config = await resolveWeldallConfig();
    try {
      await runSession(config, base, context.values.scope, process.stdin, process.stdout);
    } finally {
      // An open stdin would keep the process alive after the session is over.
      process.stdin.destroy();
    }
  },
});
