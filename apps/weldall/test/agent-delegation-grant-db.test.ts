import { createHash, randomUUID } from "node:crypto";
import { db, DELEGATE_SCOPE_KEY, DELEGATIONS_SCOPE_KEY, LOGIN_SCOPE_KEY } from "@weldall/db";
import {
  createDpopProof,
  DELEGATION_REQUEST_TYP,
  generateEs256KeyPair,
  ID_JAG_TOKEN_TYPE,
  REFRESH_TOKEN_TYPE,
  requestDelegatedIdJag,
  TOKEN_EXCHANGE_GRANT,
  verifyIdJag,
  WORKLOAD_FEDERATION_GRANT,
  type DpopKeyPair,
} from "@weldall/sdk";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prismaAuditWriter } from "../src/server/audit/service.js";
import {
  WELDALL_CLIENT_ID,
  WELDALL_ISSUER,
  WELDALL_RESOURCE,
  WELDALL_TOKEN_ENDPOINT,
} from "../src/server/oauth/constants.js";
import {
  createDelegationWorld,
  halt,
  readGrant,
  requestGrant,
  signGrantAssertion,
  tokenRequest,
  type DelegationWorld,
  type GrantInput,
  type TestPerson,
  type TestResource,
} from "./agent-delegation-world.js";
import { facadeFetch, providerJson, type TestMachine } from "./machine-api-client.js";
import { expireCachedMemberships } from "./membership-cache.js";

vi.mock("../src/server/auth/auth.js", () => ({
  auth: { handler: vi.fn(async () => new Response(null, { status: 500 })) },
}));

const DAY = 86_400_000;
let world: DelegationWorld;
let service: TestMachine;
let other: TestMachine;
let goals: TestResource;
let alice: TestPerson;
let bob: TestPerson;
let read: string;
let list: string;
let delegationId: string;
let providerId: string;
const directory = {
  unreachable: false,
  inactive: "",
  asked: 0,
  /** Answers for a further directory. */
  other: undefined as ((url: URL) => Response | undefined) | undefined,
};

beforeAll(async () => {
  world = await createDelegationWorld("deleg-grant");
  read = world.scope("read");
  list = world.scope("list");
  service = await world.agentService("agent-runner");
  other = await world.agentService("other-runner");
  goals = await world.resource("goals", {
    scopes: ["read", "list"],
    agentServices: [service.clientId, other.clientId],
  });
  alice = await world.person("alice", [read, list]);
  bob = await world.person("bob", [read]);

  // A directory that knows nobody, but decides about someone: all answers depend on it.
  const { createGroupAssignments, createGroupProvider } =
    await import("../src/server/group-providers/service.js");
  const actor = { id: world.adminId, requestId: `setup-${world.prefix}` };
  ({ id: providerId } = await createGroupProvider(
    {
      key: world.prefix,
      name: "Directory",
      adapterType: "management-api-v1",
      baseUrl: `https://${world.prefix}.example`,
      token: "test-token",
      enabled: true,
    },
    actor,
  ));
  await createGroupAssignments({ providerId, groupIds: ["staff"], scopeKeys: [read] }, actor);
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const other = directory.other?.(url);
    if (other) return other;
    directory.asked += 1;
    if (directory.unreachable) return new Response(null, { status: 503 });
    const email = url.searchParams.get("mail");
    return providerJson(
      email && email === directory.inactive ? [{ username: "x", email, is_active: false }] : [],
    );
  });
});

beforeEach(async () => {
  Object.assign(directory, { unreachable: false, inactive: "", asked: 0, other: undefined });
  expireCachedMemberships();
  await db.agentDelegation.deleteMany({ where: { machineClientId: service.id } });
  delegationId = await world.delegation({
    owner: alice,
    service,
    rights: [{ resource: goals, scopes: [read, list] }],
    data: { agentId: "monday-report" },
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.groupScopeAssignment.deleteMany({ where: { providerId } });
  await db.groupProvider.deleteMany({ where: { id: providerId } });
  await world.remove();
});

const run = (change: Partial<GrantInput> = {}): GrantInput => ({
  service,
  delegationId,
  resource: goals.identifier,
  scopes: [read],
  ...change,
});
const stored = () => db.agentDelegation.findUniqueOrThrow({ where: { id: delegationId } });
const lastEvent = async () => (await world.history(delegationId)).at(-1)!;
/** Changes something for one check and puts it back, also when the check fails. */
async function during(change: () => Promise<() => Promise<unknown>>, check: () => Promise<void>) {
  const undo = await change();
  try {
    await check();
  } finally {
    await undo();
  }
}
const setResource = (data: object, back: object) => async () => {
  await db.downstreamResource.update({ where: { id: goals.id }, data });
  return () => db.downstreamResource.update({ where: { id: goals.id }, data: back });
};

/** What the CLI gets for the person: the ordinary exchange with a refresh token of their device. */
async function idJagOfTheCli(person: TestPerson) {
  const device = await generateEs256KeyPair();
  const refreshToken = `refresh-${randomUUID()}`;
  const token = createHash("sha256").update(refreshToken, "ascii").digest("base64url");
  const session = {
    clientId: WELDALL_CLIENT_ID,
    userId: person.id,
    expiresAt: new Date(Date.now() + 60_000),
  };
  await db.oauthRefreshToken.create({
    data: {
      ...session,
      id: randomUUID(),
      token,
      confirmation: { jkt: device.jkt },
      scopes: ["openid", "offline_access", "weldall:scopes"],
    },
  });
  await db.oAuthDeviceRefreshBinding.create({
    data: { ...session, tokenHash: token, familyId: randomUUID(), dpopJkt: device.jkt },
  });
  try {
    const response = await facadeFetch(WELDALL_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: await createDpopProof({ ...device, method: "POST", url: WELDALL_TOKEN_ENDPOINT }),
      },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        requested_token_type: ID_JAG_TOKEN_TYPE,
        audience: goals.authorizationServer,
        resource: goals.identifier,
        scope: read,
        subject_token: refreshToken,
        subject_token_type: REFRESH_TOKEN_TYPE,
        client_id: WELDALL_CLIENT_ID,
      }),
    });
    return await readGrant(response);
  } finally {
    await db.oAuthDeviceRefreshBinding.deleteMany({ where: { userId: person.id } });
    await db.oauthRefreshToken.deleteMany({ where: { userId: person.id } });
  }
}

