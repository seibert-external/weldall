import { z } from "zod";
import { scopeSetSchema, validateConnectorScopeConfig } from "./setup";

const guid = (label: string) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, {
      message: `${label} must be a GUID.`,
    });

/** A tenant GUID, never an alias such as common or organizations, binds sign-in to one tenant. */
export const microsoftConfigSchema = z
  .object({
    tenantId: guid("Tenant ID"),
    clientId: guid("Client ID"),
    allowedScopes: scopeSetSchema,
  })
  .strict();
export type MicrosoftConfig = z.infer<typeof microsoftConfigSchema>;
export const microsoftSecretsSchema = z
  .object({ clientSecret: z.string().trim().min(1).max(10_000) })
  .strict();

/** Parses stored or administrator-supplied Microsoft policy before any provider use. */
export function parseMicrosoftConfiguration(value: unknown): MicrosoftConfig {
  const config = microsoftConfigSchema.parse(value);
  validateConnectorScopeConfig(config);
  return config;
}
