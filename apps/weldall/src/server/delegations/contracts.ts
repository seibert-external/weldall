import type { AgentRightMode } from "@prisma/client";
import { z } from "zod";
import { HIDDEN_TEXT } from "../connectors/core/lease-calls";
import { parseCanonicalHttps } from "../connectors/core/transport";
import { scopeKeySchema } from "../policy/scope-key";
import {
  BAN_ACTIONS,
  BAN_METHODS,
  canonicalBans,
  MAX_BANS,
  storedBans,
  type AgentBan,
} from "./bans";

export const MAX_DELEGATION_DAYS = 365;
const MAX_SCOPES = 100;
const MAX_BAN_URL = 500;

const byName = (left: string, right: string) => left.localeCompare(right);
const asSet = <T extends string>(values: T[]): T[] => [...new Set(values)].sort(byName);

/** Weldall's own scopes: with them an agent could give itself or others more rights. */
export const isWeldallScope = (scopeKey: string): boolean => scopeKey.startsWith("weldall:");

const WRITING = new Set("write create edit update delete remove send".split(" "));
/**
 * Words that also name things, as in `merge-requests:read`. They count as the last word, and as the
 * first one of the action or all that stands before the colon, unless the action is to read.
 */
const ACTIONS = new Set(
  "add admin approve cancel impersonate invite manage merge modify post publish sign transfer upload vote".split(
    " ",
  ),
);
const READING = new Set("export get list read search view".split(" "));

/** The word in the name of a scope that says that it changes something, or null. */
export function saysItWrites(scopeKey: string): string | null {
  const [subject, ...action] = scopeKey.toLowerCase().split(":");
  const words = action.flatMap((part) => part.split(/[._-]/));
  const written = [...subject!.split(/[._-]/), ...words].find((word) => WRITING.has(word));
  if (written) return written;
  const [first = "", last = ""] = [words[0], words.at(-1)];
  const isReading = READING.has(first) || READING.has(last);
  return [last, ...(isReading ? [] : [first, subject!])].find((word) => ACTIONS.has(word)) ?? null;
}

const opening = {
  maxDays: z.number().int().min(1).max(MAX_DELEGATION_DAYS),
  /** Client IDs, required: otherwise every new agent service would inherit the rights. */
  agentServices: z
    .array(z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/))
    .min(1)
    .max(20)
    .transform(asSet),
};

const isOneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  values.some((known) => known === value);

/** What is wrong with an address in a ban, whatever the provider. Two spellings would be two bans. */
function addressProblem(method: unknown, url: unknown): string | undefined {
  if (!isOneOf(BAN_METHODS, method)) return `The method is one of ${BAN_METHODS.join(", ")}`;
  if (typeof url !== "string" || url.length > MAX_BAN_URL)
    return `The url is an address of at most ${MAX_BAN_URL} characters`;
  if (url.includes("?")) return "Write the address without a query. The ban covers every query";
  try {
    if (parseCanonicalHttps(url).href !== url) throw new Error("Not canonical.");
  } catch {
    return "Write the address in full, with https and the host in small letters";
  }
  const parts = url.split("/");
  if (
    parts.some((part, index) => part.includes("**") && (part !== "**" || index < parts.length - 1))
  )
    return "** stands only for everything below, as the last part of the address";
  return undefined;
}

/** What is wrong with an entry of `except`, as far as that is the same at every connector. */
function banProblem(entry: unknown): string | undefined {
  if (typeof entry === "string")
    return isOneOf(BAN_ACTIONS, entry)
      ? undefined
      : `There is no action of this name. Known is ${BAN_ACTIONS.join(", ")}`;
  const { method, url, tool, ...more } = (entry ?? {}) as Record<string, unknown>;
  const isTool = tool !== undefined && method === undefined && url === undefined;
  if ((!isTool && (tool !== undefined || url === undefined)) || Object.keys(more).length)
    return "Forbid an action by its name, an address as { method, url }, or a tool as { tool }";
  if (!isTool) return addressProblem(method, url);
  return typeof tool === "string" && /^[A-Za-z0-9_.*-]{1,64}$/.test(tool)
    ? undefined
    : "The name of a tool has 1 to 64 letters, digits, dots, hyphens, underscores and *";
}

/**
 * Opens a connector for agents. `access: full` must be written out, although it is the only value:
 * an agent can do everything there that its person can do with their connection, but for what
 * `except` forbids.
 */
