import { z } from "zod";
import { mcpConnectorKeySchema, mcpServerConfigSchema } from "@weldall/sdk/mcp";
import { googleConfigSchema } from "./providers/google/config";
import { atlassianConfigSchema } from "./providers/atlassian/config";
import { atlassianMcpConfigSchema } from "./providers/atlassian-mcp/config";
import { microsoftConfigSchema } from "./providers/microsoft/config";
import { connectorDelegationSchema } from "../delegations/contracts";
import { scopeKeySchema, type ScopeKey } from "../policy/scope-key";
import type { StoredLeaseCall } from "./core/lease-calls";
export { ConnectorError } from "./errors";

const identity = mcpConnectorKeySchema;
const requiredScopeKeys = z
  .array(scopeKeySchema)
  .max(100)
  .transform((values) => [...new Set(values)].sort());
const leasesSchema = z.object({ maxDays: z.number().int().min(1).max(365) }).strict();
const connectorBase = z
  .object({
    key: identity,
    name: z.string().trim().min(1).max(200),
    enabled: z.boolean(),
    envelopeProvider: z.enum(["LOCAL_ENV", "OPENBAO"]),
    requiredScopes: requiredScopeKeys,
    leases: leasesSchema.optional(),
    /** How agents may use it; without it the connector is closed for them. */
    delegation: connectorDelegationSchema.optional(),
  })
  .strict();
export const connectorConfig = z.discriminatedUnion("type", [
  connectorBase.extend({ type: z.literal("google"), provider: googleConfigSchema }),
  connectorBase.extend({ type: z.literal("atlassian"), provider: atlassianConfigSchema }),
  connectorBase.extend({ type: z.literal("atlassian-mcp"), provider: atlassianMcpConfigSchema }),
  connectorBase.extend({ type: z.literal("microsoft"), provider: microsoftConfigSchema }),
  connectorBase.extend({ type: z.literal("mcp"), provider: mcpServerConfigSchema }),
]);
export type ConnectorConfig = z.infer<typeof connectorConfig>;
export type ConnectorConfigInput = z.input<typeof connectorConfig>;
export const connectionName = identity;
export interface ConnectorActor {
  id: string;
  email?: string | null;
  requestId: string;
  type?: "user" | "machine";
  clientId?: string;
  keyId?: string;
  keyThumbprint?: string;
  correlationId?: string;
}
export interface AuthorizedConnectorActor extends ConnectorActor {
  scopeKeys: readonly ScopeKey[];
  /** Set for a leased call: `scopeKeys` are the owner's. */
  lease?: {
    id: string;
    connectionId: string;
    ownerId: string;
    automationId: string;
    presentedFileHash: string;
    calls: StoredLeaseCall[];
  };
}
