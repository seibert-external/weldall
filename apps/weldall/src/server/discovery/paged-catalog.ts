import { randomUUID } from "node:crypto";
import { z } from "zod";
import { WELDALL_ISSUER } from "../oauth/constants";
import { signWeldallJwt } from "../oauth/jwt";

/**
 * A paged catalog a resource publishes next to its skill catalog: shared agents
 * (`agents/discovery.ts`), apps (`apps/discovery.ts`) and automations
 * (`automations/discovery.ts`). All are read the same way, so only what
 * they publish differs: each kind names the metadata key of its endpoint, the type and purpose of
 * the assertion Weldall signs for it, and the schema of one item.
 *
 * The resource's metadata names the endpoint. Weldall reads it with a short-lived signed assertion,
 * one per page (`?cursor=<nextCursor>`), because such items are made by people and have no natural
 * upper bound. The envelope of a page is checked strictly, each item on its own: an item that fails
 * validation is left out and counted (`skipped`), so one broken item does not hold back the others;
 * a page that is broken as a whole fails this kind's side of the refresh, and so does a catalog in
 * which every item failed validation (`<kind>_all_invalid`). A kind may name optional fields of a
 * page besides its items (`pageFields`); they belong to the envelope and are checked as strictly.
 * Whether a field of a page Weldall does not know fails the page is the kind's choice
 * (`unknownPageFields`).
 *
 * The assertion's `purpose` (`agents:read`, `apps:read`) is a JWT claim, not an OAuth scope: it
 * has no `weldall:` prefix because it is never granted, requested or consented to.
 */
export type PagedCatalogKind = "agents" | "apps" | "automations";

export const PAGED_CATALOG_SCHEMA_VERSION = 1 as const;

const PAGE_LIMIT_BYTES = 2_097_152;
const MAX_PAGE_ITEMS = 500;
const MAX_PAGES = 100;
const MAX_ITEMS = 5_000;
/**
 * A catalog above these bounds fails the refresh as a whole, so a resource has to stay below them
 * by its own limits.
 */
const MAX_TOTAL_BYTES = 67_108_864;

export type PagedCatalogFailureCategory<K extends PagedCatalogKind> =
  /** Discovery of this kind is on, but the resource metadata names no (usable) endpoint for it. */
  | `${K}_metadata_invalid`
  | `${K}_unavailable`
  | `${K}_unauthorized`
  /** A request answered with a page that is malformed as a whole, or the catalog broke a bound. */
  | `${K}_invalid`
  /**
   * The resource published items, and every one failed validation. That points at a mismatch
   * between the resource and Weldall rather than at broken items, so the last copy stays.
   */
  | `${K}_all_invalid`;

export class PagedCatalogError<K extends PagedCatalogKind> extends Error {
  constructor(readonly category: PagedCatalogFailureCategory<K>) {
    super(category);
  }
}

/** A permission as a resource names it: `<namespace>:<name>`. */
export const GLOBAL_SCOPE = /^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/;
/** The largest value of an `INTEGER` column. */
export const INT4_MAX = 2_147_483_647;

/**
 * Text PostgreSQL can store: no NUL character (refused in `TEXT` and in `JSONB`) and no lone
 * surrogate (not valid UTF-8; with the `u` flag `\p{Cs}` matches only unpaired ones). An item with
 * such a value is left out like any invalid item, rather than failing the write of the whole catalog.
 */
const UNSTORABLE_TEXT = /\u0000|\p{Cs}/u;
export const storableText = (value: string): boolean => !UNSTORABLE_TEXT.test(value);
export const text = () => z.string().refine(storableText, "contains text that cannot be stored");

/** No line break or other control character: the value is shown on one line. */
const SINGLE_LINE = /^[^\p{Cc}\u2028\u2029]*$/u;
export const singleLine = (max: number) => text().min(1).max(max).regex(SINGLE_LINE);

/**
 * An https URL without credentials, stored in the form Weldall parsed. It is rendered as a link, so
 * nothing but https may pass (`httpsHref` checks it again where it is rendered).
 */