export const connectorDelegationSchema = z
  .object({
    access: z.literal("full"),
    ...opening,
    except: z
      .array(z.unknown())
      .min(1)
      .max(MAX_BANS)
      .superRefine((entries, context) =>
        entries.forEach((entry, index) => {
          const message = banProblem(entry);
          // Later checks rely on the shape, so they must not see this entry.
          if (message)
            context.addIssue({ code: "custom", path: [index], message, continue: false });
        }),
      )
      .transform((entries) => canonicalBans(entries as AgentBan[]))
      .optional(),
  })
  .strict()
  .transform(({ except, ...opened }) => ({ ...opened, ...(except ? { except } : {}) }));

export type ConnectorDelegation = z.output<typeof connectorDelegationSchema>;

/** `read` tells people that an agent can change nothing with the scope, `full` that it may. */
interface OpenScope {
  mode: "read" | "full";
  /** What people read about the scope before they allow it, instead of its description. */
  says?: string;
}

/**
 * What agents may use at a resource, as the manifest declares it: with `access: full` every scope
 * that the resource lists, otherwise the named ones.
 */
export type ResourceDelegation = {
  maxDays: number;
  agentServices: string[];
  /** Scopes that narrow what others allow: an agent always gets those that its person holds. */
  narrowedBy?: string[];
} & (
  | {
      access: "full";
      /** Scopes that stay closed. */
      except?: string[];
      scopes?: never;
    }
  | { access?: never; except?: never; scopes: Record<string, OpenScope> }
);

// One object for both forms: a union would answer every mistake with "Invalid input".
export const resourceDelegationSchema = z
  .object({
    access: z.literal("full").optional(),
    ...opening,
    narrowedBy: z.array(scopeKeySchema).min(1).max(MAX_SCOPES).transform(asSet).optional(),
    except: z.array(scopeKeySchema).min(1).max(MAX_BANS).transform(asSet).optional(),
    scopes: z
      .record(
        z.string(),
        z
          .object({
            mode: z.enum(["read", "full"]),
            says: z
              .string()
              .trim()
              .min(10)
              .max(160)
              .refine((text) => !HIDDEN_TEXT.test(text), "Text must not contain hidden characters")
              .optional(),
          })
          .strict(),
      )
      .refine((scopes) => Object.keys(scopes).length > 0, "At least one scope is required")
      .refine((scopes) => Object.keys(scopes).length <= MAX_SCOPES, "Too many scopes")
      .optional(),
  })
  .strict()
  .superRefine(({ access, scopes, narrowedBy, except }, context) => {
    const refuse = (path: string[], message: string) =>
      context.addIssue({ code: "custom", path, message });
    if ((access === undefined) === (scopes === undefined))
      refuse([], "Give either access: full or single scopes");
    if (except && !access)
      refuse(["except"], "except stands only next to access: full. Leave out the scope instead");
    for (const [path, keys] of [
      ["scopes", Object.keys(scopes ?? {})],
      ["narrowedBy", narrowedBy ?? []],
    ] as const)
      for (const key of keys.filter(isWeldallScope))
        refuse([path, key], `${key} can never be delegated: it is a scope of Weldall itself`);
    for (const key of (except ?? []).filter((scope) => narrowedBy?.includes(scope)))
      refuse(
        ["except", key],
        `${key} cannot be forbidden: narrowedBy gives it to every agent whose person holds it`,
      );
    for (const [key, { mode }] of Object.entries(scopes ?? {})) {
      const word = mode === "read" && saysItWrites(key);
      if (word)
        refuse(
          ["scopes", key],
          `${key} says that it changes something ("${word}"). Open it with mode: full`,
        );
    }
  })
  .transform(({ access, scopes = {}, narrowedBy, except, ...opened }): ResourceDelegation => ({
    ...opened,
    ...(narrowedBy ? { narrowedBy } : {}),
    ...(access
      ? { access, ...(except ? { except } : {}) }
      : {
          scopes: Object.fromEntries(
            Object.entries(scopes).map(([key, { mode, says }]) => [
              key,
              { mode, ...(says === undefined ? {} : { says }) },
            ]),
          ),
        }),
  }));

/** The columns that open a resource, with the scopes it lists. */
interface OpenResourceRow {
  delegationMaxDays: number | null;
  delegationServices: string[];
  delegationFull: boolean;
  delegationNarrowedBy: string[];
  delegationExcept: string[];
  scopes: {
    delegationMode: AgentRightMode | null;
    delegationSays: string | null;
    scope: { key: string };
  }[];
}

