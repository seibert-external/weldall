import { ID_JAG_TOKEN_TYPE, issueIdJag } from "@weldall/sdk";
import { decodeJwt } from "jose";
import { WELDALL_ISSUER } from "./constants";
import { getWeldallSigningKey } from "./jwt";

/** What every issuance records about its token, next to the scopes that were asked for. */
export interface IdJagIssuedMetadata {
  audience: string;
  resource: string;
  grantedScopes: string[];
  targetClientId: string;
  jti: string;
  issuedAt: string;
  expiresAt: string;
  kid: string;
}

/**
 * Signs an ID-JAG for a person whose rights the caller has checked. It is bound to `jkt`, the key
 * of whoever acts in the person's name.
 */
export async function signPersonIdJag({
  user,
  target,
  scopes,
  jkt,
  lifetimeSeconds = 300,
}: {
  user: { id: string; email: string; name: string };
  target: { authorizationServer: string; downstreamClientId: string; resourceIdentifier: string };
  scopes: string[];
  jkt: string;
  lifetimeSeconds?: number;
}): Promise<{ metadata: IdJagIssuedMetadata; response(): Response }> {
  const { kid, privateJwk } = await getWeldallSigningKey();
  const idJag = await issueIdJag({
    issuer: WELDALL_ISSUER,
    subject: user.id,
    email: user.email,
    name: user.name,
    audience: target.authorizationServer,
    clientId: target.downstreamClientId,
    resource: target.resourceIdentifier,
    scopes,
    jkt,
    kid,
    privateJwk,
    lifetimeSeconds,
  });
  const claims = decodeJwt(idJag);
  if (
    typeof claims.jti !== "string" ||
    !Number.isInteger(claims.iat) ||
    !Number.isInteger(claims.exp)
  ) {
    throw new Error("ID-JAG signer returned invalid audit claims");
  }
  return {
    metadata: {
      audience: target.authorizationServer,
      resource: target.resourceIdentifier,
      grantedScopes: scopes,
      targetClientId: target.downstreamClientId,
      jti: claims.jti,
      issuedAt: new Date((claims.iat as number) * 1_000).toISOString(),
      expiresAt: new Date((claims.exp as number) * 1_000).toISOString(),
      kid,
    },
    response: () =>
      Response.json(
        {
          access_token: idJag,
          issued_token_type: ID_JAG_TOKEN_TYPE,
          token_type: "N_A",
          expires_in: lifetimeSeconds,
          scope: scopes.join(" "),
        },
        { headers: { "cache-control": "no-store", pragma: "no-cache" } },
      ),
  };
}
