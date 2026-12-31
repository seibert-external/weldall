import { db, DELEGATIONS_SCOPE_KEY, type Prisma } from "@weldall/db";
import {
  DELEGATION_DEFINITION_HEADER,
  DELEGATION_HEADER,
  DELEGATION_RUN_HEADER,
} from "@weldall/sdk";
import { z } from "zod";
import { getConnectorRequiredScopeKeys } from "../connectors/access";
import { writeConnectorAuditLog } from "../connectors/audit";
import {
  ConnectorError,
  type AgentDelegationUse,
  type AuthorizedConnectorActor,
} from "../connectors/contracts";
import { authenticateWeldallMachineApiRequest } from "../oauth/machine-api";
import { safeId } from "../oauth/machine-identity";
import { bansOf, type AgentBan } from "./bans";
import {
  askDirectories,
  assertActive,
  assertAgentService,
  assertNothingMissing,
  assertPersonHolds,
  endingChangedIdentity,
  findDelegation,
  refusalsAtConnectors,
} from "./checks";
import { DelegationError } from "./errors";

// Calls of agents through connectors. The actor is the person, so that everything that holds for
// them holds here, with the delegation as a further limit. Imports neither connectors/http.ts nor
// core/connection-access.ts, which use this.

/** An agent that calls. Its `scopeKeys` are empty until `prepareDelegatedActor` reads them. */
export type DelegatedActor = AuthorizedConnectorActor & { delegation: AgentDelegationUse };

const runSchema = z.object({
  id: z.string().regex(safeId),
  runId: z.string().regex(safeId),
  definitionHash: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Authenticates an agent service that names one of its delegations, and nobody else. */
export async function authenticateDelegatedActor(request: Request): Promise<DelegatedActor> {
  if (request.headers.has("x-weldall-lease"))
    throw new ConnectorError("invalid_request", "Name a delegation or a lease, not both.");
  const machine = await authenticateWeldallMachineApiRequest(request, DELEGATIONS_SCOPE_KEY);
  const run = runSchema.safeParse({
    id: request.headers.get(DELEGATION_HEADER),
    runId: request.headers.get(DELEGATION_RUN_HEADER),
    definitionHash: request.headers.get(DELEGATION_DEFINITION_HEADER),
  });
  if (!run.success)
    throw new ConnectorError(
      "invalid_request",
      "Name the delegation, the run and the definition hash of this run.",
    );
  const { id, runId, definitionHash } = run.data;
  const row = await findDelegation(db, { id, machineClientId: machine.id });
  if (!row) {
    const unknown = new DelegationError("delegation_ended", "unknown");
    await writeConnectorAuditLog({
      tx: db,
      actor: {
        ...machine,
        type: "machine",
        delegation: {
          id,
          machineClientId: machine.id,
          agentId: null,
          runId,
          definitionHash,
          definitionChanged: false,
          connectionIds: [],
        },
      },
      event: "request",
      subjectId: "unknown",
      operation: "agent.request",
      outcome: "denied",
      details: { errorCode: unknown.delegationReason },
      refusal: unknown,
    });
    throw unknown;
  }
  return {
    ...machine,
    type: "agent",
    id: row.ownerId,
    email: row.owner.email,
    scopeKeys: [],
    delegation: {
      id,
      machineClientId: machine.id,
      agentId: row.agentId,
      runId,
      definitionHash,
      definitionChanged: row.definitionHash !== definitionHash,
      connectionIds: row.connections.flatMap(({ connectionId }) => connectionId ?? []),
    },
  };
}

/**
 * All checks of a delegation. The directories are asked here, outside transactions. The function
 * that comes back reads everything else, and has to run in each transaction that decides something:
 * whatever ended, halted or closed committed before it is seen.
 */
export async function prepareDelegatedActor(
  actor: DelegatedActor,
): Promise<(tx: Prisma.TransactionClient) => Promise<DelegatedActor>> {
  const { id, machineClientId } = actor.delegation;
  // Whether a connector is halted belongs to each connection, not to the agent as a whole.
  const anywhere = { rights: [], connectors: [] };
  const known = await findDelegation(db, { id, machineClientId });
  const person = await endingChangedIdentity(known, actor.requestId, async () => {
    await assertAgentService(db, machineClientId, anywhere);
    assertActive(known);
    return askDirectories(known.owner, "delegation_ended", actor.requestId, known.directoryIds);
  });
  return async (tx) => {
    await assertAgentService(tx, machineClientId, anywhere);
    const current = await findDelegation(tx, { id, machineClientId });
    assertActive(current);
    const { scopeKeys } = await assertPersonHolds(tx, person, []);
    const { connections } = current;
    const refusals = await refusalsAtConnectors(tx, {
      connectorIds: connections.map(({ connectorId }) => connectorId),
      machine: current.machineClient,
    });
    return {
      ...actor,
      scopeKeys,
      delegation: {
        ...actor.delegation,
        live: connections.flatMap((row) =>
          row.connectionId === null
            ? []
            : {
                connectionId: row.connectionId,
                connectorId: row.connectorId,
                refusal: refusals.get(row.connectorId) ?? null,
                bans: bansOf(row),
              },
        ),
      },
    };
  };
}

type UsedConnection = {
  id: string;
  connector: Parameters<typeof getConnectorRequiredScopeKeys>[0];
  useScopes: { scope: { key: string } }[];
};

/**
 * Refuses an agent a connection that its person did not choose, whose connector is halted or closed,
 * or that the person may not use any more. Returns what stays forbidden there.
 */
export function assertDelegatedConnection(
  { delegation, scopeKeys }: AuthorizedConnectorActor & { delegation: AgentDelegationUse },
  row: UsedConnection | null,
): AgentBan[] {
  const chosen = delegation.live?.find(({ connectionId }) => connectionId === row?.id);
  // The same answer for connections of others and for those that do not exist.
  if (!row || !chosen)
    throw new DelegationError(
      "not_delegable",
      "connection_not_confirmed",
      "The person did not choose this connection for the agent.",
    );
  if (chosen.refusal) throw chosen.refusal;
  const held = new Set<string>(scopeKeys);
  assertNothingMissing(
    [
      ...getConnectorRequiredScopeKeys(row.connector),
      ...row.useScopes.map(({ scope }) => scope.key),
    ].filter((key) => !held.has(key)),
  );
  return chosen.bans;
}