export const httpsUrl = text()
  .max(2_000)
  .transform((value, context) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      context.addIssue({ code: "custom", message: "not a URL" });
      return z.NEVER;
    }
    if (url.protocol !== "https:" || url.username || url.password) {
      context.addIssue({ code: "custom", message: "not an https URL without credentials" });
      return z.NEVER;
    }
    return url.href;
  });

/** The fields every kind of item carries, checked the same way. */
export const itemFields = {
  /** Unique within the resource; Weldall's id is `<resource key>.<id>`. */
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  /** Holding any one of these is enough to see the item. */
  scopes: z
    .array(z.string().max(200).regex(GLOBAL_SCOPE))
    .max(100)
    .refine((scopes) => new Set(scopes).size === scopes.length),
  revision: z.number().int().min(1).max(INT4_MAX),
  dateTime: z.iso.datetime().transform((value) => new Date(value)),
};

/** The fields of a page besides the envelope and the items, by name (`pageFields`). */
export type PageFields = Record<string, unknown>;

export interface PagedCatalog<
  K extends PagedCatalogKind,
  Item,
  Page extends PageFields = Record<never, never>,
> {
  kind: K;
  /** The key of the endpoint in the resource's protected resource metadata. */
  metadataKey: string;
  assertionType: string;
  assertionPurpose: string;
  /**
   * One page: throws when the page as a whole is malformed; an item that fails validation is left
   * out and counted in `skipped`.
   */
  parsePage(
    value: unknown,
    expectedResource: string,
  ): { items: Item[]; skipped: number; nextCursor: string | undefined; fields: Partial<Page> };
  /**
   * Reads every page. A failure of a request or of a page as a whole discards all pages (it throws
   * a `PagedCatalogError`); items that fail validation are only counted, unless none passed.
   * `fields` holds a page field only when every page carried the same value: pages that disagree
   * (one without it included), as while the resource is being deployed, give no value, so neither
   * page wins by the order it was read in.
   */
  fetch(input: {
    resourceIdentifier: string;
    endpoint: string;
    fetcher: typeof fetch;
    now: Date;
    /** Reads a JSON body of at most `limit` bytes (shared with the skill catalog refresh). */
    readJson: (response: Response, limit: number) => Promise<unknown>;
    /**
     * The deadline of all pages together. The refresh shares one deadline between every side
     * (`skills/catalogs.ts`), so the time the sides take cannot grow with their number.
     */
    signal: AbortSignal;
  }): Promise<{ items: Item[]; skipped: number; fields: Partial<Page> }>;
}

export function pagedCatalog<
  K extends PagedCatalogKind,
  Item extends { id: string },
  Page extends PageFields = Record<never, never>,
