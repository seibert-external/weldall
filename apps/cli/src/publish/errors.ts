import { CliError } from "../errors.js";

/**
 * One registry an agent may choose from when the CLI refuses to pick one (`registry_ambiguous`):
 * its resource key (for `--registry`), its name, its origin, and what the person may do there.
 * `usable`: the person may use it for this; `permission_missing`: they lack `permission`;
 * `not_publishing`: it keeps apps but does not publish changes; `no_administration`: it offers no
 * administration; `has_app`: it keeps the app named; `not_used`: Weldall lists it, but it does not
 * match its registration, so the CLI never uses it (`reason` says why).
 */
export interface RegistryChoice {
  key: string;
  name: string;
  origin: string | null;
  state:
    | "usable"
    | "permission_missing"
    | "not_publishing"
    | "no_administration"
    | "has_app"
    | "not_used";
  permission?: string;
  reason?: string;
}

/**
 * A publish or sync that stopped. `code` is stable for agents (`--json` prints it); the message
 * says what happened and what to do next. Unless the code says otherwise, nothing was published.
 */
export class PublishError extends CliError {
  /** Fixed facts about the stop for agents; `--json` prints them as `error.details`. */
  readonly details: Readonly<Record<string, string>> | undefined;
  /** The registries to choose from (`registry_ambiguous`); `--json` prints them as `error.registries`. */
  readonly registries: readonly RegistryChoice[] | undefined;
  /** Each problem of `weldall-app.yml` (`app_file_invalid`); `--json` prints `error.problems`. */
  readonly problems: ReadonlyArray<{ field: string; message: string }> | undefined;
  /**
   * The permissions in `weldall-app.yml` the person does not hold, and those they hold and could
   * share with instead (`app_file_scope_not_held`); `--json` prints `error.scopes`.
   */
  readonly scopes: { notHeld: readonly string[]; held: readonly string[] } | undefined;

  constructor(
    readonly code: string,
    message: string,
    options: {
      cause?: unknown;
      hint?: string;
      exitCode?: number;
      details?: Record<string, string>;
      registries?: RegistryChoice[];
      problems?: Array<{ field: string; message: string }>;
      scopes?: { notHeld: string[]; held: string[] };
    } = {},
  ) {
    const { details, registries, problems, scopes, ...rest } = options;
    super(message, rest);
    this.name = "PublishError";
    this.details = details;
    this.registries = registries;
    this.problems = problems;
    this.scopes = scopes;
  }
}
