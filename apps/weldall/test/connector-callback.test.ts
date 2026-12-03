import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectorCallbackEnvironmentError,
  connectorCallbackUrl,
  createConnectorState,
  readConnectorCallbackEnvironment,
} from "../src/server/connectors/core/callback";
import { getConnectorProvider } from "../src/server/connectors/registry";
import { WELDALL_ISSUER } from "../src/server/oauth/constants";

const base = "WELDALL_CONNECTOR_CALLBACK_BASE";
const prefix = "WELDALL_CONNECTOR_STATE_PREFIX";
function failure(env: NodeJS.ProcessEnv) {
  try {
    readConnectorCallbackEnvironment(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConnectorCallbackEnvironmentError);
    return error as ConnectorCallbackEnvironmentError;
  }
  throw new Error("expected failure");
}
afterEach(() => vi.unstubAllEnvs());

describe("connector callback environment", () => {
  it("is off when neither variable is set", () => {
    expect(readConnectorCallbackEnvironment({ [base]: " ", [prefix]: "" })).toBeUndefined();
  });
  it("normalizes the base and keeps the prefix", () => {
    expect(
      readConnectorCallbackEnvironment({
        [base]: "https://try.example.com/oauth/",
        [prefix]: "a-1",
      }),
    ).toEqual({ base: "https://try.example.com/oauth", statePrefix: "a-1" });
  });
  it.each([
    [{ [base]: "https://try.example.com/oauth" }, [prefix]],
    [{ [prefix]: "acme" }, [base]],
    [{ [base]: "http://try.example.com/oauth", [prefix]: "acme" }, [base]],
    [{ [base]: "https://u:p@try.example.com/oauth", [prefix]: "acme" }, [base]],
    [{ [base]: "https://try.example.com/oauth?x=1", [prefix]: "acme" }, [base]],
    [{ [base]: "https://try.example.com/oauth#x", [prefix]: "acme" }, [base]],
    [{ [base]: "https://try.example.com/oauth", [prefix]: "Acme" }, [prefix]],
    [{ [base]: "https://try.example.com/oauth", [prefix]: "acme.evil" }, [prefix]],
    [{ [base]: "https://try.example.com/oauth", [prefix]: "a".repeat(41) }, [prefix]],
  ])("rejects a partial or invalid pair and names only the variables", (env, names) => {
    const error = failure(env);
    expect(error.variables).toEqual(names);
    expect(error.message).not.toMatch(/example|acme|Acme/);
  });
});

describe("connector callback routing", () => {
  it("keeps the instance callback and an unprefixed state by default", () => {
    expect(connectorCallbackUrl(getConnectorProvider("google"))).toBe(
      `${WELDALL_ISSUER}/api/connectors/google/callback`,
    );
    expect(createConnectorState()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it("routes OAuth clients through the relay, except dynamically registered ones", () => {
    vi.stubEnv(base, "https://try.example.com/oauth");
    vi.stubEnv(prefix, "acme");
    for (const type of ["google", "microsoft", "atlassian"])
      expect(connectorCallbackUrl(getConnectorProvider(type))).toBe(
        `https://try.example.com/oauth/${type}/callback`,
      );
    expect(connectorCallbackUrl(getConnectorProvider("atlassian-mcp"))).toBe(
      `${WELDALL_ISSUER}/api/connectors/atlassian-mcp/callback`,
    );
    const [first, second] = [createConnectorState(), createConnectorState()];
    expect(first).toMatch(/^acme\.[A-Za-z0-9_-]{43}$/);
    expect(first).not.toBe(second);
  });
});
