import { randomUUID } from "node:crypto";
import { db } from "@weldall/db";
import { connectorFetch, createWeldallMcpClient } from "@weldall/sdk";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  listAuditEvents,
  prismaAuditWriter,
  type AuditEventInput,
} from "../src/server/audit/service.js";
import { agentOf } from "./agent-calls.js";
import { createDelegationWorld } from "./agent-delegation-world.js";
import { FIXTURE_AUTHORIZATION, startMcpFixture } from "./fixtures/mcp-server.js";

const network = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }));
vi.mock("../src/server/connectors/core/secure-fetch", () => ({
  resolvePublicIpv4: vi.fn(async () => "93.184.216.34"),
  createPinnedFetch: () => network.fetch,
}));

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

describe("records of what an agent does through connectors", () => {
  it("keeps one record per call without content", async () => {
    const world = await createDelegationWorld("deleg-audit");
    const upstream = await startMcpFixture();
    try {
      const service = await world.agentService("agent-runner");
      const agentServices = [service.clientId];
      const google = await world.connector("google", { agentServices, except: ["mail.send"] });
      const tickets = await world.connector("tickets", { agentServices, type: "mcp" });
      const person = await world.person("alice", []);
      const [work, issues] = [
        await world.connection({ owner: person, connector: google, name: "Secret-name" }),
        await world.connection({ owner: person, connector: tickets, name: "issues" }),
      ];
      const id = await world.delegation({
        owner: person,
        service,
        connections: [work, issues],
        data: { agentId: "monday-report", title: "Secret-title" },
      });
      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", async () =>
        Response.json({ summary: "Secret-answer" }, { headers: { "x-secret": "Secret-header" } }),
      );
      network.fetch.mockImplementation(async (_url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", FIXTURE_AUTHORIZATION);
        return realFetch(upstream.endpoint, { ...init, headers });
      });

      const agent = await agentOf(service, id, { definitionHash: "d".repeat(64) });
      const call = (url: string, connection = work.id) =>
        connectorFetch({
          ...agent,
          connectorKey: google.key,
          connection,
          method: "POST",
          url,
          headers: { "content-type": "application/json", "x-note": "Secret-header" },
          body: '{"summary":"Secret-body"}',
        });
      const mail = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send?q=Secret-query";
      await call(
        "https://www.googleapis.com/calendar/v3/calendars/Secret-id/events?q=Secret-query",
      );
      await expect(call(mail)).rejects.toMatchObject({ delegationReason: "not_delegable" });
      await expect(call(mail, "Secret-connection")).rejects.toMatchObject({ status: 403 });
      const mcp = createWeldallMcpClient(agent);
      const target = { connectorKey: tickets.key, connection: issues.id };
      await mcp.callTool({ ...target, name: "fixture.write", arguments: { text: "Secret-body" } });
      await mcp.readResource({ ...target, uri: "fixture:///report.txt" });

      const { items } = await listAuditEvents({
        page: 1,
        pageSize: 50,
        sort: "occurredAt.asc",
        delegationId: id,
      });
      const delegation = {
        agentId: "monday-report",
        definitionHash: "d".repeat(64),
        definitionChanged: true,
      };
      const event = {
        eventType: "connector.request",
        actorType: "agent",
        actorId: person.id,
        actorEmail: person.email,
        clientId: service.clientId,
        delegationId: id,
        runId: "run-42",
        subjectType: "connection",
      };
      const failed = { outcome: "denied", reasonCode: "invalid_request" };
      const fingerprint = expect.stringMatching(/^[a-f0-9]{64}$/);
      const http = { operation: "proxy.request", method: "POST", connectorKey: google.key };
      expect(items).toHaveLength(5);
      expect(items).toMatchObject([
        {
          ...event,
          outcome: "success",
          subjectId: work.id,
          metadata: {
            ...http,
            provider: "google",
            status: 200,
            durationMs: expect.any(Number),
            requestFingerprint: fingerprint,
            delegation,
          },
        },
        {
          ...event,
          ...failed,
          subjectId: work.id,
          metadata: {
            ...http,
            errorCode: "not_delegable",
            delegation: {
              ...delegation,
              reason: "not_delegable",
              detail: "forbidden",
              ban: "Send mail",
            },
          },
        },
        {
          ...event,
          ...failed,
          // What the service called the connection is not worth keeping.
          subjectId: "unknown",
          metadata: {
            ...http,
            delegation: { ...delegation, detail: "connection_not_confirmed" },
          },
        },
        {
          ...event,
          outcome: "success",
          subjectId: issues.id,
          metadata: {
            operation: "mcp.tool_call.succeeded",
            toolName: "fixture.write",
            connectorKey: tickets.key,
            delegation,
          },
        },
        {
          ...event,
          outcome: "success",
          subjectId: issues.id,
          metadata: { operation: "mcp.resource_read.succeeded", requestFingerprint: fingerprint },
        },
      ]);
      expect(JSON.stringify(items)).not.toMatch(
        /Secret|report\.txt|access-token|example\.com\/mcp/,
      );
      // The person finds them among what happened in their name.
      const theirs = await listAuditEvents({
        page: 1,
        pageSize: 50,
        sort: "occurredAt.asc",
        relatedUser: { actorId: person.id },
      });
      expect(theirs.items).toEqual(items);
    } finally {
      vi.unstubAllGlobals();
      await upstream.close();
      await world.remove();
    }
  });
});
