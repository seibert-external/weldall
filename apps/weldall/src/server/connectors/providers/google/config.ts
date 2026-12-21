import { z } from "zod";
import { domainSchema } from "../../../auth/oidc-config";
import { scopeSetSchema, validateConnectorScopeConfig } from "./setup";

export const googleConfigSchema = z
  .object({
    clientId: z.string().trim().min(1).max(500),
    allowedScopes: scopeSetSchema,
    defaultScopes: scopeSetSchema,
    /** A relay on another host that forwards Google's callback to this deployment. */
    redirectUri: z
      .url({ protocol: /^https$/ })
      .max(2000)
      .optional(),
    allowedEmailDomains: z.array(domainSchema).min(1).max(50).optional(),
  })
  .strict();
export type GoogleConfig = z.infer<typeof googleConfigSchema>;
export const googleSecretsSchema = z
  .object({ clientSecret: z.string().trim().min(1).max(10_000) })
  .strict();

/** Parses stored or administrator-supplied Google policy before any provider use. */
export function parseGoogleConfiguration(value: unknown): GoogleConfig {
  const config = googleConfigSchema.parse(value);
  validateConnectorScopeConfig(config);
  return config;
}
