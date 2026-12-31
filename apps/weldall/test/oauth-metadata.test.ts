import { describe, expect, it } from "vitest";
import {
  AGENT_DELEGATION_GRANT,
  WORKLOAD_FEDERATION_GRANT,
  WORKLOAD_FEDERATION_FEATURE,
} from "@weldall/sdk";
import { WELDALL_ISSUER } from "../src/server/oauth/constants.js";
import { extendOAuthMetadata } from "../src/server/oauth/metadata.js";

describe("OAuth authorization-server machine metadata", () => {
  it("advertises machine authentication while preserving interactive capabilities", () => {
    expect(
      extendOAuthMetadata(
        {
          issuer: "https://weldall.example",
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          dpop_signing_alg_values_supported: ["EdDSA"],
        },
        "00000000-0000-4000-8000-000000000001",
      ),
    ).toMatchObject({
      issuer: "https://weldall.example",
      grant_types_supported: [
        "authorization_code",
        "refresh_token",
        "client_credentials",
        WORKLOAD_FEDERATION_GRANT,
        AGENT_DELEGATION_GRANT,
      ],
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      token_endpoint_auth_signing_alg_values_supported: ["ES256"],
      dpop_signing_alg_values_supported: ["EdDSA", "ES256"],
      scopes_supported: [
        "weldall:iac",
        "weldall:subject-scopes-check",
        "weldall:groups-list",
        "weldall:groups-check",
        "weldall:delegations",
      ],
      weldall_subject_scope_check: {
        endpoint: expect.stringMatching(/\/api\/authorization\/v1\/check-scopes$/),
        scope: "weldall:subject-scopes-check",
      },
      weldall_group_list: {
        endpoint: expect.stringMatching(/\/api\/directory\/v1\/list-groups$/),
        scope: "weldall:groups-list",
      },
      weldall_group_check: {
        endpoint: expect.stringMatching(/\/api\/authorization\/v1\/check-groups$/),
        scope: "weldall:groups-check",
      },
      weldall_iac: {
        endpoint: expect.stringMatching(/\/api\/iac\/v1$/),
        manifestVersions: ["weldall.dev/v1"],
        features: expect.arrayContaining([WORKLOAD_FEDERATION_FEATURE, "mcp-server-v1"]),
        apiVersions: ["v1"],
        scope: "weldall:iac",
        installationId: "00000000-0000-4000-8000-000000000001",
      },
    });
  });

  it("announces agent delegations to services that run agents and to the CLI", () => {
    expect(extendOAuthMetadata({})).toMatchObject({
      grant_types_supported: expect.arrayContaining([
        "urn:weldall:grant-type:agent-delegation",
      ]) as string[],
      weldall_agent_delegation: {
        endpoint: `${WELDALL_ISSUER}/api/machine/v1/agent-delegations`,
        startEndpoint: `${WELDALL_ISSUER}/delegations/start`,
        scope: "weldall:delegations",
        features: ["agent-delegation-v1"],
      },
      // The CLI sends a manifest with a delegation block only to servers that name this.
      weldall_iac: { features: expect.arrayContaining(["agent-delegation-v1"]) as string[] },
    });
  });
});
