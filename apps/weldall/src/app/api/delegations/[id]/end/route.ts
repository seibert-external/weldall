import { answerPerson, type DelegationContext } from "@/server/delegations/http";
import { endDelegation } from "@/server/delegations/lifecycle";
import { withRequestLogging } from "@/server/observability/http";

/** Ends a delegation that the signed-in person gave. */
export const POST = withRequestLogging(
  "/api/delegations/[id]/end",
  (request: Request, context: DelegationContext) =>
    answerPerson(request, async (person) =>
      endDelegation(person, (await context.params).id, "OWNER"),
    ),
);
