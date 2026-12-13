import { AUTOMATIONS_SCOPE_KEY } from "@weldall/db";
import { authenticateWeldallMachineApiRequest } from "@/server/oauth/machine-api";
import { ConnectorError } from "@/server/connectors/contracts";
import { createConnectorErrorResponse, createJsonResponse } from "@/server/connectors/http";
import { listLeasesForMachine } from "@/server/connectors/core/leases";

/** Answers the automations machine its own leases for one automation. */
export async function GET(request: Request) {
  try {
    const actor = await authenticateWeldallMachineApiRequest(request, AUTOMATIONS_SCOPE_KEY);
    const automationId = new URL(request.url).searchParams.get("automationId") ?? "";
    if (!automationId || automationId.length > 200)
      throw new ConnectorError("invalid_request", "Name an automationId.");
    return createJsonResponse(
      await listLeasesForMachine({ actor: { ...actor, type: "machine" }, automationId }),
    );
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}
