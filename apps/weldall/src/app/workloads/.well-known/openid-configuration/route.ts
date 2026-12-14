import { WELDALL_ISSUER, WELDALL_TOKEN_ENDPOINT, WORKLOAD_ISSUER } from "@/server/oauth/constants";
import { WORKLOAD_FEDERATION_GRANT } from "@weldall/sdk";
import { withRequestLogging } from "@/server/observability/http";

export const GET = withRequestLogging(
  "/workloads/.well-known/openid-configuration",
  () =>
    Response.json(
      {
        issuer: WORKLOAD_ISSUER,
        jwks_uri: `${WELDALL_ISSUER}/api/oauth/jwks`,
        token_endpoint: WELDALL_TOKEN_ENDPOINT,
        grant_types_supported: [WORKLOAD_FEDERATION_GRANT],
        token_endpoint_auth_methods_supported: ["private_key_jwt"],
        subject_types_supported: ["public"],
        response_types_supported: ["id_token"],
        id_token_signing_alg_values_supported: ["ES256"],
        claims_supported: ["iss", "sub", "aud", "iat", "exp", "jti", "identity_type", "token_use"],
      },
      { headers: { "cache-control": "public, max-age=60" } },
    ),
  { successLevel: "debug" },
);