/** The limiting scopes, with those a person `confirmed`, as far as the resource still lists them. */
export const limitingScopes = (
  {
    delegationNarrowedBy,
    scopes,
  }: Pick<OpenResourceRow, "delegationNarrowedBy"> & {
    scopes: { scope: { key: string } }[];
  },
  confirmed: readonly string[] = [],
): string[] =>
  asSet([...delegationNarrowedBy, ...confirmed]).filter((key) =>
    scopes.some(({ scope }) => scope.key === key),
  );

/** A field to spread for a set that the manifest leaves out when it is empty. */
const nonEmpty = <K extends string>(name: K, keys: string[]) =>
  (keys.length ? { [name]: keys } : {}) as { [name in K]?: string[] };

/** What is open at a stored resource, in the form of the manifest; undefined when it is closed. */
export function storedDelegation(row: OpenResourceRow): ResourceDelegation | undefined {
  if (row.delegationMaxDays === null) return undefined;
  const opened = {
    maxDays: row.delegationMaxDays,
    agentServices: [...row.delegationServices].sort(byName),
    ...nonEmpty("narrowedBy", limitingScopes(row)),
  };
  if (row.delegationFull) {
    const listed = row.scopes.map(({ scope }) => scope.key);
    const except = asSet(row.delegationExcept).filter((key) => listed.includes(key));
    return { ...opened, access: "full", ...nonEmpty("except", except) };
  }
  const scopes = Object.fromEntries(
    row.scopes.flatMap(({ delegationMode, delegationSays: says, scope }) =>
      delegationMode === null
        ? []
        : [
            [
              scope.key,
              {
                mode: delegationMode === "FULL" ? ("full" as const) : ("read" as const),
                ...(says === null ? {} : { says }),
              },
            ],
          ],
    ),
  );
  return Object.keys(scopes).length ? { ...opened, scopes } : undefined;
}

/** The same as a field to spread: left out while closed, as in the canonical manifest. */
export function delegationState(row: OpenResourceRow): { delegation?: ResourceDelegation } {
  const delegation = storedDelegation(row);
  return delegation ? { delegation } : {};
}

/** How a stored connector is open for agents, as a field to spread; left out while closed. */
export function connectorDelegationState(row: {
  delegationMaxDays: number | null;
  delegationServices: string[];
  delegationExcept: unknown;
}): { delegation?: ConnectorDelegation } {
  if (row.delegationMaxDays === null) return {};
  const except = canonicalBans(storedBans(row.delegationExcept));
  return {
    delegation: {
      access: "full",
      maxDays: row.delegationMaxDays,
      agentServices: [...row.delegationServices].sort(byName),
      ...(except.length ? { except } : {}),
    },
  };
}

/** What stays open when only these scopes are left at the resource; undefined when nothing does. */
export function withScopesLeft(
  { narrowedBy = [], ...delegation }: ResourceDelegation,
  isLeft: (scopeKey: string) => boolean,
): ResourceDelegation | undefined {
  const kept = nonEmpty("narrowedBy", narrowedBy.filter(isLeft));
  if (delegation.access) {
    const { except = [], ...opened } = delegation;
    return { ...opened, ...kept, ...nonEmpty("except", except.filter(isLeft)) };
  }
  const scopes = Object.entries(delegation.scopes).filter(([key]) => isLeft(key));
  return scopes.length ? { ...delegation, ...kept, scopes: Object.fromEntries(scopes) } : undefined;
}

/**
 * The scopes that are open now and what people read about each. The only place that knows how the
 * flag of the resource and the columns of its scopes belong together.
 */
export function openScopes(
  row: Omit<OpenResourceRow, "scopes"> & {
    scopes: (OpenResourceRow["scopes"][number] & {
      scopeId: string;
      scope: { key: string; description: string };
    })[];
  },
): { id: string; key: string; mode: AgentRightMode; says: string }[] {
  if (row.delegationMaxDays === null) return [];
  return row.scopes.flatMap(({ scopeId: id, delegationMode, delegationSays, scope }) => {
    const mode = row.delegationFull ? "FULL" : delegationMode;
    if (!mode || isWeldallScope(scope.key)) return [];
    if (row.delegationFull && row.delegationExcept.includes(scope.key)) return [];
    const says = (!row.delegationFull && delegationSays) || scope.description;
    return [{ id, key: scope.key, mode, says }];
  });
}
