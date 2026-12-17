import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@weldall/db";
import type { AdminActor } from "../src/server/admin/service.js";
import {
  createGroupAssignments,
  createGroupProvider,
  testGroupProvider,
  updateGroupProvider,
} from "../src/server/group-providers/service.js";
import { effectiveScopesFor } from "../src/server/policy/resources.js";
import { expireCachedMemberships } from "./membership-cache.js";

const runId = randomUUID().replaceAll("-", "");
const email = `entra-member-${runId}@example.com`;
const providerKey = `entra-${runId}`;
const tenantId = "00000000-0000-4000-8000-00000000aaaa";
const clientId = "00000000-0000-4000-8000-00000000bbbb";
const userId = "00000000-0000-4000-8000-00000000cccc";
const finance = "00000000-0000-4000-8000-00000000dddd";
const nested = "00000000-0000-4000-8000-00000000eeee";
const actor: AdminActor = {
  id: `entra-actor-${runId}`,
  email: `entra-actor-${runId}@example.com`,
  requestId: `entra-${runId}`,
};
let memberGroups = [finance, nested];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeAll(() => {
  process.env.WELDALL_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === "https://login.microsoftonline.com") {
      const body = new URLSearchParams(String(init?.body));
      return url.pathname === `/${tenantId}/oauth2/v2.0/token` &&
        body.get("client_id") === clientId &&
        body.get("client_secret") === "entra-client-secret"
        ? json({ access_token: "graph-token", expires_in: 3599 })
        : json({ error: "invalid_client" }, 401);
    }
    if (url.origin !== "https://graph.microsoft.com") return json({}, 404);
    if (url.pathname === "/v1.0/groups")
      return json({ value: [{ id: finance }], "@odata.count": 2 });
    if (url.pathname === "/v1.0/users")
      return json({
        value: [{ id: userId, mail: email, accountEnabled: true, userType: "Member" }],
      });
    if (url.pathname === `/v1.0/users/${userId}`)
      return json({ id: userId, mail: email, accountEnabled: true, userType: "Member" });
    if (url.pathname === `/v1.0/users/${userId}/transitiveMemberOf/microsoft.graph.group`)
      return json({ value: memberGroups.map((id) => ({ id })) });
    return json({}, 404);
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.groupScopeAssignment.deleteMany({ where: { provider: { key: providerKey } } });
  await db.groupProvider.deleteMany({ where: { key: providerKey } });
  await db.auditEvent.deleteMany({ where: { actorId: actor.id } });
});

describe("entra-id group provider", () => {
  it("grants scopes through Entra groups and follows membership changes once the cache expires", async () => {
    await expect(
      testGroupProvider(
        {
          key: providerKey,
          adapterType: "entra-id",
          tenantId: tenantId.toUpperCase(),
          clientId,
          token: "entra-client-secret",
        },
        actor,
      ),
    ).resolves.toMatchObject({ status: "ok", groupCount: 2 });

    let provider = await createGroupProvider(
      {
        key: providerKey,
        name: "Entra ID",
        adapterType: "entra-id",
        tenantId,
        clientId,
        token: "entra-client-secret",
        enabled: true,
      },
      actor,
    );
    expect(provider).toMatchObject({
      adapterType: "entra-id",
      tenantId,
      clientId,
      baseUrl: "https://graph.microsoft.com",
      hasToken: true,
      readiness: "READY",
    });
    expect(JSON.stringify(provider)).not.toContain("entra-client-secret");
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { actorId: actor.id, eventType: "group_provider.created" },
    });
    expect(audit.metadata).toMatchObject({ adapterType: "entra-id", tenantId, clientId });

    await createGroupAssignments(
      { providerId: provider.id, groupIds: [nested], scopeKeys: ["expenses:read"] },
      actor,
    );
    await expect(effectiveScopesFor(email)).resolves.toEqual(["expenses:read"]);
    memberGroups = [finance];
    expireCachedMemberships();
    await expect(effectiveScopesFor(email)).resolves.toEqual([]);

    await expect(
      updateGroupProvider(
        {
          id: provider.id,
          name: provider.name,
          clientId: "00000000-0000-4000-8000-00000000ffff",
          enabled: true,
          expectedVersion: provider.version,
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: "INVALID_PROVIDER" });
    provider = await updateGroupProvider(
      {
        id: provider.id,
        name: "Entra ID tenant",
        enabled: true,
        expectedVersion: provider.version,
      },
      actor,
    );
    expect(provider).toMatchObject({ name: "Entra ID tenant", tenantId, clientId });
  });

  it("rejects an Entra group ID that could never match a membership", async () => {
    const provider = await createGroupProvider(
      {
        key: `${providerKey}-ids`,
        name: "Entra IDs",
        adapterType: "entra-id",
        tenantId,
        clientId,
        token: "",
        enabled: false,
      },
      actor,
    );
    await expect(
      createGroupAssignments(
        {
          providerId: provider.id,
          groupIds: [finance.toUpperCase()],
          scopeKeys: ["expenses:read"],
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: "INVALID_GROUP" });
    await db.groupProvider.delete({ where: { id: provider.id } });
  });

  it("rejects a tenant or client ID that is not a GUID", async () => {
    await expect(
      createGroupProvider(
        {
          key: `${providerKey}-invalid`,
          name: "Invalid",
          adapterType: "entra-id",
          tenantId: "contoso.onmicrosoft.com",
          clientId,
          token: "",
          enabled: false,
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: "INVALID_PROVIDER" });
  });
});
