import { request } from "node:https";
import { CliError, type SignInErrorCode } from "./errors.js";

const timeoutError = () => new DOMException("The operation timed out", "TimeoutError");

const httpsRequest = (
  input: string | URL | Request,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> => {
  if (timeoutMs <= 0) return Promise.reject(timeoutError());
  const source = input instanceof Request ? input : undefined;
  const url = new URL(source?.url ?? String(input));
  const headers = new Headers(source?.headers);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  const signal = init?.signal ?? source?.signal;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      fn();
    };
    const fail = (error: Error) => finish(() => reject(error));
    const requestValue = request(
      url,
      {
        method: init?.method ?? source?.method ?? "GET",
        headers: Object.fromEntries(headers.entries()),
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", fail);
        response.on("end", () => {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
              responseHeaders.append(name, String(item));
          }
          finish(() =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: response.statusCode ?? 500,
                ...(response.statusMessage === undefined
                  ? {}
                  : { statusText: response.statusMessage }),
                headers: responseHeaders,
              }),
            ),
          );
        });
      },
    );
    const abort = () =>
      requestValue.destroy(signal?.reason instanceof Error ? signal.reason : timeoutError());
    const timer = setTimeout(() => requestValue.destroy(timeoutError()), timeoutMs);
    requestValue.on("error", fail);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    requestValue.end();
  });
};

export const createHttpsDeadlineFetch = (timeoutMs: number): typeof fetch => {
  const deadline = Date.now() + timeoutMs;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError();
    // The test-only global bridge must also cover bounded help-header discovery.
    // Normal production traffic keeps the direct HTTPS implementation below.
    if (
      typeof __WELDALL_TEST_BUILD__ !== "undefined" &&
      __WELDALL_TEST_BUILD__ &&
      process.env["WELDALL_E2E_HTTP_BRIDGE"] !== undefined
    ) {
      if (process.env["NODE_ENV"] !== "test")
        throw new CliError("WELDALL_E2E_HTTP_BRIDGE is only allowed when NODE_ENV=test");
      const sourceSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const timeoutSignal = AbortSignal.timeout(remaining);
      return fetch(input, {
        ...init,
        signal: sourceSignal ? AbortSignal.any([sourceSignal, timeoutSignal]) : timeoutSignal,
      });
    }
    return httpsRequest(input, init, remaining);
  }) as typeof fetch;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function responseValue(response: Response): Promise<unknown> {
  const body = await response.text();
  if (!body) return null;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
}

/** Discovery catalogs must be bounded while reading, not after allocating/parsing the body. */
export async function boundedJsonResponse(
  response: Response,
  signal: AbortSignal,
  maximum = 1024 * 1024,
): Promise<unknown> {
  const reader = response.body?.getReader();
  const cancel = () => {
    void reader?.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (!response.ok)
      throw new CliError(`Discovery request failed with HTTP ${response.status}`, {
        httpStatus: response.status,
      });
    if (Number(response.headers.get("content-length") ?? 0) > maximum)
      throw new CliError("Discovery catalog exceeds the size limit");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      const part = await reader?.read();
      if (!part || part.done) break;
      size += part.value.byteLength;
      if (size > maximum) throw new CliError("Discovery catalog exceeds the size limit");
      chunks.push(part.value);
    }
    signal.throwIfAborted();
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      throw new CliError("Invalid discovery catalog JSON");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader?.cancel().catch(() => {});
  }
}

const MAX_ERROR_DETAIL_CHARS = 400;
const MAX_ERROR_BODY_BYTES = 64 * 1024;

