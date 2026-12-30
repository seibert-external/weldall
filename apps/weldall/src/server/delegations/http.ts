import { WeldallAuthError } from "@weldall/sdk";
import { auditRequestIdentifiers } from "../audit/service";
import { ConnectorError } from "../connectors/errors";
import {
  authenticateBrowserSession,
  createConnectorErrorResponse,
  createJsonResponse,
} from "../connectors/http";
import { errorForLog, logger } from "../observability/logger";
import { DelegationError } from "./errors";
import type { DelegationView, PersonActor } from "./lifecycle";

/** Next.js passes the id of the address this way. */
export type DelegationContext = { params: Promise<{ id: string }> };

/**
 * Answers a request that the signed-in person sent from one of Weldall's own pages. Whether they
 * may log in is one of the checks for allowing an agent. Declining and ending need no permission.
 */
export async function answerPerson(
  request: Request,
  run: (person: PersonActor) => Promise<DelegationView>,
): Promise<Response> {
  try {
    const { user, session } = await authenticateBrowserSession({ request });
    return createJsonResponse(
      await run({
        type: "user",
        id: user.id,
        email: user.email,
        signedInAt: session.createdAt,
        ...auditRequestIdentifiers(request),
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
