import { z } from "zod";
import { parseJsonRequestBody } from "@/server/connectors/http";
import { answerPerson } from "@/server/delegations/http";
import { openDelegation } from "@/server/delegations/lifecycle";
import { withRequestLogging } from "@/server/observability/http";

const body = z.object({ request: z.string() }).strict();

/** Opens the link of an agent service for the signed-in person. It allows nothing yet. */
export const POST = withRequestLogging("/api/delegations/requests", (request: Request) =>
  answerPerson(request, async (person) =>
    openDelegation(person, (await parseJsonRequestBody({ request, schema: body })).request),
  ),
);
