import { db, Prisma } from "@weldall/db";
import { WeldallAuthError, type ReplayStore } from "@weldall/sdk";
import type { AuditReasonCode } from "../../lib/audit";
import { auditRequestIdentifiers, type AuditEventInput, type AuditWriter } from "../audit/service";
import {
  authenticateMachine,
  lockMachineIdentity,
  machineCredentials,
  type AuthenticatedMachine,
  type MachineAuthContext,
} from "../oauth/machine-identity";
import { signPersonIdJag } from "../oauth/person-id-jag";
import { errorForLog, logger } from "../observability/logger";
import {
  DELEGATION_GRANT_PROFILE,
  parseDelegationClaims,
  type DelegationClaims,
} from "./assertion";
import {
  askDirectories,
  assertActive,
  assertAgentService,
  assertOpenRights,
  assertPersonHolds,
  confirmedAt,
  endingChangedIdentity,
  findDelegation,
  type FoundDelegation,
  type OpenTarget,
} from "./checks";
import { DelegationError, type DelegationReason } from "./errors";
import { validUntil } from "./state";

/** The service redeems the ID-JAG at once, so it need not live as long as a person's. */
const LIFETIME_SECONDS = 60;
/** Everything else belongs into the signed assertion. */
const PARAMETERS = new Set([
  "grant_type",
  "client_id",
  "client_assertion_type",
  "client_assertion",
]);

/** What the audit learns on the way. Nothing gets in here before the machine's signature is verified. */
export interface DelegatedAuditContext extends MachineAuthContext {
  actorType: "anonymous" | "machine" | "agent";
  actorEmail?: string;
  requestId: string;
  correlationId?: string;
  claims: DelegationClaims | null;
  audience: string | null;
  agentId: string | null;
  definitionChanged: boolean;
}

export function delegatedAuditContext(request: Request): DelegatedAuditContext {
  return {
    ...auditRequestIdentifiers(request),
    actorType: "anonymous",
    actorId: "anonymous",
    clientId: null,
    kid: null,
    claims: null,
    audience: null,
    agentId: null,
    definitionChanged: false,
  };
}

/**
 * Issues an ordinary ID-JAG of the person for an agent they allowed. Resources cannot tell it from
 * one that the person requested, so all limits of the delegation are checked here, on each issuance.
 */
export async function issueDelegatedIdJag(
  request: Request,
  form: FormData,
  context: DelegatedAuditContext,
  auditWriter: AuditWriter,
  replay: ReplayStore,
): Promise<Response> {
  if ([...form.keys()].some((name) => !PARAMETERS.has(name)))
    throw new WeldallAuthError("invalid_request", "unsupported OAuth parameter");
  const machine = await authenticateMachine({
    request,
    ...machineCredentials(form),
    context,
    replay,
    profile: DELEGATION_GRANT_PROFILE,
  });
  const claims = parseDelegationClaims(machine.claims);
  context.claims = claims;

  const wanted = { id: claims.delegationId, machineClientId: machine.id };
  const known = await findDelegation(db, wanted);
  if (known) {
    context.actorType = "agent";
    context.actorId = known.ownerId;
    context.actorEmail = known.owner.email;
    context.agentId = known.agentId;
    context.definitionChanged = known.definitionHash !== claims.definitionHash;
  }
  return endingChangedIdentity(known, context.requestId, async () => {
    // Unlocked first: no directory is asked about what is over anyway.
    const { row } = await assertUsable(db, machine, claims, known);
    const person = await askDirectories(
      row.owner,
      "delegation_ended",
      context.requestId,
      row.directoryIds,
    );
    const issue = () =>
      db.$transaction((tx) => issueLocked({ tx, machine, claims, person, context, auditWriter }));
    return issue().catch((error: unknown) => {
      // Applying a manifest takes the same locks in another order: one of both has to run again.
      if (!isDeadlock(error)) throw error;
      return issue();
    });
  });
}

