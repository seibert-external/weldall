import { z } from "zod";
import { logger } from "../observability/logger";
import { openBaoPost, readOpenBaoConfiguration, type OpenBaoFailure } from "./envelope-providers";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type OpenBaoTokenRenewal =
  { ok: true; ttlSeconds: number } | { ok: false; reason: OpenBaoFailure };

// The response also carries the token itself (`auth.client_token`); only the lifetime is read.
const renewalResponse = z.object({
  auth: z.object({ lease_duration: z.number().int().nonnegative() }),
});

/** Extends the deployment token's own lifetime. Never throws, logs, or returns the token. */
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
 * Daily for long-lived tokens, a third of the lifetime for shorter periods so two attempts may
 * fail before expiry. A rejection (non-renewable or revoked token) is not retried sooner than
 * daily; a transient failure is retried within the hour.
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

const started = Symbol.for("weldall.openbao-token-renewal");

/**
 * Keeps a periodic deployment token alive for as long as the server runs. Does nothing without
 * OpenBao configuration, never delays startup, and never fails it: an unavailable OpenBao stays an
 * operation-time dependency of the affected connectors.
 */
export function startOpenBaoTokenRenewal(): void {
  const state = globalThis as { [started]?: true };
  if (state[started]) return;
  const configuration = readOpenBaoConfiguration();
  if (!configuration.ok) {
    if (configuration.reason !== "openbao_configuration_missing")
      reportOpenBaoTokenRenewal(configuration);
    return;
  }
  state[started] = true;
  const run = async (): Promise<void> => {
    const delay = await renewOpenBaoToken().then(
      (outcome) => {
        reportOpenBaoTokenRenewal(outcome);
        return nextOpenBaoTokenRenewalDelay(outcome);
      },
      () => HOUR_MS,
    );
    setTimeout(() => void run(), delay).unref();
  };
  void run();
}
