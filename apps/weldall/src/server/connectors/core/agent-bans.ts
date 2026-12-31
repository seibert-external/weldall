import { banWords, type AgentBan, type BanAction } from "../../delegations/bans";
import type { ConnectorProvider } from "../provider";
import { matchesSegment } from "./lease-calls";

/** A call of an agent: a request that the proxy forwards, or a tool of an MCP server. */
export type AgentCall = { method: string; url: URL; headers: Headers } | { tool: string };

/**
 * How a provider reads its addresses. A ban must hold for every spelling that the provider takes, so
 * its rules rather forbid too much than too little.
 */
export interface BanRules {
  /** What an address in a ban starts with. */
  readonly bases: readonly string[];
  /** The named actions, each with whether a call may do it. Whatever nobody thought of may. */
  readonly actions: Partial<Record<BanAction, (method: string, url: URL) => boolean>>;
  /**
   * The parts of an address in one spelling, then the same thing at the other addresses where the
   * provider knows it. `?` stands for a part that Weldall cannot tell, and in a ban for any part.
   */
  readAddress(url: URL): string[][];
  /**
   * What the address of a ban can mean, as parts to compare with `readAddress` of a call: a `*` may
   * stand for something that is spelled in another way there, such as `me`.
   */
  readBan(url: URL): string[][];
  /** Further methods with which the provider offers the same change at one of its addresses. */
  sameMethods?(method: string, url: URL): readonly string[];
  /** What the query of a call makes it read as well, as addresses of their own. */
  readsAlong?(url: URL): string[][];
  /** Whether other calls can travel in a call to this address, as in a batch. */
  carriesCalls(url: URL): boolean;
}

/** Why a connector of this type cannot forbid this, and what to write instead. */
export function banProblem(
  { type, bans: rules }: Pick<ConnectorProvider, "type" | "bans">,
  ban: AgentBan,
): string | undefined {
  const at = `at connectors of the type ${type}`;
  const instead = rules
    ? "Forbid an address, as { method, url }"
    : 'Forbid tools, for example { tool: "send_*" }';
  if (typeof ban === "string")
    return rules?.actions[ban] ? undefined : `${ban} cannot be forbidden ${at}. ${instead}`;
  if ("tool" in ban) return rules ? `There are no tools ${at}. ${instead}` : undefined;
  if (!rules) return `There are no addresses ${at}. ${instead}`;
  if (!rules.bases.some((base) => ban.url.startsWith(base) && ban.url !== base))
    return `An address ${at} starts with ${rules.bases.join(" or ")}`;
  const url = new URL(ban.url);
  if (rules.carriesCalls(url))
    return "Leave this address out. Calls that can hide others are refused once anything is forbidden";
  try {
    rules.readBan(url);
  } catch {
    return "Weldall cannot read this address. Write a shorter way to the same thing";
  }
  return undefined;
}

/** Stands in the audit for the ban when a call was refused because it can hide another one. */
export const HIDDEN_CALL = "Calls that can hide others";

/** One form of each letter: some servers ignore case or take a look-alike for the same letter. */
export const fold = (text: string) => text.normalize("NFKC").toUpperCase().toLowerCase();

/**
 * The parts of a path, decoded and folded. What some servers cut off goes: empty parts, `;` with what
 * follows, and spaces and dots at the end.
 */
export const pathParts = (url: URL): string[] =>
  url.pathname
    .split("/")
    .filter(Boolean)
    .map((part) => {
      const text = fold(decodeURIComponent(part)).replace(/[/\r\n\u2028\u2029]/g, "_");
      return text.split(";")[0]!.replace(/[\s.]+$/, "") || text;
    });

// Headers and query options that change the method or the address of the request they come with.
const OVERRIDE = /method|httpheader|^x-(original|rewrite)-ur[il]$/;

function overrides(url: URL, headers: Headers): boolean {
  const options = url.search.slice(1).split(/[&;]/);
  return [...headers.keys(), ...options.map((option) => option.split("=")[0]!)].some((name) =>
    OVERRIDE.test(fold(decodeURIComponent(name))),
  );
}

const KNOWN_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

/** A method that nobody lists could be a further name for the forbidden one. */
const coversMethod = (banned: string, method: string) =>
  banned === "*" ||
  banned === method ||
  (banned === "GET" && method === "HEAD") ||
  !KNOWN_METHODS.includes(method);

