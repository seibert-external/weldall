import { db, type Prisma } from "@weldall/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prismaAuditWriter, type AuditWriter } from "../src/server/audit/service.js";
import { endDelegationRow, recordedDelegation } from "../src/server/delegations/end.js";
import {
  createDelegationWorld,
  halt,
  requestGrant,
  type DelegationWorld,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world.js";
import type { TestMachine } from "./machine-api-client.js";

vi.mock("../src/server/auth/auth.js", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

const CALLERS = 20;
let world: DelegationWorld;
let service: TestMachine;
let goals: TestResource;
let alice: TestPerson;
let read: string;
let delegationId: string;

beforeAll(async () => {
  world = await createDelegationWorld("deleg-race");
  read = world.scope("read");
  service = await world.agentService("agent-runner");
  goals = await world.resource("goals", { scopes: ["read"], agentServices: [service.clientId] });
  alice = await world.person("alice", [read]);
});

beforeEach(async () => {
  await db.agentDelegation.deleteMany({ where: { machineClientId: service.id } });
  delegationId = await world.delegation({
    owner: alice,
    service,
    rights: [{ resource: goals, scopes: [read] }],
  });
});

afterAll(() => world.remove());

const issue = (auditWriter?: AuditWriter) =>
  requestGrant({ service, delegationId, resource: goals.identifier, scopes: [read] }, auditWriter);

/** What the person's click on "End" does, held open before the commit. */
async function end(beforeCommit: () => Promise<unknown> = async () => undefined) {
  const row = await db.agentDelegation.findUniqueOrThrow({
    where: { id: delegationId },
    include: recordedDelegation,
  });
  return db.$transaction(
    async (tx) => {
      await endDelegationRow(tx, {
        row,
        actor: { type: "user", id: alice.id, requestId: "end" },
        endedBy: "OWNER",
        now: new Date(),
      });
      await beforeCommit();
    },
    { timeout: 20_000 },
  );
}

function signal() {
  let give!: () => void;
  const given = new Promise<void>((resolve) => (give = resolve));
  return { give, given };
}

/** An issuance that has all its locks and its token, and waits before it records and commits. */
function pausedIssuance() {
  const [reached, resume] = [signal(), signal()];
  const answer = issue({
    async write(event, tx) {
      if (event.eventType === "id_jag.issued") {
        reached.give();
        await resume.given;
      }
      await prismaAuditWriter.write(event, tx);
    },
  });
  return { reached: reached.given, resume: resume.give, answer };
}

/** Waits until the database reports this many sessions of this file's requests in a lock queue. */
async function untilBlocked(sessions: number) {
  await expect
    .poll(
      async () => {
        const [row] = await db.$queryRaw<{ waiting: bigint }[]>`
          SELECT count(*) AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return Number(row!.waiting);
      },
      { timeout: 10_000, interval: 20 },
    )
    .toBeGreaterThanOrEqual(sessions);
}

/** Callers that ask again and again; each answer knows whether it was asked for after `mark`. */
function load() {
  let running = true;
  let marked = false;
  const answers: { late: boolean; status: number; reason: string | null }[] = [];
  const callers = Array.from({ length: CALLERS }, async () => {
    while (running) {
      const late = marked;
      const { status, reason } = await issue();
      answers.push({ late, status, reason });
    }
  });
  return {
    answers,
    mark: () => (marked = true),
    async stop() {
      running = false;
      await Promise.all(callers);
    },
  };
}

const recordedTokens = async () =>
  (await world.history(delegationId)).filter(({ eventType }) => eventType === "id_jag.issued")
    .length;

describe("ending while tokens are being issued", () => {
  it("issues nothing after the end committed", async () => {
    const answers: Promise<{ status: number; reason: string | null }>[] = [];
    await end(async () => {
      // All of them pass the unlocked checks, for which the delegation is still active. Only a few:
      // each keeps a connection while it waits, and looking for them takes one more. The pool of a
      // small machine has no room for as many as CALLERS.
      answers.push(issue(), issue(), issue());
      await untilBlocked(3);
    });
    for (const answer of await Promise.all(answers))
      expect(answer).toMatchObject({ status: 400, reason: "delegation_ended" });
    expect(await recordedTokens()).toBe(0);
  });

  it("waits for the one token that is being issued and for no other", async () => {
    const paused = pausedIssuance();
    await paused.reached;
    let ended = false;
    const ending = end().then(() => (ended = true));
    await untilBlocked(1);
    expect(ended).toBe(false);
    paused.resume();
    expect((await paused.answer).status).toBe(200);
    await ending;
    expect(await issue()).toMatchObject({ reason: "delegation_ended" });
    expect(await recordedTokens()).toBe(1);
  });

  it("gets through while callers never stop asking", async () => {
    const callers = load();
    await vi.waitFor(() => expect(callers.answers.length).toBeGreaterThan(CALLERS), 15_000);
    const started = performance.now();
    await end();
    const waited = performance.now() - started;
    callers.mark();
    const before = callers.answers.length;
    await vi.waitFor(
      () => expect(callers.answers.length).toBeGreaterThan(before + CALLERS),
      15_000,
    );
    await callers.stop();

    const late = callers.answers.filter((answer) => answer.late);
    expect(late.length).toBeGreaterThan(0);
    for (const answer of late)
      expect(answer).toMatchObject({ status: 400, reason: "delegation_ended" });
    const issued = callers.answers.filter(({ status }) => status === 200).length;
    expect(issued).toBeGreaterThan(0);
    expect(await recordedTokens()).toBe(issued);
    expect(waited).toBeLessThan(2_000);
  }, 40_000);
});

describe("halting while tokens are being issued", () => {
  const targets = () => ({
    halted_service: { machineClientId: service.id },
    halted_resource: { resourceId: goals.id },
    halted_right: { resourceId: goals.id, scopeId: goals.scopes[read]! },
  });

  it.each(["halted_service", "halted_resource", "halted_right"] as const)(
    "sets a halt while an issuance holds its locks (%s)",
    async (detail) => {
      const paused = pausedIssuance();
      await paused.reached;
      // The issuance is not resumed before the halt is stored: waiting for it would never end.
      const lift = await halt(world.adminId, targets()[detail]);
      try {
        expect(await issue()).toMatchObject({ status: 400, reason: "service_stopped" });
        paused.resume();
        expect((await paused.answer).status).toBe(200);
      } finally {
        paused.resume();
        await lift();
      }
      expect((await issue()).status).toBe(200);
    },
  );

  it("works at once under load", async () => {
    const callers = load();
    await vi.waitFor(() => expect(callers.answers.length).toBeGreaterThan(CALLERS), 15_000);
    const started = performance.now();
    const lift = await halt(world.adminId, { machineClientId: service.id });
    const waited = performance.now() - started;
    callers.mark();
    try {
      const before = callers.answers.length;
      await vi.waitFor(
        () => expect(callers.answers.length).toBeGreaterThan(before + CALLERS),
        15_000,
      );
      await callers.stop();
    } finally {
      await callers.stop();
      await lift();
    }
    const late = callers.answers.filter((answer) => answer.late);
    expect(late.length).toBeGreaterThan(0);
    for (const answer of late)
      expect(answer).toMatchObject({ status: 400, reason: "service_stopped" });
    expect(waited).toBeLessThan(1_000);
  }, 40_000);
});

describe("administrators' changes while tokens are being issued", () => {
  it("issues nothing after a right was closed", async () => {
    const change = (delegationMaxDays: number | null) =>
      db.downstreamResource.update({ where: { id: goals.id }, data: { delegationMaxDays } });
    const answers: Promise<{ status: number; reason: string | null }>[] = [];
    await db.$transaction(
      async (tx) => {
        await tx.downstreamResource.update({
          where: { id: goals.id },
          data: { delegationMaxDays: null },
        });
        answers.push(issue(), issue());
        await untilBlocked(2);
      },
      { timeout: 20_000 },
    );
    try {
      for (const answer of await Promise.all(answers))
        expect(answer).toMatchObject({ status: 400, reason: "not_delegable" });
    } finally {
      await change(90);
    }
  });

  it.each<[string, (tx: Prisma.TransactionClient) => Promise<unknown>, () => Promise<unknown>]>([
    [
      "its key was revoked",
      (tx) =>
        tx.machineClientKey.updateMany({
          where: { machineClientId: service.id },
          data: { revokedAt: new Date(), revokedBy: world.adminId },
        }),
      () =>
        db.machineClientKey.updateMany({
          where: { machineClientId: service.id },
          data: { revokedAt: null, revokedBy: null },
        }),
    ],
    [
      "it was disabled",
      (tx) => tx.machineClient.update({ where: { id: service.id }, data: { enabled: false } }),
      () => db.machineClient.update({ where: { id: service.id }, data: { enabled: true } }),
    ],
  ])("issues nothing to a service after %s", async (_name, change, undo) => {
    const answers: ReturnType<typeof issue>[] = [];
    await db.$transaction(
      async (tx) => {
        await change(tx);
        // Both authenticated with what is still valid for everyone else, and now wait.
        answers.push(issue(), issue());
        await untilBlocked(2);
      },
      { timeout: 20_000 },
    );
    try {
      for (const answer of await Promise.all(answers))
        expect(answer).toMatchObject({ error: "invalid_client", idJag: undefined });
      expect(await recordedTokens()).toBe(0);
    } finally {
      await undo();
    }
    expect((await issue()).status).toBe(200);
  });

  it("answers although it has to give way to a change that locks in another order", async () => {
    // As a manifest does it: first the resource, then the machine.
    let answer!: ReturnType<typeof issue>;
    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "DownstreamResource" WHERE "id" = ${goals.id} FOR UPDATE`;
        answer = issue();
        await untilBlocked(1);
        // From here on each waits for the other until the database cancels one of them.
        await tx.machineClient.update({ where: { id: service.id }, data: { updatedBy: "test" } });
      },
      { timeout: 20_000 },
    );
    expect((await answer).status).toBe(200);
    expect(await recordedTokens()).toBe(1);
  });
});
