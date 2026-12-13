import { randomUUID } from "node:crypto";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@weldall/db";
import { generateEs256KeyPair } from "@weldall/sdk";

const signedIn = vi.hoisted(() => ({ user: { id: "", email: "" } }));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("../src/server/oauth/cli-api.js", () => ({
  authenticateCliApiRequest: vi.fn(async () => signedIn.user),
}));

import {
  failedSides,
  reloadedKinds,
  sideReloadFailureDetail,
} from "../src/app/admin/resources/catalog-reload.js";
import { GET } from "../src/app/api/me/automations/route.js";
import { getResource } from "../src/server/admin/service.js";
import { refreshResourceCatalog } from "../src/server/skills/catalogs.js";

const id = randomUUID().replaceAll("-", "");
const key = `automationtest-${id}`;
const origin = `https://${key}.example`;
const resourceIdentifier = `${origin}/api`;
const metadataUrl = `${origin}/.well-known/oauth-protected-resource/api`;
const skillsEndpoint = `${origin}/.well-known/weldall-skills`;
const automationsEndpoint = `${origin}/.well-known/weldall-automations`;
const by = "automation-catalog-test";

// The scope the resource's entries name; created here unless the database has it.
const readScope = "registry:automations";
const holder = { id: `holder-${id}`, email: `${id}-holder@example.com` };
const stranger = { id: `stranger-${id}`, email: `${id}-stranger@example.com` };
const admin = { id: `admin-${id}`, email: `${id}-admin@example.com` };
// The owner written in the file, without the read scope.
const owner = { id: `owner-${id}`, email: "anna@example.com" };

/** One catalog entry as a resource serves it, with fields Weldall does not read. */
const automation = (overrides: Record<string, unknown> = {}) => ({
  id: "finance/offene-rechnungen",
  title: "Offene Rechnungen melden",
  owner: "anna@example.com",
  scopes: [readScope],
  schedule: { cron: "0 7 * * 1-5", timezone: "Europe/Berlin" },
  repository: {
    name: "example-apps/automations",
    url: "https://github.com/example-apps/automations",
  },
  path: "automations/rechnungen.yaml",
  fileHash: "a".repeat(64),
  updatedAt: "2026-12-12T07:00:00.000Z",
  ...overrides,
});
/** An entry with only the fields Weldall reads. */
const reminder = {
  id: "finance/mahnung",
  title: "Mahnungen vorbereiten",
  owner: "anna@example.com",
  scopes: [readScope],
  schedule: { cron: "30 2 * * *", timezone: "Europe/Berlin" },
  repository: {
    name: "example-apps/automations",
    url: "https://github.com/example-apps/automations",
  },
};

const served: { automations: unknown[]; status: number; skillsEndpoint: boolean } = {
  automations: [],
  status: 200,
  skillsEndpoint: false,
};
const requested: string[] = [];
const assertions: string[] = [];

const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
  );
  requested.push(`${url.origin}${url.pathname}`);
  if (url.toString() === metadataUrl)
    return Response.json({
      resource: resourceIdentifier,
      authorization_servers: [origin],
      ...(served.skillsEndpoint ? { weldall_skills_endpoint: skillsEndpoint } : {}),
      weldall_automations_endpoint: automationsEndpoint,
    });
  if (url.toString() === skillsEndpoint)
    return Response.json({ schemaVersion: 1, resource: resourceIdentifier, skills: [] });
  if (url.toString() === automationsEndpoint) {
    assertions.push(new Headers(init?.headers).get("authorization")!.replace(/^Bearer /, ""));
    if (served.status !== 200) return new Response(null, { status: served.status });
    return Response.json({
      schemaVersion: 1,
      resource: resourceIdentifier,
      automations: served.automations,
    });
  }
  return new Response(null, { status: 404 });
}) as unknown as typeof fetch;

const refresh = () => refreshResourceCatalog(resource.id, { fetcher });
const storedAutomations = () =>
  db.discoveredAutomation.findMany({
    where: { catalog: { resourceId: resource.id } },
    orderBy: { localId: "asc" },
  });
const storedCatalog = () =>
  db.discoveredSkillCatalog.findUniqueOrThrow({ where: { resourceId: resource.id } });
