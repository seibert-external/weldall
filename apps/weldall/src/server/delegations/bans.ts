// What administrators forbid the agents at a connector. Ending a delegation records it, too, so
// this imports neither @weldall/sdk nor the providers, which decide what a ban covers.

/** Actions that a provider defines, because no single address covers them, as people read them. */
const ACTIONS = { "mail.send": "Send mail" } as const;
export type BanAction = keyof typeof ACTIONS;
export const BAN_ACTIONS = Object.keys(ACTIONS) as BanAction[];

/** How many bans one connector or resource can name. */
export const MAX_BANS = 50;

export const BAN_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "*"] as const;

/** A named action, an address with its method, or a tool of an MCP server. */
export type AgentBan =
  BanAction | { method: (typeof BAN_METHODS)[number]; url: string } | { tool: string };

/** Equal for equal bans. The CLI sorts by the same text, and the digest covers the order. */
const textOf = (ban: AgentBan): string =>
  typeof ban === "string" ? ban : JSON.stringify(ban, ["method", "tool", "url"]);

/** Sorted and without duplicates. */
export function canonicalBans(bans: readonly AgentBan[]): AgentBan[] {
  return [...new Map(bans.map((ban) => [textOf(ban), ban])).entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, ban]) => ban);
}

/** A ban as people read it, for example "Send mail" or "DELETE www.googleapis.com/drive/v3/files/*". */
export function banWords(ban: AgentBan): string {
  if (typeof ban === "string") return Object.hasOwn(ACTIONS, ban) ? ACTIONS[ban] : ban;
  if (ban && "tool" in ban) return `Tool ${ban.tool}`;
  if (ban && "url" in ban)
    return `${ban.method === "*" ? "Every call to" : ban.method} ${ban.url.replace("https://", "")}`;
  return "Something this version of Weldall does not know";
}

/** What the database holds. The manifest was checked, and `findBan` refuses all calls for the rest. */
export const storedBans = (value: unknown): AgentBan[] => value as AgentBan[];

/**
 * What a delegation must not do at one of its connectors: what administrators forbid today, and what
 * they forbade when the person allowed it. A ban that is lifted later widens no delegation.
 */
export const bansOf = (row: {
  except: unknown;
  connector: { delegationExcept: unknown };
}): AgentBan[] =>
  canonicalBans([...storedBans(row.except), ...storedBans(row.connector.delegationExcept)]);