describe("the ID-JAG of an agent", () => {
  it("differs from the person's ID-JAG only in key, id and times", async () => {
    const runKey = await generateEs256KeyPair();
    const [agent, person] = [await requestGrant(run({ runKey })), await idJagOfTheCli(alice)];
    expect([agent.status, person.status]).toEqual([200, 200]);
    expect(decodeProtectedHeader(agent.idJag!)).toEqual(decodeProtectedHeader(person.idJag!));
    expect(decodeProtectedHeader(agent.idJag!).typ).toBe("oauth-id-jag+jwt");
    const [ofAgent, ofPerson] = [decodeJwt(agent.idJag!), decodeJwt(person.idJag!)];
    expect(Object.keys(ofAgent)).toEqual(Object.keys(ofPerson));
    expect(Object.keys(agent.body)).toEqual(Object.keys(person.body));
    const same = ({ cnf: _cnf, jti: _jti, iat: _iat, exp: _exp, ...claims }: typeof ofAgent) =>
      claims;
    expect(same(ofAgent)).toEqual(same(ofPerson));
    expect(ofAgent).toMatchObject({
      sub: alice.id,
      email: alice.email,
      client_id: goals.downstreamClientId,
      cnf: { jkt: runKey.jkt },
    });
    // Nothing about the agent, whose existence only Weldall knows.
    for (const secret of [service.clientId, delegationId, "run-42", "monday-report"])
      expect(JSON.stringify(ofAgent)).not.toContain(secret);
  });

  it("is what the SDK of a resource accepts, and lives 60 seconds", async () => {
    const runKey = await generateEs256KeyPair();
    const { idJag, expiresIn, scope } = await requestDelegatedIdJag({
      issuer: WELDALL_ISSUER,
      clientId: service.clientId,
      kid: "current",
      key: service.key,
      runKey,
      delegationId,
      runId: "run-42",
      definitionHash: "a".repeat(64),
      resource: goals.identifier,
      scopes: [read, list],
      fetch: facadeFetch,
    });
    expect({ expiresIn, scope }).toEqual({ expiresIn: 60, scope: [list, read].join(" ") });
    const claims = await verifyIdJag(idJag, {
      issuer: WELDALL_ISSUER,
      audience: goals.authorizationServer,
      resource: goals.identifier,
      clientId: goals.downstreamClientId,
      kid: process.env.WELDALL_SIGNING_KID!,
      publicJwk: JSON.parse(process.env.WELDALL_SIGNING_PUBLIC_JWK!) as DpopKeyPair["publicJwk"],
      allowedScopes: [read, list],
    });
    expect(claims.sub).toBe(alice.id);
    expect(claims.exp - claims.iat).toBe(60);
  });

  it("never outlives the delegation", async () => {
    const expiresAt = new Date(Date.now() + 20_000);
    await db.agentDelegation.update({ where: { id: delegationId }, data: { expiresAt } });
    const { idJag, body } = await requestGrant(run());
    const { iat, exp } = decodeJwt(idJag!);
    expect(exp! - iat!).toBe(body.expires_in);
    expect(exp! - iat!).toBeGreaterThan(15);
    expect(exp! * 1_000).toBeLessThanOrEqual(expiresAt.getTime());
  });

  it("is recorded with person, service, delegation and run", async () => {
    const { idJag } = await requestGrant(run({ runId: "run-7" }));
    expect(await lastEvent()).toMatchObject({
      eventType: "id_jag.issued",
      outcome: "success",
      actorType: "agent",
      actorId: alice.id,
      actorEmail: alice.email,
      clientId: service.clientId,
      delegationId,
      runId: "run-7",
      subjectType: "id_jag",
      subjectId: decodeJwt(idJag!).jti,
      metadata: {
        audience: goals.authorizationServer,
        resource: goals.identifier,
        requestedScopes: [read],
        grantedScopes: [read],
        targetClientId: goals.downstreamClientId,
        delegation: { agentId: "monday-report", definitionHash: "a".repeat(64) },
      },
    });
  });

  it("goes on with changed instructions and records that they changed", async () => {
    const changed = "b".repeat(64);
    const { status } = await requestGrant(run({ claims: { weldall_definition_hash: changed } }));
    expect(status).toBe(200);
    expect((await lastEvent()).metadata).toMatchObject({
      delegation: { definitionHash: changed, definitionChanged: true },
    });
  });
});

