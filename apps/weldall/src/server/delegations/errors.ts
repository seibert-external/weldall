import { WeldallAuthError } from "@weldall/sdk";
import type { DelegationReason } from "./audit-metadata";

export type { DelegationReason } from "./audit-metadata";

/** OAuth code and HTTP status of each reason. */
export const DELEGATION_REASONS = {
  service_stopped: ["unauthorized_client", 400],
  delegation_ended: ["invalid_grant", 400],
  confirmation_required: ["invalid_grant", 400],
  not_delegable: ["invalid_scope", 400],
  right_withdrawn: ["invalid_grant", 400],
  directory_unavailable: ["temporarily_unavailable", 503],
} as const satisfies Record<DelegationReason, readonly [code: string, status: number]>;

/** After how many seconds it is worth asking again while a directory gives no answer. */
export const RETRY_AFTER_SECONDS = 30;

const DESCRIPTIONS: Record<DelegationReason, string> = {
  service_stopped: "Agents of this service may not act here at the moment.",
  // The same for unknown ids and for those of other services.
  delegation_ended: "This service has no active delegation with this id.",
  confirmation_required: "The person has not allowed this agent yet.",
  not_delegable: "This right is not open for this agent.",
  right_withdrawn: "The person does not hold this right at the moment.",
  directory_unavailable:
    "The rights of the person cannot be checked at the moment. Try again later.",
};

/** A refusal that an agent service or a person can act on. `detail` is for the audit only. */
export class DelegationError extends WeldallAuthError {
  constructor(
    readonly delegationReason: DelegationReason,
    /** `^[a-z_]{1,64}$` */
    readonly detail: string,
    message: string = DESCRIPTIONS[delegationReason],
  ) {
    const [code, status] = DELEGATION_REASONS[delegationReason];
    super(code, message, status);
  }
}

/** Administrators forbid agents what this one wanted. `ban` names it for the audit. */
export class ForbiddenToAgents extends DelegationError {
  constructor(readonly ban: string) {
    super("not_delegable", "forbidden", "Administrators do not allow agents to do this here.");
  }
}

/** What the audit keeps of a refusal, next to the run. */
export const recordedRefusal = (error: unknown) =>
  error instanceof DelegationError
    ? {
        reason: error.delegationReason,
        detail: error.detail,
        ...(error instanceof ForbiddenToAgents ? { ban: error.ban } : {}),
      }
    : {};
