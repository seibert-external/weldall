import { WeldallAuthError, oauthErrorResponse } from "@weldall/sdk";
import { DelegationError } from "../delegations/errors";
import { errorForLog, logger } from "../observability/logger";

const RETRY_AFTER_SECONDS = "30";

export function loggedOauthErrorResponse(error: unknown): Response {
  if (!(error instanceof WeldallAuthError) || error.status >= 500) {
    logger.error(
      {
        event: "oauth.request.failed",
        error: errorForLog(error),
        ...(error instanceof WeldallAuthError
          ? { oauthError: error.code, status: error.status }
          : { status: 500 }),
      },
      "OAuth request failed",
    );
  }
  const response = oauthErrorResponse(error);
  if (error instanceof DelegationError) {
    response.headers.set("x-weldall-error", error.delegationReason);
    if (error.status === 503) response.headers.set("retry-after", RETRY_AFTER_SECONDS);
  }
  return response;
}

/** A fail-closed 503: the answer cannot be given authoritatively right now. */
export function retryLaterResponse(description: string): Response {
  const response = loggedOauthErrorResponse(
    new WeldallAuthError("temporarily_unavailable", description, 503),
  );
  response.headers.set("retry-after", RETRY_AFTER_SECONDS);
  return response;
}
