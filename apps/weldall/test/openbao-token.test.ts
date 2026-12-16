import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  nextOpenBaoTokenRenewalDelay,
  renewOpenBaoToken,
  startOpenBaoTokenRenewal,
} from "../src/server/connectors/openbao-token";
import { createAppLogger, logger } from "../src/server/observability/logger";

const token = "private-openbao-token";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const fetcher = vi.fn<typeof fetch>();
const renewed = (leaseDuration: unknown = 2_592_000) =>
  new Response(
    JSON.stringify({
      request_id: "request",
      auth: { client_token: token, lease_duration: leaseDuration, renewable: true },
    }),
  );
const info = vi.fn();
const warn = vi.fn();
const logged = () => JSON.stringify([...info.mock.calls, ...warn.mock.calls]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("WELDALL_OPENBAO_HOST", "http://127.0.0.1:8200/");
  vi.stubEnv("WELDALL_OPENBAO_TOKEN", token);
  vi.spyOn(logger, "info").mockImplementation(info);
  vi.spyOn(logger, "warn").mockImplementation(warn);
  fetcher.mockReset().mockImplementation(async () => renewed());
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("weldall.openbao-token-renewal"));
  info.mockReset();
  warn.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("OpenBao token renewal request", () => {
  it("renews its own token with one bounded request and returns only the remaining lifetime", async () => {
    await expect(renewOpenBaoToken()).resolves.toEqual({ ok: true, ttlSeconds: 2_592_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:8200/v1/auth/token/renew-self");
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      body: "{}",
      headers: { "Content-Type": "application/json", "X-Vault-Token": token },
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ["a rejected token", () => new Response("private", { status: 403 }), "openbao_rejected"],
    ["a non-renewable token", () => new Response("private", { status: 400 }), "openbao_rejected"],
    ["a sealed server", () => new Response("private", { status: 503 }), "openbao_unavailable"],
    ["a malformed body", () => new Response("not json"), "openbao_response_invalid"],
    ["a missing lifetime", () => renewed("30d"), "openbao_response_invalid"],
    ["an oversized body", () => new Response("x".repeat(16_385)), "openbao_response_invalid"],
  ])("classifies %s without throwing", async (_name, response, reason) => {
    fetcher.mockImplementation(async () => response());
    await expect(renewOpenBaoToken()).resolves.toEqual({ ok: false, reason });
  });

  it("classifies network failures and timeouts", async () => {
    fetcher.mockRejectedValueOnce(new TypeError("private network detail"));
    await expect(renewOpenBaoToken()).resolves.toEqual({
      ok: false,
      reason: "openbao_unavailable",
    });
    const controller = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    fetcher.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error("private timeout detail");
    });
    await expect(renewOpenBaoToken()).resolves.toEqual({ ok: false, reason: "openbao_timeout" });
    expect(AbortSignal.timeout).toHaveBeenCalledWith(5_000);
  });

  it("reports absent or unsafe configuration without contacting OpenBao", async () => {
    vi.stubEnv("WELDALL_OPENBAO_TOKEN", "");
    await expect(renewOpenBaoToken()).resolves.toEqual({
      ok: false,
      reason: "openbao_configuration_missing",
    });
    vi.stubEnv("WELDALL_OPENBAO_TOKEN", token);
    vi.stubEnv("WELDALL_OPENBAO_HOST", "http://openbao.example.com");
    await expect(renewOpenBaoToken()).resolves.toEqual({
      ok: false,
      reason: "openbao_configuration_invalid",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("OpenBao token renewal schedule", () => {
  it("renews daily, or after a third of a shorter lifetime, and backs off by failure kind", () => {
    const delay = nextOpenBaoTokenRenewalDelay;
    expect(delay({ ok: true, ttlSeconds: 2_592_000 })).toBe(DAY_MS);
    expect(delay({ ok: true, ttlSeconds: 3_600 })).toBe(1_200_000);
    expect(delay({ ok: true, ttlSeconds: 30 })).toBe(60_000);
    expect(delay({ ok: true, ttlSeconds: 0 })).toBe(DAY_MS);
    expect(delay({ ok: false, reason: "openbao_unavailable" })).toBe(HOUR_MS);
    expect(delay({ ok: false, reason: "openbao_timeout" })).toBe(HOUR_MS);
    expect(delay({ ok: false, reason: "openbao_rejected" })).toBe(DAY_MS);
  });

  it("renews at startup without blocking it, then once a day, and logs only the lifetime", async () => {
    expect(startOpenBaoTokenRenewal()).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(info).toHaveBeenCalledExactlyOnceWith(
      { event: "connector.openbao_token.renewed", ttlSeconds: 2_592_000 },
      "Renewed the OpenBao deployment token",
    );
    await vi.advanceTimersByTimeAsync(DAY_MS - 1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(logged()).not.toContain(token);
  });

  it("words its log messages so the logger's credential masking leaves them readable", async () => {
    // The app logger redacts "token <word>" in any string, so the noun must end the message.
    fetcher.mockImplementationOnce(async () => new Response("private", { status: 503 }));
    startOpenBaoTokenRenewal();
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    const messages = [...info.mock.calls, ...warn.mock.calls].map(([, message]) => message);
    expect(messages).toHaveLength(2);
    const written: unknown[] = [];
    const appLogger = createAppLogger({ type: "hidden" });
    appLogger.attachTransport((record) => written.push(record));
    for (const message of ["OpenBao token renewed", ...messages]) appLogger.info({}, message);
    const [masked, ...readable] = written.map((record) => JSON.stringify(record));
    expect(masked).not.toContain("OpenBao token renewed");
    messages.forEach((message, index) => expect(readable[index]).toContain(message));
  });

  it("retries a transient failure within the hour and recovers without a restart", async () => {
    fetcher.mockRejectedValueOnce(new TypeError("private network detail"));
    startOpenBaoTokenRenewal();
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { event: "connector.openbao_token.renewal_failed", reason: "openbao_unavailable" },
      "Failed to renew the OpenBao deployment token",
    );
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(1);
    expect(logged()).not.toContain("private");
  });

  it("warns at most daily about a token OpenBao refuses to renew", async () => {
    fetcher.mockImplementation(async () => new Response("private", { status: 400 }));
    startOpenBaoTokenRenewal();
    await vi.advanceTimersByTimeAsync(DAY_MS - 1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("keeps a single schedule when started more than once", async () => {
    startOpenBaoTokenRenewal();
    startOpenBaoTokenRenewal();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("stays idle without OpenBao configuration and reports an unsafe one once", async () => {
    vi.stubEnv("WELDALL_OPENBAO_HOST", "");
    startOpenBaoTokenRenewal();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(warn).not.toHaveBeenCalled();
    vi.stubEnv("WELDALL_OPENBAO_HOST", "http://openbao.example.com");
    startOpenBaoTokenRenewal();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { event: "connector.openbao_token.renewal_failed", reason: "openbao_configuration_invalid" },
      "Failed to renew the OpenBao deployment token",
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
});
