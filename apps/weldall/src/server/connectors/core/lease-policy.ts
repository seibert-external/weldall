import { ConnectorError } from "../errors";
import type { ConnectorProvider } from "../provider";
import { fitsLeaseBody, SLOT, type StoredLeaseCall } from "./lease-calls";
import { parseCanonicalHttps } from "./transport";

/** One write a provider allows under a lease. */
export type LeaseWrite = {
  method: "POST" | "PUT" | "DELETE";
  /** The full address; `{fixed}` is a segment the file fixes, `{id}` one that may contain `*`. */
  url: string;
  /** The rule for the value at `{id}`, fixed when requested and filled in at run time; stored as `source`. */
  ids?: RegExp;
  /** Path -> the value a template carries exactly. */
  required?: Record<string, string | number | boolean>;
  /** Paths below which no free place stands; a missing path is fine. */
  fixed?: string[];
  /** Paths at which a free place may hold a list. */
  lists?: string[];
  /**
   * The top-level keys a body may have; empty when the call takes no body. A list of what is
   * allowed cannot go stale when the provider adds fields or accepts a second spelling.
   */
  keys?: readonly string[];
  mentions?: true;
  /** For the confirmation page: who sees the write, what `*` means, a link to the fixed target. */
  about: string;
  any?: string;
  link?: (url: string) => string | undefined;
};
export type LeasePolicy = { writes: LeaseWrite[]; hasMention: (value: unknown) => boolean };

type LeaseRules = NonNullable<ConnectorProvider["leases"]>;

const denied = (message: string) => new ConnectorError("lease_call_denied", message, 403);

/** The values at a path such as `data[].range`; none when a step is missing. */
function valuesAt(value: unknown, path: string): unknown[] {
  return path.split(".").reduce<unknown[]>(
    (found, key) => {
      const list = key.endsWith("[]");
      const name = list ? key.slice(0, -2) : key;
      return found.flatMap((item) => {
        if (typeof item !== "object" || item === null || !Object.hasOwn(item, name)) return [];
        const next = (item as Record<string, unknown>)[name];
        return list ? (Array.isArray(next) ? next : []) : [next];
      });
    },
    [value],
  );
}

const hasFreePlace = (value: unknown): boolean =>
  typeof value === "string"
    ? SLOT.test(value)
    : typeof value === "object" && value !== null && Object.values(value).some(hasFreePlace);

/** Why a template breaks the write's rules, or undefined when it keeps them. */
function templateProblem(write: LeaseWrite, template: unknown) {
  if (typeof template !== "object" || template === null || Array.isArray(template))
    return "a body is an object.";
  if (write.keys?.length === 0) return "the call takes no body.";
  const extra = write.keys && Object.keys(template).find((key) => !write.keys!.includes(key));
  if (extra !== undefined) return `the body does not take ${extra}.`;
  for (const [path, value] of Object.entries(write.required ?? {})) {
    const found = valuesAt(template, path);
    if (found.length === 0 || found.some((item) => item !== value))
      return `the body must set ${path} to ${JSON.stringify(value)}.`;
  }
  for (const path of write.fixed ?? [])
    if (valuesAt(template, path).some(hasFreePlace))
      return `${path} must be fixed in the file, not a placeholder.`;
  return undefined;
}

/**
 * `url` is canonical and without a query, so its segments compare one by one. Only a request may
 * hold `*` at a fixed place, to be refused with a message that names it.
 */
function fitsWrite(write: LeaseWrite, method: string, url: string, request = false) {
  const pattern = write.url.split("/");
  const segments = url.split("/");
  return (
    write.method === method &&
    pattern.length === segments.length &&
    pattern.every((part, index) => {
      const segment = segments[index]!;
      if (part === "{fixed}") return segment !== "" && (request || !segment.includes("*"));
      // A `*` segment meets `ids` at run time, where the value is known.
      if (part === "{id}")
        return segment !== "" && (segment.includes("*") || (write.ids?.test(segment) ?? true));
      return part === segment;
    })
  );
}

/**
 * Lease rules from a provider's list of writes: every GET at its confirmed address, and a write
 * only when it is on the list and its body fits a template the owner confirmed.
 */
export function leaseRules({ writes, hasMention }: LeasePolicy): LeaseRules {
  const find = (method: string, url: string, request = false) =>
    writes.find((write) => fitsWrite(write, method, url, request));

  return {
    prepareCall({ method, url: raw, dailyLimit, bodies }) {
      const url = parseCanonicalHttps(raw).href;
      if (url.includes("?"))
        throw denied("a call names its options as queries, not in the address.");
      if (method === "GET") return { method, url, dailyLimit };
      const write = find(method, url, true);
      if (!write) throw denied("the call is not on the list of writes.");
      const segments = url.split("/");
      write.url.split("/").forEach((part, index) => {
        // The segment before a fixed one names it: spaces/{fixed} is the space.
        if (part === "{fixed}" && segments[index]!.includes("*"))
          throw denied(
            `the ${segments[index - 1]!.replace(/s$/, "")} must be fixed in the file, not a placeholder.`,
          );
      });
      if (method === "DELETE" && bodies?.length) throw denied("a DELETE has no body.");
      for (const body of bodies ?? []) {
        const problem = templateProblem(write, body);
        if (problem) throw denied(problem);
        // A mention in the template would fail every run, so the owner never confirms one.
        if (write.mentions && hasMention(body)) throw denied("The body holds a mention.");
      }
      return {
        method,
        url,
        dailyLimit,
        ...(bodies?.length ? { bodies: bodies as Record<string, unknown>[] } : {}),
        ...(write.lists ? { lists: write.lists } : {}),
        ...(write.ids && url.includes("*") ? { ids: write.ids.source } : {}),
        ...(write.mentions ? { mentions: true as const } : {}),
      };
    },

    authorizeRequest({ call, method, body, upstreamUrl }) {
      if (method === "GET") return undefined;
      // The list as it is today decides: a write taken off it or made stricter applies at once.
      const write = find(method, call.url);
      if (!write) throw denied("The lease allows a write that is no longer on the list.");
      if (call.bodies?.some((template) => templateProblem(write, template)))
        throw denied("The confirmed template no longer fits the list.");
      const confirmed = new URL(call.url).pathname.split("/");
      const requested = upstreamUrl.pathname.split("/");
      const ids = [call.ids === undefined ? undefined : new RegExp(call.ids), write.ids];
      if (
        confirmed.some(
          (part, index) =>
            part.includes("*") && ids.some((rule) => rule && !rule.test(requested[index]!)),
        )
      )
        throw denied("The address does not fit the confirmed call.");
      const misfit = () => denied("The body does not fit the confirmed template.");
      if (method === "DELETE" || !call.bodies) {
        if (body?.length) throw misfit();
        return undefined;
      }
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      } catch {
        throw misfit();
      }
      const lists = (call.lists ?? []).filter((path) => write.lists?.includes(path));
      if (!fitsLeaseBody(call.bodies, value, lists)) throw misfit();
      if ((call.mentions || write.mentions) && hasMention(value))
        throw denied("The body holds a mention.");
      return new TextEncoder().encode(JSON.stringify(value));
    },

    describeCall(call) {
      const write = call.method === "GET" ? undefined : find(call.method, call.url);
      if (!write) return {};
      const link = write.link?.(call.url);
      return {
        about: write.about,
        ...(write.any ? { any: write.any } : {}),
        ...(link ? { link } : {}),
      };
    },
  };
}
