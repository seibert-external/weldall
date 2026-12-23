/** Why a sign-in no longer covers a request; `weldall session` ends on these and names them. */
export const SIGN_IN_ERROR_CODES = ["signed_out", "account_changed", "scope_not_granted"] as const;
export type SignInErrorCode = (typeof SIGN_IN_ERROR_CODES)[number];

export class CliError extends Error {
  readonly code: SignInErrorCode | undefined;
  readonly exitCode: number;
  readonly hint: string | undefined;
  /** The HTTP status of the response this error reports, when it reports one. */
  readonly httpStatus: number | undefined;
  /**
   * The complete failed response, kept only where the caller prints response bodies, so
   * `weldall request` can show an agent the whole error document instead of one line of it.
   */
  readonly response: Response | undefined;

  constructor(
    message: string,
    options: {
      cause?: unknown;
      code?: SignInErrorCode;
      exitCode?: number;
      hint?: string;
      httpStatus?: number;
      response?: Response;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CliError";
    this.code = options.code;
    this.exitCode = options.exitCode ?? 1;
    this.hint = options.hint;
    this.httpStatus = options.httpStatus;
    this.response = options.response;
  }
}

export class ConfigurationError extends CliError {
  constructor(message: string, options: { cause?: unknown; hint?: string } = {}) {
    super(message, { ...options, exitCode: 2 });
    this.name = "ConfigurationError";
  }
}

export const errorMessage = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Unexpected command failure";
