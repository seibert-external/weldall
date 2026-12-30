import type { AgentRightMode } from "@prisma/client";
import { z } from "zod";
import { HIDDEN_TEXT } from "../connectors/core/lease-calls";
import { scopeKeySchema } from "../policy/scope-key";

export const MAX_DELEGATION_DAYS = 365;
const MAX_SCOPES = 100;

const byName = (left: string, right: string) => left.localeCompare(right);
const asSet = <T extends string>(values: T[]): T[] => [...new Set(values)].sort(byName);

/** Weldall's own scopes: with them an agent could give itself or others more rights. */
export const isWeldallScope = (scopeKey: string): boolean => scopeKey.startsWith("weldall:");

const WRITING = new Set("write create edit update delete remove send".split(" "));

/** The word in the name of a scope that says that it changes something, or null. */
export function saysItWrites(scopeKey: string): string | null {
  const words = scopeKey.toLowerCase().split(/[:._-]/);
  return words.find((word) => WRITING.has(word)) ?? null;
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

/**
 * Opens a connector for agents. `access: full` must be written out, although it is the only value:
 * an agent can do everything there that its person can do with their connection.
 */
export const connectorDelegationSchema = z
  .object({ access: z.literal("full"), ...opening })
  .strict();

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
} & ({ access: "full"; scopes?: never } | { access?: never; scopes: Record<string, OpenScope> });

// One object for both forms: a union would answer every mistake with "Invalid input".
export const resourceDelegationSchema = z
  .object({
    access: z.literal("full").optional(),
    ...opening,
    narrowedBy: z.array(scopeKeySchema).min(1).max(MAX_SCOPES).transform(asSet).optional(),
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
  .superRefine(({ access, scopes, narrowedBy }, context) => {
    const refuse = (path: string[], message: string) =>
      context.addIssue({ code: "custom", path, message });
    if ((access === undefined) === (scopes === undefined))
      refuse([], "Give either access: full or single scopes");
    for (const [path, keys] of [
      ["scopes", Object.keys(scopes ?? {})],
      ["narrowedBy", narrowedBy ?? []],
    ] as const)
      for (const key of keys.filter(isWeldallScope))
        refuse([path, key], `${key} can never be delegated: it is a scope of Weldall itself`);
    for (const [key, { mode }] of Object.entries(scopes ?? {})) {
      const word = mode === "read" && saysItWrites(key);
      if (word)
        refuse(
          ["scopes", key],
          `${key} says that it changes something ("${word}"). Open it with mode: full`,
        );
    }
  })
  .transform(({ access, scopes = {}, narrowedBy, ...opened }): ResourceDelegation => ({
    ...opened,
    ...(narrowedBy ? { narrowedBy } : {}),
    ...(access
      ? { access }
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

/** What is open at a stored resource, in the form of the manifest; undefined when it is closed. */
export function storedDelegation(row: OpenResourceRow): ResourceDelegation | undefined {
  if (row.delegationMaxDays === null) return undefined;
  const narrowedBy = limitingScopes(row);
  const opened = {
    maxDays: row.delegationMaxDays,
    agentServices: [...row.delegationServices].sort(byName),
    ...(narrowedBy.length ? { narrowedBy } : {}),
  };
  if (row.delegationFull) return { ...opened, access: "full" };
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
}): { delegation?: ConnectorDelegation } {
  if (row.delegationMaxDays === null) return {};
  return {
    delegation: {
      access: "full",
      maxDays: row.delegationMaxDays,
      agentServices: [...row.delegationServices].sort(byName),
    },
  };
}

/** What stays open when only these scopes are left at the resource; undefined when nothing does. */
export function withScopesLeft(
  { narrowedBy = [], ...delegation }: ResourceDelegation,
  isLeft: (scopeKey: string) => boolean,
): ResourceDelegation | undefined {
  const limits = narrowedBy.filter(isLeft);
  const kept = limits.length ? { narrowedBy: limits } : {};
  if (delegation.access) return { ...delegation, ...kept };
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
    const says = (!row.delegationFull && delegationSays) || scope.description;
    return [{ id, key: scope.key, mode, says }];
  });
}