describe("what the machine signs decides", () => {
  it("an assertion for Alice's delegation cannot open Bob's", async () => {
    const ofBob = await world.delegation({
      owner: bob,
      service,
      rights: [{ resource: goals, scopes: [read] }],
    });
    const runKey = await generateEs256KeyPair();
    const send = async (assertion: string, form = {}) =>
      readGrant(
        await facadeFetch(
          await tokenRequest({ clientId: service.clientId, assertion, proofKey: runKey, form }),
        ),
      );
    const assertion = () => signGrantAssertion(run(), runKey);

    // Bob's delegation next to the signature, or swapped into the signed part.
    for (const name of ["delegation", "weldall_delegation"])
      expect(await send(await assertion(), { [name]: ofBob })).toMatchObject({
        status: 400,
        error: "invalid_request",
      });
    const [header, payload, signature] = (await assertion()).split(".");
    const swapped = Buffer.from(
      Buffer.from(payload!, "base64url").toString().replace(delegationId, ofBob),
    ).toString("base64url");
    expect(swapped).not.toBe(payload);
    expect(await send([header, swapped, signature].join("."))).toMatchObject({
      status: 400,
      error: "invalid_client",
      idJag: undefined,
    });
    expect(await world.history(ofBob)).toEqual([]);

    // The same request unchanged is good, and good for Alice only.
    expect(decodeJwt((await send(await assertion())).idJag!).sub).toBe(alice.id);
    const bobs = await requestGrant(run({ delegationId: ofBob }));
    expect(decodeJwt(bobs.idJag!).sub).toBe(bob.id);
  });

  it("refuses security values outside the assertion", async () => {
    const runKey = await generateEs256KeyPair();
    for (const name of ["resource", "scope", "audience", "run_id", "anything"]) {
      const response = await facadeFetch(
        await tokenRequest({
          clientId: service.clientId,
          assertion: await signGrantAssertion(run(), runKey),
          proofKey: runKey,
          form: { [name]: "value" },
        }),
      );
      expect(await readGrant(response), name).toMatchObject({
        status: 400,
        error: "invalid_request",
        reason: null,
      });
    }
  });

  it("another agent service cannot use the delegation and learns nothing about it", async () => {
    const foreign = await requestGrant(run({ service: other }));
    const unknown = await requestGrant(run({ service: other, delegationId: randomUUID() }));
    expect(foreign).toMatchObject({ status: 400, reason: "delegation_ended" });
    expect(foreign).toEqual(unknown);
    // The attempt shows in the history, without the person as the one who acted.
    expect(await lastEvent()).toMatchObject({
      eventType: "id_jag.denied",
      actorType: "machine",
      actorId: other.clientId,
      metadata: { delegation: { agentId: null, reason: "delegation_ended", detail: "unknown" } },
    });
  });

  it("refuses the token endpoint and any other value as audience", async () => {
    for (const aud of [WELDALL_TOKEN_ENDPOINT, [WELDALL_ISSUER], `${WELDALL_ISSUER}/`, undefined])
      expect(await requestGrant(run({ claims: { aud } })), String(aud)).toMatchObject({
        status: 400,
        error: "invalid_client",
        reason: null,
      });
  });

  it("keeps both assertion types apart in both directions", async () => {
    for (const typ of ["JWT", DELEGATION_REQUEST_TYP, "at+jwt"])
      expect(await requestGrant(run({ typ })), typ).toMatchObject({ error: "invalid_client" });
    // An assertion for the existing machine grants, as they accept it.
    const forMachines = { typ: "JWT", claims: { aud: WELDALL_TOKEN_ENDPOINT } };
    expect(await requestGrant(run(forMachines))).toMatchObject({ error: "invalid_client" });
    for (const form of [
      {
        grant_type: "client_credentials",
        resource: WELDALL_RESOURCE,
        scope: DELEGATIONS_SCOPE_KEY,
      },
      { grant_type: WORKLOAD_FEDERATION_GRANT, audience: "urn:example:workloads" },
    ])
      for (const aud of [WELDALL_ISSUER, WELDALL_TOKEN_ENDPOINT]) {
        const response = await facadeFetch(
          await tokenRequest({
            clientId: service.clientId,
            assertion: await signGrantAssertion(run({ claims: { aud } }), service.key),
            proofKey: service.key,
            form,
          }),
        );
        expect(await readGrant(response), form.grant_type).toMatchObject({
          error: "invalid_client",
        });
      }
  });

  it("refuses missing and malformed claims before it looks anything up", async () => {
    for (const claims of [
      { weldall_delegation: undefined },
      { weldall_delegation: [delegationId] },
      { weldall_delegation: "two words" },
      { weldall_run_id: undefined },
      { weldall_run_id: "x".repeat(129) },
      { weldall_definition_hash: undefined },
      { weldall_definition_hash: "A".repeat(64) },
      { resource: undefined },
      { resource: [goals.identifier] },
      { scope: undefined },
      { scope: "" },
      { scope: `${read} ${read}` },
      { scope: `${read}  ${list}` },
      { scope: [read] },
      { scope: Array.from({ length: 101 }, (_, index) => `scope:${index}`).join(" ") },
      { cnf: undefined },
      { cnf: { jkt: "short" } },
    ])
      expect(await requestGrant(run({ claims })), JSON.stringify(claims)).toMatchObject({
        status: 400,
        error: "invalid_request",
        reason: null,
      });
    expect(directory.asked).toBe(0);
  });

  it("records nothing that nobody signed", async () => {
    const forger = await generateEs256KeyPair();
    const runId = `forged-${randomUUID()}`;
    expect(await requestGrant(run({ signedBy: forger, runId }))).toMatchObject({
      error: "invalid_client",
    });
    expect(await world.history(delegationId)).toEqual([]);
    const event = await db.auditEvent.findFirstOrThrow({
      where: { eventType: "id_jag.denied" },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    });
    expect(event).toMatchObject({ actorType: "anonymous", clientId: null, delegationId: null });
    expect(JSON.stringify(event)).not.toContain(runId);
    await db.auditEvent.delete({ where: { id: event.id } });
  });
});