/** Every check again under locks, then token and record together. */
async function issueLocked({
  tx,
  machine,
  claims,
  person,
  context,
  auditWriter,
}: {
  tx: Prisma.TransactionClient;
  machine: AuthenticatedMachine;
  claims: DelegationClaims;
  person: Awaited<ReturnType<typeof askDirectories>>;
  context: DelegatedAuditContext;
  auditWriter: AuditWriter;
}): Promise<Response> {
  // Whatever closes a right or ends the delegation commits before these locks, and is seen below,
  // or after this token. The delegation is locked for this issuance alone: shared locks of a busy
  // agent could keep whoever ends it waiting without end.
  await lockMachineIdentity(tx, machine);
  await tx.$queryRaw`SELECT 1 FROM "DownstreamResource" WHERE "resourceIdentifier" = ${claims.resource} FOR SHARE`;
  await tx.$queryRaw`SELECT 1 FROM "AgentDelegation" WHERE "id" = ${claims.delegationId} FOR NO KEY UPDATE`;
  const { row, target } = await assertUsable(
    tx,
    machine,
    claims,
    await findDelegation(tx, { id: claims.delegationId, machineClientId: machine.id }),
  );
  context.audience = target.authorizationServer;
  const { narrowing } = await assertPersonHolds(tx, person, claims.scopes, target.narrowedBy);

  const remaining = Math.floor((validUntil(row).getTime() - Date.now()) / 1_000);
  if (remaining < 1) throw new DelegationError("delegation_ended", "expired");
  const signed = await signPersonIdJag({
    user: { id: row.owner.id, email: person.email.trim().toLowerCase(), name: row.owner.name },
    target,
    // What limits the person limits the agent, whether or not its service asked for it.
    scopes: [...new Set([...claims.scopes, ...narrowing])].sort(),
    jkt: machine.proofJkt,
    lifetimeSeconds: Math.min(LIFETIME_SECONDS, remaining),
  });
  try {
    await auditWriter.write(
      {
        eventType: "id_jag.issued",
        ...recordedActor(context),
        outcome: "success",
        subjectType: "id_jag",
        subjectId: signed.metadata.jti,
        metadata: {
          ...signed.metadata,
          requestedScopes: claims.scopes,
          delegation: recordedRun(context),
        },
      },
      tx,
    );
  } catch {
    throw new WeldallAuthError("server_error", "audit store unavailable", 500);
  }
  return signed.response();
}

/** Checks 1 to 3: the service may act, the delegation holds, and the right is open. */
async function assertUsable(
  client: Prisma.TransactionClient,
  machine: AuthenticatedMachine,
  claims: DelegationClaims,
  row: FoundDelegation | null,
): Promise<{ row: FoundDelegation; target: OpenTarget }> {
  await assertAgentService(client, machine.id, { rights: [claims], connectors: [] });
  assertActive(row);
  const confirmed = confirmedAt(row, claims.resource);
  if (claims.scopes.some((scope) => !confirmed.modes.has(scope)))
    throw new DelegationError("not_delegable", "not_confirmed");
  const target = await assertOpenRights(client, { ...claims, machine, confirmed });
  return { row, target };
}

const isDeadlock = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  (error.code === "P2034" ||
    // How Prisma reports PostgreSQL's deadlock_detected for the raw statements that take locks.
    (error.code === "P2010" && error.meta?.code === "40P01"));

const recordedActor = (context: DelegatedAuditContext) => ({
  actorType: context.actorType,
  actorId: context.actorId,
  ...(context.actorEmail ? { actorEmail: context.actorEmail } : {}),
  ...(context.clientId ? { clientId: context.clientId } : {}),
  requestId: context.requestId,
  ...(context.correlationId ? { correlationId: context.correlationId } : {}),
  ...(context.claims
    ? { delegationId: context.claims.delegationId, runId: context.claims.runId }
    : {}),
});

const recordedRun = ({ agentId, claims, definitionChanged }: DelegatedAuditContext) => ({
  agentId,
  definitionHash: claims?.definitionHash ?? null,
  ...(definitionChanged ? { definitionChanged: true } : {}),
});

const REASON_CODES: Record<DelegationReason, AuditReasonCode> = {
  service_stopped: "invalid_client",
  delegation_ended: "invalid_grant",
  confirmation_required: "invalid_grant",
  not_delegable: "scope_not_granted",
  right_withdrawn: "invalid_grant",
  directory_unavailable: "internal_error",
};

function reasonCode(error: unknown): AuditReasonCode {
  if (error instanceof DelegationError) return REASON_CODES[error.delegationReason];
  if (!(error instanceof WeldallAuthError)) return "internal_error";
  if (error.status >= 500)
    return error.message === "audit store unavailable"
      ? "audit_store_unavailable"
      : "internal_error";
  if (error.reason === "replay_detected") return "replay_detected";
  if (error.code === "invalid_client" || error.code === "invalid_dpop_proof") return error.code;
  return "invalid_request";
}

export async function auditDelegatedFailure(
  context: DelegatedAuditContext,
  error: unknown,
  auditWriter: AuditWriter,
): Promise<void> {
  const failed = !(error instanceof WeldallAuthError) || error.status >= 500;
  const event: AuditEventInput = {
    eventType: failed ? "id_jag.failed" : "id_jag.denied",
    ...recordedActor(context),
    outcome: failed ? "failed" : "denied",
    reasonCode: reasonCode(error),
    ...(context.claims ? { subjectType: "resource", subjectId: context.claims.resource } : {}),
    metadata: {
      audience: context.audience,
      resource: context.claims?.resource ?? null,
      requestedScopes: context.claims?.scopes ?? [],
      delegation: {
        ...recordedRun(context),
        ...(error instanceof DelegationError
          ? { reason: error.delegationReason, detail: error.detail }
          : {}),
      },
    },
  };
  try {
    await auditWriter.write(event);
  } catch (auditError) {
    logger.error(
      { event: "audit.delegated_id_jag.write_failed", error: errorForLog(auditError) },
      "Delegated ID-JAG audit write failed",
    );
  }
}
