import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  db,
  GROUPS_CHECK_SCOPE_KEY,
  GROUPS_LIST_SCOPE_KEY,
  SUBJECT_SCOPES_CHECK_SCOPE_KEY,
} from "@weldall/db";
import { WELDALL_ISSUER } from "../src/server/oauth/constants.js";
import {
  createTestMachine,
  prepareMachineApiEnvironment,
  providerJson,
  type TestMachine,
} from "./machine-api-client.js";
import { expireCachedMemberships } from "./membership-cache.js";

vi.mock("../src/server/auth/auth.js", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

const runId = randomUUID().replaceAll("-", "");
const actorId = `group-api-test-${runId}`;
const alpha = `ga-${runId}`;
const beta = `gb-${runId}`;
const disabled = `gc-${runId}`;
const listEndpoint = `${WELDALL_ISSUER}/api/directory/v1/list-groups`;
const checkEndpoint = `${WELDALL_ISSUER}/api/authorization/v1/check-groups`;
const ana = `ana-${runId}@example.com`;
const subject = `group-api-user-${runId}`;
const unverifiedSubject = `group-api-unverified-${runId}`;
const entra = `ge-${runId}`;
const entraTenant = "00000000-0000-4000-8000-0000000000e1";
const entraClient = "00000000-0000-4000-8000-0000000000e2";
const entraSales = "6b1e2c3d-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const entraHr = "0c4b9e2a-7d31-4f6e-a8b5-2e9d0c7f1a36";
const entraUsers: Record<string, { id: string; userType: string; groups: string[] }> = {
  [`guest-${runId}@example.com`]: {
    id: "00000000-0000-4000-8000-00000000a001",
    userType: "Guest",
    groups: [entraSales],
  },
  [ana]: { id: "00000000-0000-4000-8000-00000000a002", userType: "Member", groups: [entraSales] },
};
// Accounts of the alpha directory whose lookup the provider answers in unusual ways.
const inactive = `inactive-${runId}@example.com`;
const twin = `twin-${runId}@example.com`;
const renamed = `renamed-${runId}@example.com`;

interface FakeDirectory {
  groups: { ou: string; cn: string; description?: string }[];
  members: Record<string, string[]>;
}
const directories: Record<string, FakeDirectory> = {
  [`https://${alpha}.example`]: {
    groups: [
      { ou: "finance", cn: "Finance", description: "Money matters" },
      { ou: "fin-ops", cn: "Fin Ops" },
      { ou: "sales", cn: "Sales" },
    ],
    members: { [ana]: ["finance", "sales"] },
  },
  [`https://${beta}.example`]: {
    groups: [
      { ou: "finland", cn: "Finland office" },
      { ou: "hr", cn: "HR" },
    ],
    members: { [ana]: ["hr"] },
  },
};
const failing = new Set<string>();
const providerCalls: string[] = [];
let machine: TestMachine;
let providerIds: string[] = [];

beforeAll(async () => {
  await prepareMachineApiEnvironment(runId, actorId);
  machine = await createTestMachine({
    clientId: `group-api-client-${runId}`,
    actorId,
    scopeKeys: [GROUPS_LIST_SCOPE_KEY, GROUPS_CHECK_SCOPE_KEY, SUBJECT_SCOPES_CHECK_SCOPE_KEY],
  });
  const { createGroupProvider } = await import("../src/server/group-providers/service.js");
  for (const [key, enabled] of [
    [alpha, true],
    [beta, true],
    [disabled, false],
  ] as const) {
    const provider = await createGroupProvider(
      {
        key,
        name: `Provider ${key}`,
        adapterType: "management-api-v1",
        baseUrl: `https://${key}.example`,
        token: `token-${key}`,
        enabled,
      },
      { id: actorId, requestId: `create-provider-${key}` },
    );
    providerIds.push(provider.id);
  }
  const entraProvider = await createGroupProvider(
    {
      key: entra,
      name: "Entra provider",
      adapterType: "entra-id",
      tenantId: entraTenant,
      clientId: entraClient,
      token: `secret-${runId}`,
      enabled: true,
    },
    { id: actorId, requestId: `create-provider-${entra}` },
  );
  providerIds.push(entraProvider.id);
  await db.user.createMany({
    data: [
      { id: subject, name: "Ana", email: ana, emailVerified: true },
      {
        id: unverifiedSubject,
        name: "Unverified",
        email: `unverified-${runId}@example.com`,
        emailVerified: false,
      },
    ],
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    providerCalls.push(url.toString());
    if (url.origin === "https://login.microsoftonline.com") {
      return providerJson({ access_token: "graph-token", expires_in: 3599 });
    }
    if (url.origin === "https://graph.microsoft.com") return fakeGraph(url);
    const directory = directories[url.origin];
    if (!directory || failing.has(url.origin)) return new Response(null, { status: 503 });
    if (url.pathname === "/api/management/groups/") return providerJson(directory.groups);
    if (url.pathname === "/api/management/users/") {
      const mail = url.searchParams.get("mail") ?? "";
      if (mail === inactive) {
        return providerJson([{ username: "inactive", email: mail, is_active: false }]);
      }
      if (mail === twin) {
        return providerJson([
          { username: "twin-a", email: mail, is_active: true },
          { username: "twin-b", email: mail, is_active: true },
        ]);
      }
      if (mail === renamed) {
        return providerJson([
          { username: "renamed", email: `other-${runId}@example.com`, is_active: true },
        ]);
      }
      return providerJson(
        directory.members[mail]
          ? [{ username: mail.split("@")[0], email: mail, is_active: true }]
          : [],
      );
    }
    const username = /^\/api\/management\/users\/([^/]+)\/$/.exec(url.pathname)?.[1];
    const email = Object.keys(directory.members).find(
      (mail) => mail.split("@")[0] === decodeURIComponent(username ?? ""),
    );
    if (email) {
      return providerJson({
        username: email.split("@")[0],
        email,
        is_active: true,
        groups: directory.members[email],
      });
    }
    return new Response(null, { status: 404 });
  });
});

beforeEach(() => {
  failing.clear();
});

/** Microsoft Graph for the Entra provider: user lookup by mail, user detail, transitive groups. */
function fakeGraph(url: URL): Response {
  const users = Object.entries(entraUsers);
  if (url.pathname === "/v1.0/users") {
    const mail = /^mail eq '(.*)'$/.exec(url.searchParams.get("$filter") ?? "")?.[1];
    return providerJson({
      value: users
        .filter(([email]) => email === mail)
        .map(([email, user]) => ({
          id: user.id,
          mail: email,
          accountEnabled: true,
          userType: user.userType,
        })),
    });
  }
  const [, id, transitive] =
    /^\/v1\.0\/users\/([^/]+)(\/transitiveMemberOf\/microsoft\.graph\.group)?$/.exec(
      url.pathname,
    ) ?? [];
  const found = users.find(([, user]) => user.id === id);
  if (!found) return providerJson({ error: "not found" }, 404);
  const [email, user] = found;
  return transitive
    ? providerJson({ value: user.groups.map((group) => ({ id: group })) })
    : providerJson({ id: user.id, mail: email, accountEnabled: true, userType: user.userType });
}

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.groupProvider.deleteMany({ where: { id: { in: providerIds } } });
  await db.machineClient.deleteMany({ where: { id: machine.id } });
  await db.user.deleteMany({ where: { id: { in: [subject, unverifiedSubject] } } });
  await db.auditEvent.deleteMany({
    where: { OR: [{ actorId }, { actorId: machine.clientId }, { clientId: machine.clientId }] },
  });
  providerIds = [];
});

