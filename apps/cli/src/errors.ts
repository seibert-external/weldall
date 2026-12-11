export class CliError extends Error {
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
      exitCode?: number;
      hint?: string;
      httpStatus?: number;
      response?: Response;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CliError";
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
