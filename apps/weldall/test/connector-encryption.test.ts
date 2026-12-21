import { createCipheriv } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  encrypt,
  decrypt,
  prepareSecretEnvelope,
  persistSecretEnvelope,
} from "../src/server/connectors/encryption";
import { getEnvelopeProvider } from "../src/server/connectors/envelope-providers";
import { logger } from "../src/server/observability/logger";
import { connectorConfig } from "../src/server/connectors/contracts";
import { saveConnectorConfiguration } from "../src/server/connectors/configuration";
import { parseDesiredState } from "../src/server/iac/contracts";
import { seal, unseal } from "../src/server/auth/oidc-credentials";
import {
  decryptProviderToken,
  encryptProviderToken,
} from "../src/server/group-providers/credentials";

const context = "connection:stable-record-id:credentials";
const credentials = {
  accessToken: "private-access",
  refreshToken: "private-refresh",
  expiresAt: 12345,
  grantedScopes: ["openid", "email"],
};
const write = (record = context) =>
  encrypt({ provider: "LOCAL_ENV", plaintext: JSON.stringify(credentials), context: record });
const config = {
  key: "google",
  name: "Google",
  type: "google",
  enabled: false,
  envelopeProvider: "LOCAL_ENV",
  requiredScopes: [],
  provider: {
    clientId: "client",
    allowedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    defaultScopes: [],
  },
};
const manifest = (value: unknown) => ({
  apiVersion: "weldall.dev/v1",
  workspace: {
    id: "67ade6dc-0000-4000-8000-000000000000",
    name: "test",
    issuer: "https://weldall.example.com",
  },
  connectors: { google: value },
});

