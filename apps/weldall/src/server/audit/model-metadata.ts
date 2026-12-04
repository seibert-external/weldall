import { modelAppModelIdSchema } from "@weldall/sdk";
import { z } from "zod";
import { boundedGitText, GIT_AUDIT_LIMITS } from "./git-metadata";

const id = z.string().regex(/^[A-Za-z0-9._:-]{1,191}$/);
const reason = z.preprocess(
  (value) => (typeof value === "string" ? boundedGitText(value, GIT_AUDIT_LIMITS.reason) : value),
  z.string().min(1).max(GIT_AUDIT_LIMITS.reason),
);

/**
 * Model credential events the model app (a resource registered in Weldall) reports through the
 * app host API. They name the resource only: no app, no repository. Never the credential itself.
 */
export const modelMetadataSchemas = {
  "model_credential.issued": z
    .object({
      resourceId: id,
      credentialId: id,
      expiresAt: z.string().datetime(),
      models: z.array(modelAppModelIdSchema).max(200),
    })
    .strict(),
  /** The person may not be known; the reason is redacted and bounded like Git rejections. */
  "model_credential.denied": z.object({ resourceId: id, reason }).strict(),
} as const;
