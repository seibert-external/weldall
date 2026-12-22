import { ConnectorError } from "../errors";
import type { ConnectorProvider } from "../provider";
import { fitsLeaseBody, SLOT, type StoredLeaseCall } from "./lease-calls";
import { parseCanonicalHttps } from "./transport";

/** What the confirmation page says about a listed call, in Weldall's own words. */
type LeaseText = {
  /** What the automation can do, as a short sentence without an object that varies. */
  action: string;
  /** One label per `{fixed}` and `{id}` of the address, in order; "" when the page shows it elsewhere. */
  places?: readonly string[];
  /** The place that `link` opens and `name` names. */
  target?: string;
  link?: (url: string) => string | undefined;
  /** The provider's address that answers the target's name, and the path to it in the answer. */
  name?: (url: string) => LeaseNameLookup;
  /**
   * Labels of known body paths, spelled as `lists` spells them, or of a read's known options. The
   * order of the keys is the order of the rows on the page.
   */
  labels?: Readonly<Record<string, string>>;
  /**
   * Body paths with the values there that change nothing for the person. The page leaves out such a
   * row and says so; any other value at the path shows.
   */
  formatting?: Readonly<Record<string, readonly unknown[]>>;
  /** What a `*` as a whole place means. */
  any?: string;
};
export type LeaseNameLookup = { url: string; path: readonly string[] };

/** A read with a sentence of its own. The list only describes: every other GET is allowed as well. */
export type LeaseRead = LeaseText & Pick<LeaseWrite, "url" | "ids">;

/**
 * The top-level keys a write's body may have: a list, empty when the call takes no body, or
 * "named in the file" where the provider takes free names at the top, such as a list's columns.
 * A list of what is allowed cannot go stale when the provider adds fields or a second spelling.
 */
type LeaseKeys = readonly string[] | "named in the file";

/** One write a provider allows under a lease. */
export type LeaseWrite = LeaseText & {
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  /** The full address; `{fixed}` is a segment the file fixes, `{id}` one that may contain `*`. */
  url: string;
  /**
   * The rule for the value at `{id}`. A write keeps it when requested and at run time. In a read it
   * only decides whether an address written out gets this sentence; its `*` is not held to it.
   */
  ids?: RegExp;
  keys: LeaseKeys;
  /** Paths below which no free place stands; a missing path is fine. */
  fixed?: readonly string[];
  /** Paths at which a free place may hold a list. */
  lists?: readonly string[];
  /** A further rule of this entry on a template and on a run's body: why it is refused. */
  check?: (body: Record<string, unknown>) => string | undefined;
  /** For the confirmation page: who sees the write. */
  about: string;
};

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

export const hasFreePlace = (value: unknown): boolean =>
  typeof value === "string"
    ? SLOT.test(value)
    : typeof value === "object" && value !== null && Object.values(value).some(hasFreePlace);

/**
 * What `keys` allows. Every place that reads `keys` goes through here: a string has `.length` and
 * `.includes` as well, so a check written for a list would pass another form by accident. A new
 * form needs a case below, or this function no longer compiles.
 */
function keyRule(keys: LeaseKeys): { takesBody: boolean; takes: (key: string) => boolean } {
  if (typeof keys !== "string")
    return { takesBody: keys.length > 0, takes: (key) => keys.includes(key) };
  switch (keys) {
    case "named in the file":
      return { takesBody: true, takes: () => true };
  }
}

/** Why a template breaks the write's rules, or undefined when it keeps them. */
function templateProblem(write: LeaseWrite, template: unknown) {
  if (typeof template !== "object" || template === null || Array.isArray(template))
    return "a body is an object.";
  const rule = keyRule(write.keys);
  if (!rule.takesBody) return "the call takes no body.";
  const extra = Object.keys(template).find((key) => !rule.takes(key));
  if (extra !== undefined) return `the body does not take ${extra}.`;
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
  return write.check?.(template as Record<string, unknown>);
}