beforeEach(() => {
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  vi.stubEnv("WELDALL_CONNECTOR_KEK", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("WELDALL_CREDENTIAL_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("connector envelope encryption", () => {
  it("reads the pre-OpenBao LOCAL_ENV wire format without changing its authenticated metadata", async () => {
    const metadata = { formatVersion: 1, provider: "LOCAL_ENV" as const, context };
    const sealLayer = (layer: "wrap" | "data", key: Buffer, plaintext: Buffer) => {
      const nonce = Buffer.alloc(12, layer === "wrap" ? 1 : 2);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(
        Buffer.from(JSON.stringify(["weldall-envelope", layer, 1, "LOCAL_ENV", context])),
      );
      return {
        nonce: nonce.toString("base64"),
        ciphertext: Buffer.concat([cipher.update(plaintext), cipher.final()]).toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
      };
    };
    const dek = Buffer.alloc(32, 5);
    const envelope = {
      ...metadata,
      ...sealLayer("data", dek, Buffer.from(JSON.stringify(credentials))),
      wrappedDek: sealLayer("wrap", Buffer.alloc(32, 7), dek),
    };
    await expect(decrypt({ envelope, context, connectorId: "local-connector" })).resolves.toBe(
      JSON.stringify(credentials),
    );
    dek.fill(0);
  });
  it("round-trips one combined object and uses fresh DEKs for every write, owner, and connector", async () => {
    const records = [
      context,
      context,
      ...["connector-a", "connector-b"].flatMap((connector) =>
        ["user-a", "user-b"].map((user) => `connection:${connector}-${user}:credentials`),
      ),
    ];
    const envelopes = await Promise.all(records.map(write));
    const deks = await Promise.all(
      envelopes.map((envelope) =>
        getEnvelopeProvider(envelope.provider).unwrapDek({
          wrappedDek: envelope.wrappedDek,
          context: envelope,
        }),
      ),
    );
    expect(new Set(deks.map((dek) => dek.toString("base64"))).size).toBe(records.length);
    expect(new Set(envelopes.map((envelope) => JSON.stringify(envelope.wrappedDek))).size).toBe(
      records.length,
    );
    for (const [index, envelope] of envelopes.entries()) {
      expect(JSON.parse(await decrypt({ envelope, context: records[index]! }))).toEqual(
        credentials,
      );
      const stored = JSON.stringify(envelope);
      expect(stored).not.toContain(credentials.accessToken);
      expect(stored).not.toContain(credentials.refreshToken);
      for (const dek of deks) expect(stored).not.toContain(dek.toString("base64"));
    }
    deks.forEach((dek) => dek.fill(0));
  });
  it.each(["ciphertext", "nonce", "tag"] as const)("authenticates data %s", async (field) => {
    const envelope = await write();
    const bytes = Buffer.from(envelope[field], "base64");
    bytes[0] = bytes[0]! ^ 1;
    await expect(
      decrypt({ envelope: { ...envelope, [field]: bytes.toString("base64") }, context }),
    ).rejects.toMatchObject({ code: "envelope_authentication_failed", status: 503 });
    expect(logger.error).toHaveBeenCalledExactlyOnceWith("connector.encryption.failed", {
      operation: "decrypt",
      reason: "envelope_authentication_failed",
    });
  });
  it.each(["ciphertext", "nonce", "tag"] as const)(
    "authenticates wrapped DEK %s",
    async (field) => {
      const envelope = await write();
      const bytes = Buffer.from(envelope.wrappedDek[field]!, "base64");
      bytes[0] = bytes[0]! ^ 1;
      await expect(
        decrypt({
          envelope: {
            ...envelope,
            wrappedDek: { ...envelope.wrappedDek, [field]: bytes.toString("base64") },
          },
          context,
        }),
      ).rejects.toMatchObject({ code: "envelope_authentication_failed", status: 503 });
      expect(logger.error).toHaveBeenCalledExactlyOnceWith("connector.encryption.failed", {
        operation: "unwrap",
        reason: "envelope_authentication_failed",
      });
    },
  );
  it("rejects purpose, entity, provider, format and wrapped-DEK substitution", async () => {
    const envelope = await write();
    for (const target of [
      "connection:another-record:credentials",
      "connection:stable-record-id:oauth",
    ]) {
      await expect(decrypt({ envelope, context: target })).rejects.toMatchObject({
        code: "envelope_context_mismatch",
      });
      await expect(
        decrypt({ envelope: { ...envelope, context: target }, context: target }),
      ).rejects.toMatchObject({ code: "envelope_authentication_failed" });
    }
    for (const provider of ["unknown"])
      await expect(
        decrypt({ envelope: { ...envelope, provider } as never, context }),
      ).rejects.toMatchObject({ code: "envelope_provider_unsupported" });
    await expect(
      decrypt({ envelope: { ...envelope, formatVersion: 2 }, context }),
    ).rejects.toMatchObject({ code: "envelope_format_unsupported" });
    const other = await write();
    await expect(
      decrypt({ envelope: { ...envelope, wrappedDek: other.wrappedDek }, context }),
    ).rejects.toMatchObject({ code: "envelope_authentication_failed" });
  });
  it.each([
    undefined,
    "",
    "invalid-private-key",
    Buffer.alloc(31).toString("base64"),
    Buffer.alloc(32).toString("base64") + "\n",
  ])("fails closed with missing or invalid KEK (%#)", async (key) => {
    const envelope = await write();
    vi.stubEnv("WELDALL_CONNECTOR_KEK", key);
    const code = key ? "encryption_key_invalid" : "encryption_key_missing";
    await expect(write()).rejects.toMatchObject({ code, status: 503 });
    await expect(decrypt({ envelope, context })).rejects.toMatchObject({ code, status: 503 });
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenNthCalledWith(1, "connector.encryption.failed", {
      operation: "wrap",
      reason: code,
    });
    expect(logger.error).toHaveBeenNthCalledWith(2, "connector.encryption.failed", {
      operation: "unwrap",
      reason: code,
    });
  });
  it("rejects a replaced KEK without exposing the key or tokens in errors", async () => {
    const envelope = await write();
    vi.stubEnv("WELDALL_CONNECTOR_KEK", Buffer.alloc(32, 8).toString("base64"));
    await expect(decrypt({ envelope, context })).rejects.toMatchObject({
      code: "envelope_authentication_failed",
      message:
        "Encryption is unavailable: authentication failed. The key may have changed or the encrypted data or metadata may have been altered.",
    });
  });
  it.each(["decrypt", "unwrap"] as const)(
    "diagnoses malformed fields during %s without duplicate logs",
    async (operation) => {
      const envelope = await write();
      const mutations = [
        { field: "nonce", value: Buffer.alloc(11).toString("base64") },
        { field: "tag", value: Buffer.alloc(15).toString("base64") },
        { field: "ciphertext", value: "not-base64!" },
        { field: "nonce", value: envelope.nonce + "\n" },
        { field: "tag", value: null },
      ];
      for (const { field, value } of mutations) {
        vi.mocked(logger.error).mockClear();
        const invalid =
          operation === "unwrap"
            ? { ...envelope, wrappedDek: { ...envelope.wrappedDek, [field]: value } }
            : { ...envelope, [field]: value };
        await expect(decrypt({ envelope: invalid, context })).rejects.toMatchObject({
          code: "envelope_invalid",
          status: 503,
        });
        expect(logger.error).toHaveBeenCalledExactlyOnceWith("connector.encryption.failed", {
          operation,
          reason: "envelope_invalid",
          field: operation === "unwrap" && value === null ? "wrappedDek" : field,
        });
      }
    },
  );
  it.each([null, { unexpected: "private-payload" }])(
    "rejects malformed wrapped-DEK objects (%#)",
    async (wrappedDek) => {
      const envelope = await write();
      await expect(
        decrypt({ envelope: { ...envelope, wrappedDek }, context }),
      ).rejects.toMatchObject({ code: "envelope_invalid" });
      expect(logger.error).toHaveBeenCalledExactlyOnceWith("connector.encryption.failed", {
        operation: "unwrap",
        reason: "envelope_invalid",
        field: "wrappedDek",
      });
    },
  );
  it("rejects a wrong-sized DEK before wrapping", async () => {
    await expect(
      getEnvelopeProvider("LOCAL_ENV").wrapDek({
        dek: Buffer.alloc(31),
        context: { formatVersion: 1, provider: "LOCAL_ENV", context },
      }),
    ).rejects.toMatchObject({ code: "encryption_dek_invalid" });
    expect(logger.error).toHaveBeenCalledExactlyOnceWith("connector.encryption.failed", {
      operation: "wrap",
      reason: "encryption_dek_invalid",
    });
  });
  it("does not log metadata or ciphertext when an unsupported provider is supplied", async () => {
    const envelope = await write();
    await expect(
      decrypt({ envelope: { ...envelope, provider: "private-provider-value" } as never, context }),
    ).rejects.toMatchObject({ code: "envelope_provider_unsupported" });
    expect(logger.error).toHaveBeenCalledExactlyOnceWith("connector.encryption.failed", {
      operation: "select_provider",
      reason: "envelope_provider_unsupported",
    });
  });
  it.each(["wrap", "unwrap"] as const)(
    "sanitizes unexpected %s failures without misreporting authentication failure",
    async (operation) => {
      const envelope = await write();
      const secret = "private-provider-exception-with-credentials";
      const provider = getEnvelopeProvider("LOCAL_ENV");
      vi.spyOn(provider, operation === "wrap" ? "wrapDek" : "unwrapDek").mockRejectedValueOnce(
        new Error(secret),
      );
      const code =
        operation === "wrap" ? "envelope_encryption_failed" : "envelope_decryption_failed";
      const error = await (operation === "wrap" ? write() : decrypt({ envelope, context })).catch(
        (error: unknown) => error,
      );
      expect(error).toMatchObject({ code, status: 503 });
      expect(error).not.toHaveProperty("cause");
      expect(String(error)).not.toContain(secret);
      expect(logger.error).toHaveBeenCalledExactlyOnceWith("connector.encryption.failed", {
        operation: operation === "wrap" ? "encrypt" : "decrypt",
        reason: code,
      });
    },
  );
  it("never puts key material, payloads, or raw metadata into errors or logs", async () => {
    const kek = process.env.WELDALL_CONNECTOR_KEK!;
    const envelope = await write();
    const provider = getEnvelopeProvider("LOCAL_ENV");
    const dek = await provider.unwrapDek({ wrappedDek: envelope.wrappedDek, context: envelope });
    const failures = [
      decrypt({
        envelope: { ...envelope, context: "private-context" },
        context: "private-context",
      }),
      decrypt({ envelope: { ...envelope, ciphertext: "private-ciphertext!" }, context }),
      decrypt({
        envelope: { ...envelope, wrappedDek: { extra: "private-wrapped-value" } },
        context,
      }),
    ];
    const results = await Promise.allSettled(failures);
    expect(results.every(({ status }) => status === "rejected")).toBe(true);
    const diagnostics = JSON.stringify({ results, logs: vi.mocked(logger.error).mock.calls });
    for (const secret of [
      kek,
      dek.toString("base64"),
      credentials.accessToken,
      credentials.refreshToken,
      "private-context",
      "private-ciphertext!",
      "private-wrapped-value",
      envelope.ciphertext,
      envelope.nonce,
      envelope.tag,
      ...Object.values(envelope.wrappedDek),
    ]) {
      expect(diagnostics).not.toContain(secret);
    }
    dek.fill(0);
    expect(logger.error).toHaveBeenCalledTimes(3);
  });
  it("persists only envelopes and replaces the entire object with fresh material", async () => {
    const tx = {
      encryptedValue: {
        create: vi.fn(({ data }) => ({ id: "record", ...data })),
        update: vi.fn(({ data }) => ({ id: "record", ...data })),
      },
    };
    const first = await persistSecretEnvelope({
      tx: tx as never,
      envelope: await prepareSecretEnvelope({
        provider: "LOCAL_ENV",
        context,
        plaintext: JSON.stringify(credentials),
      }),
    });
    const second = await persistSecretEnvelope({
      tx: tx as never,
      envelope: await prepareSecretEnvelope({
        provider: "LOCAL_ENV",
        context,
        plaintext: JSON.stringify({ ...credentials, refreshToken: "replacement" }),
      }),
      id: first.id,
    });
    expect(second.wrappedDek).not.toEqual(first.wrappedDek);
    expect(JSON.stringify(tx.encryptedValue.create.mock.calls)).not.toMatch(
      /private-access|private-refresh/,
    );
    expect(JSON.stringify(tx.encryptedValue.update.mock.calls)).not.toContain("replacement");
    expect(JSON.parse(await decrypt({ envelope: second, context })).refreshToken).toBe(
      "replacement",
    );
  });
});

describe("provider contracts", () => {
  it.each(["LOCAL_ENV", "OPENBAO"])("accepts explicit %s on server and IaC", (envelopeProvider) => {
    const value = { ...config, envelopeProvider };
    expect(connectorConfig.parse(value).envelopeProvider).toBe(envelopeProvider);
    expect(parseDesiredState(manifest(value)).connectors.google?.envelopeProvider).toBe(
      envelopeProvider,
    );
    for (const envelopeProvider of [undefined, "unknown"])
      expect(() => parseDesiredState(manifest({ ...config, envelopeProvider }))).toThrow();
    for (const extra of [
      { variable: "ARBITRARY_ENV" },
      { providerConfig: {} },
      { source: { variable: "ARBITRARY_ENV" } },
      { clientSecret: "private" },
    ]) {
      expect(() => connectorConfig.parse({ ...config, ...extra })).toThrow();
      expect(() => parseDesiredState(manifest({ ...config, ...extra }))).toThrow();
    }
  });
  it("enforces immutability in the shared mutation, independently of the UI", async () => {
    const tx = {
      connector: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          ...config,
          id: "id",
          version: 1,
          envelopeProvider: "OPENBAO",
          requiredScopes: [],
        }),
        update: vi.fn(),
      },
    };
    await expect(
      saveConnectorConfiguration({
        tx: tx as never,
        value: config,
        id: "id",
        expectedVersion: 1,
        actor: { id: "admin", requestId: "r" },
      }),
    ).rejects.toMatchObject({ code: "immutable_provider" });
    expect(tx.connector.update).not.toHaveBeenCalled();
  });
});

