import { z } from "zod";
import { logger } from "../observability/logger";
import { openBaoPost, readOpenBaoConfiguration, type OpenBaoFailed } from "./openbao-client";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type OpenBaoTokenRenewal = { ok: true; ttlSeconds: number } | OpenBaoFailed;

// The response repeats the token in `auth.client_token`; read only the lifetime.
const renewalResponse = z.object({
  auth: z.object({ lease_duration: z.number().int().nonnegative() }),
});

/** Never throws, and never logs or returns the token. */
export async function renewOpenBaoToken(): Promise<OpenBaoTokenRenewal> {
  const configuration = readOpenBaoConfiguration();
  if (!configuration.ok) return configuration;
  const result = await openBaoPost({
    configuration: configuration.value,
    path: "auth/token/renew-self",
    body: {},
  });
  if (!result.ok) return result;
  const parsed = renewalResponse.safeParse(result.value);
  return parsed.success
    ? { ok: true, ttlSeconds: parsed.data.auth.lease_duration }
    : { ok: false, reason: "openbao_response_invalid" };
}

/**
 * A day, or a third of a shorter lifetime. Transient failures retry after an hour, rejections
 * after a day.
 */
export function nextOpenBaoTokenRenewalDelay(outcome: OpenBaoTokenRenewal): number {
  if (!outcome.ok) return outcome.reason === "openbao_rejected" ? DAY_MS : HOUR_MS;
  if (outcome.ttlSeconds === 0) return DAY_MS;
  return Math.min(DAY_MS, Math.max(MINUTE_MS, Math.floor((outcome.ttlSeconds * 1000) / 3)));
}

function reportOpenBaoTokenRenewal(outcome: OpenBaoTokenRenewal): void {
  if (outcome.ok)
    logger.info(
      { event: "connector.openbao_token.renewed", ttlSeconds: outcome.ttlSeconds },
      "Renewed the OpenBao deployment token",
    );
  else
    logger.warn(
      { event: "connector.openbao_token.renewal_failed", reason: outcome.reason },
      "Failed to renew the OpenBao deployment token",
    );
}

const renewalStartedKey = Symbol.for("weldall.openbao-token-renewal");

/**
 * Keeps a periodic token alive while the server runs. Returns before the first renewal settles, so
 * OpenBao cannot delay or fail startup.
 */
export function startOpenBaoTokenRenewal(): void {
  const processState = globalThis as { [renewalStartedKey]?: true };
  if (processState[renewalStartedKey]) return;
  const configuration = readOpenBaoConfiguration();
  if (!configuration.ok) {
    if (configuration.reason !== "openbao_configuration_missing")
      reportOpenBaoTokenRenewal(configuration);
    return;
  }
  processState[renewalStartedKey] = true;
  const run = async (): Promise<void> => {
    const outcome = await renewOpenBaoToken();
    setTimeout(() => void run(), nextOpenBaoTokenRenewalDelay(outcome)).unref();
    reportOpenBaoTokenRenewal(outcome);
  };
  void run();
}
