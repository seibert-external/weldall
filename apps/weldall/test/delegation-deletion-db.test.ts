import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteResource, deleteScope } from "../src/server/admin/service";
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
    const id = goals.scopes[read]!;
    await db.resourceScope.deleteMany({ where: { scopeId: id } });
    await deleteScope({ id, expectedVersion: 1 }, actor());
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
