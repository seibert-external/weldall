import {
  authenticateConnectorActor,
  createConnectorErrorResponse,
  createJsonResponse,
  namesDelegation,
} from "@/server/connectors/http";
import { listConnectors } from "@/server/connectors/core/connections";
import { authenticateDelegatedActor } from "@/server/delegations/connector-calls";

/**
 * Lists enabled connector catalogs and scope choices for the authenticated CLI caller, and to an
 * agent those of the connections that it may use.
 */
export async function GET(request: Request) {
  try {
    const actor = namesDelegation(request)
      ? await authenticateDelegatedActor(request)
      : await authenticateConnectorActor({ request });
    return createJsonResponse(await listConnectors(actor));
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}
