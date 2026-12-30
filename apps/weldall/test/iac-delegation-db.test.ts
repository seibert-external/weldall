import { randomUUID } from "node:crypto";
import { db, ensureSystemScopes, IAC_SCOPE_KEY } from "@weldall/db";
import { generateEs256KeyPair } from "@weldall/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getResource, updateResource } from "../src/server/admin/service.js";
import { storedDelegation } from "../src/server/delegations/contracts.js";
import { parseDesiredState, type DesiredState } from "../src/server/iac/contracts.js";
import { applyIac, importIac, planIac, type IacActor } from "../src/server/iac/service.js";
import { createMachineClient } from "../src/server/machines/service.js";

const runId = randomUUID().replaceAll("-", "");
const prefix = `iacdelegation-${runId}`;
const admin = { id: `${prefix}-admin`, requestId: `${prefix}-setup` };
const service = `${prefix}-agent-runner`;
const read = `${prefix}:read`;
const list = `${prefix}:list`;
const says = "Read goals and activities of colleagues";
const open = {
  maxDays: 90,
  agentServices: [service],
  scopes: { [read]: { mode: "read", says } },
};
const full = { access: "full", maxDays: 90, agentServices: [service] };
let runner: IacActor;
let test = 0;

beforeAll(async () => {
  await ensureSystemScopes(db, admin.id);
  const key = await generateEs256KeyPair();
  const iac = await db.scope.findUniqueOrThrow({ where: { key: IAC_SCOPE_KEY } });
  const clientId = `${prefix}-runner`;
  await createMachineClient(
    {
      clientId,
      name: "Runner",
      key: { kid: "current", publicJwk: key.publicJwk },
      access: { resourceIds: [], scopeIds: [iac.id] },
    },
    admin,
  );
  runner = { clientId, keyId: "current", keyThumbprint: key.jkt, requestId: `${prefix}-apply` };
});

beforeEach(() => {
  test += 1;
});

afterAll(async () => {
  const workspace = { name: { startsWith: prefix } };
  await db.iacOperation.deleteMany({ where: { workspace } });
  await db.iacObjectBinding.deleteMany({ where: { workspace } });
  await db.iacWorkspace.deleteMany({ where: workspace });
  await db.machineClient.deleteMany({ where: { clientId: { startsWith: prefix } } });
  await db.downstreamResource.deleteMany({ where: { key: { startsWith: prefix } } });
  await db.connector.deleteMany({ where: { key: { startsWith: prefix } } });
  await db.scope.deleteMany({ where: { key: { startsWith: prefix } } });
  await db.user.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.auditEvent.deleteMany({
    where: { OR: [{ actorId: { startsWith: prefix } }, { requestId: { startsWith: prefix } }] },
  });
});

/** A workspace of its own for every test, with the two scopes it declares. */
function workspaceFor(name: string) {
  const workspace = {
    id: randomUUID(),
    name: `${prefix}-${name}`,
    issuer: "https://weldall.example.com",
  };
  const key = `${prefix}-${name}`;
  const identifier = `https://${key}.example.com/api`;
  const manifest = (
    delegation?: unknown,
    resource: Record<string, unknown> = {},
    scopes: string[] = [read, list],
  ) =>
    parseDesiredState({
      apiVersion: "weldall.dev/v1",
      workspace,
      resources: {
        goals: {
          key,
          name: "Goals",
          resourceIdentifier: identifier,
          authorizationServer: new URL(identifier).origin,
          downstreamClientId: `weldall-cli-at-${key}`,
          enabled: true,
          requestPrefixes: [identifier],
          scopes,
          ...(delegation ? { delegation } : {}),
          ...resource,
        },
      },
    });
  const stored = () =>
    db.downstreamResource.findUniqueOrThrow({
      where: { key },
      include: { scopes: { include: { scope: true } } },
    });
  const openScopes = async () =>
    Object.fromEntries(
      (await stored()).scopes.map(({ scope, delegationSays }) => [scope.key, delegationSays]),
    );
  return { workspace, key, manifest, stored, openScopes };
}

