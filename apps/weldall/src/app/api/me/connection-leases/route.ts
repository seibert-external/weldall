import {
  authenticateConnectorActor,
  createConnectorErrorResponse,
  createJsonResponse,
  parseJsonRequestBody,
} from "@/server/connectors/http";
import {
  leaseRequestSchema,
  listLeasesForOwner,
  requestLease,
} from "@/server/connectors/core/leases";

/** Lists the CLI caller's connection leases. */
export async function GET(request: Request) {
  try {
    return createJsonResponse(
      await listLeasesForOwner(await authenticateConnectorActor({ request })),
    );
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}

/** Requests a connection lease that the caller confirms in the browser. */
export async function POST(request: Request) {
  try {
    return createJsonResponse(
      await requestLease({
        actor: await authenticateConnectorActor({ request }),
        input: await parseJsonRequestBody({ request, schema: leaseRequestSchema }),
      }),
    );
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}
