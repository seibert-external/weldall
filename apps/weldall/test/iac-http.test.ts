import { describe, expect, it, vi } from "vitest";

const { requireIacMachine } = vi.hoisted(() => ({ requireIacMachine: vi.fn() }));
vi.mock("../src/server/iac/auth", () => ({ requireIacMachine }));

import { planRequestSchema } from "../src/server/iac/contracts";
import { iacRoute } from "../src/server/iac/http";

describe("IaC HTTP boundary", () => {
  it("shares one normalized request ID with the response and audit actor", async () => {
    requireIacMachine.mockImplementation(async (_request, _store, identifiers) => ({
      clientId: "runner",
      keyId: "key",
      keyThumbprint: "thumbprint",
      ...identifiers,
    }));
    const response = await iacRoute(
      new Request("https://weldall.example.com/api/iac/v1/plan", {
        method: "POST",
        headers: { "content-type": "application/json", "x-request-id": "invalid request id" },
        body: "{}",
      }),
      async (_body, actor) => ({ auditRequestId: actor.requestId }),
    );
    const body = await response.json();
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.auditRequestId).toBe(response.headers.get("x-request-id"));
  });

  it("distinguishes malformed input from unexpected server failures", async () => {
    const request = () =>
      new Request("https://weldall.example.com/api/iac/v1/plan", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    const malformed = await iacRoute(request(), async () => {
      throw new SyntaxError("invalid body");
    });
    const failed = await iacRoute(request(), async () => {
      throw new Error("database unavailable");
    });

    await expect(malformed.json()).resolves.toMatchObject({
      error: { code: "INVALID_REQUEST" },
    });
    expect(malformed.status).toBe(400);
    await expect(failed.json()).resolves.toMatchObject({
      error: {
        code: "INTERNAL_ERROR",
        message: "An internal error prevented the IaC request from completing",
      },
    });
    expect(failed.status).toBe(500);
  });

  it("says which right cannot be opened for agents and why, and nothing else about a manifest", async () => {
    const plan = async (resource: Record<string, unknown>, connector?: Record<string, unknown>) => {
      const response = await iacRoute(
        new Request("https://weldall.example.com/api/iac/v1/plan", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            manifest: {
              apiVersion: "weldall.dev/v1",
              workspace: {
                id: "67ade6dc-0000-4000-8000-000000000000",
                name: "platform",
                issuer: "https://weldall.example.com",
              },
              resources: {
                goals: {
                  key: "goals",
                  name: "Goals",
                  resourceIdentifier: "https://goals.example.com/api",
                  authorizationServer: "https://goals.example.com",
                  downstreamClientId: "weldall-cli-at-goals",
                  enabled: true,
                  requestPrefixes: ["https://goals.example.com/api"],
                  scopes: ["goals:write"],
                  ...resource,
                },
              },
              ...(connector
                ? {
                    connectors: {
                      jira: {
                        key: "jira",
                        name: "Jira",
                        type: "mcp",
                        enabled: true,
                        envelopeProvider: "LOCAL_ENV",
                        requiredScopes: [],
                        provider: { url: "https://mcp.example.com/mcp", scopes: [] },
                        ...connector,
                      },
                    },
                  }
                : {}),
            },
          }),
        }),
        async (body) => planRequestSchema.parse(body),
      );
      expect(response.status).toBe(400);
      const { error } = (await response.json()) as { error: { code: string; message: string } };
      expect(error.code).toBe("INVALID_REQUEST");
      return error.message;
    };
    const delegation = {
      maxDays: 90,
      agentServices: ["agent-runner"],
      scopes: { "goals:write": { mode: "read", says: "Read the goals of colleagues" } },
    };
    await expect(plan({ delegation })).resolves.toBe(
      'The IaC request could not be processed. resources.goals.delegation.scopes.goals:write: goals:write says that it changes something ("write"). Open it with mode: full',
    );
    await expect(plan({ delegation: { ...delegation, maxDays: 366 } })).resolves.toContain(
      "resources.goals.delegation.maxDays: ",
    );
    await expect(plan({ enabled: "yes" })).resolves.toBe("The IaC request could not be processed");
    await expect(plan({}, { delegation: { access: "read" } })).resolves.toContain(
      "connectors.jira.delegation.access: ",
    );
    const opened = { access: "full", maxDays: 90, agentServices: ["agent-runner"] };
    await expect(plan({}, { delegation: { ...opened, except: ["mail.send"] } })).resolves.toContain(
      "connectors.jira.delegation.except.0: mail.send cannot be forbidden at connectors of the type mcp.",
    );
    await expect(plan({}, { enabled: "yes" })).resolves.toBe(
      "The IaC request could not be processed",
    );
  });
});
