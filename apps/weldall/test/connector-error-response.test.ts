import { WeldallAuthError } from "@weldall/sdk";
import { McpBoundaryError } from "@weldall/sdk/mcp";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ConnectorError } from "../src/server/connectors/errors";
import { createConnectorErrorResponse } from "../src/server/connectors/http";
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

  it("names the code of the MCP connector routes' own refusals", () => {
    const boundary = mcpErrorResponse(new McpBoundaryError("upstream_protocol_error"));
    expect(boundary.headers.get("x-weldall-error")).toBe("upstream_protocol_error");
    const invalid = mcpErrorResponse(new z.ZodError([]));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("x-weldall-error")).toBe("invalid_request");
  });
});
