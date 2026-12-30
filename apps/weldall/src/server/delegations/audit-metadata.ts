import { z } from "zod";

// Imports nothing but zod: ending a delegation also runs where the SDK is not built, for example
// in the development seed.

const clientId = z.string().min(1).max(128);
const resource = z.string().min(1).max(2_000);
const scope = z.string().min(1).max(160);
const connector = z.string().min(1).max(120);
const agentId = z.string().min(1).max(128);
const definitionHash = z.string().regex(/^[a-f0-9]{64}$/);

/** What was allowed, by identifiers only: the agent's title can reveal private matters. */
export const delegationAuditMetadata = z
  .object({
    machineClientId: clientId,
    agentId,
    definitionHash,
    rights: z.array(z.object({ resource, scopes: z.array(scope).max(100) }).strict()).max(100),
    /** The connectors, each with the ids of the chosen connections and with what is forbidden. */
    connectors: z
      .array(
        z
          .object({
            connector,
            connections: z.array(z.string().min(1).max(191)).max(100),
            except: z.array(z.string().min(1).max(550)).max(100).optional(),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    expiresAt: z.string().datetime(),
    endedBy: z
      .enum([
        "DECLINED",
        "OWNER",
        "ADMIN",
        "SERVICE",
        "REPLACED",
        "ACCOUNT_DISABLED",
        "IDENTITY_CHANGED",
      ])
      .optional(),
    replacedBy: z.string().min(1).max(191).optional(),
  })
  .strict();

/** Marks an event as an agent's; the delegation and the run are columns of the event. */
export const agentRunMetadata = z
  .object({
    agentId: agentId.nullable(),
    /** The digest presented for this run. */
    definitionHash: definitionHash.nullable(),
    /** The person confirmed another digest. */
    definitionChanged: z.literal(true).optional(),
    reason: z
      .enum([
        "service_stopped",
        "delegation_ended",
        "confirmation_required",
        "not_delegable",
        "right_withdrawn",
        "directory_unavailable",
      ])
      .optional(),
    detail: z
      .string()
      .regex(/^[a-z_]{1,64}$/)
      .optional(),
    /** What administrators forbid and the agent tried, in words. */
    ban: z.string().min(1).max(550).optional(),
  })
  .strict();

/** Why an agent was refused. Agent services act on these words, so they never change. */
export type DelegationReason = NonNullable<z.infer<typeof agentRunMetadata>["reason"]>;

export const haltAuditMetadata = z.discriminatedUnion("target", [
  z.object({ target: z.literal("service"), machineClientId: clientId }).strict(),
  z.object({ target: z.literal("connector"), connector }).strict(),
  z.object({ target: z.literal("resource"), resource }).strict(),
  z.object({ target: z.literal("right"), resource, scope }).strict(),
]);
