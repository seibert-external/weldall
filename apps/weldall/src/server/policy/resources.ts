import { db, Prisma, SUBJECT_SCOPES_CHECK_SCOPE_KEY } from "@weldall/db";
import { modelAccessFromModelKey, type ResourceRegistryEntry } from "@weldall/sdk";
import { lockConfigurationChanges } from "../domain/configuration";
import {
  providerMembershipFor,
  storedProviderSelect,
  type InactiveAccount,
} from "../group-providers/memberships";
import { logger } from "../observability/logger";
import { normalizePolicyEmail, policyEmailSchema } from "./email";
import { modelAccessProblem } from "./model-access";
import { policyEmailFor, type PersonIdentity } from "./person-identity";
import { scopeKeySchema, type ScopeKey } from "./scope-key";
import { isProtectedSystemScope } from "./system-scopes";
import {
  clientPolicySchema,
  defaultClientPolicySchema,
  mergeClientPolicies,
  type DefaultClientPolicy,
  type MergedClientPolicy,
} from "./client-policy";

const SYSTEM_SCOPE_PREFIX = "weldall:";

const sortedUnique = <T extends string>(values: T[]): T[] => [...new Set(values)].sort();

interface ResolvedProviderMembership {
  providerId: string;
  providerVersion: number;
  groupIds: string[];
}

export type EffectiveScopeAssignment =
  | { type: "email"; id: string; email: string }
  | {
      type: "group";
      id: string;
      providerId: string;
      providerKey: string;
      providerName: string;
      groupId: string;
    };

export interface EffectiveScopeGrant {
  key: ScopeKey;
  assignments: EffectiveScopeAssignment[];
}

export interface EffectiveScopeAccess {
  effectiveScopes: EffectiveScopeGrant[];
  unavailableGroupProviders: { id: string; key: string; name: string }[];
}

interface ProviderMembershipResolution {
  memberships: ResolvedProviderMembership[];
  resolvedGroupProviders: { id: string; version: number }[];
  unavailableGroupProviders: EffectiveScopeAccess["unavailableGroupProviders"];
  /** What each provider that answered says about the account; `inactive` only for `whileAway`. */
  accounts: Map<string, "active" | "unknown" | InactiveAccount>;
}

