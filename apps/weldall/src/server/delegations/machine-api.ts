import { DELEGATIONS_SCOPE_KEY } from "@weldall/db";
import { WeldallAuthError } from "@weldall/sdk";
import { ConnectorError } from "../connectors/errors";
import { loggedOauthErrorResponse } from "../oauth/error-response";
import { authenticateWeldallMachineApiRequest } from "../oauth/machine-api";
import { safeId } from "../oauth/machine-identity";
import {
  endDelegation,
  getDelegationForMachine,
  listDelegationsForMachine,
  type MachineDelegation,
} from "./lifecycle";

/** Next.js passes the id of the address this way. */
export type DelegationRouteContext = { params: Promise<{ id: string }> };

/** `GET /api/machine/v1/agent-delegations`: what people allowed the agents of this service. */
export function listDelegationsApi(request: Request): Promise<Response> {
  return answer(request, async ({ id }) => {
    const agentId = agentIdFilter(new URL(request.url).searchParams);
    return { delegations: await listDelegationsForMachine(id, agentId) };
  });
}

/** `GET /api/machine/v1/agent-delegations/{id}` */
export function getDelegationApi(
  request: Request,
  context: DelegationRouteContext,
): Promise<Response> {
  return answer(request, async (machine) =>
    getDelegationForMachine(machine.id, (await context.params).id),
  );
}

/** `POST /api/machine/v1/agent-delegations/{id}/end`: the service gives a delegation back. */
export function endDelegationApi(
  request: Request,
  context: DelegationRouteContext,
): Promise<Response> {
  return answer(request, async (machine) => {
    const { id } = await context.params;
    await endDelegation({ ...machine, type: "machine" }, id, "SERVICE");
    return getDelegationForMachine(machine.id, id);
  });
}

type Machine = Awaited<ReturnType<typeof authenticateWeldallMachineApiRequest>>;

/** A halted service may still read and give back: only new tokens stop. */
async function answer(
  request: Request,
  read: (machine: Machine) => Promise<MachineDelegation | { delegations: MachineDelegation[] }>,
): Promise<Response> {
  try {
    const machine = await authenticateWeldallMachineApiRequest(request, DELEGATIONS_SCOPE_KEY);
    return Response.json(await read(machine), {
      headers: { "cache-control": "no-store", pragma: "no-cache" },
    });
  } catch (error) {
    return loggedOauthErrorResponse(
      error instanceof ConnectorError
        ? new WeldallAuthError(error.code, error.message, error.status)
        : error,
    );
  }
}

function agentIdFilter(params: URLSearchParams): string | undefined {
  const names = [...params.keys()];
  if (!names.length) return undefined;
  const agentId = params.get("agentId");
  if (names.length > 1 || !agentId || !safeId.test(agentId))
    throw new WeldallAuthError("invalid_request", "the only filter is one valid agentId");
  return agentId;
}
