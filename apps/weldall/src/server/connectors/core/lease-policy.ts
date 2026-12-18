import { ConnectorError } from "../errors";
import type { ConnectorProvider } from "../provider";
import { fitsLeaseBody, SLOT, type StoredLeaseCall } from "./lease-calls";
import { parseCanonicalHttps } from "./transport";

/** One write a provider allows under a lease. */
export type LeaseWrite = {
  method: "POST" | "PUT" | "DELETE";
  /** The full address; `{fixed}` is a segment the file fixes, `{id}` one that may contain `*`. */
  url: string;
  /** The rule for the value at `{id}`, fixed when requested and filled in at run time. */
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
  /** A further rule of this entry for each template when a lease is requested: why it is refused. */
  check?: (template: Record<string, unknown>) => string | undefined;
  /** For the confirmation page: who sees the write, what `*` means, a link to the fixed target. */
  about: string;
  any?: string;
  link?: (url: string) => string | undefined;
};
export type LeasePolicy = { writes: LeaseWrite[]; hasMention: (value: unknown) => boolean };

type LeaseRules = NonNullable<ConnectorProvider["leases"]>;

const denied = (message: string) => new ConnectorError("lease_call_denied", message, 403);

/**
 * The values at a path such as `data[].range`; none when a step is missing. At a `[]` step a value
 * that is not a list is the one element, so a rule holds whatever shape the template has.
 */
function valuesAt(value: unknown, path: string): unknown[] {
  return path.split(".").reduce<unknown[]>(
    (found, key) => {
      const list = key.endsWith("[]");
      const name = list ? key.slice(0, -2) : key;
      return found.flatMap((item) => {
        if (typeof item !== "object" || item === null || !Object.hasOwn(item, name)) return [];
        const next = (item as Record<string, unknown>)[name];
        return list && Array.isArray(next) ? next : [next];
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
  for (const path of write.fixed ?? []) {
    const steps = path.split(".");
    // A free place at `data` would compute `data[].range` too.
    const above = steps
      .slice(0, -1)
      .some((_, index) =>
        valuesAt(template, steps.slice(0, index + 1).join(".")).some(
          (value) => typeof value === "string" && SLOT.test(value),
        ),
      );
    if (above || valuesAt(template, path).some(hasFreePlace))
      return `${path} must be fixed in the file, not a placeholder.`;
  }
  return undefined;
}

/** `url` is canonical and without a query, so its segments compare one by one. */
function fitsWrite(write: LeaseWrite, method: string, url: string) {
  const pattern = write.url.split("/");
  const segments = url.split("/");
  return (
    write.method === method &&
    pattern.length === segments.length &&
    pattern.every((part, index) => {
      const segment = segments[index]!;
      if (part === "{fixed}") return segment !== "" && !segment.includes("*");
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
  const find = (method: string, url: string) =>
    writes.find((write) => fitsWrite(write, method, url));

  return {
    prepareCall({ method, url: raw, dailyLimit, bodies }) {
      const url = parseCanonicalHttps(raw).href;
      if (url.includes("?"))
        throw denied("a call names its options as queries, not in the address.");
      if (method === "GET") return { method, url, dailyLimit };
      const write = find(method, url);
      if (!write) throw denied("the call is not on the list of writes.");
      if (method === "DELETE" && bodies?.length) throw denied("a DELETE has no body.");
      for (const body of bodies ?? []) {
        const problem = templateProblem(write, body);
        if (problem) throw denied(problem);
        // A mention in the template would fail every run, so the owner never confirms one.
        if (write.mentions && hasMention(body)) throw denied("The body holds a mention.");
        const refusal = write.check?.(body as Record<string, unknown>);
        if (refusal) throw denied(refusal);
      }
      return {
        method,
        url,
        dailyLimit,
        ...(bodies?.length ? { bodies: bodies as Record<string, unknown>[] } : {}),
      };
    },

    authorizeRequest({ call, method, body, upstreamUrl }) {
      if (method === "GET") return undefined;
      // The list as it is today decides, for leases already confirmed too: an entry made stricter
      // narrows them, an entry made looser widens them.
      const write = find(method, call.url);
      if (!write) throw denied("The lease allows a write that is no longer on the list.");
      if (call.bodies?.some((template) => templateProblem(write, template)))
        throw denied("The confirmed template no longer fits the list.");
      const confirmed = new URL(call.url).pathname.split("/");
      const requested = upstreamUrl.pathname.split("/");
      if (
        write.ids &&
        confirmed.some((part, index) => part.includes("*") && !write.ids!.test(requested[index]!))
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
      if (!fitsLeaseBody(call.bodies, value, write.lists)) throw misfit();
      if (write.mentions && hasMention(value)) throw denied("The body holds a mention.");
      return new TextEncoder().encode(JSON.stringify(value));
    },

    describeCall(call) {
      const write = call.method === "GET" ? undefined : find(call.method, call.url);
      if (!write) return {};
      return {
        about: write.about,
        any: write.any,
        link: write.link?.(call.url),
        lists: write.lists,
        mentions: write.mentions,
      };
    },
  };
}