describe("relayed Google connector", () => {
  const relayed = {
    ...config,
    provider: {
      ...config.provider,
      redirectUri: "https://relay.example.com/oauth/google/callback",
      allowedEmailDomains: ["acme.com"],
    },
  };
  // Reaching the write proves every check before it passed.
  const reachedWrite = new Error("reached write");
  const save = (value: unknown, stored: unknown = relayed) =>
    saveConnectorConfiguration({
      tx: {
        connector: {
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            ...(stored as object),
            id: "id",
            version: 1,
            providerType: "google",
            providerConfig: (stored as typeof relayed).provider,
            leaseMaxDays: null,
            requiredScopes: [],
          }),
          update: vi.fn().mockRejectedValue(reachedWrite),
          count: vi.fn().mockResolvedValue(0),
        },
        skill: { count: vi.fn().mockResolvedValue(0) },
      } as never,
      value,
      id: "id",
      expectedVersion: 1,
      actor: { id: "admin", requestId: "r" },
    });

  it("accepts an unchanged re-save", async () => {
    await expect(save(relayed)).resolves.toMatchObject({ id: "id" });
  });

  it("lets an admin edit other fields", async () => {
    await expect(save({ ...relayed, name: "Google Workspace" })).rejects.toBe(reachedWrite);
  });

  it.each([
    ["changed domains", { allowedEmailDomains: ["example.com"] }],
    ["changed redirect URI", { redirectUri: "https://other.example.com/callback" }],
    ["removed domains", { allowedEmailDomains: undefined }],
    ["removed redirect URI", { redirectUri: undefined }],
  ])("rejects %s", async (_name, change) => {
    await expect(
      save({ ...relayed, provider: { ...relayed.provider, ...change } }),
    ).rejects.toMatchObject({ code: "relay_managed" });
  });

  it("leaves a connector without a relay editable", async () => {
    await expect(save(relayed, config)).rejects.toBe(reachedWrite);
  });
});

