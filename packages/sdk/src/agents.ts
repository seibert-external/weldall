import { z } from "zod";

/**
 * Agent discovery: a resource publishes the agents people shared through it, and Weldall reads
 * them with a short-lived signed assertion, as it reads the skill catalog. Unlike the skill
 * catalog the answer is paged (`?cursor=<nextCursor>`), because agents are made by people and
 * have no natural upper bound.
 *
 * This module holds the contracts both sides share: the catalog a resource publishes
 * (`agentCatalogPageSchema`, `publishedAgentSchema`), the resource metadata that announces it, and
 * the answer of Weldall's `GET /api/me/agents` (`agentListSchema`) that clients read.
 */
export const AGENT_CATALOG_SCHEMA_VERSION = 1 as const;
export const AGENT_CATALOG_PATH = "/.well-known/weldall-agents" as const;
/** Resource metadata: the endpoint Weldall reads the agent catalog from. */
export const AGENT_CATALOG_METADATA_KEY = "weldall_agents_endpoint" as const;
/**
 * Resource metadata, optional: the API people's clients use to keep and share agents at the
 * resource, `{ endpoint, scope }`. Weldall passes it on, so a client is not configured with a
 * resource's address.
 */
export const AGENT_API_METADATA_KEY = "weldall_agents_api" as const;
export const AGENT_ASSERTION_TYPE = "weldall-agents+jwt" as const;
/**
 * The `purpose` claim of the assertion Weldall signs to read an agent catalog. It is a JWT claim
 * that says what the assertion is for, not an OAuth scope: nobody is granted it, it is never
 * requested or consented to, and it has no `namespace:permission` entry in Weldall.
 */
export const AGENT_ASSERTION_PURPOSE = "agents:read" as const;
export const AGENT_CATALOG_PAGE_AGENT_LIMIT = 500 as const;
export const AGENT_CATALOG_PAGE_BYTE_LIMIT = 2_097_152 as const;

const GLOBAL_SCOPE = /^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/;
/** The largest value Weldall stores for `revision` and `config.version`. */
const INT4_MAX = 2_147_483_647;

/**
 * One agent as a resource publishes it. Fields Weldall does not know are ignored and not stored,
 * so a resource can add fields without its agents being left out; the known fields are checked
 * strictly.
 */
export const publishedAgentSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: z.string().min(1).max(200),
  description: z.string().max(1_000),
  /** Weldall user id of the person who shared the agent. */
  owner: z.string().min(1).max(200),
  /**
   * The audience: holding any one of these scopes is enough to use the agent. A scope here says
   * who the agent is shared with; it grants nobody a permission.
   */
  scopes: z
    .array(z.string().max(200).regex(GLOBAL_SCOPE))
    .max(100)
    .refine((scopes) => new Set(scopes).size === scopes.length, "scopes must be unique"),
  config: z.object({
    format: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),
    version: z.number().int().min(1).max(INT4_MAX),
    /**
     * Weldall passes the definition on without reading it. A client must check `format`,
     * `version` and the definition itself before it uses an agent, and refuse what it does not
     * know.
     */
    definition: z.record(z.string(), z.unknown()),
  }),
  revision: z.number().int().min(1).max(INT4_MAX),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** The agent's re-verification date at the resource. */
  expiresAt: z.iso.datetime(),
});
export type PublishedAgent = z.output<typeof publishedAgentSchema>;

/**
 * One page of a catalog. The envelope is checked strictly; the agents in it are checked one by
 * one with `publishedAgentSchema`, so that a reader can leave out a broken agent and keep the
 * others.
 */
export const agentCatalogPageSchema = z.strictObject({
  schemaVersion: z.literal(AGENT_CATALOG_SCHEMA_VERSION),
  resource: z.string(),
  agents: z.array(z.unknown()).max(AGENT_CATALOG_PAGE_AGENT_LIMIT),
  nextCursor: z.string().min(1).max(200).optional(),
});
export type AgentCatalogPage = Omit<z.output<typeof agentCatalogPageSchema>, "agents"> & {
  agents: PublishedAgent[];
};

/** The value of `weldall_agents_api` in the resource metadata. */
export const agentApiSchema = z.strictObject({
  endpoint: z.string().max(2_000),
  /** The resource's own scope a client requests for the API. */
  scope: z.string().max(200).regex(GLOBAL_SCOPE),
});
export type AgentApi = z.output<typeof agentApiSchema>;

/**
 * Reads one catalog page: throws when the page as a whole is malformed or belongs to another
 * resource; an agent that fails validation is left out and counted in `skipped`.
 */
export function parseAgentCatalogPage(
  value: unknown,
  expectedResource?: string,
): { agents: PublishedAgent[]; skipped: number; nextCursor: string | undefined } {
  const page = agentCatalogPageSchema.parse(value);
  if (expectedResource !== undefined && page.resource !== expectedResource)
    throw new TypeError("agent catalog resource mismatch");
  const agents: PublishedAgent[] = [];
  let skipped = 0;
  for (const candidate of page.agents) {
    const parsed = publishedAgentSchema.safeParse(candidate);
    if (parsed.success) agents.push(parsed.data);
    else skipped += 1;
  }
  return { agents, skipped, nextCursor: page.nextCursor };
}