async function apply(manifest: DesiredState, approve = false, approval?: string) {
  const plan = await planIac(manifest);
  expect(plan.blockers).toEqual([]);
  await applyIac(
    {
      manifest,
      plannedRevision: plan.revision,
      configDigest: plan.configDigest,
      planDigest: plan.digest,
      operationId: randomUUID(),
      ...(approve ? { authorityConfirmation: approval ?? plan.digest } : {}),
    },
    { ...runner, requestId: `${prefix}-apply-${test}` },
  );
  return plan;
}

const changes = async (manifest: DesiredState) =>
  (await planIac(manifest)).actions.filter(({ action }) => action !== "noop");

/** What an administrator's save in the UI does: it knows nothing about agents. */
async function saveInUi(key: string, change: { name?: string; scopes?: string[] }) {
  const { id } = await db.downstreamResource.findUniqueOrThrow({ where: { key } });
  const current = await getResource(id);
  const scopes = await db.scope.findMany({
    where: { key: { in: change.scopes ?? [read, list] } },
  });
  await updateResource(
    {
      id,
      name: change.name ?? current.name,
      authorizationServer: current.authorizationServer,
      downstreamClientId: current.downstreamClientId,
      enabled: current.enabled,
      skillDiscoveryEnabled: false,
      agentDiscoveryEnabled: false,
      appDiscoveryEnabled: false,
      scopeIds: scopes.map((scope) => scope.id),
      requestPrefixes: current.requestPrefixes,
      expectedVersion: current.version,
    },
    { ...admin, email: "admin@example.com", requestId: `${prefix}-ui-${test}` },
  );
}

