import { DELEGATION_ASSERTION_TYP, WeldallAuthError } from "@weldall/sdk";
import type { JWTPayload } from "jose";
import { z } from "zod";
import { WELDALL_ISSUER } from "../oauth/constants";
import { safeId, type MachineAssertionProfile } from "../oauth/machine-identity";

/**
 * The assertion for the grant of agents. Its own type and audience keep it and the assertions of
 * the other machine grants from working in each other's place, and the proof comes from the key of
 * the run, which the machine names in the signed part.
 */
export const DELEGATION_GRANT_PROFILE: MachineAssertionProfile = {
  typ: DELEGATION_ASSERTION_TYP,
  audience: WELDALL_ISSUER,
  proofKey: "assertion",
};

/** As many as a resource can list. */
const MAX_SCOPES = 100;
const scopeToken = z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]{1,160}$/);

const claimsSchema = z.object({
  weldall_delegation: z.string().regex(safeId),
  weldall_run_id: z.string().regex(safeId),
  weldall_definition_hash: z.string().regex(/^[a-f0-9]{64}$/),
  resource: z.string().regex(/^[\x21-\x7e]{1,2000}$/),
  scope: z
    .string()
    .transform((scope) => scope.split(" "))
    .pipe(z.array(scopeToken).min(1).max(MAX_SCOPES))
    .refine((scopes) => new Set(scopes).size === scopes.length),
});

export interface DelegationClaims {
  delegationId: string;
  runId: string;
  definitionHash: string;
  resource: string;
  scopes: string[];
}

/** Which delegation, run and rights the machine asks for: only what it signed counts. */
export function parseDelegationClaims(claims: JWTPayload): DelegationClaims {
  const parsed = claimsSchema.safeParse(claims);
  if (!parsed.success)
    throw new WeldallAuthError(
      "invalid_request",
      `the assertion needs a valid ${String(parsed.error.issues[0]?.path[0] ?? "content")}`,
    );
  const { data } = parsed;
  return {
    delegationId: data.weldall_delegation,
    runId: data.weldall_run_id,
    definitionHash: data.weldall_definition_hash,
    resource: data.resource,
    scopes: data.scope.sort(),
  };
}
