import { describe, expect, it, vi } from "vitest";
import { writeConnectorAuditLog } from "../src/server/connectors/audit";
import { executeConnectionRequest } from "../src/server/connectors/core/execution";
import { microsoftProvider } from "../src/server/connectors/providers/microsoft";
import {
  canonicalizeScopes,
  requiredScopes,
} from "../src/server/connectors/providers/microsoft/setup";

const fetcher = vi.fn<typeof fetch>();
vi.stubGlobal("fetch", fetcher);
let allowedScopes: string[] = [];
vi.mock("../src/server/connectors/core/authorization", () => ({
  async authorizeConnectionUse(input: {
    preflight: (row: unknown, provider: unknown) => void;
    run: () => Promise<unknown>;
  }) {
    const scopes = canonicalizeScopes([...requiredScopes, ...allowedScopes]);
    input.preflight(
      {
        id: "connection",
        connector: {
          providerConfig: {
            tenantId: "11111111-2222-3333-4444-555555555555",
            clientId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            allowedScopes,
          },
        },
        providerSelection: { scopes },
        providerGrant: { scopes },
      },
      microsoftProvider,
    );
    return input.run();
  },
}));
vi.mock("../src/server/connectors/audit", () => ({
  fingerprintConnectorRequest: () => "fingerprint",
  writeConnectorAuditLog: vi.fn(),
}));

const execute = (method: string, target: string) =>
  executeConnectionRequest({
    request: new Request("https://weldall.example.com/connectors/microsoft", {
      method,
      headers: { "x-weldall-connection": "connection", "x-weldall-upstream-url": target },
    }),
    actor: { id: "owner", scopeKeys: [] } as never,
    connectorKey: "microsoft",
  });

describe("Microsoft connector requests", () => {
  it("rejects a write through a read-only connector before dispatch", async () => {
    allowedScopes = ["Files.Read.All"];
    await expect(
      execute("PUT", "https://graph.microsoft.com/v1.0/me/drive/root:/a.md:/content"),
    ).rejects.toMatchObject({ code: "invalid_method" });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects DELETE through a write connector before dispatch", async () => {
    allowedScopes = ["Files.ReadWrite.All"];
    await expect(
      execute("DELETE", "https://graph.microsoft.com/v1.0/me/drive/items/1"),
    ).rejects.toMatchObject({ code: "invalid_method" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(writeConnectorAuditLog).toHaveBeenLastCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({ method: "DELETE", errorCode: "invalid_method" }),
      }),
    );
  });
});
