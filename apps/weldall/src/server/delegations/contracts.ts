import { z } from "zod";
import { HIDDEN_TEXT } from "../connectors/core/lease-calls";
import { scopeKeySchema } from "../policy/scope-key";
import { neverDelegable } from "./deny-list";

export const MAX_DELEGATION_DAYS = 90;

const byName = (left: string, right: string) => left.localeCompare(right);

/**
 * What agents may use at a resource, as the manifest declares it. Each scope is opened on its own
 * with the sentence that people are shown; the descriptions of scopes are written for models.
 */
export const resourceDelegationSchema = z
  .object({
    maxDays: z.number().int().min(1).max(MAX_DELEGATION_DAYS),
    /** Client IDs, required: otherwise every new agent service would inherit the rights. */
    agentServices: z
      .array(z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/))
      .min(1)
      .max(20)
      .transform((services) => [...new Set(services)].sort(byName)),
    scopes: z
      .record(
        z.string(),
        z
          .object({
            mode: z.literal("read"),
            says: z
              .string()
              .trim()
              .min(10)
              .max(160)
              .refine((text) => !HIDDEN_TEXT.test(text), "Text must not contain hidden characters"),
            /** Known only to be refused: without such a scope an agent might see more than the person. */
            narrowedBy: z.array(scopeKeySchema).min(1).optional(),
          })
          .strict(),
      )
      .refine((scopes) => Object.keys(scopes).length > 0, "At least one scope is required"),
  })
  .strict()
  .superRefine(({ scopes }, context) => {
    for (const [scope, { narrowedBy }] of Object.entries(scopes)) {
      const refuse = (message: string) =>
        context.addIssue({ code: "custom", path: ["scopes", scope], message });
      const reason = neverDelegable(scope);
      if (reason) refuse(`${scope} can never be delegated: ${reason}`);
      if (narrowedBy)
        refuse(
          `${scope} is narrowed by ${narrowedBy.join(", ")}. Services whose scopes narrow access cannot be opened yet.`,
        );
    }
  })
  .transform(({ scopes, ...delegation }) => ({
    ...delegation,
    scopes: Object.fromEntries(
      Object.entries(scopes).map(([scope, { mode, says }]) => [scope, { mode, says }]),
    ),
  }));

export type ResourceDelegation = z.output<typeof resourceDelegationSchema>;

/** What is open at a stored resource, in the form of the manifest; undefined when it is closed. */
export function storedDelegation(row: {
  delegationMaxDays: number | null;
  delegationServices: string[];
  scopes: { delegationSays: string | null; scope: { key: string } }[];
}): ResourceDelegation | undefined {
  const scopes = Object.fromEntries(
    row.scopes.flatMap(({ delegationSays: says, scope }) =>
      says === null ? [] : [[scope.key, { mode: "read" as const, says }]],
    ),
  );
  if (row.delegationMaxDays === null || !Object.keys(scopes).length) return undefined;
  return {
    maxDays: row.delegationMaxDays,
    agentServices: [...row.delegationServices].sort(byName),
    scopes,
  };
}

/** The same as a field to spread: left out while closed, as in the canonical manifest. */
export function delegationState(row: Parameters<typeof storedDelegation>[0]) {
  const delegation = storedDelegation(row);
  return delegation ? { delegation } : {};
}