describe("assertions and proofs", () => {
  it("work once, also after a refusal", async () => {
    const runKey = await generateEs256KeyPair();
    const send = async (assertion: string, proof?: string) =>
      readGrant(
        await facadeFetch(
          await tokenRequest({
            clientId: service.clientId,
            assertion,
            proofKey: runKey,
            ...(proof ? { proof } : {}),
          }),
        ),
      );
    const used = await signGrantAssertion(run(), runKey);
    expect((await send(used)).status).toBe(200);
    expect(await send(used)).toMatchObject({ status: 400, error: "invalid_client" });

    const proof = await createDpopProof({ ...runKey, method: "POST", url: WELDALL_TOKEN_ENDPOINT });
    const fresh = () => signGrantAssertion(run(), runKey);
    expect((await send(await fresh(), proof)).status).toBe(200);
    expect(await send(await fresh(), proof)).toMatchObject({ error: "invalid_dpop_proof" });

    // Refused while halted: the same assertion must not work once the halt is lifted.
    const refused = await signGrantAssertion(run(), runKey);
    await during(
      () => halt(world.adminId, { machineClientId: service.id }),
      async () => expect(await send(refused)).toMatchObject({ reason: "service_stopped" }),
    );
    expect(await send(refused)).toMatchObject({ error: "invalid_client" });
  });

  it("issues one token for twenty simultaneous uses of the same assertion", async () => {
    const runKey = await generateEs256KeyPair();
    const assertion = await signGrantAssertion(run(), runKey);
    const answers = await Promise.all(
      Array.from({ length: 20 }, async () =>
        readGrant(
          await facadeFetch(
            await tokenRequest({ clientId: service.clientId, assertion, proofKey: runKey }),
          ),
        ),
      ),
    );
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(1);
    expect(answers.filter(({ error }) => error === "invalid_client")).toHaveLength(19);
  });

  it("lives at most 60 seconds", async () => {
    const now = Math.floor(Date.now() / 1_000);
    for (const claims of [
      { iat: now, exp: now + 61 },
      { iat: now - 120, exp: now - 60 },
      { iat: now, exp: undefined },
      { jti: undefined },
    ])
      expect(await requestGrant(run({ claims })), JSON.stringify(claims)).toMatchObject({
        error: "invalid_client",
      });
  });

  it("needs a proof of the run key, which cannot be the machine's own", async () => {
    const [runKey, stolenBy] = [await generateEs256KeyPair(), await generateEs256KeyPair()];
    for (const proofKey of [stolenBy, service.key]) {
      const response = await facadeFetch(
        await tokenRequest({
          clientId: service.clientId,
          assertion: await signGrantAssertion(run(), runKey),
          proofKey,
        }),
      );
      expect(await readGrant(response)).toMatchObject({ error: "invalid_dpop_proof" });
    }
    expect(await requestGrant(run({ runKey: service.key }))).toMatchObject({
      error: "invalid_request",
    });
  });

  it("needs an enabled machine with a valid key", async () => {
    for (const [change, back] of [
      [{ enabled: false }, { enabled: true }],
      [
        { keys: { updateMany: { where: {}, data: { revokedAt: new Date() } } } },
        { keys: { updateMany: { where: {}, data: { revokedAt: null } } } },
      ],
    ])
      await during(
        async () => {
          await db.machineClient.update({ where: { id: service.id }, data: change! });
          return () => db.machineClient.update({ where: { id: service.id }, data: back! });
        },
        async () =>
          expect(await requestGrant(run())).toMatchObject({
            error: "invalid_client",
            reason: null,
          }),
      );
    // Nothing of that ends the delegation.
    expect((await requestGrant(run())).status).toBe(200);
  });
});

