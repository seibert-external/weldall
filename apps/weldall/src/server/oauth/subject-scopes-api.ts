import { SUBJECT_SCOPES_CHECK_SCOPE_KEY } from "@weldall/db";
import { WeldallAuthError } from "@weldall/sdk";
import { z } from "zod";
import { checkSubjectScopesForMachine, SubjectScopeCheckError } from "../policy/resources";
import { scopeKeySchema } from "../policy/scope-key";
import { loggedOauthErrorResponse, retryLaterResponse } from "./error-response";
import { authenticateWeldallMachineApiRequest } from "./machine-api";
import {
  PERSON_IDENTITY_REQUIREMENT,
  personIdentityFields,
  readMachineJsonBody,
  withPersonIdentity,
} from "./machine-request-body";

const bodySchema = z
  .strictObject({
    ...personIdentityFields,
    scopes: z.array(scopeKeySchema).min(1).max(100),
  })
  .refine(({ scopes }) => new Set(scopes).size === scopes.length, {
    message: "scopes must be unique",
    path: ["scopes"],
  })
  .transform(withPersonIdentity);

async function requestBody(request: Request): Promise<z.output<typeof bodySchema>> {
  const parsed = bodySchema.safeParse(await readMachineJsonBody(request));
  if (!parsed.success) {
    throw new WeldallAuthError(
      "invalid_request",
      `${PERSON_IDENTITY_REQUIREMENT} and unique valid scopes are required`,
    );
  }
  return parsed.data;
}

export async function subjectScopesCheck(request: Request): Promise<Response> {
  try {
    const actor = await authenticateWeldallMachineApiRequest(
      request,
      SUBJECT_SCOPES_CHECK_SCOPE_KEY,
    );
    const body = await requestBody(request);
    const result = await checkSubjectScopesForMachine({
      clientId: actor.clientId,
      keyId: actor.keyId,
      keyThumbprint: actor.keyThumbprint,
      identity: body.identity,
      scopes: body.scopes,
    });
    return Response.json(
      { ...result, evaluatedAt: new Date().toISOString() },
      { headers: { "cache-control": "no-store", pragma: "no-cache" } },
    );
  } catch (error) {
    if (error instanceof SubjectScopeCheckError) {
      if (error.code === "FORBIDDEN") {
        return loggedOauthErrorResponse(
          new WeldallAuthError(
            "insufficient_scope",
            "machine is not allowed to check one or more requested scopes",
            403,
          ),
        );
      }
      if (error.code === "NOT_FOUND") {
        return loggedOauthErrorResponse(
          new WeldallAuthError("not_found", "subject was not found", 404),
        );
      }
      return retryLaterResponse("scope assignments cannot be evaluated authoritatively");
    }
    return loggedOauthErrorResponse(error);
  }
}
