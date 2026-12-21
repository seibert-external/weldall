import { z } from "zod";
import {
  authenticateConnectorBrowserActor,
  createConnectorErrorResponse,
  createJsonResponse,
  parseJsonRequestBody,
} from "@/server/connectors/http";
import { decideLease, getLease } from "@/server/connectors/core/leases";

type Context = { params: Promise<{ id: string }> };

/** Returns one browser-authenticated lease request for the owner confirmation page. */
export async function GET(request: Request, context: Context) {
  try {
    return createJsonResponse(
      await getLease({
        actor: await authenticateConnectorBrowserActor({ request }),
        id: (await context.params).id,
      }),
    );
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}

/** Confirms or declines a lease request for its owner. */
export async function POST(request: Request, context: Context) {
  try {
    const actor = await authenticateConnectorBrowserActor({ request });
    const body = await parseJsonRequestBody({
      request,
      schema: z
        .object({
          decision: z.enum(["confirm", "decline"]),
          // The rows the page showed; a page that knows no groups sends none.
          leases: z.array(z.string().max(200)).max(10).optional(),
        })
        .strict(),
    });
    return createJsonResponse(
      await decideLease({
        actor,
        id: (await context.params).id,
        confirm: body.decision === "confirm",
        shown: body.leases,
      }),
    );
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}
