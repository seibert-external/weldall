import { z } from "zod";
import { canonicalScopes } from "./atlassian.js";

/** Public configuration of a remote MCP server connector. The client secret is never part of it. */
export const mcpServerConfigSchema = z.strictObject({
  url: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .transform((value) => new URL(value))
    .refine(
      (url) => !url.username && !url.password && !url.hash && !url.port,
      "Use an HTTPS URL without credentials, port or fragment.",
    )
    .transform((url) => url.href),
  scopes: z
    .array(
      z
        .string()
        .min(1)
        .max(200)
        .regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/),
    )
    .max(40)
    .transform(canonicalScopes),
  clientId: z.string().trim().min(1).max(2048).optional(),
});
export type McpServerConfig = z.output<typeof mcpServerConfigSchema>;
