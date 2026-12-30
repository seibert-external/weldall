import { z } from "zod";
import { parseJsonRequestBody } from "@/server/connectors/http";
import { answerPerson, type DelegationContext } from "@/server/delegations/http";
import { decideDelegation } from "@/server/delegations/lifecycle";
import { withRequestLogging } from "@/server/observability/http";

const body = z.object({ decision: z.enum(["allow", "decline"]) }).strict();

/** The answer of the person an agent asked. Nobody else can give it, no administrator either. */
export const POST = withRequestLogging(
  "/api/delegations/[id]/decision",
  (request: Request, context: DelegationContext) =>
    answerPerson(request, async (person) => {
      const { decision } = await parseJsonRequestBody({ request, schema: body });
      return decideDelegation(person, (await context.params).id, decision === "allow");
    }),
);