const errorBodyText = (value: Record<string, unknown>): string | undefined => {
  for (const key of ["error_description", "message", "detail", "title", "reason"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate;
  }
  if (typeof value.error === "string" && value.error.trim() !== "") return value.error;
  if (isRecord(value.error)) {
    const nested = errorBodyText(value.error);
    if (nested !== undefined) return nested;
  }
  const messages = errorListMessages(value.errors);
  if (messages.length > 0) return messages.join("; ");
  return undefined;
};

const errorListMessages = (errors: unknown): string[] => {
  if (!Array.isArray(errors)) return [];
  const messages: string[] = [];
  for (const error of errors) {
    if (typeof error === "string") {
      const text = error.trim();
      if (text !== "") messages.push(text);
      continue;
    }
    if (!isRecord(error)) continue;
    const message = errorBodyText(error);
    if (message === undefined) continue;
    const field =
      typeof error.field === "string" && error.field.trim() !== "" ? error.field : undefined;
    messages.push(field === undefined ? message : `${field}: ${message}`);
  }
  return messages;
};

// Surface a readable detail from a failed response body instead of swallowing
// it. Handles OAuth errors, JSON:API-style field errors, short text, and a
// small JSON fallback so the response text never disappears entirely.
const describeResponseError = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    const text = value.trim();
    return text === "" ? undefined : text;
  }
  if (isRecord(value)) {
    const text = errorBodyText(value);
    if (text !== undefined) return text;
  } else if (Array.isArray(value)) {
    const messages = errorListMessages(value);
    if (messages.length > 0) return messages.join("; ");
  }
  const compact = value === null ? undefined : JSON.stringify(value);
  return compact === undefined ? undefined : compact.slice(0, MAX_ERROR_DETAIL_CHARS);
};

const throwResponseError = async (
  response: Response,
  label: string,
  {
    configurationHint,
    keepBody = false,
    signInCodes = {},
  }: {
    configurationHint?: string | undefined;
    keepBody?: boolean;
    signInCodes?: Record<string, SignInErrorCode>;
  } = {},
): Promise<never> => {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (reader && (keepBody || size < MAX_ERROR_BODY_BYTES)) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = keepBody ? part.value : part.value.slice(0, MAX_ERROR_BODY_BYTES - size);
      chunks.push(chunk);
      size += chunk.byteLength;
    }
  } finally {
    await reader?.cancel().catch(() => {});
  }
  const body = Buffer.concat(chunks);
  const value = await responseValue(
    new Response(keepBody ? body : body.subarray(0, MAX_ERROR_BODY_BYTES)),
  );
  // A program reads the code; the text after it is for people and may change. The code is the
  // answerer's: a resource server or a provider can name any code. On a connector route,
  // x-weldall-error names Weldall's own code and wins over the body.
  const named =
    response.headers.get("x-weldall-error") ?? (isRecord(value) ? value.error : undefined);
  const code = typeof named === "string" && /^[a-z_]{1,64}$/.test(named) ? named : undefined;
  const detail = describeResponseError(value);
  throw new CliError(
    `${label} failed with HTTP ${response.status}${code ? ` (${code})` : ""}${detail && detail !== code ? `: ${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}` : ""}`,
    {
      httpStatus: response.status,
      ...(code && Object.hasOwn(signInCodes, code) ? { code: signInCodes[code]! } : {}),
      ...(configurationHint !== undefined && (response.status === 404 || response.status === 410)
        ? { hint: configurationHint }
        : {}),
      ...(keepBody
        ? {
            response: new Response(body.byteLength === 0 ? null : body, {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            }),
          }
        : {}),
    },
  );
};

export async function successfulResponse(
  response: Response,
  label: string,
  configurationHint?: string,
  /** What an error code of this endpoint says about the sign-in, where it says anything. */
  signInCodes: Record<string, SignInErrorCode> = {},
): Promise<unknown> {
  if (!response.ok) return throwResponseError(response, label, { configurationHint, signInCodes });
  return responseValue(response);
}

/**
 * Returns a successful response for streaming. A failed one is thrown as a CliError whose error
 * body is read only up to a bound, unless `keepErrorBody` asks for the complete response on the
 * error: `weldall request` prints failed bodies in full, the way it prints successful ones.
 */
export async function successfulResponseStream(
  response: Response,
  label: string,
  { keepErrorBody = false }: { keepErrorBody?: boolean | undefined } = {},
): Promise<Response> {
  if (!response.ok) return throwResponseError(response, label, { keepBody: keepErrorBody });
  return response;
}
