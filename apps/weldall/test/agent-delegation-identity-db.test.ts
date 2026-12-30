import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDelegationRequest } from "@weldall/sdk";
import { linkIdentity } from "../src/server/auth/login-service.js";
import { decideDelegation, openDelegation } from "../src/server/delegations/lifecycle.js";
import { WELDALL_ISSUER } from "../src/server/oauth/constants.js";
import {
  createDelegationWorld,
  requestGrant,
  type DelegationWorld,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world.js";
import type { TestMachine } from "./machine-api-client.js";

vi.mock("../src/server/auth/auth.js", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

let world: DelegationWorld;
let service: TestMachine;
let goals: TestResource;
let alice: TestPerson;
let bob: TestPerson;
let read: string;
let ofAlice: string[];
let ofBob: string;

beforeAll(async () => {
  world = await createDelegationWorld("deleg-identity");
  read = world.scope("read");
  service = await world.agentService("agent-runner");
  goals = await world.resource("goals", { scopes: ["read"], agentServices: [service.clientId] });
  alice = await world.person("alice", [read]);
  bob = await world.person("bob", [read]);
});

beforeEach(async () => {
  await db.agentDelegation.deleteMany({ where: { machineClientId: service.id } });
  await db.account.deleteMany({ where: { userId: alice.id, id: { not: alice.accountId } } });
  const allow = (owner: TestPerson) =>
    world.delegation({ owner, service, rights: [{ resource: goals, scopes: [read] }] });
  ofAlice = [await allow(alice), await allow(alice)];
  ofBob = await allow(bob);
});

afterAll(() => world.remove());

const issue = (delegationId: string) =>
  requestGrant({ service, delegationId, resource: goals.identifier, scopes: [read] });
/** What the sign-in does with an identity that the provider vouched for. */
const signIn = (subject: string, email = alice.email) =>
  db.$transaction((tx) =>
    linkIdentity(
      tx,
      { issuer: "https://id.example.com", subject, email, name: "Alice" },
      randomUUID(),
    ),
  );
const endedBy = async () =>
  Object.fromEntries(
    (await db.agentDelegation.findMany({ where: { machineClientId: service.id } })).map(
      (row) => [row.id, row.endedBy] as const,
    ),
  );

describe("a delegation remembers the identity that allowed it", () => {
  it("ends all delegations when another identity signs in with the same address", async () => {
    expect((await issue(ofAlice[0]!)).status).toBe(200);
    await expect(signIn(`successor-${randomUUID()}`)).resolves.toMatchObject({ id: alice.id });
    expect(await endedBy()).toEqual({
      [ofAlice[0]!]: "IDENTITY_CHANGED",
      [ofAlice[1]!]: "IDENTITY_CHANGED",
      [ofBob]: null,
    });
    for (const id of ofAlice)
      expect(await issue(id)).toMatchObject({ status: 400, reason: "delegation_ended" });
    expect((await issue(ofBob)).status).toBe(200);
    expect(await world.history(ofAlice[1]!)).toMatchObject([
      {
        eventType: "agent_delegation.ended",
        actorType: "machine",
        actorId: "weldall",
        metadata: { endedBy: "IDENTITY_CHANGED" },
      },
      { eventType: "id_jag.denied" },
    ]);
  });

  it("lets nobody allow anything with a session from before another identity signed in", async () => {
    const session = (signedInAt: Date) => ({
      type: "user" as const,
      id: alice.id,
      email: alice.email,
      signedInAt,
      requestId: randomUUID(),
    });
    const link = async () =>
      (
        await createDelegationRequest({
          issuer: WELDALL_ISSUER,
          clientId: service.clientId,
          kid: "current",
          privateJwk: service.key.privateJwk,
          subject: alice.id,
          agent: { id: randomUUID(), title: "Report", definitionHash: "a".repeat(64) },
          rights: [{ resource: goals.identifier, scopes: [read] }],
          days: 90,
        })
      ).request;
    const old = session(new Date());
    await expect(openDelegation(old, await link())).resolves.toMatchObject({ status: "OPEN" });
    await signIn(`successor-${randomUUID()}`);

    const refusal = { code: "sign_in_again", status: 401 };
    const [unread, request] = [await link(), await link()];
    await expect(openDelegation(old, unread)).rejects.toMatchObject(refusal);
    const { id } = await openDelegation(session(new Date()), request);
    // Neither the request that the new session opened, nor by finding it again.
    await expect(openDelegation(old, request)).rejects.toMatchObject(refusal);
    await expect(decideDelegation(old, id, true)).rejects.toMatchObject(refusal);
    expect(await issue(id)).toMatchObject({ reason: "confirmation_required" });
    await expect(decideDelegation(session(new Date()), id, true)).resolves.toMatchObject({
      status: "ACTIVE",
    });
    expect((await issue(id)).status).toBe(200);
  });

  it("leaves them alone when the same identity signs in again", async () => {
    await expect(signIn(alice.id)).resolves.toMatchObject({ id: alice.id });
    expect((await issue(ofAlice[0]!)).status).toBe(200);
  });

  it("creates a person without delegations as before", async () => {
    const email = `new-${world.prefix}@example.com`;
    const user = await signIn(`${world.prefix}-new`, email);
    expect(user).toMatchObject({ email });
    await db.user.delete({ where: { id: user.id } });
    expect(await endedBy()).toMatchObject({ [ofAlice[0]!]: null, [ofBob]: null });
  });

  it("signs nobody in when the delegations cannot be ended", async () => {
    const subject = `successor-${randomUUID()}`;
    await expect(
      db.$transaction(async (tx) => {
        const broken = new Proxy(tx, {
          get: (target, name) =>
            name === "agentDelegation"
              ? { findMany: async () => Promise.reject(new Error("database gone")) }
              : Reflect.get(target, name),
        });
        await linkIdentity(
          broken,
          { issuer: "https://id.example.com", subject, email: alice.email, name: "Alice" },
          randomUUID(),
        );
      }),
    ).rejects.toThrow("database gone");
    expect(await db.account.count({ where: { providerAccountId: subject } })).toBe(0);
  });

  it("refuses when the newest account differs from the confirmed one, and ends the rest", async () => {
    // As if the account had been linked by something that does not know about delegations.
    await db.account.create({
      data: {
        id: randomUUID(),
        issuer: "https://other-id.example.com",
        providerAccountId: alice.id,
        providerId: randomUUID(),
        userId: alice.id,
      },
    });
    expect(await issue(ofAlice[0]!)).toMatchObject({
      status: 400,
      reason: "delegation_ended",
      idJag: undefined,
    });
    expect(await endedBy()).toEqual({
      [ofAlice[0]!]: "IDENTITY_CHANGED",
      [ofAlice[1]!]: "IDENTITY_CHANGED",
      [ofBob]: null,
    });
    const history = await world.history(ofAlice[0]!);
    expect(history.map(({ eventType }) => eventType)).toEqual([
      "agent_delegation.ended",
      "id_jag.denied",
    ]);
    expect(history[1]!.metadata).toMatchObject({ delegation: { detail: "identity_changed" } });
  });

  it("issues nothing after a new identity signed in, also to requests that were under way", async () => {
    const answers: ReturnType<typeof issue>[] = [];
    await db.$transaction(
      async (tx) => {
        await linkIdentity(
          tx,
          {
            issuer: "https://id.example.com",
            subject: `successor-${randomUUID()}`,
            email: alice.email,
            name: "Alice",
          },
          randomUUID(),
        );
        // They read the state before the sign-in commits and then wait for the delegation.
        answers.push(issue(ofAlice[0]!), issue(ofAlice[1]!));
        await expect
          .poll(async () => {
            const [row] = await db.$queryRaw<{ waiting: bigint }[]>`
              SELECT count(*) AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            return Number(row!.waiting);
          })
          .toBeGreaterThanOrEqual(2);
      },
      { timeout: 20_000 },
    );
    for (const answer of await Promise.all(answers))
      expect(answer).toMatchObject({ reason: "delegation_ended", idJag: undefined });
  });
});
