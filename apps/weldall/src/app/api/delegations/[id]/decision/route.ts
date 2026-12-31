import { z } from "zod";
import { parseJsonRequestBody } from "@/server/connectors/http";
import { answerPerson, type DelegationContext } from "@/server/delegations/http";
import { decideDelegation } from "@/server/delegations/lifecycle";
import { withRequestLogging } from "@/server/observability/http";

const body = z
  .object({
    decision: z.enum(["allow", "decline"]),
    /** Ids of the connections that the person chose on the page. */
    connections: z
      .array(z.string().min(1).max(191))
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length)
      .default([]),
  })
  .strict();

/** The answer of the person an agent asked. Nobody else can give it, no administrator either. */
export const POST = withRequestLogging(
  "/api/delegations/[id]/decision",
  (request: Request, context: DelegationContext) =>
    answerPerson(request, async (person) => {
      const { decision, connections } = await parseJsonRequestBody({ request, schema: body });
      const { id } = await context.params;
      return decideDelegation(person, id, decision === "allow", connections);
    }),
);