/** Part by part. `**` at the end covers the address before it, what is done to it, and all below. */
function coversAddress(ban: readonly string[], address: readonly string[]): boolean {
  const below = ban.at(-1) === "**";
  const parts = below ? ban.slice(0, -1) : ban;
  if (below ? address.length < parts.length : address.length !== parts.length) return false;
  return parts.every((pattern, index) => {
    const part = address[index]!;
    if (part === "?" || matchesSegment(pattern, part, 0)) return true;
    // `spreadsheets/ID:batchUpdate` is an action on `spreadsheets/ID`.
    return below && index === parts.length - 1 && matchesSegment(pattern, part.split(":")[0]!, 0);
  });
}

/** The address as it stands there. A ban always covers what it says, however a provider reads it. */
const asWritten = (url: URL) => [url.host, ...pathParts(url)];

/** All that the address of a ban can mean to the provider, as patterns. */
const bannedAddresses = (rules: BanRules, url: URL) =>
  rules.readBan(url).map((parts) => parts.map((part) => (part === "?" ? "*" : part)));

/** Whether every address that fits the pattern `narrow` fits `wide`, too. */
function coversPattern(wide: readonly string[], narrow: readonly string[]): boolean {
  const below = wide.at(-1) === "**";
  const parts = below ? wide.slice(0, -1) : wide;
  if (below ? narrow.length < parts.length : narrow.length !== parts.length) return false;
  // Whatever stands for a `*` of the narrower part, the `*` of the wider one takes it as well.
  return parts.every(
    (part, index) => (below || narrow[index] !== "**") && matchesSegment(part, narrow[index]!, 0),
  );
}

/** Whether all that `ban` forbids stays forbidden by `other`. */
function coversBan(rules: BanRules | undefined, other: AgentBan, ban: AgentBan): boolean {
  if (typeof other === "string" || typeof ban === "string") return other === ban;
  if ("tool" in other || "tool" in ban)
    return "tool" in other && "tool" in ban && matchesSegment(other.tool, ban.tool, 0);
  if (!rules || (other.method !== "*" && other.method !== ban.method)) return false;
  const [wide, narrow] = [other, ban].map(({ url }) => bannedAddresses(rules, new URL(url)));
  return narrow!.every((parts) => wide!.some((pattern) => coversPattern(pattern, parts)));
}

/** The bans that are gone or narrower: agents can do there again what these forbade. */
export const liftedBans = (
  { bans: rules }: Pick<ConnectorProvider, "bans">,
  before: readonly AgentBan[] = [],
  after: readonly AgentBan[] = [],
): AgentBan[] => before.filter((ban) => !after.some((other) => coversBan(rules, other, ban)));

/**
 * The ban that forbids the call, in the words people read, or null. Without a ban nothing is
 * forbidden. With one, calls that can hide others are refused as well, and a ban that this version
 * does not understand forbids everything.
 */
export function findBan(
  { bans: rules }: Pick<ConnectorProvider, "bans">,
  bans: readonly AgentBan[],
  call: AgentCall,
): string | null {
  if (!bans.length) return null;
  const forbids = "tool" in call ? forbidsTool(call.tool) : forbidsRequest(rules, call);
  if (forbids === "hidden") return HIDDEN_CALL;
  const ban = bans.find(forbids);
  return ban === undefined ? null : banWords(ban);
}

function forbidsTool(tool: string) {
  const name = fold(tool).trim();
  return (ban: AgentBan) =>
    typeof ban !== "object" || !ban || !("tool" in ban) || matchesSegment(fold(ban.tool), name, 0);
}

function forbidsRequest(
  rules: BanRules | undefined,
  { method, url, headers }: Exclude<AgentCall, { tool: string }>,
): "hidden" | ((ban: AgentBan) => boolean) {
  if (!rules) return () => true;
  let calls: { methods: readonly string[]; addresses: string[][] }[];
  try {
    if (overrides(url, headers) || rules.carriesCalls(url)) return "hidden";
    calls = [
      { methods: rules.sameMethods?.(method, url) ?? [method], addresses: rules.readAddress(url) },
      { methods: ["GET"], addresses: rules.readsAlong?.(url) ?? [] },
    ];
  } catch {
    // An address that cannot be read here reads differently to everyone.
    return "hidden";
  }
  const written = asWritten(url);
  return (ban) => {
    if (typeof ban === "string") return rules.actions[ban]?.(method, url) ?? true;
    if (!ban || !("url" in ban)) return true;
    const banUrl = new URL(ban.url);
    if (coversMethod(ban.method, method) && coversAddress(asWritten(banUrl), written)) return true;
    let banned: string[][];
    try {
      banned = bannedAddresses(rules, banUrl);
    } catch {
      return true;
    }
    return calls.some(
      ({ methods, addresses }) =>
        methods.some((name) => coversMethod(ban.method, name)) &&
        addresses.some((address) => banned.some((parts) => coversAddress(parts, address))),
    );
  };
}
