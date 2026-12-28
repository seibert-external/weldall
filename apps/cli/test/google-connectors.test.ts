import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkspace, newLock, serverManifest } from "../src/iac/manifest.js";
import { writeImportedFragment } from "../src/iac/commands.js";
import { scopeCatalog } from "../../weldall/src/server/connectors/providers/google/setup.js";

const offeredScopes = scopeCatalog.filter((scope) => !scope.required).map((scope) => scope.id);

describe("Google connector IaC scope parity", () => {
  it("keeps both JSON schema scope sets aligned with the server catalog", async () => {
    const schema = JSON.parse(
      await readFile(
        new URL("../../../schemas/weldall-manifest-v1.schema.json", import.meta.url),
        "utf8",
      ),
    );
    const provider =
      schema.properties.connectors.additionalProperties.properties.provider.oneOf.find(
        (branch: { required: string[] }) =>
          branch.required.length === 3 && branch.required.includes("defaultScopes"),
      );
    for (const property of ["allowedScopes", "defaultScopes"]) {
      expect(provider.properties[property].items.enum).toEqual(offeredScopes);
      expect(provider.properties[property].maxItems).toBeGreaterThanOrEqual(offeredScopes.length);
    }
  });

  it.each([
    { scopes: offeredScopes, valid: true },
    ...offeredScopes.map((scope) => ({ scopes: [scope], valid: true })),
    ...[
      ...scopeCatalog.filter((scope) => scope.required).map((scope) => scope.id),
      "https://www.googleapis.com/auth/unknown",
      "https://www.googleapis.com/auth/drive",
      "https://www.googleapis.com/auth/chat.messages",
      "https://www.googleapis.com/auth/adwords.readonly",
    ].map((scope) => ({ scopes: [scope], valid: false })),
  ])("validates imported scopes $scopes (valid=$valid)", async ({ scopes, valid }) => {
    const provider = { clientId: "client", allowedScopes: scopes, defaultScopes: scopes };
    const loaded = loadGoogle(provider);
    if (!valid) {
      await expect(loaded).rejects.toThrow("Invalid Google provider scopes");
      return;
    }
    const { manifest } = await loaded;
    expect(manifest.connectors.google.provider).toEqual({
      ...provider,
      allowedScopes: [...scopes].sort(),
      defaultScopes: [...scopes].sort(),
    });
  });

  const scopes = [offeredScopes[0]!];
  const relay = {
    clientId: "client",
    allowedScopes: scopes,
    defaultScopes: scopes,
    redirectUri: "https://relay.example.com/oauth/google/callback",
    allowedEmailDomains: ["example.com"],
  };
  it("keeps a relay redirect URI and allowed email domains", async () => {
    const { manifest } = await loadGoogle(relay);
    expect(manifest.connectors.google.provider).toEqual(relay);
  });

  it.each([
    { redirectUri: "http://relay.example.com/oauth/google/callback" },
    { allowedEmailDomains: [] },
    { allowedEmailDomains: ["Example.com"] },
  ])("rejects relay fields %o", async (invalid) => {
    await expect(loadGoogle({ ...relay, ...invalid })).rejects.toThrow(
      "Invalid Google provider configuration",
    );
  });
});

/** Loads a workspace with one imported Google connector and returns its server manifest. */
async function loadGoogle(provider: object) {
  const root = await mkdtemp(join(tmpdir(), "weldall-google-iac-"));
  try {
    await writeFile(
      join(root, "weldall.yml"),
      JSON.stringify({
        apiVersion: "weldall.dev/v1",
        workspace: { name: "test", issuer: "https://weldall.example.com" },
        include: ["weldall/imports/*.yml"],
      }),
    );
    await writeImportedFragment(
      join(root, "weldall/imports/connector-google.yml"),
      JSON.stringify({
        connectors: {
          google: {
            key: "google",
            name: "Google",
            type: "google",
            enabled: true,
            envelopeProvider: "OPENBAO",
            requiredScopes: [],
            provider,
          },
        },
      }),
    );
    const loaded = await loadWorkspace(root);
    return { manifest: serverManifest(loaded.manifest, newLock(loaded.manifest)) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
