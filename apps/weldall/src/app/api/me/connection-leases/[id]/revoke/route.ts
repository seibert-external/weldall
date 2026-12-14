import {
  authenticateConnectorActor,
  createConnectorErrorResponse,
  createJsonResponse,
} from "@/server/connectors/http";
import { revokeLease } from "@/server/connectors/core/leases";

type Context = { params: Promise<{ id: string }> };

/** Revokes one of the CLI caller's connection leases. */
export async function POST(request: Request, context: Context) {
  try {
    return createJsonResponse(
      await revokeLease({
        actor: await authenticateConnectorActor({ request }),
        id: (await context.params).id,
      }),
    );
  } catch (error) {
    return createConnectorErrorResponse(error);
  }
}