/** `url` is canonical and without a query, so its segments compare one by one. */
function fitsWrite(
  write: Pick<LeaseWrite, "url" | "ids"> & { method: string },
  method: string,
  url: string,
) {
  const pattern = write.url.split("/");
  const segments = url.split("/");
  return (
    write.method === method &&
    pattern.length === segments.length &&
    pattern.every((part, index) => {
      const segment = segments[index]!;
      if (part === "{fixed}") return segment !== "" && !segment.includes("*");
      // A write's `*` segment meets `ids` at run time, where the value is known; a read's never does.
      if (part === "{id}")
        return segment !== "" && (segment.includes("*") || (write.ids?.test(segment) ?? true));
      return part === segment;
    })
  );
}

/** The parts of the address a person reads, decoded once; one with a `*` stays as it is matched. */
function placesOf({ url: pattern, places = [], target }: LeaseText & { url: string }, url: string) {
  const segments = url.split("/");
  return pattern
    .split("/")
    .flatMap((part, index) => (part === "{fixed}" || part === "{id}" ? [segments[index]!] : []))
    .map((segment, index) => {
      const text = decodeURIComponent(segment);
      const label = places[index]!;
      return { label, value: text.includes("*") ? segment : text, target: label === target };
    })
    .filter(({ label }) => label);
}

/**
 * Lease rules from a provider's list of writes: every GET at its confirmed address, and a write
 * only when it is on the list and its body fits a template the owner confirmed. `reads` describes
 * common reads; `readAny` says what `*` stands for in a read, where the provider's addresses give
 * it more than an ID.
 */
export function leaseRules(
  writes: readonly LeaseWrite[],
  reads: readonly LeaseRead[] = [],
  readAny?: string,
): LeaseRules {
  const find = (method: string, url: string) =>
    writes.find((write) => fitsWrite(write, method, url));
  const describe = ({
    method,
    url,
  }: StoredLeaseCall): (LeaseRead & Partial<LeaseWrite>) | undefined =>
    method === "GET"
      ? reads.find((read) => fitsWrite({ ...read, method }, method, url))
      : find(method, url);

  return {
    prepareCall({ method, url: raw, dailyLimit, bodies }) {
      const url = parseCanonicalHttps(raw).href;
      if (url.includes("?"))
        throw denied("a call names its options as queries, not in the address.");
      if (method === "GET") return { method, url, dailyLimit };
      const write = find(method, url);
      if (!write) throw denied("the call is not on the list of writes.");
      if (keyRule(write.keys).takesBody && !bodies?.length) throw denied("the call needs a body.");
      for (const body of bodies ?? []) {
        const problem = templateProblem(write, body);
        if (problem) throw denied(problem);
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
      // The list as it is today decides, for leases already confirmed too; loosening an entry widens them.
      const write = find(method, call.url);
      if (!write) throw denied("The lease allows a write that is no longer on the list.");
      if (
        (keyRule(write.keys).takesBody && !call.bodies?.length) ||
        call.bodies?.some((template) => templateProblem(write, template))
      )
        throw denied("The confirmed template no longer fits the list.");
      const confirmed = new URL(call.url).pathname.split("/");
      const requested = upstreamUrl.pathname.split("/");
      if (
        write.ids &&
        confirmed.some((part, index) => part.includes("*") && !write.ids!.test(requested[index]!))
      )
        throw denied("The address does not fit the confirmed call.");
      const misfit = () => denied("The body does not fit the confirmed template.");
      if (!call.bodies) {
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
      // The values a run fills in keep the entry's rule as well.
      const refusal = write.check?.(value as Record<string, unknown>);
      if (refusal) throw denied(refusal);
      return new TextEncoder().encode(JSON.stringify(value));
    },

    describeCall(call) {
      const entry = describe(call);
      const any = entry?.any ?? (call.method === "GET" ? readAny : undefined);
      if (!entry) return any ? { any } : {};
      return {
        action: entry.action,
        about: entry.about,
        any,
        link: entry.link?.(call.url),
        lists: entry.lists,
        labels: entry.labels,
        formatting: entry.formatting,
        places: placesOf(entry, call.url),
      };
    },

    lookupName: (call) => describe(call)?.name?.(call.url),
  };
}
