import { z } from "zod";

// Imports nothing but zod: ending a delegation also runs where the SDK is not built, for example
// in the development seed.

const clientId = z.string().min(1).max(128);
const resource = z.string().min(1).max(2_000);
const scope = z.string().min(1).max(160);

/** What was allowed, by identifiers only: the agent's title can reveal private matters. */
export const delegationAuditMetadata = z
  .object({
    machineClientId: clientId,
    agentId: z.string().min(1).max(128),
    definitionHash: z.string().regex(/^[a-f0-9]{64}$/),
    rights: z.array(z.object({ resource, scopes: z.array(scope).max(100) }).strict()).max(100),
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

export const haltAuditMetadata = z.discriminatedUnion("target", [
  z.object({ target: z.literal("service"), machineClientId: clientId }).strict(),
  z.object({ target: z.literal("resource"), resource }).strict(),
  z.object({ target: z.literal("right"), resource, scope }).strict(),
]);
