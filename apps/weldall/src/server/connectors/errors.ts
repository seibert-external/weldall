/** Safe, fixed-message domain errors; provider payloads must never be attached as causes.
 * Owners see the code and message of a failed authorization, so both stay fixed text. */
export class ConnectorError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    /** Seconds after which the same request can succeed, sent as Retry-After. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

/** Retains rejected credentials only for encrypted cleanup, never for logging or execution. */
export class RejectedProviderCredentials extends ConnectorError {
  readonly credentials!: object;
  constructor({
    credentials,
    reason = "grant_mismatch",
    failure,
  }: {
    credentials: object;
    reason?: "grant_mismatch" | "identity_unverified";
    /** The provider's own fixed explanation, shown to the owner instead of the generic one. */
    failure?: ConnectorError;
  }) {
    super(
      failure?.code ?? reason,
      failure?.message ??
        (reason === "identity_unverified"
          ? "Provider identity could not be verified. The issued grant requires cleanup."
          : "Provider grant differs from the request."),
    );
    Object.defineProperty(this, "credentials", { value: credentials, enumerable: false });
  }
}

/** Distinguishes explicit transient token failures from uncertain refresh outcomes. */
export class ProviderTokenError extends ConnectorError {
  readonly authorizationLost: boolean;
  readonly retryable: boolean;
  constructor({
    authorizationLost,
    retryable = false,
  }: {
    authorizationLost: boolean;
    retryable?: boolean;
  }) {
    super(
      authorizationLost ? "authorization_lost" : "provider_unavailable",
      "Provider token request failed; reconnect if recovery is uncertain.",
      502,
    );
    this.authorizationLost = authorizationLost;
    this.retryable = retryable;
  }
}
