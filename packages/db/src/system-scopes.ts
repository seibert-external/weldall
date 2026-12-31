import type { Prisma } from "@prisma/client";

export const ADMIN_SCOPE_KEY = "weldall:administer";
export const LOGIN_SCOPE_KEY = "weldall:login";
export const MCP_SCOPE_KEY = "weldall:mcp";
export const IAC_SCOPE_KEY = "weldall:iac";
export const SUBJECT_SCOPES_CHECK_SCOPE_KEY = "weldall:subject-scopes-check";
export const STATISTICS_SCOPE_KEY = "weldall:statistics";
export const AUDIT_SCOPE_KEY = "weldall:audit";
export const AUTOMATIONS_SCOPE_KEY = "weldall:automations";
export const GROUPS_LIST_SCOPE_KEY = "weldall:groups-list";
export const GROUPS_CHECK_SCOPE_KEY = "weldall:groups-check";
/** For machines that run agents. It gives no right of its own: each agent needs a delegation. */
export const DELEGATIONS_SCOPE_KEY = "weldall:delegations";
/** For people who may let agents act for them. */
export const DELEGATE_SCOPE_KEY = "weldall:delegate";

export const MACHINE_ONLY_SYSTEM_SCOPE_KEYS = [
  IAC_SCOPE_KEY,
  MCP_SCOPE_KEY,
  SUBJECT_SCOPES_CHECK_SCOPE_KEY,
  AUTOMATIONS_SCOPE_KEY,
  GROUPS_LIST_SCOPE_KEY,
  GROUPS_CHECK_SCOPE_KEY,
  DELEGATIONS_SCOPE_KEY,
] as const;

export function isMachineOnlySystemScope(key: string): boolean {
  return (MACHINE_ONLY_SYSTEM_SCOPE_KEYS as readonly string[]).includes(key);
}

export const SYSTEM_SCOPE_DEFINITIONS = [
  {
    id: "scope-weldall-mcp",
    key: MCP_SCOPE_KEY,
    description: "Use shared Weldall MCP connections.",
  },
  {
    id: "scope-weldall-administer",
    key: ADMIN_SCOPE_KEY,
    description: "Administer Weldall scopes and assignments.",
  },
  {
    id: "scope-weldall-login",
    key: LOGIN_SCOPE_KEY,
    description: "Authenticate and use the Weldall CLI with this server.",
  },
  {
    id: "scope-weldall-iac",
    key: IAC_SCOPE_KEY,
    description: "Plan and apply Weldall infrastructure configuration.",
  },
  {
    id: "scope-weldall-subject-scopes-check",
    key: SUBJECT_SCOPES_CHECK_SCOPE_KEY,
    description: "Check user scopes supported by an allowed downstream resource.",
  },
  {
    id: "scope-weldall-statistics",
    key: STATISTICS_SCOPE_KEY,
    description: "View org-wide Weldall usage statistics.",
  },
  {
    id: "scope-weldall-audit",
    key: AUDIT_SCOPE_KEY,
    description: "Read the Weldall audit log.",
  },
  {
    id: "scope-weldall-automations",
    key: AUTOMATIONS_SCOPE_KEY,
    description: "Run automations on connections that people lease to this machine.",
  },
  {
    id: "scope-weldall-groups-list",
    key: GROUPS_LIST_SCOPE_KEY,
    description: "Search group names and IDs of the connected group providers.",
  },
  {
    id: "scope-weldall-groups-check",
    key: GROUPS_CHECK_SCOPE_KEY,
    description: "Check whether a person is a member of given directory groups.",
  },
  {
    id: "scope-weldall-delegations",
    key: DELEGATIONS_SCOPE_KEY,
    description: "Run agents that people allow to act for them.",
  },
  {
    id: "scope-weldall-delegate",
    key: DELEGATE_SCOPE_KEY,
    description: "Allow agents to act in your name.",
  },
] as const;

export async function ensureSystemScopes(
  prisma: Prisma.TransactionClient,
  actor: string,
): Promise<void> {
  for (const definition of SYSTEM_SCOPE_DEFINITIONS) {
    const existing = await prisma.scope.findUnique({ where: { key: definition.key } });
    if (existing && (existing.id !== definition.id || !existing.isSystem)) {
      throw new Error(`System scope collision for ${definition.key}.`);
    }
    const scope = await prisma.scope.upsert({
      where: { key: definition.key },
      create: {
        ...definition,
        isSystem: true,
        createdBy: actor,
        updatedBy: actor,
      },
      update: { updatedBy: actor },
    });
    if (scope.id !== definition.id || !scope.isSystem) {
      throw new Error(`System scope collision for ${definition.key}.`);
    }
  }
}
