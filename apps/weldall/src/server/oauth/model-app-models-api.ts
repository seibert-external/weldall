import { MODEL_APP_MODELS_READ_SCOPE_KEY } from "@weldall/db";
import { z } from "zod";
import { modelAppModelsForMachine } from "../policy/resources";
import { authenticateWeldallMachineApiRequest } from "./machine-api";
import { readJsonBody, subjectCheckErrorResponse } from "./subject-check-http";

const bodySchema = z
  .object({
    subject: z
      .string()
      .min(1)
      .max(191)
      .refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
  })
  .strict();

export async function modelAppModels(request: Request): Promise<Response> {
  try {
    const actor = await authenticateWeldallMachineApiRequest(
      request,
      MODEL_APP_MODELS_READ_SCOPE_KEY,
    );
    const body = await readJsonBody(request, bodySchema, "subject is required");
    const result = await modelAppModelsForMachine({
      clientId: actor.clientId,
      keyId: actor.keyId,
      keyThumbprint: actor.keyThumbprint,
      subject: body.subject,
    });
    return Response.json(
      { ...result, evaluatedAt: new Date().toISOString() },
      { headers: { "cache-control": "no-store", pragma: "no-cache" } },
    );
  } catch (error) {
    return subjectCheckErrorResponse(error, {
      forbidden: "machine is not allowed to read model app models",
      unavailable: "model app models cannot be evaluated authoritatively",
    });
  }
}
