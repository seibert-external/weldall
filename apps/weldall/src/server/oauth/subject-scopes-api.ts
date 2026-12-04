import { SUBJECT_SCOPES_CHECK_SCOPE_KEY } from "@weldall/db";
import { z } from "zod";
import { checkSubjectScopesForMachine } from "../policy/resources";
import { scopeKeySchema } from "../policy/scope-key";
import { authenticateWeldallMachineApiRequest } from "./machine-api";
import { readJsonBody, subjectCheckErrorResponse } from "./subject-check-http";

const bodySchema = z
  .object({
    subject: z
      .string()
      .min(1)
      .max(191)
      .refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
    scopes: z.array(scopeKeySchema).min(1).max(100),
  })
  .strict()
  .refine(({ scopes }) => new Set(scopes).size === scopes.length, {
    message: "scopes must be unique",
    path: ["scopes"],
  });

export async function subjectScopesCheck(request: Request): Promise<Response> {
  try {
    const actor = await authenticateWeldallMachineApiRequest(
      request,
      SUBJECT_SCOPES_CHECK_SCOPE_KEY,
    );
    const body = await readJsonBody(
      request,
      bodySchema,
      "subject and unique valid scopes are required",
    );
    const result = await checkSubjectScopesForMachine({
      clientId: actor.clientId,
      keyId: actor.keyId,
      keyThumbprint: actor.keyThumbprint,
      subject: body.subject,
      scopes: body.scopes,
    });
    return Response.json(
      { ...result, evaluatedAt: new Date().toISOString() },
      { headers: { "cache-control": "no-store", pragma: "no-cache" } },
    );
  } catch (error) {
    return subjectCheckErrorResponse(error, {
      forbidden: "machine is not allowed to check one or more requested scopes",
      unavailable: "scope assignments cannot be evaluated authoritatively",
    });
  }
}
