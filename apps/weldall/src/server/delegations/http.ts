import { WeldallAuthError } from "@weldall/sdk";
import { ConnectorError } from "../connectors/errors";
import {
  authenticateConnectorBrowserActor,
  createConnectorErrorResponse,
  createJsonResponse,
} from "../connectors/http";
import { errorForLog, logger } from "../observability/logger";
import { DelegationError } from "./errors";
import type { DelegationView, PersonActor } from "./lifecycle";

/** Next.js passes the id of the address this way. */
export type DelegationContext = { params: Promise<{ id: string }> };

/** Answers a request that the signed-in person sent from one of Weldall's own pages. */
export async function answerPerson(
  request: Request,
  run: (person: PersonActor) => Promise<DelegationView>,
): Promise<Response> {
  try {
    const actor = await authenticateConnectorBrowserActor({ request });
    return createJsonResponse(
      await run({
        type: "user",
        id: actor.id,
        email: actor.email!,
        requestId: actor.requestId,
        ...(actor.correlationId ? { correlationId: actor.correlationId } : {}),
      }),
    );
  } catch (error) {
    return delegationErrorResponse(error);
  }
}

/** A refusal keeps its reason as the code: the pages have words of their own for each. */
export function delegationErrorResponse(error: unknown): Response {
  if (error instanceof DelegationError)
    return createConnectorErrorResponse(
      error.status === 503
        ? new ConnectorError(error.delegationReason, error.message, 503, 30)
        : new ConnectorError(error.delegationReason, error.message, 409),
    );
  if (!(error instanceof ConnectorError || error instanceof WeldallAuthError))
    logger.error(
      { event: "agent_delegation.request_failed", error: errorForLog(error) },
      "Request about an agent delegation failed",
    );
  return createConnectorErrorResponse(error);
}
