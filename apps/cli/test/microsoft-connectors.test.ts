import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkspace, newLock, serverManifest } from "../src/iac/manifest.js";
import { writeImportedFragment } from "../src/iac/commands.js";
import { scopeCatalog } from "../../weldall/src/server/connectors/providers/microsoft/setup.js";

const tenantId = "11111111-2222-3333-4444-555555555555";
const clientId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const offeredScopes = scopeCatalog.filter((scope) => !scope.required).map((scope) => scope.id);
// One connector allows at most 20 of them; the catalog may offer more. Sites.Selected excludes
// other permissions, so this is the largest selection the server takes.
const twenty = offeredScopes.filter((scope) => scope !== "Sites.Selected");

describe("Microsoft connector IaC scope parity", () => {
  it("keeps the JSON schema scope set aligned with the server catalog", async () => {
    const schema = JSON.parse(
      await readFile(
        new URL("../../../schemas/weldall-manifest-v1.schema.json", import.meta.url),
        "utf8",
      ),
    );
    const provider =
      schema.properties.connectors.additionalProperties.properties.provider.oneOf.find(
        (branch: { required: string[] }) => branch.required.includes("tenantId"),
      );
    expect(provider.properties.allowedScopes.items.enum).toEqual(offeredScopes);
  });

  it.each<{ scopes: string[]; valid: boolean; override?: Record<string, unknown> }>([
    { scopes: twenty, valid: true },
    { scopes: offeredScopes, valid: false },
    ...offeredScopes.map((scope) => ({ scopes: [scope], valid: true })),
    ...[
      ...scopeCatalog.filter((scope) => scope.required).map((scope) => scope.id),
      "Mail.Send.Shared",
      "https://graph.microsoft.com/Mail.Read",
    ].map((scope) => ({ scopes: [scope], valid: false })),
    ...[
      { tenantId: "common" },
      { clientId: "not-a-guid" },
      { clientSecret: "private" },
      { defaultScopes: [] },
    ].map((override) => ({ scopes: twenty, valid: false, override })),
  ])(
    "validates imported scopes $scopes $override (valid=$valid)",
    async ({ scopes, valid, override }) => {
      const root = await mkdtemp(join(tmpdir(), "weldall-microsoft-iac-"));
      try {
        await writeFile(
          join(root, "weldall.yml"),
          JSON.stringify({
            apiVersion: "weldall.dev/v1",
            workspace: { name: "test", issuer: "https://weldall.example.com" },
            include: ["weldall/imports/*.yml"],
          }),
        );
        const provider = { tenantId, clientId, allowedScopes: scopes, ...override };
        await writeImportedFragment(
          join(root, "weldall/imports/connector-microsoft.yml"),
          JSON.stringify({
            connectors: {
              microsoft: {
                key: "microsoft",
                name: "Microsoft",
                type: "microsoft",
                enabled: true,
                envelopeProvider: "OPENBAO",
                requiredScopes: [],
                provider,
              },
            },
          }),
        );
        if (!valid) {
          await expect(loadWorkspace(root)).rejects.toThrow(
            override
              ? "Invalid Microsoft provider configuration"
              : "Invalid Microsoft provider scopes",
          );
          return;
        }
        const loaded = await loadWorkspace(root);
        const manifest = serverManifest(loaded.manifest, newLock(loaded.manifest));
        expect(manifest.connectors.microsoft.provider).toEqual({
          ...provider,
          allowedScopes: [...scopes].sort((left, right) => left.localeCompare(right)),
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
