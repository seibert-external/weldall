import { randomUUID } from "node:crypto";
import { db, DELEGATIONS_SCOPE_KEY, type Prisma } from "@weldall/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertAgentService,
  assertOpenConnectors,
  assertOpenRights,
  assertPersonHolds,
  PERSON_RIGHTS,
} from "../src/server/delegations/checks.js";
import { endDelegationRow, endDelegationsOfOwner } from "../src/server/delegations/end.js";
import { DELEGATION_REASONS, DelegationError } from "../src/server/delegations/errors.js";
import { statusOf, validUntil } from "../src/server/delegations/state.js";
import { loggedOauthErrorResponse } from "../src/server/oauth/error-response.js";
import { parseScopeKeysFromDatabase } from "../src/server/policy/scope-key.js";
import {
  createDelegationWorld,
  whileChanged,
  type DelegationWorld,
  type TestConnector,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world.js";
import type { TestMachine } from "./machine-api-client.js";

const DAY = 86_400_000;
let world: DelegationWorld;
let service: TestMachine;
let goals: TestResource;
let google: TestConnector;
let alice: TestPerson;
let read: string;
let list: string;

beforeAll(async () => {
  world = await createDelegationWorld("deleg-checks");
  read = world.scope("read");
  list = world.scope("list");
  service = await world.agentService("agent-runner");
  goals = await world.resource("goals", {
    scopes: ["read", "list"],
    agentServices: [service.clientId],
  });
  google = await world.connector("google", {
    agentServices: [service.clientId],
    requiredScopes: [list],
  });
  alice = await world.person("alice", [read, list]);
});

afterAll(() => world.remove());

const refusal = (reason: string, detail: string) => ({ delegationReason: reason, detail });
const refused = (check: Promise<unknown>) =>
  check.then(
    () => null,
    (error: DelegationError) => ({
      delegationReason: error.delegationReason,
      detail: error.detail,
    }),
  );

describe("why an agent gets no token", () => {
  it.each(Object.entries(DELEGATION_REASONS))(
    "answers %s with its status, code and header",
    async (reason, [code, status]) => {
      const response = loggedOauthErrorResponse(
        new DelegationError(reason as keyof typeof DELEGATION_REASONS, "some_detail"),
      );
      expect(response.status).toBe(status);
      expect(response.headers.get("x-weldall-error")).toBe(reason);
      expect(response.headers.get("retry-after")).toBe(status === 503 ? "30" : null);
      const body = (await response.json()) as { error: string; error_description: string };
      expect(body.error).toBe(code);
      // Details are for the audit only, so that nobody builds on them.
      expect(JSON.stringify(body)).not.toContain("some_detail");
      expect(body.error_description).toMatch(/ .*\.$/);
    },
  );
});

describe("may this agent service act", () => {
  const check = (client: Prisma.TransactionClient = db) =>
    refused(
      assertAgentService(client, service.id, {
        rights: [{ resource: goals.identifier, scopes: [read] }],
        connectors: [google.key],
      }),
    );

  it("accepts a machine that administrators let run agents", async () => {
    await expect(check()).resolves.toBeNull();
  });

  it("stops one without the scope and a disabled one", async () => {
    await expect(
      whileChanged(
        (tx) =>
          tx.machineAllowedScope.deleteMany({
            where: { machineClientId: service.id, scope: { key: DELEGATIONS_SCOPE_KEY } },
          }),
        check,
      ),
    ).resolves.toEqual(refusal("service_stopped", "scope_missing"));
    await expect(
      whileChanged(
        (tx) => tx.machineClient.update({ where: { id: service.id }, data: { enabled: false } }),
        check,
      ),
    ).resolves.toEqual(refusal("service_stopped", "service_disabled"));
  });

  it("stops at a halt of the service, a connector, a resource or a right, and at no other", async () => {
    const other = await world.agentService("other-runner");
    const elsewhere = await world.resource("elsewhere", {
      scopes: ["other"],
      agentServices: [service.clientId],
    });
    const jira = await world.connector("jira", { agentServices: [service.clientId] });
    const halts: [Prisma.AgentHaltUncheckedCreateInput, string | null][] = [
      [{ id: "halt", createdBy: "test", machineClientId: service.id }, "halted_service"],
      [{ id: "halt", createdBy: "test", connectorId: google.id }, "halted_connector"],
      [{ id: "halt", createdBy: "test", resourceId: goals.id }, "halted_resource"],
      [
        { id: "halt", createdBy: "test", resourceId: goals.id, scopeId: goals.scopes[read]! },
        "halted_right",
      ],
      [{ id: "halt", createdBy: "test", machineClientId: other.id }, null],
      [{ id: "halt", createdBy: "test", connectorId: jira.id }, null],
      [{ id: "halt", createdBy: "test", resourceId: elsewhere.id }, null],
      [{ id: "halt", createdBy: "test", resourceId: goals.id, scopeId: goals.scopes[list]! }, null],
    ];
    for (const [data, detail] of halts)
      await expect(whileChanged((tx) => tx.agentHalt.create({ data }), check)).resolves.toEqual(
        detail && refusal("service_stopped", detail),
      );
  });
});

describe("is the right open for agents", () => {
  const check = (client: Prisma.TransactionClient = db) =>
    refused(
      assertOpenRights(client, { machine: service, resource: goals.identifier, scopes: [read] }),
    );
  const setResource = (data: Prisma.DownstreamResourceUpdateInput) => () =>
    whileChanged((tx) => tx.downstreamResource.update({ where: { id: goals.id }, data }), check);

  it("returns the target with the sentences that people are shown", async () => {
    await expect(
      assertOpenRights(db, {
        machine: service,
        resource: goals.identifier,
        scopes: [list, read],
      }),
    ).resolves.toMatchObject({
      id: goals.id,
      resourceIdentifier: goals.identifier,
      authorizationServer: goals.authorizationServer,
      downstreamClientId: goals.downstreamClientId,
      maxDays: 90,
      scopes: [
        { id: goals.scopes[list], key: list, says: "Read with list", mode: "READ" },
        { id: goals.scopes[read], key: read, says: "Read with read", mode: "READ" },
      ],
    });
  });

  it("refuses what an administrator closed", async () => {
    for (const [change, detail] of [
      [setResource({ delegationMaxDays: null }), "closed"],
      [setResource({ enabled: false }), "closed"],
      [setResource({ delegationServices: [] }), "service_not_allowed"],
    ] as const)
      await expect(change()).resolves.toEqual(refusal("not_delegable", detail));
    await expect(
      whileChanged(
        (tx) =>
          tx.resourceScope.updateMany({
            where: { resourceId: goals.id, scopeId: goals.scopes[read]! },
            data: { delegationMode: null },
          }),
        check,
      ),
    ).resolves.toEqual(refusal("not_delegable", "closed"));
  });

  it("refuses an unknown resource and a scope of another one", async () => {
    for (const [resource, scope] of [
      ["https://unknown.example.com/api", read],
      [goals.identifier, "unknown:read"],
    ] as const)
      await expect(
        refused(assertOpenRights(db, { machine: service, resource, scopes: [scope] })),
      ).resolves.toEqual(refusal("not_delegable", "closed"));
  });

  it("refuses what is open in full by now but was called reading to the person", async () => {
    const as = (mode: "READ" | "FULL", confirmed?: "READ" | "FULL") =>
      whileChanged(
        (tx) =>
          tx.resourceScope.updateMany({
            where: { resourceId: goals.id },
            data: { delegationMode: mode },
          }),
        (tx) =>
          refused(
            assertOpenRights(tx, {
              machine: service,
              resource: goals.identifier,
              scopes: [read],
              ...(confirmed
                ? { confirmed: { modes: new Map([[read, confirmed]]), narrowedBy: [] } }
                : {}),
            }),
          ),
      );
    await expect(as("FULL", "READ")).resolves.toEqual(refusal("not_delegable", "mode_changed"));
    // Nothing they were told has become wrong, or they are being told right now.
    await expect(as("FULL", "FULL")).resolves.toBeNull();
    await expect(as("READ", "FULL")).resolves.toBeNull();
    await expect(as("FULL")).resolves.toBeNull();
  });

  it("names the limiting scopes that the resource still lists, today's and the confirmed ones", async () => {
    const limited = (delegationNarrowedBy: string[], confirmed?: string[]) =>
      whileChanged(
        (tx) =>
          tx.downstreamResource.update({
            where: { id: goals.id },
            data: { delegationNarrowedBy },
          }),
        (tx) =>
          assertOpenRights(tx, {
            machine: service,
            resource: goals.identifier,
            scopes: [read],
            ...(confirmed ? { confirmed: { modes: new Map(), narrowedBy: confirmed } } : {}),
          }),
      );
    const elsewhere = world.scope("elsewhere");
    await expect(limited([list, elsewhere])).resolves.toMatchObject({ narrowedBy: [list] });
    await expect(limited([], [list, list, elsewhere])).resolves.toMatchObject({
      narrowedBy: [list],
    });
    await expect(limited([read], [list])).resolves.toMatchObject({ narrowedBy: [list, read] });
  });

  it("opens every scope in full with one flag, but never one of Weldall's own", async () => {
    const own = `weldall:own-${randomUUID()}`;
    const open = (scopes: string[]) =>
      whileChanged(
        async (tx) => {
          await tx.downstreamResource.update({
            where: { id: goals.id },
            data: { delegationFull: true },
          });
          await tx.resourceScope.updateMany({
            where: { resourceId: goals.id },
            data: { delegationMode: null },
          });
          // Even if a row opens it.
          await tx.scope.update({
            where: { id: goals.scopes[list]! },
            data: {
              key: own,
              resources: { updateMany: { where: {}, data: { delegationMode: "FULL" } } },
            },
          });
        },
        async (tx) => {
          const input = { machine: service, resource: goals.identifier, scopes };
          return assertOpenRights(tx, input).catch((error: unknown) => error);
        },
      );
    await expect(open([read])).resolves.toMatchObject({
      scopes: [{ key: read, mode: "FULL", says: "read" }],
    });
    await expect(open([own])).resolves.toMatchObject(refusal("not_delegable", "closed"));
  });

  it("keeps a scope closed that is excepted from full access, and says so", async () => {
    const open = (delegationExcept: string[], delegationFull = true) =>
      whileChanged(
        (tx) =>
          tx.downstreamResource.update({
            where: { id: goals.id },
            data: { delegationFull, delegationExcept },
          }),
        (tx) =>
          assertOpenRights(tx, {
            machine: service,
            resource: goals.identifier,
            scopes: [read],
          }).catch((error: unknown) => error),
      );
    await expect(open([list])).resolves.toMatchObject({ scopes: [{ key: read }] });
    await expect(open([read])).resolves.toMatchObject({
      ...refusal("not_delegable", "forbidden"),
      message: "Administrators do not allow agents to do this here.",
    });
    // Single scopes are opened one by one; nothing is excepted from them.
    await expect(open([read], false)).resolves.toMatchObject({ scopes: [{ key: read }] });
  });
});

describe("is the connector open for agents", () => {
  const check = (client: Prisma.TransactionClient = db, connectors = [google.key]) =>
    refused(assertOpenConnectors(client, { machine: service, connectors }));

  it("returns the term and what the person must hold", async () => {
    await expect(
      assertOpenConnectors(db, { machine: service, connectors: [google.key] }),
    ).resolves.toEqual([
      {
        id: google.id,
        key: google.key,
        name: google.name,
        maxDays: 90,
        requiredScopes: [list],
        except: [],
      },
    ]);
  });

  it("refuses what an administrator closed or never opened", async () => {
    const changes: [Prisma.ConnectorUpdateInput, string][] = [
      [{ delegationMaxDays: null }, "closed"],
      [{ enabled: false }, "closed"],
      [{ delegationServices: ["another-service"] }, "service_not_allowed"],
    ];
    for (const [data, detail] of changes)
      await expect(
        whileChanged((tx) => tx.connector.update({ where: { id: google.id }, data }), check),
      ).resolves.toEqual(refusal("not_delegable", detail));
    await expect(check(db, [google.key, "unknown"])).resolves.toEqual(
      refusal("not_delegable", "closed"),
    );
  });
});

describe("does the person hold the right", () => {
  type Answer = { uncertain: boolean; missing: string[] };
  const person = (answer: Answer) => ({
    id: alice.id,
    email: alice.email,
    rights: {
      accountInactive: false,
      directories: new Map(),
      read: async (_tx: Prisma.TransactionClient, keys: readonly string[]) => {
        expect(keys).toEqual([...PERSON_RIGHTS, read]);
        return { ...answer, scopes: parseScopeKeysFromDatabase([read, list]) };
      },
    },
  });
  const check = (answer: Answer) => (client: Prisma.TransactionClient) =>
    refused(assertPersonHolds(client, person(answer), [read]));
  const setPerson = (data: Prisma.UserUpdateInput) => (tx: Prisma.TransactionClient) =>
    tx.user.update({ where: { id: alice.id }, data });
  const held = { uncertain: false, missing: [] };

  it("keeps what nobody can tell apart from what the person does not hold", async () => {
    await expect(check(held)(db)).resolves.toBeNull();
    await expect(check({ uncertain: true, missing: [read] })(db)).resolves.toEqual(
      refusal("directory_unavailable", "unreachable"),
    );
    await expect(check({ uncertain: false, missing: [read] })(db)).resolves.toEqual(
      refusal("right_withdrawn", "missing"),
    );
  });

  it("returns what they hold, and which scopes of it narrow what they see", async () => {
    await expect(
      assertPersonHolds(db, person(held), [read], ["goals:region", list]),
    ).resolves.toEqual({ scopeKeys: [read, list], narrowing: [list] });
  });

  it("does not use the answer for an address that the person no longer has", async () => {
    await expect(
      whileChanged(setPerson({ email: `other-${alice.email}` }), check(held)),
    ).resolves.toEqual(refusal("directory_unavailable", "address_changed"));
    await expect(whileChanged(setPerson({ emailVerified: false }), check(held))).resolves.toEqual(
      refusal("right_withdrawn", "unverified"),
    );
  });
});

describe("the state of a delegation", () => {
  const now = new Date("2027-01-01T00:00:00Z");
  const before = new Date(now.getTime() - 1);
  const after = new Date(now.getTime() + 1);
  const row = (
    status: "OPEN" | "ACTIVE" | "ENDED",
    openUntil: Date,
    expiresAt: Date,
    limits: (number | null)[] = [],
    connectors: (number | null)[] = [],
  ) => ({
    status,
    openUntil,
    expiresAt,
    createdAt: new Date(now.getTime() - 10 * DAY),
    endedBy: status === "ENDED" ? ("OWNER" as const) : null,
    scopes: limits.map((delegationMaxDays) => ({ resource: { delegationMaxDays } })),
    connections: connectors.map((delegationMaxDays) => ({ connector: { delegationMaxDays } })),
  });

  it("follows the dates and not only the stored status", () => {
    expect(statusOf(row("OPEN", after, after), now)).toEqual({ status: "OPEN", endedBy: null });
    expect(statusOf(row("ACTIVE", before, after), now)).toEqual({
      status: "ACTIVE",
      endedBy: null,
    });
    for (const over of [row("OPEN", now, after), row("ACTIVE", before, now)])
      expect(statusOf(over, now)).toEqual({ status: "ENDED", endedBy: "EXPIRED" });
    expect(statusOf(row("ENDED", before, before), now)).toEqual({
      status: "ENDED",
      endedBy: "OWNER",
    });
  });

  it("ends earlier when a resource allows less by now, and never later than shown", () => {
    const end = new Date(now.getTime() + 20 * DAY);
    const at = (...limits: (number | null)[]) => row("ACTIVE", before, end, limits);
    expect(validUntil(at(90, 12))).toEqual(new Date(now.getTime() + 2 * DAY));
    expect(statusOf(at(90, 12), now)).toEqual({ status: "ACTIVE", endedBy: null });
    expect(statusOf(at(90, 10), now)).toEqual({ status: "ENDED", endedBy: "EXPIRED" });
    // Connectors count like resources.
    const mixed = (limit: number | null) => row("ACTIVE", before, end, [90], [90, limit]);
    expect(validUntil(mixed(12))).toEqual(new Date(now.getTime() + 2 * DAY));
    expect(validUntil(mixed(null))).toEqual(end);
    // A closed resource refuses by itself and says nothing about the others.
    for (const unlimited of [at(90, null), at(null), at()])
      expect(validUntil(unlimited)).toEqual(end);
  });
});

describe("ending delegations", () => {
  const end = async (id: string, input: Partial<Parameters<typeof endDelegationRow>[1]> = {}) => {
    const { recordedDelegation } = await import("../src/server/delegations/end.js");
    const row = await db.agentDelegation.findUniqueOrThrow({
      where: { id },
      include: recordedDelegation,
    });
    return db.$transaction((tx) =>
      endDelegationRow(tx, {
        row,
        actor: { type: "user", id: alice.id, email: alice.email, requestId: "request-1" },
        endedBy: "OWNER",
        now: new Date(),
        ...input,
      }),
    );
  };
  const rights = () => [{ resource: goals, scopes: [read, list] }];

  it("ends once and records who, what and why without the title", async () => {
    const id = await world.delegation({ owner: alice, service, rights: rights() });
    await expect(end(id)).resolves.toBe(true);
    await expect(end(id, { endedBy: "ADMIN" })).resolves.toBe(false);
    await expect(db.agentDelegation.findUniqueOrThrow({ where: { id } })).resolves.toMatchObject({
      status: "ENDED",
      endedBy: "OWNER",
      endedAt: expect.any(Date),
    });
    const history = await world.history(id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      eventType: "agent_delegation.ended",
      actorType: "user",
      actorId: alice.id,
      actorEmail: alice.email,
      requestId: "request-1",
      outcome: "success",
      subjectType: "agent_delegation",
      subjectId: id,
      delegationId: id,
      metadata: {
        machineClientId: service.clientId,
        agentId: expect.any(String),
        definitionHash: "a".repeat(64),
        rights: [{ resource: goals.identifier, scopes: [list, read] }],
        expiresAt: expect.any(String),
        endedBy: "OWNER",
      },
    });
    expect(JSON.stringify(history)).not.toContain("Private title");
  });

  it("names the event of a declined request as such", async () => {
    const id = await world.delegation({
      owner: alice,
      service,
      rights: rights(),
      data: { status: "OPEN", confirmedAt: null, ownerAccountId: null },
    });
    await end(id, { endedBy: "DECLINED" });
    await expect(world.history(id)).resolves.toMatchObject([
      { eventType: "agent_delegation.declined", metadata: { endedBy: "DECLINED" } },
    ]);
  });

  it("ends everything that a person still has, and nothing of others", async () => {
    const bob = await world.person("bob", [read]);
    const give = (owner: TestPerson, data = {}) =>
      world.delegation({ owner, service, rights: rights(), data });
    const [active, open, expired, foreign] = await Promise.all([
      give(alice),
      give(alice, { status: "OPEN", confirmedAt: null, ownerAccountId: null }),
      give(alice, { createdAt: new Date(Date.now() - 31 * DAY) }),
      give(bob),
    ]);
    await expect(
      db.$transaction((tx) =>
        endDelegationsOfOwner(tx, { ownerId: alice.id, endedBy: "IDENTITY_CHANGED" }),
      ),
    ).resolves.toBe(2);
    const stored = await db.agentDelegation.findMany({
      where: { id: { in: [active, open, expired, foreign] } },
    });
    const ended = Object.fromEntries(stored.map(({ id, endedBy }) => [id, endedBy]));
    expect(ended).toEqual({
      [active]: "IDENTITY_CHANGED",
      [open]: "IDENTITY_CHANGED",
      // Over already: its history must keep saying that it expired.
      [expired]: null,
      [foreign]: null,
    });
    await expect(world.history(active)).resolves.toMatchObject([
      { actorType: "machine", actorId: "weldall", metadata: { endedBy: "IDENTITY_CHANGED" } },
    ]);
  });

  it("does not end without a record", async () => {
    const id = await world.delegation({ owner: alice, service, rights: rights() });
    await expect(
      end(id, { actor: { type: "user", id: "", requestId: "request-1" }, replacedBy: "" }),
    ).rejects.toThrow();
    await expect(db.agentDelegation.findUniqueOrThrow({ where: { id } })).resolves.toMatchObject({
      status: "ACTIVE",
    });
  });
});