/** What a resource hands the SDK for one page of its agent catalog. */
export interface AgentPage {
  agents: readonly PublishedAgent[];
  /** Present while more agents follow; Weldall sends it back as `?cursor=`. */
  nextCursor?: string | undefined;
}

/**
 * How a resource publishes its agents. `load` answers one page, at most 500 agents and 2 MiB of
 * JSON; `cursor` is undefined for the first page and otherwise the `nextCursor` of the page
 * before. It receives no employee identity: every agent is published with its owner and
 * audience, and Weldall decides who sees it.
 */
export type AgentProvider = {
  load: (page: { cursor: string | undefined }) => AgentPage | Promise<AgentPage>;
  /** Announced as `weldall_agents_api`: where clients keep and share agents at this resource. */
  api?: AgentApi;
};

/**
 * Builds the page a resource answers with. The envelope and its size are checked here. The
 * agents are not: Weldall checks each one, leaves out those that fail and reports their number to
 * administrators, so one broken agent does not take the catalog offline.
 */
export async function loadAgentCatalogPage(
  provider: AgentProvider,
  resource: string,
  cursor: string | undefined,
): Promise<AgentCatalogPage> {
  const loaded = await provider.load({ cursor });
  const page = {
    schemaVersion: AGENT_CATALOG_SCHEMA_VERSION,
    resource,
    agents: [...loaded.agents],
    ...(loaded.nextCursor === undefined ? {} : { nextCursor: loaded.nextCursor }),
  };
  const encoded = JSON.stringify(page);
  if (new TextEncoder().encode(encoded).byteLength > AGENT_CATALOG_PAGE_BYTE_LIMIT)
    throw new TypeError("agent catalog page exceeds 2 MiB");
  agentCatalogPageSchema.parse(JSON.parse(encoded));
  return page;
}

/**
 * The answer of Weldall's `GET /api/me/agents`: the shared agents the signed-in person may use,
 * which are their own and those shared with a scope they hold. A server that predates agent
 * discovery answers 404. Fields a newer server adds are accepted and ignored.
 */
export const agentSummarySchema = z.object({
  /** `<resource key>.<id at the resource>`. */
  id: z.string(),
  /** The id at the resource, for changing or deleting an own agent there. */
  sourceId: z.string(),
  name: z.string(),
  description: z.string(),
  /** True when the person asking shared this agent. */
  own: z.boolean(),
  /** Display name of the person who shared it; null when Weldall does not know them (any more). */
  ownerName: z.string().nullable(),
  /** The audience: holders of any one of these scopes may use the agent. */
  scopes: z.array(z.string()),
  /** Passed on as the resource published it; see `publishedAgentSchema`. */
  config: z.object({ format: z.string(), version: z.number(), definition: z.unknown() }),
  revision: z.number(),
  /** When the agent was created and last changed at the resource, as it reports them. */
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
  /** Past its re-verification date at the resource. Flagged only; the client decides what to do. */
  expired: z.boolean(),
  source: z.object({ type: z.string(), key: z.string(), name: z.string() }),
});
export type AgentSummary = z.output<typeof agentSummarySchema>;

/** A catalog issue, sent to administrators only. `count` comes with `agents_skipped`. */
export const agentWarningSchema = z.object({
  source: z.string(),
  code: z.string(),
  count: z.number().optional(),
});
export type AgentWarning = z.output<typeof agentWarningSchema>;

/**
 * A resource that keeps agents for people: where a client stores and shares them. Listed for
 * every signed-in person; `allowed` says whether this person holds the scope the resource asks
 * for.
 */
export const agentRegistrySchema = z.object({
  key: z.string(),
  name: z.string(),
  /** The agents API, e.g. `https://registry.example.com/api/agents`. */
  endpoint: z.string(),
  /** The scope to request for it. */
  scope: z.string(),
  allowed: z.boolean(),
});
export type AgentRegistry = z.output<typeof agentRegistrySchema>;

/**
 * An audience the person can pick when sharing an agent: a scope they hold themselves and a
 * registry can check. Choosing it makes the agent visible to that scope's holders. Nothing is
 * delegated: sharing gives nobody a permission, and the list is only what a client offers to
 * choose from. The resource that stores the agent has to check the audience itself when it saves
 * one. A registry's own scope (`AgentRegistry.scope`) is an audience too (everyone who may use
 * that registry), but it is not repeated here: a client finds it in `registries`.
 */
export const agentAudienceScopeSchema = z.object({
  key: z.string(),
  description: z.string(),
});
export type AgentAudienceScope = z.output<typeof agentAudienceScopeSchema>;

export const agentListSchema = z.object({
  items: z.array(agentSummarySchema),
  warnings: z.array(agentWarningSchema),
  registries: z.array(agentRegistrySchema),
  /** The audiences the person can share an agent with; see `agentAudienceScopeSchema`. */
  shareableScopes: z.array(agentAudienceScopeSchema),
});
export type AgentList = z.output<typeof agentListSchema>;