const switches = (data: {
  skillDiscoveryEnabled?: boolean;
  automationDiscoveryEnabled?: boolean;
}) => db.downstreamResource.update({ where: { id: resource.id }, data });
/** `GET /api/me/automations` for this person, limited to this test's resource. */
const listedFor = async (person: { id: string; email: string }) => {
  signedIn.user = person;
  const response = await GET(new Request("https://weldall.example.com/api/me/automations"));
  expect(response.status).toBe(200);
  const body = (await response.json()) as { items: Array<{ source: { key: string } }> };
  return body.items.filter((item) => item.source.key === key);
};

const priorSigningEnv = {
  kid: process.env.WELDALL_SIGNING_KID,
  privateJwk: process.env.WELDALL_SIGNING_PRIVATE_JWK,
  publicJwk: process.env.WELDALL_SIGNING_PUBLIC_JWK,
};
const signingKey = await generateEs256KeyPair();
process.env.WELDALL_SIGNING_KID = `automation-test-${id}`;
process.env.WELDALL_SIGNING_PRIVATE_JWK = JSON.stringify(signingKey.privateJwk);
process.env.WELDALL_SIGNING_PUBLIC_JWK = JSON.stringify(signingKey.publicJwk);

const resource = await db.downstreamResource.create({
  data: {
    key,
    name: "Automation catalog test",
    resourceIdentifier,
    authorizationServer: origin,
    downstreamClientId: `client-${key}`,
    enabled: true,
    skillDiscoveryEnabled: false,
    automationDiscoveryEnabled: true,
    createdBy: by,
    updatedBy: by,
    discoveredCatalog: { create: {} },
  },
});
const existingScope = await db.scope.findUnique({ where: { key: readScope } });
const scope =
  existingScope ??
  (await db.scope.create({
    data: { key: readScope, description: "Automation catalog test", createdBy: by, updatedBy: by },
  }));
const adminScope = await db.scope.findUniqueOrThrow({ where: { key: "weldall:administer" } });
const grant = (email: string, scopeIds: string[]) =>
  db.emailScopeAssignment.create({
    data: {
      normalizedEmail: email,
      createdBy: by,
      updatedBy: by,
      grants: { create: scopeIds.map((scopeId) => ({ id: randomUUID(), scopeId, createdBy: by })) },
    },
  });
await grant(holder.email, [scope.id]);
await grant(admin.email, [adminScope.id]);