>(spec: {
  kind: K;
  metadataKey: string;
  assertionType: string;
  assertionPurpose: string;
  /**
   * One item. Fields Weldall does not know should be ignored and not stored (no strict object), so
   * a resource can add fields without its items being left out.
   */
  item: z.ZodType<Item>;
  /**
   * Optional fields of a page besides the items, added to version 1 of the format: a resource that
   * predates one leaves it out. Part of the envelope: a malformed value fails the page.
   */
  pageFields?: { [F in keyof Page]: z.ZodType<Page[F]> };
  /**
   * What a top-level field of a page that Weldall does not know does: `refuse` fails the page,
   * `ignore` drops it (not stored, not passed on), so the resource can add one before Weldall
   * knows it. Known fields are checked the same way in both.
   */
  unknownPageFields: "refuse" | "ignore";
}): PagedCatalog<K, Item, Page> {
  const { kind, item } = spec;
  const fieldSchemas: Record<string, z.ZodType> = spec.pageFields ?? {};
  const fieldNames = Object.keys(fieldSchemas);
  const envelope = spec.unknownPageFields === "ignore" ? z.object : z.strictObject;
  const pageSchema = envelope({
    schemaVersion: z.literal(PAGED_CATALOG_SCHEMA_VERSION),
    resource: z.string(),
    [kind]: z.array(z.unknown()).max(MAX_PAGE_ITEMS),
    nextCursor: z.string().min(1).max(200).optional(),
    ...Object.fromEntries(fieldNames.map((name) => [name, fieldSchemas[name]!.optional()])),
  });
  const fail = (category: PagedCatalogFailureCategory<K>) => new PagedCatalogError<K>(category);

  const parsePage: PagedCatalog<K, Item, Page>["parsePage"] = (value, expectedResource) => {
    const page = pageSchema.parse(value) as {
      resource: string;
      nextCursor?: string;
    } & Record<K, unknown[]> &
      Record<string, unknown>;
    if (page.resource !== expectedResource)
      throw new TypeError(`${kind} catalog resource mismatch`);
    const items: Item[] = [];
    let skipped = 0;
    for (const candidate of page[kind]) {
      const parsed = item.safeParse(candidate);
      if (parsed.success) items.push(parsed.data);
      else skipped += 1;
    }
    const fields = Object.fromEntries(
      fieldNames.filter((name) => page[name] !== undefined).map((name) => [name, page[name]]),
    ) as Partial<Page>;
    return { items, skipped, nextCursor: page.nextCursor, fields };
  };

  return {
    kind,
    metadataKey: spec.metadataKey,
    assertionType: spec.assertionType,
    assertionPurpose: spec.assertionPurpose,
    parsePage,
    async fetch({ resourceIdentifier, endpoint, fetcher, now, readJson, signal }) {
      const issuedAt = Math.floor(now.getTime() / 1_000);
      const items = new Map<string, Item>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      let bytes = 0;
      let skipped = 0;
      let fields: Partial<Page> | undefined;
      for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber += 1) {
        // One assertion per page: the resource accepts each only once.
        const assertion = await signWeldallJwt(
          {
            iss: WELDALL_ISSUER,
            sub: WELDALL_ISSUER,
            aud: endpoint,
            resource: resourceIdentifier,
            purpose: spec.assertionPurpose,
            iat: issuedAt,
            exp: issuedAt + 60,
            jti: randomUUID(),
          },
          spec.assertionType,
        );
        const url = new URL(endpoint);
        if (cursor !== undefined) url.searchParams.set("cursor", cursor);
        let response: Response;
        try {
          response = await fetcher(url.toString(), {
            redirect: "error",
            signal,
            headers: { accept: "application/json", authorization: `Bearer ${assertion}` },
          });
        } catch {
          throw fail(`${kind}_unavailable`);
        }
        if (response.status === 401 || response.status === 403) throw fail(`${kind}_unauthorized`);
        if (!response.ok) throw fail(`${kind}_unavailable`);
        let page: ReturnType<typeof parsePage>;
        try {
          const body = await readJson(response, PAGE_LIMIT_BYTES);
          bytes += JSON.stringify(body).length;
          page = parsePage(body, resourceIdentifier);
        } catch {
          throw fail(`${kind}_invalid`);
        }
        skipped += page.skipped;
        if (fields === undefined) fields = page.fields;
        else
          for (const name of fieldNames)
            if (
              JSON.stringify(fields[name as keyof Page]) !==
              JSON.stringify(page.fields[name as keyof Page])
            )
              delete fields[name as keyof Page];
        for (const entry of page.items) {
          if (items.has(entry.id)) throw fail(`${kind}_invalid`);
          items.set(entry.id, entry);
        }
        if (items.size > MAX_ITEMS || bytes > MAX_TOTAL_BYTES) throw fail(`${kind}_invalid`);
        if (page.nextCursor === undefined) {
          if (items.size === 0 && skipped > 0) throw fail(`${kind}_all_invalid`);
          return { items: [...items.values()], skipped, fields };
        }
        // A cursor that repeats would loop until the page limit.
        if (cursors.has(page.nextCursor)) throw fail(`${kind}_invalid`);
        cursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }
      throw fail(`${kind}_invalid`);
    },
  };
}