describe("fixed application encryption", () => {
  it("keeps OAuth client secrets independent of connector KEKs and bound to purpose and ID", () => {
    const value = seal("connector-provider-secrets", "connector", "client-secret");
    vi.stubEnv("WELDALL_CONNECTOR_KEK", undefined);
    expect(unseal("connector-provider-secrets", "connector", value)).toBe("client-secret");
    expect(() => unseal("provider", "connector", value)).toThrow();
    expect(() => unseal("connector-provider-secrets", "other", value)).toThrow();
    vi.stubEnv("WELDALL_CREDENTIAL_ENCRYPTION_KEY", Buffer.alloc(32, 10).toString("base64"));
    expect(() => unseal("connector-provider-secrets", "connector", value)).toThrow();
  });
  it.each([1, 7])(
    "reads existing main group-provider ciphertext with stored AAD marker %i",
    (keyVersion) => {
      const nonce = Buffer.alloc(12, 3);
      const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 9), nonce);
      cipher.setAAD(Buffer.from(`group-provider-token\0legacy-id\0${keyVersion}`));
      const ciphertext = Buffer.concat([cipher.update("legacy-token"), cipher.final()]);
      const encryptedToken = JSON.stringify({
        version: 1,
        algorithm: "A256GCM",
        keyVersion,
        nonce: nonce.toString("base64url"),
        ciphertext: ciphertext.toString("base64url"),
        tag: cipher.getAuthTag().toString("base64url"),
      });
      expect(
        decryptProviderToken({ id: "legacy-id", encryptedToken, encryptionKeyVersion: keyVersion }),
      ).toBe("legacy-token");
      const next = encryptProviderToken("legacy-id", "new-token");
      expect(next.encryptionKeyVersion).toBe(1);
      expect(decryptProviderToken({ id: "legacy-id", ...next })).toBe("new-token");
    },
  );
});
