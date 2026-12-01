export class CliError extends Error {
  readonly exitCode: number;
  readonly hint: string | undefined;
  /** The HTTP status of the response this error reports, when it reports one. */
  readonly httpStatus: number | undefined;

  constructor(
    message: string,
    options: { cause?: unknown; exitCode?: number; hint?: string; httpStatus?: number } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CliError";
    this.exitCode = options.exitCode ?? 1;
    this.hint = options.hint;
    this.httpStatus = options.httpStatus;
  }
}

export class ConfigurationError extends CliError {
  constructor(message: string, options: { cause?: unknown; hint?: string } = {}) {
    super(message, { ...options, exitCode: 2 });
    this.name = "ConfigurationError";
  }
}

/** Weldall could not be reached while reading its configuration. */
export class UnreachableError extends ConfigurationError {
  constructor(message: string, options: { cause?: unknown; hint?: string } = {}) {
    super(message, options);
    this.name = "UnreachableError";
  }
}

export const errorMessage = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Unexpected command failure";