describe("the six reasons", () => {
  const cases: [
    reason: string,
    detail: string,
    code: string,
    status: number,
    change: () => Promise<() => Promise<unknown>>,
  ][] = [
    [
      "service_stopped",
      "scope_missing",
      "unauthorized_client",
      400,
      async () => {
        const where = { machineClientId: service.id, scope: { key: DELEGATIONS_SCOPE_KEY } };
        const data = await db.machineAllowedScope.findFirstOrThrow({ where });
        await db.machineAllowedScope.deleteMany({ where });
        return () => db.machineAllowedScope.create({ data });
      },
    ],
    [
      "service_stopped",
      "halted_service",
      "unauthorized_client",
      400,
      () => halt(world.adminId, { machineClientId: service.id }),
    ],
    [
      "service_stopped",
      "halted_resource",
      "unauthorized_client",
      400,
      () => halt(world.adminId, { resourceId: goals.id }),
    ],
    [
      "service_stopped",
      "halted_right",
      "unauthorized_client",
      400,
      () => halt(world.adminId, { resourceId: goals.id, scopeId: goals.scopes[read]! }),
    ],
    [
      "delegation_ended",
      "ended",
      "invalid_grant",
      400,
      async () => {
        await db.agentDelegation.update({
          where: { id: delegationId },
          data: { status: "ENDED", endedAt: new Date(), endedBy: "OWNER" },
        });
        return async () => undefined;
      },
    ],
    [
      "delegation_ended",
      "expired",
      "invalid_grant",
      400,
      async () => {
        await db.agentDelegation.update({
          where: { id: delegationId },
          data: { expiresAt: new Date() },
        });
        return async () => undefined;
      },
    ],
    [
      // The person can allow it again for the shorter time, so the service must not only skip a run.
      "delegation_ended",
      "expired",
      "invalid_grant",
      400,
      async () => {
        await db.agentDelegation.update({
          where: { id: delegationId },
          data: { createdAt: new Date(Date.now() - 5 * DAY) },
        });
        return setResource({ delegationMaxDays: 5 }, { delegationMaxDays: 90 })();
      },
    ],
    [
      "confirmation_required",
      "open",
      "invalid_grant",
      400,
      async () => {
        await db.agentDelegation.update({
          where: { id: delegationId },
          data: { status: "OPEN", confirmedAt: null },
        });
        return async () => undefined;
      },
    ],
    [
      "not_delegable",
      "not_confirmed",
      "invalid_scope",
      400,
      async () => {
        await db.agentDelegationScope.deleteMany({
          where: { delegationId, scope: { key: read } },
        });
        return async () => undefined;
      },
    ],
    [
      "not_delegable",
      "closed",
      "invalid_scope",
      400,
      () => setResource({ delegationMaxDays: null }, { delegationMaxDays: 90 })(),
    ],
    [
      "not_delegable",
      "service_not_allowed",
      "invalid_scope",
      400,
      () =>
        setResource(
          { delegationServices: [other.clientId] },
          { delegationServices: [service.clientId, other.clientId] },
        )(),
    ],
    [
      "right_withdrawn",
      "missing",
      "invalid_grant",
      400,
      async () => {
        await world.withdraw(alice.email, read);
        return () => world.grant(alice.email, [read]);
      },
    ],
    [
      "directory_unavailable",
      "unreachable",
      "temporarily_unavailable",
      503,
      async () => {
        directory.unreachable = true;
        return async () => undefined;
      },
    ],
  ];

  it.each(cases)("answers %s (%s)", async (reason, detail, code, status, change) => {
    await during(change, async () => {
      const answer = await requestGrant(run());
      expect(answer).toMatchObject({
        status,
        error: code,
        reason,
        retryAfter: status === 503 ? "30" : null,
        idJag: undefined,
      });
      expect(answer.description).toMatch(/ .*\.$/);
      expect(await lastEvent()).toMatchObject({
        eventType: status === 503 ? "id_jag.failed" : "id_jag.denied",
        actorType: "agent",
        actorId: alice.id,
        clientId: service.clientId,
        runId: "run-42",
        subjectType: "resource",
        subjectId: goals.identifier,
        metadata: {
          resource: goals.identifier,
          requestedScopes: [read],
          delegation: { agentId: "monday-report", reason, detail },
        },
      });
    });
  });

  it("names the first of several reasons", async () => {
    await during(
      () => halt(world.adminId, { resourceId: goals.id }),
      async () => {
        await db.agentDelegation.update({
          where: { id: delegationId },
          data: { status: "ENDED", endedAt: new Date(), endedBy: "OWNER" },
        });
        expect(await requestGrant(run())).toMatchObject({ reason: "service_stopped" });
      },
    );
    await during(setResource({ enabled: false }, { enabled: true }), async () =>
      expect(await requestGrant(run())).toMatchObject({ reason: "delegation_ended" }),
    );
  });

  it("asks no directory about a delegation that is over", async () => {
    await db.agentDelegation.update({
      where: { id: delegationId },
      data: { status: "ENDED", endedAt: new Date(), endedBy: "OWNER" },
    });
    expect(await requestGrant(run())).toMatchObject({ reason: "delegation_ended" });
    expect(directory.asked).toBe(0);
  });
});

