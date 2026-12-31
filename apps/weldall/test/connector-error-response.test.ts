import { WeldallAuthError } from "@weldall/sdk";
import { McpBoundaryError } from "@weldall/sdk/mcp";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ConnectorError } from "../src/server/connectors/errors";
import { createConnectorErrorResponse } from "../src/server/connectors/http";
import {
  DELEGATION_REASONS,
  DelegationError,
  ForbiddenToAgents,
  type DelegationReason,
} from "../src/server/delegations/errors";
import { delegationErrorResponse } from "../src/server/delegations/http";
import { mcpErrorResponse } from "../src/server/mcp/http";

describe("connector error answers", () => {
  it("names the code in x-weldall-error and the body, and sends Retry-After when set", async () => {
    const limited = createConnectorErrorResponse(
      new ConnectorError("rate_limit", "Retry next minute.", 429, 12),
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("x-weldall-error")).toBe("rate_limit");
    expect(limited.headers.get("retry-after")).toBe("12");
    expect(await limited.json()).toEqual({
      error: "rate_limit",
      error_description: "Retry next minute.",
    });
    const denied = createConnectorErrorResponse(
      new ConnectorError("connection_denied", "Denied.", 403),
    );
    expect(denied.headers.get("x-weldall-error")).toBe("connection_denied");
    expect(denied.headers.get("retry-after")).toBeNull();
  });

  it("names the code of an authentication failure and of an unknown failure", async () => {
    const auth = createConnectorErrorResponse(new WeldallAuthError("invalid_token", "No.", 401));
    expect(auth.status).toBe(401);
    expect(auth.headers.get("x-weldall-error")).toBe("invalid_token");
    const unknown = createConnectorErrorResponse(new Error("boom"));
    expect(unknown.status).toBe(503);
    expect(unknown.headers.get("x-weldall-error")).toBe("connector_unavailable");
    expect((await unknown.json()).error).toBe("connector_unavailable");
  });

  it("names the six reasons for agents", async () => {
    // The browser routes and the routes for calls answer alike.
    for (const respond of [
      createConnectorErrorResponse,
      mcpErrorResponse,
      delegationErrorResponse,
    ]) {
      for (const reason of Object.keys(DELEGATION_REASONS) as DelegationReason[]) {
        const answer = respond(new DelegationError(reason, "for_the_audit_only"));
        const later = reason === "directory_unavailable";
        expect(answer.status, reason).toBe(later ? 503 : 403);
        expect(answer.headers.get("x-weldall-error")).toBe(reason);
        expect(answer.headers.get("retry-after")).toBe(later ? "30" : null);
        expect(answer.headers.get("cache-control")).toBe("no-store");
        const body = await answer.text();
        expect(JSON.parse(body)).toEqual({ error: reason, error_description: expect.any(String) });
        expect(body).not.toContain("for_the_audit_only");
      }
      const forbidden = respond(new ForbiddenToAgents("Send mail"));
      expect(await forbidden.json()).toEqual({
        error: "not_delegable",
        error_description: "Administrators do not allow agents to do this here.",
      });
    }
  });

  it("names the code of the MCP connector routes' own refusals", () => {
    const boundary = mcpErrorResponse(new McpBoundaryError("upstream_protocol_error"));
    expect(boundary.headers.get("x-weldall-error")).toBe("upstream_protocol_error");
    const invalid = mcpErrorResponse(new z.ZodError([]));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("x-weldall-error")).toBe("invalid_request");
  });
});
