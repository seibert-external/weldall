import { type Prisma } from "@weldall/db";
import {
  AGENT_API_METADATA_KEY,
  AGENT_ASSERTION_PURPOSE,
  AGENT_ASSERTION_TYPE,
  AGENT_CATALOG_METADATA_KEY,
  agentApiSchema,
  publishedAgentSchema,
} from "@weldall/sdk";
import { z } from "zod";
import type { CatalogSide } from "../discovery/catalog-sides";
import { pagedCatalog, storableText } from "../discovery/paged-catalog";

/**
 * Agent discovery: a resource an administrator switched it on for (`agentDiscoveryEnabled`)
 * publishes the agents people shared through it. Its resource metadata names the endpoint
 * (`weldall_agents_endpoint`); Weldall reads it page by page as every paged catalog
 * (`discovery/paged-catalog.ts`) and keeps a copy as one side of the resource's catalog
 * (`discovery/catalog-sides.ts`). The catalog contract (page, agent, metadata keys, assertion
 * type and purpose) is shared with resources and lives in `@weldall/sdk` (`agents.ts`); this file
 * adds what only the reading side needs: what PostgreSQL can store, and how agents become rows.
 *
 * The assertion's `purpose` (`agents:read`) is a JWT claim, not an OAuth scope: it has no
 * `weldall:` prefix because it is never granted, requested or consented to.
 *
 * Discovery does not read an agent's `config.definition`: it checks only that it is an object and
 * passes it on with `format` and `version`, so a client can refuse what it does not know. (The
 * directory reads one format to show it, see `agentContent` in `service.ts`.)
 */
export { AGENT_API_METADATA_KEY, AGENT_CATALOG_METADATA_KEY } from "@weldall/sdk";

/** Deeper `config.definition` values are refused before they reach the JSON column. */
const MAX_DEFINITION_DEPTH = 64;

/** Every key and string in a JSON value is storable text, and it is at most `depth` levels deep. */
function storableJson(value: unknown, depth: number): boolean {
  if (typeof value === "string") return storableText(value);
  if (value === null || typeof value !== "object") return true;
  if (depth === 0) return false;
  if (Array.isArray(value)) return value.every((item) => storableJson(item, depth - 1));
  return Object.entries(value).every(
    ([entryKey, entry]) => storableText(entryKey) && storableJson(entry, depth - 1),
  );
}

/**
 * A published agent (the shared contract) that PostgreSQL can also store, with its dates read.
 * The id, scopes and format are already limited to storable characters by the contract.
 */
const storedAgentSchema = publishedAgentSchema
  .refine(
    (agent) =>
      storableText(agent.name) &&
      storableText(agent.description) &&
      storableText(agent.owner) &&
      storableJson(agent.config.definition, MAX_DEFINITION_DEPTH),
    "contains a value that cannot be stored",
  )
  .transform((agent) => ({
    ...agent,
    createdAt: new Date(agent.createdAt),
    updatedAt: new Date(agent.updatedAt),
    expiresAt: new Date(agent.expiresAt),
  }));
/** An agent as it is read from a resource and stored. */
export type DiscoveredAgentInput = z.output<typeof storedAgentSchema>;

export const agentCatalog = pagedCatalog({
  kind: "agents",
  metadataKey: AGENT_CATALOG_METADATA_KEY,
  assertionType: AGENT_ASSERTION_TYPE,
  assertionPurpose: AGENT_ASSERTION_PURPOSE,
  item: storedAgentSchema,
  // As shipped: a page with a field Weldall does not know fails. Unlike the app catalog, whose
  // reader came later and was made tolerant before it shipped (`apps/discovery.ts`).
  unknownPageFields: "refuse",
});

/**
 * One page: throws when the page as a whole is malformed; an agent that fails validation is left
 * out and counted in `skipped`.
 */
export function parseAgentCatalogPage(
  value: unknown,
  expectedResource: string,
): { agents: DiscoveredAgentInput[]; skipped: number; nextCursor: string | undefined } {
  const { items, ...page } = agentCatalog.parsePage(value, expectedResource);
  return { agents: items, ...page };
}

/**
 * The agents API as Weldall reads it: the shared contract's fields, with keys Weldall does not know
 * ignored (and not passed on), so a registry can add some.
 */
const agentApiReadSchema = z.object(agentApiSchema.shape);

/**
 * The agent side of a refresh. Besides the agents it takes the agents API from the metadata, when
 * the resource names one; metadata with a malformed one fails the agent side.
 */
export const agentSide: CatalogSide<"agents", DiscoveredAgentInput> = {
  kind: "agents",
  catalog: agentCatalog,
  metadata(metadata, endpoint) {
    const value = metadata[AGENT_API_METADATA_KEY];
    const api = value === undefined ? null : agentApiReadSchema.parse(value);
    return {
      agentApiEndpoint: api ? endpoint(api.endpoint) : null,
      agentApiScope: api?.scope ?? null,
    };
  },
  clearedMetadata: { agentApiEndpoint: null, agentApiScope: null },
  remove: (tx, catalogId) => tx.discoveredAgent.deleteMany({ where: { catalogId } }),
  insert: (tx, catalogId, resourceKey, agents) =>
    tx.discoveredAgent.createMany({
      data: agents.map((agent) => ({
        catalogId,
        localId: agent.id,
        canonicalId: `${resourceKey}.${agent.id}`,
        name: agent.name,
        description: agent.description,
        ownerId: agent.owner,
        scopes: agent.scopes,
        configFormat: agent.config.format,
        configVersion: agent.config.version,
        config: agent.config.definition as Prisma.InputJsonObject,
        revision: agent.revision,
        sourceCreatedAt: agent.createdAt,
        sourceUpdatedAt: agent.updatedAt,
        expiresAt: agent.expiresAt,
      })),
    }),
};