describe("the rights of the person", () => {
  it("skips a run while a right is gone and goes on when it is back", async () => {
    for (const scope of [read, LOGIN_SCOPE_KEY, DELEGATE_SCOPE_KEY])
      await during(
        async () => {
          await world.withdraw(alice.email, scope);
          return () => world.grant(alice.email, [scope]);
        },
        async () => {
          expect(await requestGrant(run())).toMatchObject({ reason: "right_withdrawn" });
          expect(await stored()).toMatchObject({ status: "ACTIVE" });
        },
      );
    expect((await requestGrant(run())).status).toBe(200);
  });

  it("refuses all scopes when one is missing, and never narrows in silence", async () => {
    await during(
      async () => {
        await world.withdraw(alice.email, list);
        return () => world.grant(alice.email, [list]);
      },
      async () => {
        expect(await requestGrant(run({ scopes: [read, list] }))).toMatchObject({
          reason: "right_withdrawn",
          idJag: undefined,
        });
        expect((await requestGrant(run({ scopes: [read] }))).status).toBe(200);
      },
    );
  });

  it("answers 503 while a directory is down, also about direct rights, and ends nothing", async () => {
    directory.unreachable = true;
    expect(await requestGrant(run())).toMatchObject({
      status: 503,
      reason: "directory_unavailable",
      retryAfter: "30",
      idJag: undefined,
    });
    expect(await stored()).toMatchObject({ status: "ACTIVE" });
    directory.unreachable = false;
    expect((await requestGrant(run())).status).toBe(200);
  });

  it("ends all delegations of a disabled account despite direct rights", async () => {
    const [second, ofBob] = await Promise.all(
      [alice, bob].map((owner) =>
        world.delegation({ owner, service, rights: [{ resource: goals, scopes: [read] }] }),
      ),
    );
    directory.inactive = alice.email;
    expect(await requestGrant(run())).toMatchObject({ status: 400, reason: "delegation_ended" });
    const states = await db.agentDelegation.findMany({
      where: { id: { in: [delegationId, second!, ofBob!] } },
    });
    expect(Object.fromEntries(states.map(({ id, endedBy }) => [id, endedBy]))).toEqual({
      [delegationId]: "ACCOUNT_DISABLED",
      [second!]: "ACCOUNT_DISABLED",
      [ofBob!]: null,
    });
    const history = await world.history(delegationId);
    expect(history.map(({ eventType }) => eventType)).toEqual([
      "agent_delegation.ended",
      "id_jag.denied",
    ]);
    // One request, one id: an administrator sees that they belong together.
    expect(new Set(history.map(({ requestId }) => requestId)).size).toBe(1);
    // Enabling the account again brings nothing back: the person confirms again.
    directory.inactive = "";
    expireCachedMemberships();
    expect(await requestGrant(run())).toMatchObject({ reason: "delegation_ended" });
  });
});

describe("the account of the person in further directories", () => {
  const stateOf = async (id: string) => {
    const { status, endedBy } = await db.agentDelegation.findUniqueOrThrow({ where: { id } });
    return endedBy ?? status;
  };
  /** A directory that assigns no scopes to anyone, for the time of one test. */
  async function withDirectory(
    config: { adapterType: "management-api-v1" } | { adapterType: "entra-id" },
    check: (id: string, origin: string) => Promise<void>,
  ) {
    const { createGroupProvider } = await import("../src/server/group-providers/service.js");
    const origin = `https://hr-${world.prefix}.example`;
    const { id } = await createGroupProvider(
      {
        key: `${world.prefix}-hr`,
        name: "Second directory",
        token: "test-token",
        enabled: true,
        ...(config.adapterType === "entra-id"
          ? { ...config, tenantId: randomUUID(), clientId: randomUUID() }
          : { ...config, baseUrl: origin }),
      },
      { id: world.adminId, requestId: `setup-${world.prefix}` },
    );
    try {
      await check(id, origin);
    } finally {
      await db.groupScopeAssignment.deleteMany({ where: { providerId: id } });
      await db.groupProvider.delete({ where: { id } });
    }
  }
  /** What a management API answers about Alice, whom it knows as `username: "alice"`. */
  const account = (origin: string, state: "active" | "disabled" | "gone") => (url: URL) => {
    if (url.origin !== origin) return undefined;
    const user = { username: "alice", email: alice.email, is_active: state === "active" };
    if (url.pathname !== "/api/management/users/") return providerJson({ ...user, groups: [] });
    const isAlice = url.searchParams.get("mail") === alice.email;
    return providerJson(state === "gone" || !isAlice ? [] : [user]);
  };

  it("ends the delegations of an account disabled in a directory without assignments", () =>
    withDirectory({ adapterType: "management-api-v1" }, async (_id, origin) => {
      directory.other = account(origin, "active");
      expect((await requestGrant(run())).status).toBe(200);
      expireCachedMemberships();
      directory.other = account(origin, "disabled");
      expect(await requestGrant(run())).toMatchObject({
        reason: "delegation_ended",
        idJag: undefined,
      });
      expect(await stateOf(delegationId)).toBe("ACCOUNT_DISABLED");
    }));

  it("waits for a directory without assignments, too", () =>
    withDirectory({ adapterType: "management-api-v1" }, async (_id, origin) => {
      directory.other = (url) =>
        url.origin === origin ? new Response(null, { status: 503 }) : undefined;
      expect(await requestGrant(run())).toMatchObject({
        status: 503,
        reason: "directory_unavailable",
      });
      expect(await stateOf(delegationId)).toBe("ACTIVE");
    }));

  it("ends what remembers a directory that no longer knows the account, and nothing else", () =>
    withDirectory({ adapterType: "management-api-v1" }, async (id, origin) => {
      const remembers = await world.delegation({
        owner: alice,
        service,
        rights: [{ resource: goals, scopes: [read] }],
        data: { directoryIds: [id] },
      });
      directory.other = account(origin, "active");
      expect((await requestGrant(run({ delegationId: remembers }))).status).toBe(200);

      expireCachedMemberships();
      directory.other = account(origin, "gone");
      // Allowed while that directory did not know Alice either.
      expect((await requestGrant(run())).status).toBe(200);
      expect(await requestGrant(run({ delegationId: remembers }))).toMatchObject({
        reason: "delegation_ended",
        idJag: undefined,
      });
      expect(await stateOf(remembers)).toBe("ACCOUNT_DISABLED");
      expect(await stateOf(delegationId)).toBe("ACTIVE");
      expect((await world.history(remembers)).at(-1)!.metadata).toMatchObject({
        delegation: { reason: "delegation_ended", detail: "account_removed" },
      });
    }));

  it.each([
    ["a guest", { userType: "Guest", creationType: "Invitation" }, 200, "ACTIVE"],
    ["an invited member", { userType: "Member", creationType: "Invitation" }, 200, "ACTIVE"],
    [
      "a guest whom that tenant blocked",
      { userType: "Guest", accountEnabled: false },
      200,
      "ACTIVE",
    ],
    // Entra ID leaves the type of old accounts empty.
    ["an account without a type", { userType: null }, 200, "ACTIVE"],
    ["a disabled member", { accountEnabled: false }, 400, "ACCOUNT_DISABLED"],
    [
      "a disabled account without a type",
      { userType: null, accountEnabled: false },
      400,
      "ACCOUNT_DISABLED",
    ],
  ])("does not take one tenant's view of %s for the account", (_name, user, status, state) =>
    withDirectory({ adapterType: "entra-id" }, async (providerId) => {
      const { createGroupAssignments } = await import("../src/server/group-providers/service.js");
      await createGroupAssignments(
        { providerId, groupIds: [randomUUID()], scopeKeys: [read] },
        { id: world.adminId, requestId: `setup-${world.prefix}` },
      );
      directory.other = (url) => {
        if (url.origin === "https://login.microsoftonline.com")
          return Response.json({ access_token: "graph", expires_in: 3_600 });
        if (url.origin !== "https://graph.microsoft.com") return undefined;
        const member = { id: randomUUID(), mail: alice.email, accountEnabled: true };
        return Response.json({ value: [{ ...member, userType: "Member", ...user }] });
      };
      expect((await requestGrant(run())).status).toBe(status);
      expect(await stateOf(delegationId)).toBe(state);
    }),
  );
});

