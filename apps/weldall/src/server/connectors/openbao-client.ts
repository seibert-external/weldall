import type { OpenBaoFailure } from "./envelope-errors";

export type OpenBaoFailed = { ok: false; reason: OpenBaoFailure };
export type OpenBaoResult<T> = { ok: true; value: T } | OpenBaoFailed;
export interface OpenBaoConfiguration {
  origin: string;
  token: string;
}
const openBaoFailure = (reason: OpenBaoFailure): OpenBaoFailed => ({ ok: false, reason });

/** Read at operation time; a failure carries no credential. */
export function readOpenBaoConfiguration(): OpenBaoResult<OpenBaoConfiguration> {
  const host = process.env.WELDALL_OPENBAO_HOST;
  const token = process.env.WELDALL_OPENBAO_TOKEN;
  if (!host || !token) return openBaoFailure("openbao_configuration_missing");
  try {
    const url = new URL(host);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      !/^https?:\/\/[^/?#]+\/?$/.test(host) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      (url.protocol !== "https:" &&
        !(
          url.protocol === "http:" &&
          loopback &&
          ["development", "test"].includes(process.env.NODE_ENV ?? "")
        )) ||
      !/^[\x21-\x7e]+$/.test(token)
    )
      return openBaoFailure("openbao_configuration_invalid");
    return { ok: true, value: { origin: url.origin, token } };
  } catch {
    return openBaoFailure("openbao_configuration_invalid");
  }
}

/** One bounded request, including response consumption. Never retries or follows redirects. */
export async function openBaoPost({
  configuration: { origin, token },
  path,
  body,
}: {
  configuration: OpenBaoConfiguration;
  path: string;
  body: Record<string, string>;
}): Promise<OpenBaoResult<unknown>> {
  const signal = AbortSignal.timeout(5_000);
  try {
    const response = await fetch(`${origin}/v1/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Vault-Token": token },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return openBaoFailure(response.status >= 500 ? "openbao_unavailable" : "openbao_rejected");
    }
    // Responses are small; bound even a hostile one.
    const reader = response.body?.getReader();
    if (!reader) return openBaoFailure("openbao_response_invalid");
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.length;
        if (length > 16_384) return openBaoFailure("openbao_response_invalid");
        chunks.push(chunk.value);
      }
      try {
        return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
      } catch {
        return openBaoFailure("openbao_response_invalid");
      }
    } finally {
      await reader.cancel();
    }
  } catch {
    return openBaoFailure(signal.aborted ? "openbao_timeout" : "openbao_unavailable");
  }
}
