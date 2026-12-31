import { z } from "zod";
import { auditRequestIdentifiers } from "@/server/audit/service";
import {
  authenticateBrowserSession,
  authenticateConnectorBrowserActor,
  authorizeConnectorActor,
  createConnectorErrorResponse,
  createJsonResponse,
  parseJsonRequestBody,
} from "@/server/connectors/http";
import { decideLease, getLease, revokeLease } from "@/server/connectors/core/leases";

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

/**
 * Confirms or declines a lease request for its owner, or ends the lease with its whole group.
 * Ending takes only the session, so that it works while a directory is down.
 */
export async function POST(request: Request, context: Context) {
  try {
    const { user } = await authenticateBrowserSession({ request });
    const body = await parseJsonRequestBody({
      request,
      schema: z.object({ decision: z.enum(["confirm", "decline", "revoke"]) }).strict(),
    });
    const { id } = await context.params;
    if (body.decision === "revoke") {
      const { id: ownerId, email } = user;
      await revokeLease({
        actor: { type: "user", id: ownerId, email, ...auditRequestIdentifiers(request) },
        id,
      });
      return createJsonResponse({ status: "revoked" });
    }
    const actor = await authorizeConnectorActor({ request, user });
    return createJsonResponse(
      await decideLease({ actor, id, confirm: body.decision === "confirm" }),
    );
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}