afterAll(async () => {
  await db.emailScopeAssignment.deleteMany({
    where: { normalizedEmail: { in: [holder.email, admin.email] } },
  });
  await db.downstreamResource.deleteMany({ where: { id: resource.id } });
  if (!existingScope) await db.scope.deleteMany({ where: { id: scope.id } });
  for (const [name, value] of [
    ["WELDALL_SIGNING_KID", priorSigningEnv.kid],
    ["WELDALL_SIGNING_PRIVATE_JWK", priorSigningEnv.privateJwk],
    ["WELDALL_SIGNING_PUBLIC_JWK", priorSigningEnv.publicJwk],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(async () => {
  served.automations = [automation(), reminder];
  served.status = 200;
  served.skillsEndpoint = false;
  assertions.length = 0;
  requested.length = 0;
  await switches({ skillDiscoveryEnabled: false, automationDiscoveryEnabled: true });
  await db.discoveredSkillCatalog.update({
    where: { resourceId: resource.id },
    data: { refreshLeaseId: null, refreshLeaseUntil: null },
  });
});

describe("automation discovery", () => {
  it("stores a page with two automations", async () => {
    await expect(refresh()).resolves.toBe("succeeded");

    expect(await storedAutomations()).toMatchObject([
      { localId: "finance/mahnung", cron: "30 2 * * *" },
      {
        localId: "finance/offene-rechnungen",
        canonicalId: `${key}.finance/offene-rechnungen`,
        title: "Offene Rechnungen melden",
        ownerEmail: "anna@example.com",
        scopes: [readScope],
        cron: "0 7 * * 1-5",
        timezone: "Europe/Berlin",
        repositoryName: "example-apps/automations",
        repositoryUrl: "https://github.com/example-apps/automations",
      },
    ]);
    expect(await storedCatalog()).toMatchObject({ automationsSkippedCount: 0 });
    expect(assertions).toHaveLength(1);
    expect(decodeProtectedHeader(assertions[0]!)).toMatchObject({
      alg: "ES256",
      typ: "weldall-automations+jwt",
    });
    expect(decodeJwt(assertions[0]!)).toMatchObject({
      aud: automationsEndpoint,
      resource: resourceIdentifier,
      purpose: "automations:read",
    });
  });

  it("stores a title of up to 200 characters on one line and leaves out a longer one", async () => {
    served.automations = [
      automation({ title: "R".repeat(200) }),
      automation({ id: "finance/zu-lang", title: "R".repeat(201) }),
    ];
    await expect(refresh()).resolves.toBe("succeeded");
    expect(await storedAutomations()).toMatchObject([{ title: "R".repeat(200) }]);
    expect(await storedCatalog()).toMatchObject({ automationsSkippedCount: 1 });
  });

  it("leaves out an automation without a schedule and counts it", async () => {
    const { schedule: _schedule, ...unscheduled } = automation({ id: "finance/ohne-zeitplan" });
    served.automations = [automation(), unscheduled];
    await expect(refresh()).resolves.toBe("succeeded");

    expect((await storedAutomations()).map((stored) => stored.localId)).toEqual([
      "finance/offene-rechnungen",
    ]);
    expect(await storedCatalog()).toMatchObject({ automationsSkippedCount: 1 });
  });

  it("reads nothing while the switch is off", async () => {
    await expect(refresh()).resolves.toBe("succeeded");
    await switches({ automationDiscoveryEnabled: false });
    // Hidden at once, while the copy is still stored.
    expect(await storedAutomations()).toHaveLength(2);
    expect(await listedFor(holder)).toEqual([]);

    // Nothing else switched on: there is no refresh at all.
    requested.length = 0;
    await expect(refresh()).resolves.toBe("unavailable");
    expect(requested).toEqual([]);

    // With the skills on, the resource still names its automation endpoint; it is not read, and
    // the last copy is removed.
    served.skillsEndpoint = true;
    await switches({ skillDiscoveryEnabled: true });
    await expect(refresh()).resolves.toBe("succeeded");
    expect(requested).not.toContain(automationsEndpoint);
    expect(assertions).toHaveLength(1);
    expect(await storedAutomations()).toEqual([]);
    expect(await listedFor(holder)).toEqual([]);
  });

  it("answers GET /api/me/automations only with automations whose scope the person holds", async () => {
    served.automations = [
      automation(),
      reminder,
      automation({ id: "finance/admins", title: "Nur Weldall", scopes: ["weldall:administer"] }),
    ];
    await expect(refresh()).resolves.toBe("succeeded");

    expect(await listedFor(holder)).toEqual([
      {
        id: `${key}.finance/mahnung`,
        sourceId: "finance/mahnung",
        title: "Mahnungen vorbereiten",
        owner: "anna@example.com",
        scopes: [readScope],
        schedule: { cron: "30 2 * * *", timezone: "Europe/Berlin" },
        repository: {
          name: "example-apps/automations",
          url: "https://github.com/example-apps/automations",
        },
        source: { type: "resource", key, name: "Automation catalog test" },
      },
      expect.objectContaining({ sourceId: "finance/offene-rechnungen" }),
    ]);
    // Fields the resource sends beyond those are not answered.
    const [, carried] = await listedFor(holder);
    for (const field of ["path", "fileHash", "updatedAt"])
      expect(carried).not.toHaveProperty(field);
    // Owning the file without the scope opens nothing, and neither do Weldall's own permissions.
    expect(await listedFor(owner)).toEqual([]);
    expect(await listedFor(stranger)).toEqual([]);
    expect(await listedFor(admin)).toEqual([]);
  });

  it("names the automations in a reload that could not read them", async () => {
    served.skillsEndpoint = true;
    await switches({ skillDiscoveryEnabled: true });
    await expect(refresh()).resolves.toBe("succeeded");
    served.status = 503;
    const outcome = await refresh();
    expect(outcome).toBe("automations_failed");
    const dto = await getResource(resource.id);
    expect(dto.catalogStatus).toMatchObject({
      automationCount: 2,
      automations: { state: "failed", lastFailureCategory: "automations_unavailable" },
    });
    expect(reloadedKinds(dto)).toEqual(["skills", "automations"]);
    expect(sideReloadFailureDetail(dto, failedSides(outcome))).toBe(
      "The skills were reloaded. People keep seeing the last copy of the automations. See the automation discovery status for details",
    );
  });
});