describe("rights for agents from the manifest to the database", () => {
  beforeAll(async () => {
    await db.scope.createMany({
      data: [read, list].map((key) => ({
        key,
        description: key,
        createdBy: admin.id,
        updatedBy: admin.id,
      })),
    });
  });

  it("opens a right only with the approval of exactly this plan", async () => {
    const { manifest, stored, openScopes } = workspaceFor("open");
    await apply(manifest());
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: null,
      delegationServices: [],
    });

    for (const approval of [undefined, "0".repeat(64)])
      await expect(apply(manifest(open), approval !== undefined, approval)).rejects.toMatchObject({
        code: "AUTHORITY_CONFIRMATION_REQUIRED",
      });
    await expect(openScopes()).resolves.toEqual({ [read]: null, [list]: null });

    const plan = await apply(manifest(open), true);
    expect(plan.actions).toContainEqual(
      expect.objectContaining({ action: "update", opensForAgents: [read] }),
    );
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: 90,
      delegationServices: [service],
    });
    await expect(openScopes()).resolves.toEqual({ [read]: says, [list]: null });
    await expect(changes(manifest(open))).resolves.toEqual([]);
  });

  it("opens a right at a resource that the same plan creates", async () => {
    const { manifest, stored, openScopes } = workspaceFor("create");
    await expect(apply(manifest(open))).rejects.toMatchObject({
      code: "AUTHORITY_CONFIRMATION_REQUIRED",
    });
    await expect(stored()).rejects.toThrow();
    await apply(manifest(open), true);
    await expect(openScopes()).resolves.toEqual({ [read]: says, [list]: null });
    await expect(changes(manifest(open))).resolves.toEqual([]);
  });

  it("takes over changed sentences, terms and services", async () => {
    const { manifest, stored, openScopes } = workspaceFor("change");
    await apply(manifest(open), true);
    const reworded = "Read the goals of the whole team";
    await apply(
      manifest({ ...open, maxDays: 30, scopes: { [read]: { mode: "read", says: reworded } } }),
    );
    await expect(openScopes()).resolves.toEqual({ [read]: reworded, [list]: null });
    await expect(stored()).resolves.toMatchObject({ delegationMaxDays: 30 });

    const more = {
      ...open,
      agentServices: [service, "another-service"],
      scopes: { ...open.scopes, [list]: { mode: "read", says: "List the goals of colleagues" } },
    };
    await expect(apply(manifest(more))).rejects.toMatchObject({
      code: "AUTHORITY_CONFIRMATION_REQUIRED",
    });
    await apply(manifest(more), true);
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: 90,
      delegationServices: ["another-service", service],
    });
    await expect(openScopes()).resolves.toEqual({
      [read]: says,
      [list]: "List the goals of colleagues",
    });
  });

  it("closes everything when the block is gone, without an approval", async () => {
    const { manifest, stored, openScopes } = workspaceFor("close");
    await apply(manifest(open), true);
    await apply(manifest());
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: null,
      delegationServices: [],
    });
    await expect(openScopes()).resolves.toEqual({ [read]: null, [list]: null });
    await expect(changes(manifest())).resolves.toEqual([]);
  });

  it("keeps the opening, and the delegations, when the resource is renamed", async () => {
    const { key, manifest, stored, openScopes } = workspaceFor("rename");
    await apply(manifest(open), true);
    const { id: resourceId, scopes } = await stored();
    const ownerId = `${prefix}-alice`;
    await db.user.create({
      data: { id: ownerId, name: "Alice", email: `${ownerId}@example.com`, emailVerified: true },
    });
    const machine = await db.machineClient.create({
      data: { clientId: service, name: "Agent runner", createdBy: "test", updatedBy: "test" },
    });
    const now = new Date();
    const delegation = await db.agentDelegation.create({
      data: {
        id: randomUUID(),
        ownerId,
        machineClientId: machine.id,
        agentId: "monday-report",
        title: "Monday report",
        definitionHash: "0".repeat(64),
        requestJti: randomUUID(),
        openUntil: now,
        expiresAt: now,
        createdAt: now,
        scopes: {
          create: {
            resourceId,
            scopeId: scopes.find(({ scope }) => scope.key === read)!.scopeId,
            says,
            mode: "READ",
          },
        },
      },
    });

    await saveInUi(key, { name: "Renamed in the UI" });
    await expect(stored()).resolves.toMatchObject({
      name: "Renamed in the UI",
      delegationMaxDays: 90,
      delegationServices: [service],
    });
    await expect(openScopes()).resolves.toEqual({ [read]: says, [list]: null });

    const renamed = manifest(open, { name: "Renamed in the manifest" });
    const plan = await apply(renamed);
    expect(plan.actions).toContainEqual(expect.objectContaining({ action: "update" }));
    await expect(openScopes()).resolves.toEqual({ [read]: says, [list]: null });
    await expect(
      db.agentDelegationScope.count({ where: { delegationId: delegation.id } }),
    ).resolves.toBe(1);
  });

  it("closes a right with its scope and opens it again only with an approval", async () => {
    const { key, manifest, stored, openScopes } = workspaceFor("scope");
    const both = {
      ...open,
      scopes: { ...open.scopes, [list]: { mode: "read", says: "List the goals of colleagues" } },
    };
    await apply(manifest(both), true);
    await saveInUi(key, { scopes: [read] });
    await saveInUi(key, { scopes: [read, list] });
    await expect(openScopes()).resolves.toEqual({ [read]: says, [list]: null });
    await expect(changes(manifest(both))).resolves.toMatchObject([
      { requiresAuthorityConfirmation: true, opensForAgents: [list] },
    ]);

    // With its last right the resource itself is closed.
    await saveInUi(key, { scopes: [list] });
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: null,
      delegationServices: [],
    });
    await expect(changes(manifest(both))).resolves.toMatchObject([
      { requiresAuthorityConfirmation: true, opensForAgents: [list, read] },
    ]);
  });

  it("moves an opening to the scope that replaces the old one", async () => {
    const { manifest, openScopes } = workspaceFor("replace-scope");
    const withScope = (key: string) => {
      const base = manifest(
        { ...open, scopes: { [key]: { mode: "read", says }, [read]: open.scopes[read] } },
        {},
        [key, read],
      );
      return parseDesiredState({ ...base, scopes: { goals: { key, description: "Goals" } } });
    };
    await apply(withScope(`${prefix}:old`), true);
    const next = withScope(`${prefix}:new`);
    await expect(changes(next)).resolves.toContainEqual(
      expect.objectContaining({ kind: "resource", opensForAgents: [`${prefix}:new`] }),
    );
    await apply(next, true);
    await expect(openScopes()).resolves.toEqual({ [`${prefix}:new`]: says, [read]: says });
    await expect(changes(next)).resolves.toEqual([]);
  });

  it("exports the opening on import and closes it when the manifest leaves it out", async () => {
    const { workspace, key, manifest, stored } = workspaceFor("import");
    await apply(manifest(open), true);
    await db.iacObjectBinding.deleteMany({ where: { workspaceId: workspace.id } });
    const imported = (await importIac(
      {
        workspace,
        kind: "resource",
        identity: key,
        address: "resource.goals",
        operationId: randomUUID(),
      },
      runner,
    )) as { state: unknown };
    expect(imported.state).toMatchObject({ delegation: open });
    await expect(changes(manifest(open))).resolves.toEqual([]);
    await apply(manifest());
    await expect(stored()).resolves.toMatchObject({ delegationMaxDays: null });
  });

  it("records what was opened and closed", async () => {
    const { manifest } = workspaceFor("audit");
    await apply(manifest());
    await apply(manifest(open), true);
    await apply(manifest());
    const events = await db.auditEvent.findMany({
      where: {
        requestId: `${prefix}-apply-${test}`,
        eventType: "resource_scopes.replaced",
      },
      orderBy: { occurredAt: "asc" },
    });
    expect(events.map(({ metadata }) => metadata)).toMatchObject([
      { after: { delegation: open } },
      { before: { delegation: open } },
    ]);
    const [opened, closed] = events.map(
      ({ metadata }) => metadata as { before: object; after: object },
    );
    expect(opened!.before).not.toHaveProperty("delegation");
    expect(closed!.after).not.toHaveProperty("delegation");
  });

  const modes = async (stored: ReturnType<typeof workspaceFor>["stored"]) =>
    Object.fromEntries(
      (await stored()).scopes.map(({ scope, delegationMode }) => [scope.key, delegationMode]),
    );

  it("opens every scope in one line", async () => {
    const { key, manifest, stored } = workspaceFor("full");
    const narrowed = { ...full, narrowedBy: [list] };
    await apply(manifest(open), true);
    await expect(apply(manifest(narrowed))).rejects.toMatchObject({
      code: "AUTHORITY_CONFIRMATION_REQUIRED",
    });
    const plan = await apply(manifest(narrowed), true);
    expect(plan.actions).toContainEqual(
      expect.objectContaining({ opensForAgents: [`${list} (full)`, `${read} (full)`] }),
    );
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: 90,
      delegationServices: [service],
      delegationFull: true,
      delegationNarrowedBy: [list],
    });
    await expect(modes(stored)).resolves.toEqual({ [read]: null, [list]: null });
    await expect(changes(manifest(narrowed))).resolves.toEqual([]);

    // The UI knows nothing about agents.
    await saveInUi(key, { name: "Renamed in the UI" });
    await expect(stored()).resolves.toMatchObject({
      delegationFull: true,
      delegationNarrowedBy: [list],
    });
    // A limiting scope that is gone cannot be issued, and limits again once it is back.
    const delegation = async () => storedDelegation(await stored());
    await saveInUi(key, { scopes: [read] });
    await expect(delegation()).resolves.toEqual(full);
    await saveInUi(key, { scopes: [read, list] });
    await expect(delegation()).resolves.toEqual(narrowed);

    await apply(manifest(), false);
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: null,
      delegationServices: [],
      delegationFull: false,
      delegationNarrowedBy: [],
    });
  });

  it("keeps a scope closed that is excepted, also when the UI takes it away and puts it back", async () => {
    const { key, manifest, stored } = workspaceFor("except");
    const excepted = { ...full, except: [list] };
    const plan = await apply(manifest(excepted), true);
    expect(plan.actions).toContainEqual(
      expect.objectContaining({ opensForAgents: [`${read} (full)`] }),
    );
    await expect(stored()).resolves.toMatchObject({ delegationExcept: [list] });
    await expect(changes(manifest(excepted))).resolves.toEqual([]);

    const delegation = async () => storedDelegation(await stored());
    await saveInUi(key, { scopes: [read] });
    await expect(delegation()).resolves.toEqual(full);
    await saveInUi(key, { scopes: [read, list] });
    await expect(delegation()).resolves.toEqual(excepted);

    await expect(apply(manifest(full))).rejects.toMatchObject({
      code: "AUTHORITY_CONFIRMATION_REQUIRED",
    });
    const opening = await apply(manifest(full), true);
    expect(opening.actions).toContainEqual(
      expect.objectContaining({ opensForAgents: [`${list} (full)`] }),
    );
    await expect(delegation()).resolves.toEqual(full);
    // Closing needs no approval.
    await apply(manifest(excepted));
    await apply(manifest());
    await expect(stored()).resolves.toMatchObject({ delegationExcept: [] });
    const events = await db.auditEvent.findMany({
      where: { eventType: "resource_scopes.replaced", requestId: `${prefix}-apply-${test}` },
      orderBy: { occurredAt: "asc" },
    });
    expect(events.at(-1)!.metadata).toMatchObject({
      before: { delegation: { access: "full", except: [list] } },
    });
  });

  it("opens single scopes in full, with the description where a sentence is missing", async () => {
    const { manifest, stored } = workspaceFor("modes");
    const both = { ...open, scopes: { ...open.scopes, [list]: { mode: "full" } } };
    await expect(apply(manifest(both))).rejects.toMatchObject({
      code: "AUTHORITY_CONFIRMATION_REQUIRED",
    });
    await apply(manifest(both), true);
    await expect(modes(stored)).resolves.toEqual({ [read]: "READ", [list]: "FULL" });
    await expect(changes(manifest(both))).resolves.toEqual([]);
  });

  it("asks again when a limiting scope is dropped", async () => {
    const { manifest } = workspaceFor("narrowed");
    const narrowed = manifest({ ...open, narrowedBy: [list] });
    await apply(narrowed, true);
    await expect(apply(manifest(open))).rejects.toMatchObject({
      code: "AUTHORITY_CONFIRMATION_REQUIRED",
    });
    await apply(manifest(open), true);
    // More limits need no approval.
    await apply(narrowed);
  });

  it("takes a limiting scope along when the manifest replaces it", async () => {
    const { manifest, stored } = workspaceFor("replace-limit");
    const withLimit = (key: string) => {
      const base = manifest({ ...full, narrowedBy: [key] }, {}, [key, read]);
      return parseDesiredState({ ...base, scopes: { limit: { key, description: "Own team" } } });
    };
    await apply(withLimit(`${prefix}:old-limit`), true);
    await apply(withLimit(`${prefix}:new-limit`), true);
    await expect(stored()).resolves.toMatchObject({
      delegationFull: true,
      delegationNarrowedBy: [`${prefix}:new-limit`],
    });
  });

  it("never opens a connector or a full right with --yes alone", async () => {
    const { workspace, key } = workspaceFor("connector");
    const manifest = (delegation?: unknown) =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace,
        connectors: {
          jira: {
            key,
            name: "Jira",
            type: "mcp",
            enabled: true,
            envelopeProvider: "LOCAL_ENV",
            requiredScopes: [],
            provider: { url: "https://mcp.example.com/mcp", scopes: [] },
            ...(delegation ? { delegation } : {}),
          },
        },
      });
    const stored = () => db.connector.findUniqueOrThrow({ where: { key } });
    await apply(manifest());
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: null,
      delegationServices: [],
    });
    await expect(apply(manifest(full))).rejects.toMatchObject({
      code: "AUTHORITY_CONFIRMATION_REQUIRED",
    });

    const plan = await apply(manifest(full), true);
    expect(plan.actions).toContainEqual(
      expect.objectContaining({ kind: "connector", opensForAgents: ["full access"] }),
    );
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: 90,
      delegationServices: [service],
    });
    await expect(changes(manifest(full))).resolves.toEqual([]);
    await expect(apply(manifest({ ...full, maxDays: 91 }))).rejects.toMatchObject({
      code: "AUTHORITY_CONFIRMATION_REQUIRED",
    });

    // Without the block it is closed, and nothing has to be approved for that.
    await apply(manifest());
    await expect(stored()).resolves.toMatchObject({
      delegationMaxDays: null,
      delegationServices: [],
    });
    const events = await db.auditEvent.findMany({
      where: { subjectId: (await stored()).id, eventType: "connector.configuration" },
      orderBy: { occurredAt: "asc" },
    });
    expect(events.map(({ metadata }) => metadata)).toEqual([
      { operation: "connector.saved" },
      {
        operation: "connector.saved",
        openedForAgents: { maxDays: 90, agentServices: [service] },
      },
      { operation: "connector.saved", openedForAgents: null },
    ]);
  });

  it("forbids agents something at a connector and allows it again only with an approval", async () => {
    const { workspace, key } = workspaceFor("bans");
    const remove = { method: "DELETE", url: "https://www.googleapis.com/drive/v3/files/*" };
    const manifest = (except?: unknown[]) =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace,
        connectors: {
          google: {
            key,
            name: "Google",
            type: "google",
            enabled: false,
            envelopeProvider: "LOCAL_ENV",
            requiredScopes: [],
            provider: {
              clientId: "id.apps.googleusercontent.com",
              allowedScopes: ["https://www.googleapis.com/auth/gmail.send"],
              defaultScopes: [],
            },
            delegation: { ...full, ...(except ? { except } : {}) },
          },
        },
      });
    const stored = async () =>
      (await db.connector.findUniqueOrThrow({ where: { key } })).delegationExcept;
    await apply(manifest(), true);
    await expect(stored()).resolves.toEqual([]);
    // To forbid something needs no approval, not even in another order.
    await apply(manifest([remove, "mail.send"]));
    await expect(stored()).resolves.toEqual([remove, "mail.send"]);
    await expect(changes(manifest(["mail.send", remove]))).resolves.toEqual([]);

    await expect(apply(manifest([remove]))).rejects.toMatchObject({
      code: "AUTHORITY_CONFIRMATION_REQUIRED",
    });
    const plan = await apply(manifest([remove]), true);
    expect(plan.actions).toContainEqual(
      expect.objectContaining({ opensForAgents: ["Send mail (no longer forbidden)"] }),
    );
    await expect(stored()).resolves.toEqual([remove]);
    const { id } = await db.connector.findUniqueOrThrow({ where: { key } });
    const events = await db.auditEvent.findMany({
      where: { subjectId: id, eventType: "connector.configuration" },
      orderBy: { occurredAt: "asc" },
    });
    expect(
      events.flatMap(({ metadata }) => {
        const { openedForAgents } = metadata as { openedForAgents?: { except?: string[] } };
        return openedForAgents ? [openedForAgents.except] : [];
      }),
    ).toEqual([
      undefined,
      ["DELETE www.googleapis.com/drive/v3/files/*", "Send mail"],
      ["DELETE www.googleapis.com/drive/v3/files/*"],
    ]);
  });

  it("gives a machine the scope to run agents, and nobody else", async () => {
    const { workspace } = workspaceFor("machine");
    const manifest = (extra: object) =>
      parseDesiredState({ apiVersion: "weldall.dev/v1", workspace, ...extra });
    await apply(
      manifest({
        machines: {
          agent_runner: {
            clientId: `${prefix}-new-runner`,
            name: "Agent runner",
            enabled: true,
            resources: [],
            scopes: ["weldall:delegations"],
          },
        },
      }),
    );
    await expect(
      db.machineClient.findUniqueOrThrow({
        where: { clientId: `${prefix}-new-runner` },
        include: { allowedScopes: { include: { scope: true } } },
      }),
    ).resolves.toMatchObject({ allowedScopes: [{ scope: { key: "weldall:delegations" } }] });
    expect(() =>
      manifest({
        emailAssignments: {
          alice: { email: "alice@example.com", scopes: ["weldall:delegations"] },
        },
      }),
    ).toThrow(/machine-only/);
  });
});
