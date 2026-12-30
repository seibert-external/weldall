import { DELEGATIONS_SCOPE_KEY } from "@weldall/db";
import { WeldallAuthError } from "@weldall/sdk";
import { z } from "zod";
import { ConnectorError } from "../connectors/errors";
import { loggedOauthErrorResponse } from "../oauth/error-response";
import { authenticateWeldallMachineApiRequest } from "../oauth/machine-api";
import { safeId } from "../oauth/machine-identity";
import {
  endDelegation,
  getDelegationForMachine,
  listDelegationsForMachine,
  type MachineDelegation,
  type MachineDelegationFilter,
} from "./lifecycle";

/** Next.js passes the id of the address this way. */
export type DelegationRouteContext = { params: Promise<{ id: string }> };

/** `GET /api/machine/v1/agent-delegations`: what people allowed the agents of this service. */
export function listDelegationsApi(request: Request): Promise<Response> {
  return answer(request, async ({ id }) =>
    listDelegationsForMachine(id, listFilter(new URL(request.url).searchParams)),
  );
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
  read: (
    machine: Machine,
  ) => Promise<MachineDelegation | Awaited<ReturnType<typeof listDelegationsForMachine>>>,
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

const filterSchema = z
  .object({
    agentId: z.string().regex(safeId).optional(),
    personId: z.string().min(1).max(191).optional(),
  })
  .strict();

function listFilter(params: URLSearchParams): MachineDelegationFilter {
  const names = [...params.keys()];
  const filter = filterSchema.safeParse(Object.fromEntries(params));
  if (!filter.success || new Set(names).size !== names.length)
    throw new WeldallAuthError(
      "invalid_request",
      "the filters are one valid agentId and one valid personId",
    );
  return filter.data;
}