describe("scopes that write or limit", () => {
  let wiki: TestResource;
  let [write, search, own] = ["", "", ""];
  let everything: string;
  const setWiki = (data: object, back: object) => async () => {
    await db.downstreamResource.update({ where: { id: wiki.id }, data });
    return () => db.downstreamResource.update({ where: { id: wiki.id }, data: back });
  };
  const ask = (scopes: string[], change: Partial<GrantInput> = {}) =>
    requestGrant(run({ delegationId: everything, resource: wiki.identifier, scopes, ...change }));

  beforeAll(async () => {
    [write, search, own] = ["write", "search", "own-team"].map(world.scope) as [
      string,
      string,
      string,
    ];
    wiki = await world.resource("wiki", {
      scopes: ["write", "search", "own-team"],
      agentServices: [service.clientId],
      full: true,
      narrowedBy: ["own-team"],
    });
    await world.grant(alice.email, [write, search]);
  });
  beforeEach(async () => {
    everything = await world.delegation({
      owner: alice,
      service,
      rights: [{ resource: wiki, scopes: [write], mode: "FULL" }],
    });
  });

  it("issues a writing scope", async () => {
    const { idJag, status } = await ask([write]);
    expect(status).toBe(200);
    expect(decodeJwt(idJag!).scope).toBe(write);
  });

  it("does not issue a scope that was added later", async () => {
    // Open and held, but the person never saw it.
    expect(await ask([write, search])).toMatchObject({ reason: "not_delegable", status: 400 });
    expect((await world.history(everything)).at(-1)!.metadata).toMatchObject({
      delegation: { detail: "not_confirmed" },
    });
  });

  it("asks again when reading became full", async () => {
    const reading = await world.delegation({
      owner: alice,
      service,
      rights: [{ resource: wiki, scopes: [search], mode: "READ" }],
    });
    expect(await ask([search], { delegationId: reading })).toMatchObject({
      reason: "not_delegable",
    });
    expect((await world.history(reading)).at(-1)!.metadata).toMatchObject({
      delegation: { detail: "mode_changed" },
    });
    await db.resourceScope.updateMany({
      where: { resourceId: wiki.id },
      data: { delegationMode: "READ" },
    });
    await during(setWiki({ delegationFull: false }, { delegationFull: true }), async () => {
      // Open for reading, both what was called reading and what was called more.
      expect((await ask([search], { delegationId: reading })).status).toBe(200);
      expect((await ask([write])).status).toBe(200);
    });
  });

  it("adds a limiting scope the person holds without being asked", async () => {
    await world.grant(alice.email, [own]);
    try {
      const { idJag, body } = await ask([write]);
      expect(decodeJwt(idJag!).scope).toBe([own, write].join(" "));
      expect(body.scope).toBe([own, write].join(" "));
      expect((await world.history(everything)).at(-1)!.metadata).toMatchObject({
        requestedScopes: [write],
        grantedScopes: [own, write],
      });
      // Once it no longer belongs to the resource, it is no scope to issue there.
      await during(
        setWiki({ delegationNarrowedBy: [] }, { delegationNarrowedBy: [own] }),
        async () => expect(decodeJwt((await ask([write])).idJag!).scope).toBe(write),
      );
    } finally {
      await world.withdraw(alice.email, own);
    }
    expect(decodeJwt((await ask([write])).idJag!).scope).toBe(write);
  });

  // Without the limiting scope the agent could do more than its person, so there is no token at all.
  it("issues nothing while a limiting scope the person holds is halted", async () => {
    const stop = () => halt(world.adminId, { resourceId: wiki.id, scopeId: wiki.scopes[own]! });
    await during(stop, async () => {
      // Whom it does not limit, it does not stop.
      expect(decodeJwt((await ask([write])).idJag!).scope).toBe(write);
      await world.grant(alice.email, [own]);
      try {
        expect(await ask([write])).toMatchObject({ reason: "service_stopped", idJag: undefined });
        expect((await world.history(everything)).at(-1)!.metadata).toMatchObject({
          delegation: { detail: "halted_right" },
        });
      } finally {
        await world.withdraw(alice.email, own);
      }
    });
  });

  it("issues nothing with a limiting scope that is forbidden by now", async () => {
    const confirmed = await world.delegation({
      owner: alice,
      service,
      rights: [{ resource: wiki, scopes: [write], mode: "FULL", narrowedBy: [own] }],
    });
    await world.grant(alice.email, [own]);
    try {
      await during(
        setWiki(
          { delegationNarrowedBy: [], delegationExcept: [own] },
          { delegationNarrowedBy: [own], delegationExcept: [] },
        ),
        async () => {
          expect(await ask([write], { delegationId: confirmed })).toMatchObject({
            reason: "not_delegable",
            idJag: undefined,
          });
          expect((await world.history(confirmed)).at(-1)!.metadata).toMatchObject({
            delegation: { detail: "forbidden", ban: own },
          });
        },
      );
      expect((await ask([write], { delegationId: confirmed })).status).toBe(200);
    } finally {
      await world.withdraw(alice.email, own);
    }
  });

  it("issues nothing while a directory is silent about limiting scopes", async () => {
    directory.unreachable = true;
    expect(await ask([write])).toMatchObject({
      reason: "directory_unavailable",
      status: 503,
      idJag: undefined,
    });
  });

  it("takes as many scopes at once as a resource can list", async () => {
    const scopes = Array.from({ length: 100 }, (_, index) => `goals:read-${index}`);
    // Not confirmed, but nothing is wrong with the request.
    expect(await ask(scopes)).toMatchObject({ reason: "not_delegable" });
  });
});

