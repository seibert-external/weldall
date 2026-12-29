import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { afterAll, describe, expect, it } from "vitest";
import {
  listAuditEvents,
  prismaAuditWriter,
  type AuditEventInput,
} from "../src/server/audit/service.js";

const alice = `alice-${randomUUID()}`;
const agentService = `agent-runner-${randomUUID()}`;
const delegationId = randomUUID();
const resource = "https://goals.example.com/api";
const definitionHash = "a".repeat(64);

const delegationMetadata = {
  machineClientId: agentService,
  agentId: "monday-report",
  definitionHash,
  rights: [{ resource, scopes: ["goals:read"] }],
  expiresAt: "2027-03-29T00:00:00.000Z",
};
const issuedMetadata = {
  audience: "https://goals.example.com",
  resource,
  requestedScopes: ["goals:read"],
  grantedScopes: ["goals:read"],
  targetClientId: "weldall-cli-at-goals",
  jti: "token",
  issuedAt: "2027-01-01T00:00:00.000Z",
  expiresAt: "2027-01-01T00:01:00.000Z",
  kid: "signing",
};
const deniedMetadata = {
  audience: null,
  resource,
  requestedScopes: ["goals:read"],
};

const write = (event: Partial<AuditEventInput> & Pick<AuditEventInput, "eventType">) =>
  prismaAuditWriter.write({
    actorType: "agent",
    actorId: alice,
    actorEmail: "alice@example.com",
    clientId: agentService,
    requestId: randomUUID(),
    outcome: "success",
    metadata: delegationMetadata,
    ...event,
  });
const list = (filter: Partial<Parameters<typeof listAuditEvents>[0]>) =>
  listAuditEvents({ page: 1, pageSize: 50, sort: "occurredAt.asc", ...filter });

afterAll(async () => {
  await db.auditEvent.deleteMany({ where: { actorId: { in: [alice, agentService] } } });
});

describe("audit events of agents", () => {
  it("finds the whole history of a delegation by its id", async () => {
    await write({ eventType: "agent_delegation.granted", actorType: "user", delegationId });
    await write({
      eventType: "id_jag.issued",
      delegationId,
      runId: "run-42",
      metadata: {
        ...issuedMetadata,
        delegation: { agentId: "monday-report", definitionHash, definitionChanged: true },
      },
    });
    await write({
      eventType: "id_jag.denied",
      outcome: "denied",
      reasonCode: "invalid_grant",
      delegationId,
      runId: "run-43",
      metadata: {
        ...deniedMetadata,
        delegation: {
          agentId: "monday-report",
          definitionHash,
          reason: "right_withdrawn",
          detail: "missing",
        },
      },
    });
    await write({
      eventType: "agent_delegation.ended",
      actorType: "user",
      delegationId,
      metadata: { ...delegationMetadata, endedBy: "OWNER" },
    });
    // What Alice does herself and what happens to another delegation stays out.
    await write({
      eventType: "id_jag.issued",
      actorType: "user",
      clientId: "weldall-cli",
      metadata: issuedMetadata,
    });
    await write({
      eventType: "agent_delegation.granted",
      actorType: "user",
      delegationId: randomUUID(),
    });

    const { items, total } = await list({ delegationId });
    expect(total).toBe(4);
    expect(items).toMatchObject([
      { eventType: "agent_delegation.granted", actorType: "user", runId: null },
      { eventType: "id_jag.issued", actorType: "agent", actorId: alice, runId: "run-42" },
      { eventType: "id_jag.denied", clientId: agentService, runId: "run-43" },
      { eventType: "agent_delegation.ended", delegationId },
    ]);
  });

  it("shows a person what they and their agents did", async () => {
    await write({
      eventType: "agent_halt.set",
      actorType: "machine",
      metadata: { target: "service", machineClientId: agentService },
    });
    const { items } = await list({ relatedUser: { actorId: alice } });
    expect(new Set(items.map(({ actorType }) => actorType))).toEqual(new Set(["user", "agent"]));
  });

  it("refuses metadata that the event does not define, such as the agent's title", async () => {
    for (const event of [
      {
        eventType: "agent_delegation.granted",
        metadata: { ...delegationMetadata, title: "Report" },
      },
      {
        eventType: "id_jag.issued",
        metadata: {
          ...issuedMetadata,
          delegation: { agentId: "monday-report", definitionHash, title: "Report" },
        },
      },
      {
        eventType: "id_jag.denied",
        outcome: "denied",
        reasonCode: "invalid_grant",
        metadata: {
          ...deniedMetadata,
          delegation: { agentId: null, definitionHash: null, reason: "anything_else" },
        },
      },
      { eventType: "agent_halt.set", metadata: { target: "right", resource } },
      { eventType: "agent_halt.lifted", metadata: { target: "service", resource } },
    ] as const)
      await expect(write({ delegationId, ...event }), event.eventType).rejects.toThrow();
    for (const target of [
      { target: "service", machineClientId: agentService },
      { target: "resource", resource },
      { target: "right", resource, scope: "goals:read" },
    ])
      await write({ eventType: "agent_halt.set", actorType: "user", metadata: target });
  });

  it("accepts only plain identifiers for the delegation and the run", async () => {
    for (const ids of [{ delegationId: "a b" }, { delegationId, runId: "run\n42" }, { runId: "" }])
      await expect(write({ eventType: "agent_delegation.granted", ...ids })).rejects.toThrow();
  });
});