async function listGroups(query: string, scopes = [GROUPS_LIST_SCOPE_KEY]) {
  const token = await machine.token(scopes);
  const url = `${listEndpoint}${query ? `?${query}` : ""}`;
  const { listGroupsApi } = await import("../src/server/oauth/group-apis.js");
  return listGroupsApi(await machine.request({ method: "GET", url, token }));
}

async function checkGroups(body: unknown, scopes = [GROUPS_CHECK_SCOPE_KEY]) {
  const token = await machine.token(scopes);
  const { checkGroupsApi } = await import("../src/server/oauth/group-apis.js");
  return checkGroupsApi(await machine.request({ method: "POST", url: checkEndpoint, token, body }));
}

/** Only the providers of this test: other test files may leave enabled providers behind. */
function ours<T extends { providerKey: string }>(items: T[]): T[] {
  return items.filter(({ providerKey }) => [alpha, beta, disabled].includes(providerKey));
}

async function expectInvalid(response: Response, description?: string) {
  expect(response.status).toBe(400);
  await expect(response.json()).resolves.toMatchObject({
    error: "invalid_request",
    ...(description ? { error_description: description } : {}),
  });
}

describe("list-groups", () => {
  it("searches every enabled provider, ordered by provider key, then the provider's order", async () => {
    const response = await listGroups("q=fin");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as {
      groups: { providerKey: string }[];
      unavailableProviders: { providerKey: string }[];
    };
    expect(ours(body.groups)).toEqual([
      { providerKey: alpha, groupId: "finance", name: "Finance", description: "Money matters" },
      { providerKey: alpha, groupId: "fin-ops", name: "Fin Ops" },
      { providerKey: beta, groupId: "finland", name: "Finland office" },
    ]);
    expect(ours(body.unavailableProviders)).toEqual([]);
  });

  it("limits the search to one provider and to limit results per provider", async () => {
    const filtered = await listGroups(`q=fin&providerKey=${beta}`);
    expect(filtered.status).toBe(200);
    await expect(filtered.json()).resolves.toEqual({
      groups: [{ providerKey: beta, groupId: "finland", name: "Finland office" }],
      unavailableProviders: [],
    });

    const limited = await listGroups("q=fin&limit=1");
    expect(limited.status).toBe(200);
    const body = (await limited.json()) as { groups: { providerKey: string; groupId: string }[] };
    expect(
      ours(body.groups).map(({ providerKey, groupId }) => `${providerKey}:${groupId}`),
    ).toEqual([`${alpha}:finance`, `${beta}:finland`]);
  });

  it("lists available groups without a search text", async () => {
    const one = await listGroups(`providerKey=${alpha}&limit=2`);
    expect(one.status).toBe(200);
    await expect(one.json()).resolves.toEqual({
      groups: [
        { providerKey: alpha, groupId: "finance", name: "Finance", description: "Money matters" },
        { providerKey: alpha, groupId: "fin-ops", name: "Fin Ops" },
      ],
      unavailableProviders: [],
    });

    const all = await listGroups("");
    expect(all.status).toBe(200);
    const body = (await all.json()) as { groups: { providerKey: string; groupId: string }[] };
    expect(
      ours(body.groups).map(({ providerKey, groupId }) => `${providerKey}:${groupId}`),
    ).toEqual([
      `${alpha}:finance`,
      `${alpha}:fin-ops`,
      `${alpha}:sales`,
      `${beta}:finland`,
      `${beta}:hr`,
    ]);
  });

  it("resolves names of stored group references and leaves out unknown groups", async () => {
    const response = await listGroups(
      `ids=${alpha}:sales&ids=${beta}:hr&ids=${alpha}:finance&ids=${beta}:missing`,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      groups: [
        { providerKey: alpha, groupId: "sales", name: "Sales" },
        { providerKey: alpha, groupId: "finance", name: "Finance", description: "Money matters" },
        { providerKey: beta, groupId: "hr", name: "HR" },
      ],
      unavailableProviders: [],
    });
  });

  it("answers from the other providers when one provider fails", async () => {
    failing.add(`https://${beta}.example`);
    const response = await listGroups("q=fin");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      groups: { providerKey: string }[];
      unavailableProviders: { providerKey: string }[];
    };
    expect(ours(body.groups).map(({ providerKey }) => providerKey)).toEqual([alpha, alpha]);
    expect(ours(body.unavailableProviders)).toEqual([{ providerKey: beta }]);

    const resolved = await listGroups(`ids=${alpha}:sales&ids=${beta}:hr`);
    await expect(resolved.json()).resolves.toEqual({
      groups: [{ providerKey: alpha, groupId: "sales", name: "Sales" }],
      unavailableProviders: [{ providerKey: beta }],
    });
  });

  it("returns 503 when every queried provider fails", async () => {
    failing.add(`https://${alpha}.example`);
    failing.add(`https://${beta}.example`);
    for (const query of ["q=fin", `providerKey=${beta}`, `ids=${alpha}:sales&ids=${beta}:hr`]) {
      const response = await listGroups(query);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("30");
      await expect(response.json()).resolves.toMatchObject({ error: "temporarily_unavailable" });
    }
  });

  it("rejects unknown and disabled providers", async () => {
    for (const query of [
      `q=fin&providerKey=unknown-${runId}`,
      `providerKey=${disabled}`,
      `ids=${disabled}:finance`,
      `ids=${alpha}:finance&ids=unknown-${runId}:x`,
    ]) {
      await expectInvalid(await listGroups(query), "unknown group provider");
    }
  });

  it("rejects invalid queries with one clear description", async () => {
    await expectInvalid(await listGroups("q=f"), "q must contain 2 to 100 characters");
    await expectInvalid(await listGroups("q=%20%20%20"), "q must contain 2 to 100 characters");
    await expectInvalid(await listGroups(`q=${"x".repeat(101)}`));
    await expectInvalid(await listGroups("q=fi%07n"));
    await expectInvalid(await listGroups(`q=fin&ids=${alpha}:finance`));
    await expectInvalid(await listGroups(`limit=5&ids=${alpha}:finance`));
    await expectInvalid(await listGroups("q=fin&q=hr"));
    await expectInvalid(await listGroups("search=fin"));
    for (const limit of ["0", "51", "abc", "1.5"]) {
      await expectInvalid(await listGroups(`limit=${limit}`));
    }
    await expectInvalid(await listGroups(`ids=${alpha}:finance&ids=${alpha}:finance`));
    await expectInvalid(await listGroups("ids=nocolon"));
    await expectInvalid(await listGroups(`ids=${alpha}:`));
    await expectInvalid(
      await listGroups(
        Array.from({ length: 51 }, (_, index) => `ids=${alpha}:group-${index}`).join("&"),
      ),
    );
  });

  it("requires weldall:groups-list", async () => {
    const response = await listGroups("q=fin", [GROUPS_CHECK_SCOPE_KEY]);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: "insufficient_scope" });
  });
});

