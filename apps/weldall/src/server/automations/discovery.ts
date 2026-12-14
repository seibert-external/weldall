import { z } from "zod";
import type { CatalogSide } from "../discovery/catalog-sides";
import { httpsUrl, itemFields, pagedCatalog, singleLine } from "../discovery/paged-catalog";

/**
 * Automation discovery: a resource an administrator switched it on for
 * (`automationDiscoveryEnabled`) publishes the valid automation files of its repository. Its
 * resource metadata names the endpoint (`weldall_automations_endpoint`); Weldall reads it page by
 * page as every paged catalog (`discovery/paged-catalog.ts`) and keeps a read-only copy as one side
 * of the resource's catalog (`discovery/catalog-sides.ts`). Weldall only shows them; it runs none.
 */
const AUTOMATION_CATALOG_METADATA_KEY = "weldall_automations_endpoint" as const;
const AUTOMATION_ASSERTION_TYPE = "weldall-automations+jwt" as const;
const AUTOMATION_ASSERTION_PURPOSE = "automations:read" as const;

/**
 * Fields Weldall does not know are ignored and not stored, as for apps; the known fields are
 * checked strictly.
 */
const publishedAutomationSchema = z.object({
  /** `<namespace>/<name>`, the form the resource sends; Weldall's id is `<resource key>.<id>`. */
  id: z
    .string()
    .regex(
      /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/,
    ),
  /** One line of at most 200 characters, the limit of the automation format. */
  title: singleLine(200),
  /** The email address written in the file. */
  owner: z.string().email().max(320),
  /** Holding any one of these is enough to see the automation. */
  scopes: itemFields.scopes,
  schedule: z.object({ cron: singleLine(200), timezone: singleLine(100) }),
  repository: z.object({ name: singleLine(200), url: httpsUrl }),
});
export type PublishedAutomation = z.output<typeof publishedAutomationSchema>;

export const automationCatalog = pagedCatalog<"automations", PublishedAutomation>({
  kind: "automations",
  metadataKey: AUTOMATION_CATALOG_METADATA_KEY,
  assertionType: AUTOMATION_ASSERTION_TYPE,
  assertionPurpose: AUTOMATION_ASSERTION_PURPOSE,
  item: publishedAutomationSchema,
  // As for apps: a page field Weldall does not know is ignored, so the resource can add one first.
  unknownPageFields: "ignore",
});

/** The automation side of a refresh; it takes nothing from the metadata besides its endpoint. */
export const automationSide: CatalogSide<"automations", PublishedAutomation> = {
  kind: "automations",
  catalog: automationCatalog,
  remove: (tx, catalogId) => tx.discoveredAutomation.deleteMany({ where: { catalogId } }),
  insert: (tx, catalogId, resourceKey, automations) =>
    tx.discoveredAutomation.createMany({
      data: automations.map((automation) => ({
        catalogId,
        localId: automation.id,
        canonicalId: `${resourceKey}.${automation.id}`,
        title: automation.title,
        ownerEmail: automation.owner,
        scopes: automation.scopes,
        cron: automation.schedule.cron,
        timezone: automation.schedule.timezone,
        repositoryName: automation.repository.name,
        repositoryUrl: automation.repository.url,
      })),
    }),
};
