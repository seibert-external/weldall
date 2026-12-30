import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteResource,
  deleteScope,
  getResource,
  updateResource,
} from "../src/server/admin/service";
import { listDelegationsForOwner } from "../src/server/delegations/lifecycle";
import { deleteMachineClient } from "../src/server/machines/service";
import {
  createDelegationWorld,
  halt,
  requestGrant,
  type DelegationWorld,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world";
import type { TestMachine } from "./machine-api-client";

vi.mock("../src/server/auth/auth", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

const DAY = 86_400_000;
let world: DelegationWorld;
let service: TestMachine;
let goals: TestResource;
let wiki: TestResource;
let alice: TestPerson;
let read: string;
let list: string;
let search: string;
let run = 0;

beforeAll(async () => {
  world = await createDelegationWorld("deleg-gone");
  alice = await world.person("alice", []);
});

// Every test deletes what it is about, so each gets its own.
beforeEach(async () => {
  run += 1;
  await db.agentDelegation.deleteMany({ where: { ownerId: alice.id } });
  service = await world.agentService(`runner-${run}`);
  const agentServices = [service.clientId];
  goals = await world.resource(`goals-${run}`, {
    scopes: [`read-${run}`, `list-${run}`],
    agentServices,
  });
  wiki = await world.resource(`wiki-${run}`, { scopes: [`search-${run}`], agentServices });
  [read, list, search] = [`read-${run}`, `list-${run}`, `search-${run}`].map(world.scope) as [
    string,
    string,
    string,
  ];
  await world.grant(alice.email, [read, list, search]);
});

afterAll(() => world.remove());

const actor = () => ({
  id: world.adminId,
  email: "admin@example.com",
  requestId: `${world.prefix}-${randomUUID()}`,
});
type Rights = Parameters<DelegationWorld["delegation"]>[0]["rights"];
type Data = Parameters<DelegationWorld["delegation"]>[0]["data"];
const allow = (rights: Rights, data: Data = {}) =>
  world.delegation({ owner: alice, service, rights, data: data! });
const events = async (id: string) =>
  (await world.history(id)).map(({ eventType, actorId, metadata }) => [
    eventType,
    actorId,
    (metadata as { endedBy?: string }).endedBy,
  ]);
const ended = () => [["agent_delegation.ended", world.adminId, "ADMIN"]];
const removeResource = async ({ id }: TestResource) => {
  const { version } = await db.downstreamResource.findUniqueOrThrow({ where: { id } });
  return deleteResource({ id, expectedVersion: version }, actor());
};
const removeScope = async (resource: TestResource, key: string) => {
  const id = resource.scopes[key]!;
  await db.resourceScope.deleteMany({ where: { scopeId: id } });
  await deleteScope({ id, expectedVersion: 1 }, actor());
};
const removeMachine = async () => {
  const { id, version } = await db.machineClient.findUniqueOrThrow({ where: { id: service.id } });
  return deleteMachineClient({ id, expectedVersion: version }, actor());
};

describe("deleting what a delegation depends on", () => {
  it("ends the delegations of a machine before they go with it", async () => {
    const active = await allow([{ resource: goals, scopes: [read] }]);
    const over = await allow([{ resource: goals, scopes: [read] }], { expiresAt: new Date() });
    const before = await allow([{ resource: goals, scopes: [read] }], {
      status: "ENDED",
      endedAt: new Date(),
      endedBy: "OWNER",
    });
    await removeMachine();
    expect(await db.agentDelegation.count({ where: { ownerId: alice.id } })).toBe(0);
    expect(await events(active)).toEqual(ended());
    // What was over before has no second end.
    expect(await events(over)).toEqual([]);
    expect(await events(before)).toEqual([]);
  });

  it("ends a delegation with its last right, and only then", async () => {
    const onlyGoals = await allow([{ resource: goals, scopes: [read, list] }]);
    const both = await allow([
      { resource: goals, scopes: [read] },
      { resource: wiki, scopes: [search] },
    ]);
    await removeResource(goals);
    const views = await listDelegationsForOwner(alice.id);
    expect(
      views.map(({ id, status, endedBy, rights }) => [id, status, endedBy, rights.length]),
    ).toEqual([
      [both, "ACTIVE", null, 1],
      [onlyGoals, "ENDED", "ADMIN", 0],
    ]);
    expect(await events(onlyGoals)).toEqual(ended());
    expect((await world.history(onlyGoals))[0]!.metadata).toMatchObject({
      rights: [{ resource: goals.identifier, scopes: [list, read] }],
    });
    expect(await events(both)).toEqual([]);

    await removeResource(wiki);
    expect(await events(both)).toEqual(ended());
  });

  it("ends a delegation with its last scope", async () => {
    const one = await allow([{ resource: goals, scopes: [read] }]);
    const two = await allow([{ resource: goals, scopes: [read, list] }]);
    await removeScope(goals, read);
    expect(await events(one)).toEqual(ended());
    expect(await events(two)).toEqual([]);
    expect(
      await requestGrant({
        service,
        delegationId: two,
        resource: goals.identifier,
        scopes: [list],
      }),
    ).toMatchObject({ status: 200 });
  });

  it("lifts the halts of what goes, with a record", async () => {
    await halt(world.adminId, { machineClientId: service.id });
    await halt(world.adminId, { resourceId: goals.id, scopeId: goals.scopes[read]! });
    await halt(world.adminId, { resourceId: wiki.id });
    await removeMachine();
    await removeResource(goals);
    const lifted = await db.auditEvent.findMany({
      where: { actorId: world.adminId, eventType: "agent_halt.lifted" },
      orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    });
    expect(lifted.map(({ metadata }) => metadata)).toEqual([
      { target: "service", machineClientId: service.clientId },
      { target: "right", resource: goals.identifier, scope: read },
    ]);
    await expect(
      db.agentHalt.findMany({ where: { createdBy: world.adminId } }),
    ).resolves.toMatchObject([{ resourceId: wiki.id }]);
  });

  it("changes nothing when the deletion is refused", async () => {
    const id = await allow([{ resource: goals, scopes: [read] }]);
    await halt(world.adminId, { resourceId: goals.id });
    await expect(
      deleteResource({ id: goals.id, expectedVersion: 99 }, actor()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await events(id)).toEqual([]);
    await expect(db.agentHalt.count({ where: { resourceId: goals.id } })).resolves.toBe(1);
    await expect(
      db.downstreamResource.findUniqueOrThrow({ where: { id: goals.id } }),
    ).resolves.toMatchObject({ enabled: true });
  });
});

describe("a lowered maxDays", () => {
  const limit = ({ id }: TestResource, delegationMaxDays: number) =>
    db.downstreamResource.update({ where: { id }, data: { delegationMaxDays } });
  /** What an administrator's save in the UI does when it takes the last scope away. */
  const close = async ({ id, identifier }: TestResource) => {
    const { version: expectedVersion, ...current } = await getResource(id);
    const change = { scopeIds: [], requestPrefixes: [identifier] };
    await updateResource({ ...current, ...change, expectedVersion }, actor());
  };
  /** A delegation from some days ago, for 90 days. */
  const allowBefore = (days: number, rights: Rights) => {
    const createdAt = new Date(Date.now() - days * DAY);
    return allow(rights, { createdAt, expiresAt: new Date(createdAt.getTime() + 90 * DAY) });
  };
  const goalsToken = async (delegationId: string) => {
    const right = { resource: goals.identifier, scopes: [read] };
    const { reason, status } = await requestGrant({ service, delegationId, ...right });
    return reason ?? status;
  };
  /** Status, the days it works for, and whether a higher limit brings it back. */
  const shown = async (id: string) => {
    const view = (await listDelegationsForOwner(alice.id)).find((each) => each.id === id)!;
    const { createdAt } = await db.agentDelegation.findUniqueOrThrow({ where: { id } });
    const days = (new Date(view.expiresAt).getTime() - createdAt.getTime()) / DAY;
    return [view.endedBy ?? view.status, days, view.canReturn];
  };

  it("does not hide from the record that the last right went", async () => {
    const id = await allowBefore(20, [{ resource: goals, scopes: [read] }]);
    await limit(goals, 10);
    expect(await shown(id)).toEqual(["EXPIRED", 10, true]);
    await removeResource(goals);
    expect(await events(id)).toEqual(ended());
    await expect(listDelegationsForOwner(alice.id)).resolves.toMatchObject([
      { id, status: "ENDED", endedBy: "ADMIN", canReturn: false },
    ]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["closed", () => close(wiki)],
    ["deleted", () => removeResource(wiki)],
    ["deleted by its last scope", () => removeScope(wiki, search)],
  ])("still counts after its resource was %s", async (_name, change) => {
    const both = [
      { resource: goals, scopes: [read] },
      { resource: wiki, scopes: [search] },
    ];
    const [over, running, without] = [
      await allowBefore(20, both),
      await allowBefore(5, both),
      await allowBefore(20, [both[0]!]),
    ];
    await limit(wiki, 10);
    expect(await shown(over)).toEqual(["EXPIRED", 10, true]);
    expect(await goalsToken(over)).toBe("delegation_ended");

    await change();
    // Stricter than before, so nothing runs longer or again, also with a higher limit later.
    for (const delegationMaxDays of [null, 90]) {
      if (delegationMaxDays)
        await db.downstreamResource.updateMany({
          where: { id: wiki.id },
          data: { delegationMaxDays },
        });
      expect(await shown(over)).toEqual(["EXPIRED", 10, false]);
      expect(await goalsToken(over)).toBe("delegation_ended");
      expect(await shown(running)).toEqual(["ACTIVE", 10, false]);
      expect(await goalsToken(running)).toBe(200);
      expect(await shown(without)).toEqual(["ACTIVE", 90, false]);
    }
  });

  it("goes up again while another scope of the resource is left", async () => {
    const id = await allowBefore(5, [{ resource: goals, scopes: [read, list] }]);
    await limit(goals, 10);
    await removeScope(goals, list);
    expect(await shown(id)).toEqual(["ACTIVE", 10, false]);
    await limit(goals, 90);
    expect(await shown(id)).toEqual(["ACTIVE", 90, false]);
  });
});