describe("the audit", () => {
  it("gives no token without a record", async () => {
    const failing = {
      write: vi.fn(async (event: Parameters<typeof prismaAuditWriter.write>[0]) => {
        if (event.eventType === "id_jag.issued") throw new Error("disk full");
      }),
    };
    const answer = await requestGrant(run(), failing);
    expect(answer).toMatchObject({
      status: 500,
      error: "server_error",
      reason: null,
      idJag: undefined,
    });
    expect(JSON.stringify(answer.body)).not.toContain("disk full");
    expect(failing.write.mock.calls.map(([event]) => event.eventType)).toEqual([
      "id_jag.issued",
      "id_jag.failed",
    ]);
    expect(failing.write.mock.calls[1]![0]).toMatchObject({
      reasonCode: "audit_store_unavailable",
      actorType: "agent",
      delegationId,
    });
  });

  it("gives no token when the record cannot be committed", async () => {
    const answer = await requestGrant(run(), {
      async write(event, tx) {
        await prismaAuditWriter.write(event, tx);
        // The database goes away between the record and the commit.
        if (tx) await tx.$executeRaw`SELECT pg_terminate_backend(pg_backend_pid())`.catch(() => 0);
      },
    });
    expect(answer).toMatchObject({ status: 500, idJag: undefined });
    const events = await world.history(delegationId);
    expect(events.map(({ eventType }) => eventType)).toEqual(["id_jag.failed"]);
  });

  it("holds one record for each issued token", async () => {
    const answers = await Promise.all([1, 2, 3].map(() => requestGrant(run())));
    const issued = answers.map(({ idJag }) => decodeJwt(idJag!).jti).sort();
    const recorded = (await world.history(delegationId)).map(({ subjectId }) => subjectId).sort();
    expect(recorded).toEqual(issued);
  });
});

describe("a fresh installation", () => {
  it("opens nothing", async () => {
    const closed = await world.resource("closed", {
      scopes: ["closed"],
      agentServices: [],
      maxDays: null,
    });
    await db.resourceScope.updateMany({
      where: { resourceId: closed.id },
      data: { delegationMode: null },
    });
    const id = await world.delegation({
      owner: alice,
      service,
      rights: [{ resource: closed, scopes: [world.scope("closed")] }],
    });
    expect(
      await requestGrant({
        service,
        delegationId: id,
        resource: closed.identifier,
        scopes: [world.scope("closed")],
      }),
    ).toMatchObject({ reason: "not_delegable", idJag: undefined });
  });
});
