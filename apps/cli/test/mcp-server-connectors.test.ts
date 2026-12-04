import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkspace, newLock, serverManifest } from "../src/iac/manifest.js";

describe("MCP server connector manifests", () => {
  it.each([
    [{ url: "https://mcp.example.com/mcp", scopes: [] }, true],
    [
      {
        url: "https://mcp.example.com/mcp",
        scopes: ["read"],
        clientId: "public-id",
        authorizationServer: "https://auth.example.com/",
      },
      true,
    ],
    [{ url: "https://mcp.example.com/mcp", scopes: [], clientId: "public-id" }, false],
    [{ url: "http://mcp.example.com/mcp", scopes: [] }, false],
    [{ url: "https://mcp.example.com:8443/mcp", scopes: [] }, false],
    [{ url: "https://mcp.example.com/mcp", scopes: [], clientSecret: "never" }, false],
  ])("validates %j (valid=%s)", async (provider, valid) => {
    const root = await mkdtemp(join(tmpdir(), "weldall-mcp-iac-"));
    try {
      await writeFile(
        join(root, "weldall.yml"),
        JSON.stringify({
          apiVersion: "weldall.dev/v1",
          workspace: { name: "test", issuer: "https://weldall.example.com" },
          connectors: {
            crm: {
              key: "crm",
              name: "CRM",
              type: "mcp",
              enabled: true,
              envelopeProvider: "LOCAL_ENV",
              requiredScopes: [],
              provider,
            },
          },
        }),
      );
      if (!valid) {
        await expect(loadWorkspace(root)).rejects.toThrow();
        return;
      }
      const loaded = await loadWorkspace(root);
      // The server parses the provider strictly, so the CLI sends exactly the public fields.
      expect(
        serverManifest(loaded.manifest, newLock(loaded.manifest)).connectors.crm.provider,
      ).toEqual(provider);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
