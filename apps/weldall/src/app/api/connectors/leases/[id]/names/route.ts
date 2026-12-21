import {
  authenticateConnectorBrowserActor,
  createConnectorErrorResponse,
  createJsonResponse,
} from "@/server/connectors/http";
import { getLeaseNames } from "@/server/connectors/core/leases";

/** Looks up the names the confirmation page shows, apart from the page's own data: it may be slow. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    return createJsonResponse(
      await getLeaseNames({
        actor: await authenticateConnectorBrowserActor({ request }),
        id: (await context.params).id,
        request,
      }),
    );
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}
