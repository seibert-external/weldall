import { WeldallAuthError } from "@weldall/sdk";
import { z } from "zod";
import { policyEmailSchema } from "../policy/email";
import type { PersonIdentity } from "../policy/person-identity";

const DEFAULT_MAX_BODY_BYTES = 16_000;
const controlCharacters = /[\u0000-\u001f\u007f]/;

/** Reads a small JSON request body of a machine API; the caller validates its shape. */
export async function readMachineJsonBody(
  request: Request,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<unknown> {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new WeldallAuthError("invalid_request", "JSON content type required");
  }
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new WeldallAuthError("invalid_request", "request body is too large");
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > maxBytes) {
    throw new WeldallAuthError("invalid_request", "request body is too large");
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new WeldallAuthError("invalid_request", "invalid JSON body");
  }
}

/** Start of the invalid-body description of every machine API that names a person. */
export const PERSON_IDENTITY_REQUIREMENT = "exactly one of subject or email";

/** Body fields that name a person; combine with `withPersonIdentity`. */
export const personIdentityFields = {
  subject: z
    .string()
    .min(1)
    .max(191)
    .refine((value) => !controlCharacters.test(value))
    .optional(),
  email: policyEmailSchema.optional(),
};

/** Replaces `subject`/`email` with one `identity`, failing unless exactly one of them is set. */
export function withPersonIdentity<
  T extends { subject?: string | undefined; email?: string | undefined },
>(
  { subject, email, ...rest }: T,
  context: z.RefinementCtx<T>,
): Omit<T, "subject" | "email"> & { identity: PersonIdentity } {
  if (subject !== undefined && email === undefined) return { ...rest, identity: { subject } };
  if (email !== undefined && subject === undefined) return { ...rest, identity: { email } };
  context.addIssue({ code: "custom", message: `${PERSON_IDENTITY_REQUIREMENT} is required` });
  return z.NEVER;
}
