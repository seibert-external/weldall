import { z } from "zod";
import { mcpConnectorKeySchema, mcpServerConfigSchema } from "@weldall/sdk/mcp";
import { googleConfigSchema } from "./providers/google/config";
import { atlassianConfigSchema } from "./providers/atlassian/config";
import { atlassianMcpConfigSchema } from "./providers/atlassian-mcp/config";
import { microsoftConfigSchema } from "./providers/microsoft/config";
import type { AgentBan } from "../delegations/bans";
import { connectorDelegationSchema } from "../delegations/contracts";
import type { DelegationError } from "../delegations/errors";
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
  /** An `agent` is its person, with `delegation` and the machine that sent the request. */
  type?: "user" | "machine" | "agent";
  clientId?: string;
  keyId?: string;
  keyThumbprint?: string;
  correlationId?: string;
  delegation?: AgentDelegationUse;
}
/** One run of an agent that uses connections of the person who allowed it. */
export interface AgentDelegationUse {
  id: string;
  /** Row of the agent service; `clientId` of the actor is its public name. */
  machineClientId: string;
  /** Null while it is unknown which delegation was named. */
  agentId: string | null;
  runId: string;
  definitionHash: string;
  definitionChanged: boolean;
  /** The chosen connections when the request came in, for records only. */
  connectionIds: readonly string[];
  /** What the agent may use, as read in the current transaction. Without it that is nothing. */
  live?: readonly DelegatedConnection[];
}
export interface DelegatedConnection {
  connectionId: string;
  connectorId: string;
  /** Why the connector is halted or closed for this service. */
  refusal: DelegationError | null;
  /** What administrators forbid there, now or when the person allowed the agent. */
  bans: AgentBan[];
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
