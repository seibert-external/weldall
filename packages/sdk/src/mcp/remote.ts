import { z } from "zod";
import { canonicalScopes } from "./atlassian.js";

const httpsUrl = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .transform((value) => new URL(value))
  .refine(
    (url) => !url.username && !url.password && !url.hash && !url.port,
    "Use an HTTPS URL without credentials, port or fragment.",
  )
  .transform((url) => url.href);

/** Public configuration of a remote MCP server connector. The client secret is never part of it. */
export const mcpServerConfigSchema = z
  .strictObject({
    url: httpsUrl,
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
    /** Issuer of the authorization server that issued clientId. Weldall never follows the MCP
     * server's metadata to another one for an admin-entered client. */
    authorizationServer: httpsUrl.optional(),
  })
  .refine(
    (value) => (value.clientId === undefined) === (value.authorizationServer === undefined),
    "Enter the authorization server together with the OAuth client ID.",
  );
