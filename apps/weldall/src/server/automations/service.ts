import { ADMIN_SCOPE_KEY, db } from "@weldall/db";
import {
  catalogSideStatus,
  openingScopes,
  sideOffered,
  sideStatusSelect,
  sideVisibility,
  type CatalogSideWarning,
} from "../discovery/catalog-sides";

/**
 * The automations a person may see: discovered automations (`discovery.ts`) for which they hold
 * any one of the automation's scopes. The owner in the file opens nothing by itself. Read-only:
 * Weldall shows what runs when and where its file is, and runs nothing.
 */
export interface VisibleAutomation {
  /** `<resource key>.<id at the resource>`. */
  id: string;
  /** The id at the resource. */
  sourceId: string;
  title: string;
  /** The email address written in the file. */
  owner: string;
  scopes: string[];
  schedule: { cron: string; timezone: string };
  repository: { name: string; url: string };
  source: { type: "resource"; key: string; name: string };
}

/** Shown to administrators only. */
type AutomationWarning = CatalogSideWarning<"automations">;

export interface VisibleAutomationsEnvelope {
  items: VisibleAutomation[];
  warnings: AutomationWarning[];
}

export async function listVisibleAutomations(user: {
  email: string;
}): Promise<VisibleAutomationsEnvelope> {
  const { grants, scopes } = await openingScopes(user.email);
  const opening = scopes.map((scope) => scope.key);
  const now = new Date();
  const resources = await db.downstreamResource.findMany({
    where: { enabled: true, automationDiscoveryEnabled: true },
    orderBy: { key: "asc" },
    select: {
      key: true,
      name: true,
      version: true,
      enabled: true,
      automationDiscoveryEnabled: true,
      discoveredCatalog: {
        select: {
          ...sideStatusSelect("automations"),
          automations: {
            where: { scopes: { hasSome: opening } },
            orderBy: [{ title: "asc" }, { canonicalId: "asc" }],
          },
        },
      },
    },
  });
  const canViewCatalogIssues = grants.has(ADMIN_SCOPE_KEY);
  const warnings: AutomationWarning[] = [];
  const items: VisibleAutomation[] = [];
  for (const resource of resources) {
    const catalog = resource.discoveredCatalog;
    const status = catalogSideStatus("automations", resource, catalog, now);
    const { shown, warnings: issues } = sideVisibility(
      "automations",
      resource.key,
      status,
      canViewCatalogIssues,
    );
    warnings.push(...issues);
    if (!catalog || !shown) continue;
    for (const automation of catalog.automations)
      items.push({
        id: automation.canonicalId,
        sourceId: automation.localId,
        title: automation.title,
        owner: automation.ownerEmail,
        scopes: automation.scopes,
        schedule: { cron: automation.cron, timezone: automation.timezone },
        repository: { name: automation.repositoryName, url: automation.repositoryUrl },
        source: { type: "resource", key: resource.key, name: resource.name },
      });
  }
  return {
    items: items.sort(
      (left, right) => left.title.localeCompare(right.title) || left.id.localeCompare(right.id),
    ),
    warnings,
  };
}

/**
 * True when an enabled resource has automation discovery switched on: only then can automations
 * come from anywhere, and the directory shows its Automations tab.
 */
export const automationsOffered = (): Promise<boolean> => sideOffered("automations");