describe("check-groups", () => {
  const requested = [
    { providerKey: beta, groupId: "hr" },
    { providerKey: alpha, groupId: "sales" },
    { providerKey: alpha, groupId: "fin-ops" },
    { providerKey: beta, groupId: "finland" },
    { providerKey: alpha, groupId: "finance" },
  ];
  const split = {
    member: [
      { providerKey: alpha, groupId: "finance" },
      { providerKey: alpha, groupId: "sales" },
      { providerKey: beta, groupId: "hr" },
    ],
    notMember: [
      { providerKey: alpha, groupId: "fin-ops" },
      { providerKey: beta, groupId: "finland" },
    ],
  };

  it("splits the requested groups into member and notMember for an email", async () => {
    const response = await checkGroups({ email: ` ${ana.toUpperCase()} `, groups: requested });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      ...split,
      evaluatedAt: expect.any(String),
    });
  });

  it("treats an email unknown to the provider as member of none of its groups", async () => {
    const response = await checkGroups({
      email: `nobody-${runId}@example.com`,
      groups: requested,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      member: [],
      notMember: [...split.member, ...split.notMember].sort((left, right) =>
        `${left.providerKey}\0${left.groupId}` < `${right.providerKey}\0${right.groupId}` ? -1 : 1,
      ),
    });
  });

  it("checks a subject through the verified email of the Weldall user", async () => {
    const response = await checkGroups({ subject, groups: requested });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject(split);

    for (const unknown of [unverifiedSubject, `unknown-${runId}`, ana]) {
      const missing = await checkGroups({ subject: unknown, groups: requested });
      expect(missing.status).toBe(404);
      await expect(missing.json()).resolves.toMatchObject({
        error: "not_found",
        error_description: "subject was not found",
      });
    }
  });

  it("fails closed with 503 when a requested provider cannot be evaluated", async () => {
    failing.add(`https://${beta}.example`);
    const response = await checkGroups({
      email: `outage-${runId}@example.com`,
      groups: requested,
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    await expect(response.json()).resolves.toMatchObject({ error: "temporarily_unavailable" });

    const unaffected = await checkGroups({
      email: `outage-${runId}@example.com`,
      groups: [{ providerKey: alpha, groupId: "finance" }],
    });
    expect(unaffected.status).toBe(200);
  });

  it("rejects unknown and disabled providers", async () => {
    for (const providerKey of [`unknown-${runId}`, disabled]) {
      await expectInvalid(
        await checkGroups({ email: ana, groups: [{ providerKey, groupId: "finance" }] }),
        "unknown group provider",
      );
    }
  });

  it("rejects invalid bodies", async () => {
    const description = "exactly one of subject or email and 1 to 100 unique groups are required";
    const group = { providerKey: alpha, groupId: "finance" };
    await expectInvalid(await checkGroups({ email: ana, groups: [group, group] }), description);
    await expectInvalid(
      await checkGroups({
        email: ana,
        groups: Array.from({ length: 101 }, (_, index) => ({
          providerKey: alpha,
          groupId: `g${index}`,
        })),
      }),
      description,
    );
    await expectInvalid(await checkGroups({ email: ana, subject, groups: [group] }), description);
    await expectInvalid(await checkGroups({ groups: [group] }), description);
    await expectInvalid(await checkGroups({ email: ana, groups: [] }), description);
    await expectInvalid(await checkGroups({ email: "not-an-email", groups: [group] }), description);
    await expectInvalid(
      await checkGroups({ email: ana, groups: [{ provider: alpha, id: "finance" }] }),
      description,
    );
  });

  it("counts an inactive directory account as member of no group and keeps that for 30 s", async () => {
    const groups = [
      { providerKey: alpha, groupId: "finance" },
      { providerKey: alpha, groupId: "sales" },
    ];
    const first = await checkGroups({ email: inactive, groups });
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({ member: [], notMember: groups });

    providerCalls.length = 0;
    const second = await checkGroups({ email: inactive, groups });
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({ member: [], notMember: groups });
    expect(providerCalls.filter((url) => url.startsWith(`https://${alpha}.example`))).toEqual([]);

    expireCachedMemberships();
    providerCalls.length = 0;
    expect((await checkGroups({ email: inactive, groups })).status).toBe(200);
    expect(providerCalls.some((url) => url.startsWith(`https://${alpha}.example`))).toBe(true);
  });

  it("counts an Entra ID guest as member of no group", async () => {
    const response = await checkGroups({
      email: `guest-${runId}@example.com`,
      groups: [{ providerKey: entra, groupId: entraSales }],
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      member: [],
      notMember: [{ providerKey: entra, groupId: entraSales }],
    });
  });

  it("still fails closed for ambiguous or mismatching directory accounts", async () => {
    for (const email of [twin, renamed]) {
      const response = await checkGroups({
        email,
        groups: [{ providerKey: alpha, groupId: "finance" }],
      });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("30");
    }
  });

  it("compares Entra ID group IDs in their canonical lowercase form", async () => {
    const response = await checkGroups({
      email: ana,
      groups: [
        { providerKey: entra, groupId: entraSales.toUpperCase() },
        { providerKey: entra, groupId: entraHr.toUpperCase() },
        { providerKey: alpha, groupId: "FINANCE" },
      ],
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      member: [{ providerKey: entra, groupId: entraSales }],
      notMember: [
        { providerKey: alpha, groupId: "FINANCE" },
        { providerKey: entra, groupId: entraHr },
      ].sort((left, right) => (left.providerKey < right.providerKey ? -1 : 1)),
    });
  });

  it("accepts 100 groups with group IDs of the maximum length", async () => {
    const response = await checkGroups({
      email: ana,
      groups: Array.from({ length: 100 }, (_, index) => ({
        providerKey: alpha,
        groupId: `${String(index).padStart(3, "0")}${"g".repeat(188)}`,
      })),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { member: unknown[]; notMember: unknown[] };
    expect(body.member).toEqual([]);
    expect(body.notMember).toHaveLength(100);
  });

  it("requires weldall:groups-check", async () => {
    const response = await checkGroups(
      { email: ana, groups: [{ providerKey: alpha, groupId: "finance" }] },
      [GROUPS_LIST_SCOPE_KEY],
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: "insufficient_scope" });
  });
});