export async function effectiveScopeAccessFor(email: string): Promise<EffectiveScopeAccess> {
  const normalizedEmail = normalizePolicyEmail(email);
  const resolution = await resolveProviderMemberships(normalizedEmail);
  const effectiveScopes = await db.$transaction(
    (tx) => loadEffectiveScopeGrants(tx, normalizedEmail, resolution.memberships),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return {
    effectiveScopes,
    unavailableGroupProviders: resolution.unavailableGroupProviders,
  };
}

export interface EffectiveClientPolicy {
  /** `instructions` holds only the group instructions; the organization appendix is separate. */
  policy: MergedClientPolicy;
  updatedAt: Date | null;
  unavailableGroupProviders: EffectiveScopeAccess["unavailableGroupProviders"];
}

export async function effectivePolicyFor(email: string): Promise<EffectiveClientPolicy> {
  const normalizedEmail = normalizePolicyEmail(email);
  const resolution = await resolveProviderMemberships(normalizedEmail);
  const filters = groupAssignmentFilters(resolution.memberships);
  const [settings, assignments] = await db.$transaction(
    (tx) =>
      Promise.all([
        tx.cliSettings.findUnique({
          where: { id: "default" },
          select: { policy: true, updatedAt: true },
        }),
        filters.length
          ? tx.groupScopeAssignment.findMany({
              where: { OR: filters, policy: { not: Prisma.DbNull } },
              orderBy: [{ provider: { key: "asc" } }, { groupId: "asc" }],
              select: { id: true, policy: true, updatedAt: true },
            })
          : Promise.resolve([]),
      ]),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  // An invalid stored value is skipped and logged, never served. `updatedAt` is the latest
  // change among the values that contributed.
  const contributedAt: Date[] = [];
  let defaultPolicy: DefaultClientPolicy | null = null;
  if (settings?.policy != null) {
    const parsed = defaultClientPolicySchema.safeParse(settings.policy);
    if (parsed.success) {
      defaultPolicy = await withServableModelAccess(parsed.data);
      contributedAt.push(settings.updatedAt);
    } else logger.warn({ event: "client_policy.invalid_stored", setting: "cli" });
  }
  const groupPolicies = assignments.flatMap((assignment) => {
    const parsed = clientPolicySchema.safeParse(assignment.policy);
    if (!parsed.success) {
      logger.warn({ event: "client_policy.invalid_stored", assignmentId: assignment.id });
      return [];
    }
    contributedAt.push(assignment.updatedAt);
    return [parsed.data];
  });
  return {
    policy: mergeClientPolicies(defaultPolicy, groupPolicies),
    updatedAt: contributedAt.length
      ? new Date(Math.max(...contributedAt.map((date) => date.getTime())))
      : null,
    unavailableGroupProviders: resolution.unavailableGroupProviders,
  };
}

/**
 * The default policy with the model access clients may use: a stored `modelKey` is read as the
 * `modelAccess` it stands for, and a `modelAccess` whose key route no longer works (its resource
 * was deleted, say) is left out, so the rest of the policy still applies. A stored `modelKey` is
 * served as before either way: clients that read it never depended on a resource check.
 */
async function withServableModelAccess(policy: DefaultClientPolicy): Promise<DefaultClientPolicy> {
  const access =
    policy.modelAccess ?? (policy.modelKey && modelAccessFromModelKey(policy.modelKey));
  if (!access) return policy;
  const problem = await modelAccessProblem(db, access);
  if (problem) {
    logger.warn({ event: "client_policy.model_access_unavailable", problem });
    const { modelAccess: _dropped, ...rest } = policy;
    return rest;
  }
  return { ...policy, modelAccess: access };
}

export async function effectiveScopesFor(email: string): Promise<ScopeKey[]> {
  const normalizedEmail = normalizePolicyEmail(email);
  const { memberships } = await resolveProviderMemberships(normalizedEmail);
  return db.$transaction((tx) => loadEffectiveScopes(tx, normalizedEmail, memberships), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

/** Loads one live effective-scope snapshot and requires a protected system scope within it. */
export async function effectiveScopesRequiringSystemScopeFor({
  email,
  requiredSystemScope,
}: {
  email: string;
  requiredSystemScope: string;
}): Promise<ScopeKey[] | null> {
  const readScopes = await prepareEffectiveScopesRequiringSystemScopeFor({
    email,
    requiredSystemScope,
  });
  return db.$transaction(readScopes, {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

/** Resolve remote memberships before opening a transaction; read current grants on its connection. */
export async function prepareEffectiveScopesRequiringSystemScopeFor({
  email,
  requiredSystemScope,
}: {
  email: string;
  requiredSystemScope: string;
}) {
  const normalizedEmail = normalizePolicyEmail(email);
  const { memberships } = await resolveProviderMemberships(normalizedEmail);
  return async (tx: Prisma.TransactionClient): Promise<ScopeKey[] | null> => {
    const [scope, effectiveScopes] = await Promise.all([
      tx.scope.findUnique({
        where: { key: requiredSystemScope },
        select: { key: true, isSystem: true },
      }),
      loadEffectiveScopes(tx, normalizedEmail, memberships),
    ]);
    return isProtectedSystemScope(scope, requiredSystemScope) &&
      effectiveScopes.includes(scopeKeySchema.parse(requiredSystemScope))
      ? effectiveScopes
      : null;
  };
}

export async function hasEffectiveSystemScopeFor(
  email: string,
  scopeKey: string,
  transaction?: Prisma.TransactionClient,
): Promise<boolean> {
  const normalizedEmail = normalizePolicyEmail(email);
  const { memberships } = await resolveProviderMemberships(normalizedEmail, transaction);
  const check = async (tx: Prisma.TransactionClient) => {
    const [scope, effectiveScopes] = await Promise.all([
      tx.scope.findUnique({
        where: { key: scopeKey },
        select: { key: true, isSystem: true },
      }),
      loadEffectiveScopes(tx, normalizedEmail, memberships),
    ]);
    return (
      isProtectedSystemScope(scope, scopeKey) &&
      effectiveScopes.some((effectiveScope) => effectiveScope === scopeKey)
    );
  };
  return transaction
    ? check(transaction)
    : db.$transaction(check, {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });
}

export async function assignedScopesFor(email: string): Promise<ScopeKey[]> {
  return effectiveScopesFor(email);
}

export type SubjectScopeCheckErrorCode = "FORBIDDEN" | "NOT_FOUND" | "TEMPORARILY_UNAVAILABLE";

export class SubjectScopeCheckError extends Error {
  constructor(readonly code: SubjectScopeCheckErrorCode) {
    super(code);
    this.name = "SubjectScopeCheckError";
  }
}

/**
 * Which of the requested scopes Weldall would currently grant the person in a token. The machine
 * may only ask about scopes of its allowed resources. For an email it also names the verified
 * Weldall user of that address, or null without one, so a backend that stores people by `sub`
 * (an owner, say) can recognise them in a login that only gave it an address.
 */
export async function checkSubjectScopesForMachine(input: {
  clientId: string;
  keyId: string;
  keyThumbprint: string;
  identity: PersonIdentity;
  scopes: string[];
}): Promise<{ granted: ScopeKey[]; missing: ScopeKey[]; subject?: string | null }> {
  const requestedScopes = sortedUnique(input.scopes.map((scope) => scopeKeySchema.parse(scope)));
  const machine = await db.machineClient.findUnique({
    where: { clientId: input.clientId },
    include: {
      allowedResources: {
        where: { resource: { enabled: true } },
        include: {
          resource: {
            include: {
              scopes: {
                where: { scope: { key: { in: requestedScopes } } },
                select: { scope: { select: { key: true } } },
              },
            },
          },
        },
      },
    },
  });
  const queryableScopes = new Set(
    machine?.allowedResources.flatMap(({ resource }) =>
      resource.scopes.map(({ scope }) => scope.key),
    ) ?? [],
  );
  if (
    !machine?.enabled ||
    machine.deactivatedAt ||
    requestedScopes.some((scope) => !queryableScopes.has(scope))
  ) {
    throw new SubjectScopeCheckError("FORBIDDEN");
  }

  const normalizedEmail = await policyEmailFor(input.identity);
  if (!normalizedEmail) throw new SubjectScopeCheckError("NOT_FOUND");
  const resolution = await resolveProviderMemberships(normalizedEmail);
  return db.$transaction(async (tx) => {
    await lockConfigurationChanges(tx);
    // Only a subject check is about a known user row, so only that row is held still.
    if ("subject" in input.identity) {
      await lockSubjectEmail(tx, input.identity.subject, normalizedEmail);
    }
    const [effectiveGrants, authorizedMachine, emailUser] = await Promise.all([
      loadEffectiveScopeGrants(tx, normalizedEmail, resolution.memberships),
      tx.machineClient.findFirst({
        where: {
          clientId: input.clientId,
          enabled: true,
          deactivatedAt: null,
          keys: {
            some: {
              kid: input.keyId,
              thumbprint: input.keyThumbprint,
              revokedAt: null,
            },
          },
          allowedScopes: { some: { scope: { key: SUBJECT_SCOPES_CHECK_SCOPE_KEY } } },
        },
        select: {
          allowedResources: {
            where: { resource: { enabled: true } },
            select: {
              resource: {
                select: {
                  scopes: {
                    where: { scope: { key: { in: requestedScopes } } },
                    select: { scope: { select: { key: true } } },
                  },
                },
              },
            },
          },
        },
      }),
      "email" in input.identity
        ? tx.user.findUnique({
            where: { email: normalizedEmail },
            select: { id: true, emailVerified: true },
          })
        : null,
    ]);
    const stillQueryable = new Set(
      authorizedMachine?.allowedResources.flatMap(({ resource }) =>
        resource.scopes.map(({ scope }) => scope.key),
      ) ?? [],
    );
    if (!authorizedMachine || requestedScopes.some((scope) => !stillQueryable.has(scope))) {
      throw new SubjectScopeCheckError("FORBIDDEN");
    }
    const effective = new Set(effectiveGrants.map(({ key }) => key));
    const granted = requestedScopes.filter((scope) => effective.has(scope));
    const missing = requestedScopes.filter((scope) => !effective.has(scope));
    if (missing.length) {
      const resolvedProviderVersions = resolution.resolvedGroupProviders.map(({ id, version }) => ({
        id,
        version,
      }));
      const uncertainGrant = await tx.groupScopeGrant.findFirst({
        where: {
          scope: { key: { in: missing } },
          assignment: {
            provider: {
              enabled: true,
              ...(resolvedProviderVersions.length ? { NOT: { OR: resolvedProviderVersions } } : {}),
            },
          },
        },
        select: { id: true },
      });
      if (uncertainGrant) throw new SubjectScopeCheckError("TEMPORARILY_UNAVAILABLE");
    }
    if (!("email" in input.identity)) return { granted, missing };
    return { granted, missing, subject: emailUser?.emailVerified ? emailUser.id : null };
  });
}

export interface PersonRights {
  /** A directory reports the account as disabled, whatever is assigned to the address. */
  accountInactive: boolean;
  /** By the id of each group provider that answered: whether it knows the account as active. */
  directories: ReadonlyMap<string, boolean>;
  /**
   * The `scopes` that the person holds now, and which of the given ones they do not. While
   * `uncertain`, an enabled directory gave no current answer: it might grant what is missing or
   * report the account as disabled.
   */
  read(
    tx: Prisma.TransactionClient,
    scopeKeys: readonly string[],
  ): Promise<{ uncertain: boolean; scopes: ScopeKey[]; missing: string[] }>;
}

/**
 * The rights of a person who is away. Unlike an exchange, the answer keeps apart what the person
 * does not hold and what a directory could not tell. Asks the directories first, so that no
 * transaction waits for them, and also those that assign no scopes: they, too, know whether the
 * account still works.
 */
export async function preparePersonRights(email: string): Promise<PersonRights> {
  const normalizedEmail = normalizePolicyEmail(email);
  const { memberships, resolvedGroupProviders, accounts } = await resolveProviderMemberships(
    normalizedEmail,
    db,
    { whileAway: true },
  );
  return {
    accountInactive: [...accounts.values()].includes("disabled"),
    directories: new Map([...accounts].map(([id, account]) => [id, account === "active"])),
    async read(tx, scopeKeys) {
      const [effectiveScopes, systemScopes, unresolved] = await Promise.all([
        loadEffectiveScopes(tx, normalizedEmail, memberships),
        tx.scope.findMany({
          where: { key: { in: scopeKeys.filter((key) => key.startsWith(SYSTEM_SCOPE_PREFIX)) } },
          select: { key: true, isSystem: true },
        }),
        tx.groupProvider.findFirst({
          where: {
            enabled: true,
            ...(resolvedGroupProviders.length ? { NOT: { OR: resolvedGroupProviders } } : {}),
          },
          select: { id: true },
        }),
      ]);
      const effective = new Set<string>(effectiveScopes);
      const held = (key: string) =>
        effective.has(key) &&
        (!key.startsWith(SYSTEM_SCOPE_PREFIX) ||
          systemScopes.some((scope) => isProtectedSystemScope(scope, key)));
      return {
        uncertain: unresolved !== null,
        scopes: effectiveScopes,
        missing: scopeKeys.filter((key) => !held(key)),
      };
    },
  };
}

/** Keeps the subject's verified email unchanged until the transaction ends. */
async function lockSubjectEmail(
  tx: Prisma.TransactionClient,
  subject: string,
  normalizedEmail: string,
): Promise<void> {
  const currentUsers = await tx.$queryRaw<Array<{ email: string; emailVerified: boolean }>>`
    SELECT "email", "emailVerified"
    FROM "User"
    WHERE "id" = ${subject}
    FOR SHARE
  `;
  const currentUser = currentUsers[0];
  const currentEmail = policyEmailSchema.safeParse(currentUser?.email);
  if (
    currentUsers.length !== 1 ||
    !currentUser?.emailVerified ||
    !currentEmail.success ||
    currentEmail.data !== normalizedEmail
  ) {
    throw new SubjectScopeCheckError("NOT_FOUND");
  }
}

export async function resourceRegistryFor(email: string): Promise<ResourceRegistryEntry[]> {
  const normalizedEmail = normalizePolicyEmail(email);
  const { memberships } = await resolveProviderMemberships(normalizedEmail);
  return db.$transaction(
    async (tx) => {
      const [resources, assignedScopes] = await Promise.all([
        tx.downstreamResource.findMany({
          where: { enabled: true },
          orderBy: [{ name: "asc" }, { key: "asc" }],
          include: {
            requestPrefixes: { orderBy: { urlPrefix: "asc" } },
            scopes: { include: { scope: { select: { key: true } } } },
          },
        }),
        loadEffectiveScopes(tx, normalizedEmail, memberships),
      ]);
      const granted = new Set<string>(assignedScopes);
      return resources.map((resource) => {
        const supportedScopes = sortedUnique(
          resource.scopes.map(({ scope }) => scopeKeySchema.parse(scope.key)),
        );
        return {
          key: resource.key,
          name: resource.name,
          resourceIdentifier: resource.resourceIdentifier,
          authorizationServer: resource.authorizationServer,
          downstreamClientId: resource.downstreamClientId,
          requestPrefixes: resource.requestPrefixes.map((prefix) => prefix.urlPrefix),
          supportedScopes,
          grantedScopes: supportedScopes.filter((scope) => granted.has(scope)),
        };
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

export interface ExchangePolicy {
  resourceIdentifier: string;
  authorizationServer: string;
  downstreamClientId: string;
  supportedScopes: string[];
  grantedScopes: string[];
}

interface ExchangePolicyInput {
  email: string;
  resourceIdentifier: string;
  authorizationServer: string;
}

export async function exchangePolicyFor(
  input: ExchangePolicyInput,
): Promise<ExchangePolicy | null> {
  return (await loadExchangePolicy(input, { kind: "resource" })).policy;
}

export type SystemScopeRequiredExchange =
  { authorized: false } | { authorized: true; policy: ExchangePolicy | null };

export async function exchangePolicyRequiringSystemScopeFor(
  input: ExchangePolicyInput & { requiredSystemScope: string },
): Promise<SystemScopeRequiredExchange> {
  const result = await loadExchangePolicy(input, {
    kind: "required-system-scope",
    scopeKey: input.requiredSystemScope,
  });
  return result.authorized ? { authorized: true, policy: result.policy } : { authorized: false };
}

type ExchangePolicyRequirement =
  { kind: "resource" } | { kind: "required-system-scope"; scopeKey: string };

type LoadedExchangePolicy =
  | { kind: "resource"; policy: ExchangePolicy | null }
  | { kind: "required-system-scope"; authorized: boolean; policy: ExchangePolicy | null };

async function loadExchangePolicy(
  input: ExchangePolicyInput,
  requirement: { kind: "resource" },
): Promise<Extract<LoadedExchangePolicy, { kind: "resource" }>>;
async function loadExchangePolicy(
  input: ExchangePolicyInput,
  requirement: { kind: "required-system-scope"; scopeKey: string },
): Promise<Extract<LoadedExchangePolicy, { kind: "required-system-scope" }>>;
async function loadExchangePolicy(
  input: ExchangePolicyInput,
  requirement: ExchangePolicyRequirement,
): Promise<LoadedExchangePolicy> {
  const normalizedEmail = normalizePolicyEmail(input.email);
  // Remote membership resolution happens first. Current grants, provider versions, system-scope
  // metadata, and resource support are then read together so changes committed during the HTTP
  // calls win without resolving a provider twice for one exchange.
  const { memberships } = await resolveProviderMemberships(normalizedEmail);
  return db.$transaction(
    async (tx) => {
      const [resource, effectiveScopes, requiredScope] = await Promise.all([
        tx.downstreamResource.findFirst({
          where: {
            enabled: true,
            resourceIdentifier: input.resourceIdentifier,
            authorizationServer: input.authorizationServer,
          },
          include: { scopes: { include: { scope: { select: { key: true } } } } },
        }),
        loadEffectiveScopes(tx, normalizedEmail, memberships),
        requirement.kind === "required-system-scope"
          ? tx.scope.findUnique({
              where: { key: requirement.scopeKey },
              select: { key: true, isSystem: true },
            })
          : Promise.resolve(null),
      ]);
      const effective = new Set<string>(effectiveScopes);
      const policy = resource ? exchangePolicy(resource, effective) : null;
      if (requirement.kind === "resource") return { kind: requirement.kind, policy };
      return {
        kind: requirement.kind,
        authorized:
          isProtectedSystemScope(requiredScope, requirement.scopeKey) &&
          effective.has(requirement.scopeKey),
        policy,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

function exchangePolicy(
  resource: {
    resourceIdentifier: string;
    authorizationServer: string;
    downstreamClientId: string;
    scopes: { scope: { key: string } }[];
  },
  effectiveScopes: ReadonlySet<string>,
): ExchangePolicy {
  const supportedScopes = sortedUnique(
    resource.scopes.map(({ scope }) => scopeKeySchema.parse(scope.key)),
  );
  return {
    resourceIdentifier: resource.resourceIdentifier,
    authorizationServer: resource.authorizationServer,
    downstreamClientId: resource.downstreamClientId,
    supportedScopes,
    grantedScopes: supportedScopes.filter((scope) => effectiveScopes.has(scope)),
  };
}

/**
 * Asks the providers that assign scopes for the groups of the person. With `whileAway` it asks all
 * enabled ones, and an account that is inactive at one of them has no groups there.
 */
async function resolveProviderMemberships(
  normalizedEmail: string,
  transaction: Prisma.TransactionClient = db,
  { whileAway = false } = {},
): Promise<ProviderMembershipResolution> {
  const providers = await transaction.groupProvider.findMany({
    where: { enabled: true, ...(whileAway ? {} : { assignments: { some: {} } }) },
    orderBy: { key: "asc" },
    select: storedProviderSelect,
  });
  const memberships: ResolvedProviderMembership[] = [];
  const resolvedGroupProviders: ProviderMembershipResolution["resolvedGroupProviders"] = [];
  const unavailableGroupProviders: EffectiveScopeAccess["unavailableGroupProviders"] = [];
  const accounts: ProviderMembershipResolution["accounts"] = new Map();

  // Sequential provider resolution is an intentionally conservative concurrency bound.
  for (const provider of providers) {
    const membership = await providerMembershipFor(provider, normalizedEmail, {
      inactiveAccountHasNoGroups: whileAway,
    });
    if (!membership.ok) {
      unavailableGroupProviders.push({ id: provider.id, key: provider.key, name: provider.name });
      continue;
    }
    accounts.set(provider.id, membership.inactive ?? (membership.groupIds ? "active" : "unknown"));
    if (membership.groupIds) {
      memberships.push({
        providerId: provider.id,
        providerVersion: provider.version,
        groupIds: membership.groupIds,
      });
    }
    resolvedGroupProviders.push({ id: provider.id, version: provider.version });
  }

  return { memberships, resolvedGroupProviders, unavailableGroupProviders, accounts };
}

async function loadEffectiveScopeGrants(
  tx: Prisma.TransactionClient,
  normalizedEmail: string,
  memberships: ResolvedProviderMembership[],
): Promise<EffectiveScopeGrant[]> {
  const assignmentFilters = groupAssignmentFilters(memberships);
  const [directGrants, groupGrants] = await Promise.all([
    tx.emailScopeGrant.findMany({
      where: { assignment: { normalizedEmail } },
      select: {
        assignment: { select: { id: true, normalizedEmail: true } },
        scope: { select: { key: true } },
      },
    }),
    assignmentFilters.length
      ? tx.groupScopeGrant.findMany({
          where: { assignment: { is: { OR: assignmentFilters } } },
          select: {
            assignment: {
              select: {
                id: true,
                groupId: true,
                provider: { select: { id: true, key: true, name: true } },
              },
            },
            scope: { select: { key: true } },
          },
        })
      : Promise.resolve([]),
  ]);
  const byScope = new Map<ScopeKey, Map<string, EffectiveScopeAssignment>>();
  const add = (scopeKey: string, assignment: EffectiveScopeAssignment) => {
    const key = scopeKeySchema.parse(scopeKey);
    const assignments = byScope.get(key) ?? new Map<string, EffectiveScopeAssignment>();
    assignments.set(`${assignment.type}:${assignment.id}`, assignment);
    byScope.set(key, assignments);
  };
  for (const grant of directGrants) {
    add(grant.scope.key, {
      type: "email",
      id: grant.assignment.id,
      email: grant.assignment.normalizedEmail,
    });
  }
  for (const grant of groupGrants) {
    add(grant.scope.key, {
      type: "group",
      id: grant.assignment.id,
      providerId: grant.assignment.provider.id,
      providerKey: grant.assignment.provider.key,
      providerName: grant.assignment.provider.name,
      groupId: grant.assignment.groupId,
    });
  }
  return [...byScope.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, assignments]) => ({
      key,
      assignments: [...assignments.values()].sort(compareEffectiveAssignments),
    }));
}

function compareEffectiveAssignments(
  left: EffectiveScopeAssignment,
  right: EffectiveScopeAssignment,
): number {
  const leftKey =
    left.type === "email"
      ? `0:${left.email}:${left.id}`
      : `1:${left.providerKey}:${left.groupId}:${left.id}`;
  const rightKey =
    right.type === "email"
      ? `0:${right.email}:${right.id}`
      : `1:${right.providerKey}:${right.groupId}:${right.id}`;
  return leftKey.localeCompare(rightKey);
}

function groupAssignmentFilters(
  memberships: ResolvedProviderMembership[],
): Prisma.GroupScopeAssignmentWhereInput[] {
  return memberships
    .filter(({ groupIds }) => groupIds.length > 0)
    .map(({ providerId, providerVersion, groupIds }) => ({
      providerId,
      groupId: { in: groupIds },
      provider: { enabled: true, version: providerVersion },
    }));
}

async function loadEffectiveScopes(
  tx: Prisma.TransactionClient,
  normalizedEmail: string,
  memberships: ResolvedProviderMembership[],
): Promise<ScopeKey[]> {
  const assignmentFilters = groupAssignmentFilters(memberships);
  const [directGrants, groupGrants] = await Promise.all([
    tx.emailScopeGrant.findMany({
      where: { assignment: { normalizedEmail } },
      select: { scope: { select: { key: true } } },
    }),
    assignmentFilters.length
      ? tx.groupScopeGrant.findMany({
          where: { assignment: { is: { OR: assignmentFilters } } },
          select: { scope: { select: { key: true } } },
        })
      : Promise.resolve([]),
  ]);
  return sortedUnique(
    [...directGrants, ...groupGrants].map(({ scope }) => scopeKeySchema.parse(scope.key)),
  );
}
