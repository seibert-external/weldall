import { db, DELEGATIONS_SCOPE_KEY, type Prisma } from "@weldall/db";
import type { AdminActor } from "../admin/service";
import { openScopes } from "./contracts";
import { endDelegation, haltOf, shownDelegation, type DelegationView } from "./lifecycle";
import { canReturn, statusFilters, statusOf, validUntil } from "./state";

/** A delegation as administrators see it: without the title, which can reveal private matters. */
export interface AdminDelegation extends Pick<
  DelegationView,
  | "id"
  | "status"
  | "endedBy"
  | "service"
  | "agentId"
  | "confirmedAt"
  | "expiresAt"
  | "endedAt"
  | "halted"
  | "canReturn"
> {
  person: { id: string; email: string };
  rights: { resource: { key: string; name: string }; scopes: string[] }[];
}

export interface DelegationFilters {
  page: number;
  pageSize: number;
  /** Part of the person's address. */
  person?: string | undefined;
  service?: string | undefined;
  resource?: string | undefined;
  scope?: string | undefined;
  status?: DelegationView["status"] | undefined;
}

/** The delegations of all people, the newest first. */
export async function listDelegationsForAdmin(
  input: DelegationFilters,
): Promise<{ items: AdminDelegation[]; total: number }> {
  const now = new Date();
  const person = input.person?.trim();
  const where: Prisma.AgentDelegationWhereInput = {
    ...(input.status ? (await statusFilters(db, now))[input.status] : {}),
    ...(person ? { owner: { email: { contains: person, mode: "insensitive" } } } : {}),
    ...(input.service ? { machineClient: { clientId: input.service } } : {}),
    ...(input.resource || input.scope
      ? {
          scopes: {
            some: {
              ...(input.resource ? { resource: { key: input.resource } } : {}),
              ...(input.scope ? { scope: { key: input.scope } } : {}),
            },
          },
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    db.agentDelegation.findMany({
      where,
      include: { ...shownDelegation, owner: { select: { id: true, email: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (input.page - 1) * input.pageSize,
      take: input.pageSize,
    }),
    db.agentDelegation.count({ where }),
  ]);
  return {
    total,
    items: rows.map((row) => {
      const rights = new Map<string, AdminDelegation["rights"][number]>();
      for (const { resource, scope } of row.scopes) {
        const right = rights.get(resource.key) ?? {
          resource: { key: resource.key, name: resource.name },
          scopes: [],
        };
        right.scopes.push(scope.key);
        rights.set(resource.key, right);
      }
      return {
        id: row.id,
        ...statusOf(row, now),
        person: row.owner,
        service: { clientId: row.machineClient.clientId, name: row.machineClient.name },
        agentId: row.agentId,
        rights: [...rights.values()]
          .map(({ resource, scopes }) => ({ resource, scopes: scopes.sort() }))
          .sort((left, right) => left.resource.name.localeCompare(right.resource.name)),
        confirmedAt: row.confirmedAt?.toISOString() ?? null,
        expiresAt: validUntil(row).toISOString(),
        endedAt: row.endedAt?.toISOString() ?? null,
        halted: haltOf(row),
        canReturn: canReturn(row, now),
      };
    }),
  };
}

/** Ends a delegation of any person. Administrators can end, but never allow for anyone. */
export async function endDelegationAsAdmin(
  { email, ...actor }: AdminActor,
  id: string,
): Promise<{ id: string }> {
  // The answer would name the title.
  await endDelegation({ ...actor, type: "user", ...(email ? { email } : {}) }, id, "ADMIN");
  return { id };
}

/** What administrators filter by and can halt: whatever agents may use now or a delegation names. */
export async function delegationFilterOptions(): Promise<{
  services: { clientId: string; name: string }[];
  resources: { key: string; name: string; scopes: string[] }[];
}> {
  const [services, resources] = await Promise.all([
    db.machineClient.findMany({
      where: {
        OR: [
          { allowedScopes: { some: { scope: { key: DELEGATIONS_SCOPE_KEY, isSystem: true } } } },
          { agentDelegations: { some: {} } },
        ],
      },
      select: { clientId: true, name: true },
      orderBy: [{ name: "asc" }, { clientId: "asc" }],
    }),
    db.downstreamResource.findMany({
      where: { OR: [{ delegationMaxDays: { not: null } }, { agentDelegations: { some: {} } }] },
      select: {
        key: true,
        name: true,
        delegationMaxDays: true,
        delegationServices: true,
        delegationFull: true,
        delegationNarrowedBy: true,
        scopes: { include: { scope: { select: { key: true, description: true } } } },
        agentDelegations: { distinct: ["scopeId"], select: { scope: { select: { key: true } } } },
      },
      orderBy: [{ name: "asc" }, { key: "asc" }],
    }),
  ]);
  return {
    services,
    resources: resources.map(({ key, name, agentDelegations, ...resource }) => ({
      key,
      name,
      scopes: [
        ...new Set([
          ...openScopes(resource).map((scope) => scope.key),
          ...agentDelegations.map(({ scope }) => scope.key),
        ]),
      ].sort(),
    })),
  };
}
