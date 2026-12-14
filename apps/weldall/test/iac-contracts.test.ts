import { describe, expect, it } from "vitest";
import { MACHINE_ONLY_SYSTEM_SCOPE_KEYS } from "@weldall/db";
import { generateEs256KeyPair } from "@weldall/sdk";
import {
  applyRequestSchema,
  canonicalJson,
  digest,
  importRequestSchema,
  moveRequestSchema,
  parseDesiredState,
  unmanageRequestSchema,
} from "../src/server/iac/contracts";
import { createPlan } from "../src/server/iac/planner";
import { PrimitiveMutationError } from "../src/server/domain/primitive-mutations";

const manifest = () =>
  parseDesiredState({
    apiVersion: "weldall.dev/v1",
    workspace: {
      id: "67ade6dc-0000-4000-8000-000000000000",
      name: "platform",
      issuer: "https://weldall.example.com",
    },
    scopes: { read: { key: "expenses:read", description: "Read expenses" } },
  });

describe("native YAML IaC contracts", () => {
  it("validates federation subjects independently of client IDs", () => {
    const machine = {
      clientId: "worker",
      name: "Worker",
      enabled: true,
      resources: [],
      scopes: [],
    };
    const desired = (machines: Record<string, unknown>) =>
      parseDesiredState({ ...manifest(), machines });
    for (const bad of ["", " Human", "bad/subject", "é", "a".repeat(128), 17])
      expect(() => desired({ worker: { ...machine, federationSubject: bad } })).toThrow();
    expect(() =>
      desired({
        worker: { ...machine, federationSubject: "same" },
        dev: { ...machine, clientId: "dev", federationSubject: "same" },
      }),
    ).toThrow(/Duplicate federation subject/);
    expect(desired({ worker: machine }).machines.worker).not.toHaveProperty("federationSubject");
  });

  it("plans canonical CLI logo updates and preserves an empty value", () => {
    const desired = parseDesiredState({
      ...manifest(),
      cli: { logoUrl: "", darkLogoUrl: "https://example.com/dark.svg" },
    });
    expect(desired.cli).toEqual({
      logoUrl: "",
      darkLogoUrl: "https://example.com/dark.svg",
    });
    const plan = createPlan(desired, {
      revision: 1,
      objects: [],
      cliSettings: {
        logoUrl: "https://example.com/old.svg",
        darkLogoUrl: "https://example.com/old-dark.svg",
        version: 4,
      },
    });
    expect(plan.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          address: "cli.default",
          kind: "cli",
          action: "update",
          observedVersion: 4,
        }),
      ]),
    );
    const legacyDesired = parseDesiredState({
      ...manifest(),
      cli: { logoUrl: "https://example.com/old.svg" },
    });
    const legacyPlan = createPlan(legacyDesired, {
      revision: 1,
      objects: [],
      cliSettings: {
        logoUrl: "https://example.com/old.svg",
        darkLogoUrl: "https://example.com/old-dark.svg",
        version: 4,
      },
    });
    expect(legacyPlan.actions).toEqual(
      expect.arrayContaining([expect.objectContaining({ address: "cli.default", action: "noop" })]),
    );

    expect(() =>
      parseDesiredState({ ...manifest(), cli: { logoUrl: "http://example.com/logo.svg" } }),
    ).toThrow();
    expect(() =>
      parseDesiredState({
        ...manifest(),
        cli: { logoUrl: "", darkLogoUrl: "http://example.com/logo-dark.svg" },
      }),
    ).toThrow();
  });

  it("canonicalizes object keys and set relations deterministically", () => {
    expect(canonicalJson({ z: ["b", "a"], a: 1 })).toBe('{"a":1,"z":["b","a"]}');
    expect(digest({ b: 2, a: 1 })).toBe(digest({ a: 1, b: 2 }));
  });

  it("canonicalizes skills and keeps Markdown out of plan actions", () => {
    const desired = parseDesiredState({
      ...manifest(),
      skills: {
        review: {
          slug: "expenses.review",
          title: "Review expenses",
          content: "# Private operating instructions",
          requiredScopes: ["expenses:write", "expenses:read", "expenses:read"],
          visibility: "HIDDEN_IF_UNALLOWED",
          meta: {
            tags: ["finance", "review", "finance"],
            owner: "arbitrary-user-id",
            appearance: { icon: "file-text", futureKey: "preserved" },
          },
          lastUpdatedAt: "not restricted to a timestamp",
        },
      },
    });
    expect(desired.skills.review).toMatchObject({
      requiredScopes: ["expenses:read", "expenses:write"],
      meta: {
        tags: ["finance", "review", "finance"],
        owner: "arbitrary-user-id",
        appearance: { icon: "file-text", futureKey: "preserved" },
      },
      lastUpdatedAt: "not restricted to a timestamp",
    });
    const plan = createPlan(desired, { revision: 0, objects: [] });
    expect(plan.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ address: "skill.review", kind: "skill", action: "create" }),
      ]),
    );
    expect(JSON.stringify(plan)).not.toContain("Private operating instructions");
    expect(
      digest(
        parseDesiredState({
          apiVersion: "weldall.dev/v1",
          workspace: {
            id: "67ade6dc-0000-4000-8000-000000000000",
            name: "platform",
            issuer: "https://weldall.example.com",
          },
          skills: {
            review: {
              slug: "expenses.review",
              title: "Review",
              content: "# Review",
              requiredScopes: ["expenses:write", "expenses:read"],
              visibility: "DEFAULT",
            },
          },
        }),
      ),
    ).toBe("eb6a5c9f9aae3d8bb25ba602e680ca6e7aca2f799a299e68a6f836d200131cd1");
    expect(() =>
      parseDesiredState({
        ...manifest(),
        skills: {
          bad: {
            slug: "Bad slug",
            title: "Bad",
            content: " ",
            requiredScopes: [],
            visibility: "PUBLIC",
          },
        },
      }),
    ).toThrow();
  });

  it.each([[""], ["x".repeat(41)], Array.from({ length: 21 }, (_, index) => `tag-${index}`)])(
    "rejects invalid skill tags",
    (tags) => {
      expect(() =>
        parseDesiredState({
          ...manifest(),
          skills: {
            review: {
              slug: "expenses.review",
              title: "Review expenses",
              content: "# Review expenses",
              requiredScopes: [],
              visibility: "DEFAULT",
              meta: { tags },
            },
          },
        }),
      ).toThrow();
    },
  );

  it("uses slug replacement semantics and requires import for manual collisions", () => {
    const desired = parseDesiredState({
      ...manifest(),
      scopes: {},
      skills: {
        review: {
          slug: "expenses.review",
          title: "Review expenses",
          content: "# Review",
          requiredScopes: [],
          visibility: "DEFAULT",
        },
      },
    });
    const bound = {
      address: "skill.review",
      kind: "skill" as const,
      id: "old",
      identity: "expenses.old",
      version: 1,
      ownerWorkspaceId: desired.workspace.id,
      state: {
        ...desired.skills.review,
        slug: "expenses.old",
      },
    };
    expect(createPlan(desired, { revision: 1, objects: [bound] }).actions[0]).toMatchObject({
      action: "replace",
      kind: "skill",
    });
    const collision = { ...bound, address: undefined, id: "manual", identity: "expenses.review" };
    const blocked = createPlan(desired, { revision: 1, objects: [collision] });
    expect(blocked.blockers[0]).toMatchObject({ code: "MANUAL_COLLISION" });
  });

  it("blocks a live skill collision before recreating a tombstoned binding", () => {
    const desired = parseDesiredState({
      ...manifest(),
      scopes: {},
      skills: {
        review: {
          slug: "expenses.review",
          title: "Review expenses",
          content: "# Review",
          requiredScopes: [],
          visibility: "DEFAULT",
        },
      },
    });
    const tombstone = {
      address: "skill.review",
      kind: "skill" as const,
      id: "binding",
      identity: "expenses.review",
      version: 0,
      ownerWorkspaceId: desired.workspace.id,
      state: null,
      tombstone: true,
    };
    for (const collision of [
      {
        kind: "skill" as const,
        id: "manual",
        identity: "expenses.review",
        version: 1,
        state: desired.skills.review,
      },
      {
        address: "skill.other",
        kind: "skill" as const,
        id: "other",
        identity: "expenses.review",
        version: 2,
        ownerWorkspaceId: "67ade6dc-0000-4000-8000-000000000001",
        state: desired.skills.review,
      },
    ]) {
      const plan = createPlan(desired, { revision: 2, objects: [collision, tombstone] });
      expect(plan.actions).toEqual([]);
      expect(plan.blockers).toEqual([
        expect.objectContaining({
          address: "skill.review",
          code: collision.ownerWorkspaceId ? "OWNED_BY_OTHER_WORKSPACE" : "MANUAL_COLLISION",
        }),
      ]);
    }
  });

  it("includes observed object versions in the canonical plan contract", () => {
    const desired = manifest();
    const current = {
      address: "scope.read",
      kind: "scope" as const,
      id: "managed",
      identity: "expenses:read",
      version: 4,
      ownerWorkspaceId: desired.workspace.id,
      state: { key: "expenses:read", description: "Admin-edited" },
    };
    const first = createPlan(desired, { revision: 3, objects: [current] });
    const second = createPlan(desired, {
      revision: 3,
      objects: [{ ...current, version: current.version + 1 }],
    });

    expect(first.actions).toEqual([
      expect.objectContaining({
        address: "scope.read",
        action: "update",
        observedVersion: 4,
      }),
    ]);
    expect(first.digest).toBe("cf4b42e8a2ff6164354244e3c8414b24935ea7331e3be7eac50d34eaac31e288");
    expect(first.digest).not.toBe(second.digest);
    expect(JSON.stringify(first)).not.toContain("Admin-edited");
  });

  it("accepts provider group IDs up to the persistence limit", () => {
    const desired = {
      apiVersion: "weldall.dev/v1",
      workspace: { id: crypto.randomUUID(), name: "x", issuer: "https://weldall.example.com" },
      groupAssignments: {
        staged: { provider: "directory", groupId: "g".repeat(191), scopes: ["expenses:read"] },
      },
    };
    expect(parseDesiredState(desired).groupAssignments.staged?.groupId).toHaveLength(191);
    expect(() =>
      parseDesiredState({
        ...desired,
        groupAssignments: {
          staged: { ...desired.groupAssignments.staged, groupId: "g".repeat(192) },
        },
      }),
    ).toThrow();
  });

  it("rejects private JWK material and machine-only human grants", () => {
    expect(() =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace: { id: crypto.randomUUID(), name: "x", issuer: "https://weldall.example.com" },
        machines: {
          runner: {
            clientId: "runner",
            name: "Runner",
            enabled: true,
            publicKeys: { key: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "secret" } },
            resources: [],
            scopes: ["weldall:iac"],
          },
        },
      }),
    ).toThrow();
    for (const scope of MACHINE_ONLY_SYSTEM_SCOPE_KEYS) {
      expect(() =>
        parseDesiredState({
          apiVersion: "weldall.dev/v1",
          workspace: {
            id: crypto.randomUUID(),
            name: "x",
            issuer: "https://weldall.example.com",
          },
          emailAssignments: { alice: { email: "alice@example.com", scopes: [scope] } },
        }),
      ).toThrow(/machine-only/);
    }
  });

  it("reserves weldall:automations for exactly one machine", () => {
    const workspace = { id: crypto.randomUUID(), name: "x", issuer: "https://weldall.example.com" };
    const machine = (clientId: string) => ({
      clientId,
      name: clientId,
      enabled: true,
      resources: [],
      scopes: ["weldall:automations"],
    });
    expect(
      parseDesiredState({ apiVersion: "weldall.dev/v1", workspace, machines: { a: machine("a") } })
        .machines.a,
    ).toMatchObject({ scopes: ["weldall:automations"] });
    expect(() =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace,
        machines: { a: machine("a"), b: machine("b") },
      }),
    ).toThrow(/weldall:automations/);
    expect(() =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace,
        groupAssignments: {
          staff: { provider: "entra", groupId: "staff", scopes: ["weldall:automations"] },
        },
      }),
    ).toThrow(/machine-only/);
  });

  it("bounds connector leases", () => {
    const google = {
      key: "google",
      name: "Google",
      type: "google",
      enabled: false,
      envelopeProvider: "LOCAL_ENV",
      requiredScopes: [],
      provider: {
        clientId: "test.apps.googleusercontent.com",
        allowedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        defaultScopes: [],
      },
    };
    const withConnector = (connector: Record<string, unknown>) =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace: {
          id: "67ade6dc-0000-4000-8000-000000000000",
          name: "platform",
          issuer: "https://weldall.example.com",
        },
        connectors: { google: connector },
      });
    const leased = withConnector({ ...google, leases: { maxDays: 365 } });
    expect(leased.connectors.google).toMatchObject({ leases: { maxDays: 365 } });
    expect(digest(leased)).not.toBe(digest(withConnector(google)));
    for (const maxDays of [0, 400, 1.5])
      expect(() => withConnector({ ...google, leases: { maxDays } })).toThrow(/"maxDays"/);
    expect(() => withConnector({ ...google, leases: { enabled: true, maxDays: 90 } })).toThrow();
  });

  it("scopes logical addresses to the current workspace while collisions remain global", () => {
    const desired = manifest();
    const plan = createPlan(desired, {
      revision: 2,
      objects: [
        {
          address: "scope.read",
          kind: "scope",
          id: "other",
          identity: "other:read",
          version: 1,
          ownerWorkspaceId: "67ade6dc-0000-4000-8000-000000000001",
          state: { key: "other:read", description: "Other workspace" },
        },
        {
          address: "scope.different_address",
          kind: "scope",
          id: "collision",
          identity: "expenses:read",
          version: 1,
          ownerWorkspaceId: "67ade6dc-0000-4000-8000-000000000001",
          state: { key: "expenses:read", description: "Owned elsewhere" },
        },
      ],
    });
    expect(plan.actions).toEqual([]);
    expect(plan.blockers).toEqual([
      expect.objectContaining({
        code: "OWNED_BY_OTHER_WORKSPACE",
        address: "scope.read",
      }),
    ]);
  });

  it("leaves manual omissions alone and blocks natural-key collisions", () => {
    const plan = createPlan(manifest(), {
      revision: 0,
      objects: [
        {
          kind: "scope",
          id: "manual",
          identity: "expenses:read",
          version: 1,
          state: { key: "expenses:read", description: "manual" },
        },
      ],
    });
    expect(plan.actions).toEqual([]);
    expect(plan.blockers[0]).toMatchObject({ code: "MANUAL_COLLISION", address: "scope.read" });
  });

  it("uses key summaries and never JWK coordinates in plan actions", async () => {
    const nextKey = (await generateEs256KeyPair()).publicJwk;
    const desired = parseDesiredState({
      ...manifest(),
      scopes: {},
      machines: {
        runner: {
          clientId: "runner",
          name: "Runner",
          enabled: true,
          publicKeys: { next: nextKey },
          resources: [],
          scopes: ["weldall:iac"],
        },
      },
    });
    const plan = createPlan(desired, {
      revision: 1,
      objects: [
        {
          address: "machine.runner",
          kind: "machine",
          id: "runner",
          identity: "runner",
          version: 1,
          ownerWorkspaceId: desired.workspace.id,
          state: {
            clientId: "runner",
            name: "Runner",
            enabled: true,
            publicKeys: { old: { kty: "EC", crv: "P-256", x: "old-x", y: "old-y" } },
            resources: [],
            scopes: ["weldall:iac"],
          },
        },
      ],
    });
    expect(plan.actions.map(({ action }) => action)).toEqual([
      "register_key",
      "update",
      "revoke_key",
    ]);
    expect(JSON.stringify(plan.actions)).not.toMatch(/next-x|old-x|\"x\"|\"y\"/);
    expect(plan.actions[0]).toMatchObject({ keyId: "next", keyThumbprint: expect.any(String) });
    expect(plan.actions[2]).toMatchObject({ keyId: "old", irreversible: true });
  });

  it("keeps primitive failures bounded and free of JWK coordinates", () => {
    const error = new PrimitiveMutationError("CONFLICT", "Key ID old is immutable.", {
      currentVersion: 2,
    });
    expect(JSON.stringify(error)).not.toMatch(/"d"|"x"|"y"|manifest|private/i);
    expect(error.details).toEqual({ currentVersion: 2 });
  });

  it("never includes desired machine key coordinates in canonical plan JSON", async () => {
    const publicJwk = (await generateEs256KeyPair()).publicJwk;
    const desired = parseDesiredState({
      ...manifest(),
      scopes: {},
      machines: {
        runner: {
          clientId: "runner",
          name: "Runner",
          enabled: true,
          publicKeys: { ci: publicJwk },
          resources: [],
          scopes: ["weldall:iac"],
        },
      },
    });
    const output = JSON.stringify(createPlan(desired, { revision: 0, objects: [] }));
    expect(output).not.toContain(publicJwk.x);
    expect(output).not.toContain(publicJwk.y);
  });

  it("rejects unknown and unbounded apply request fields", () => {
    expect(() => applyRequestSchema.parse({ extra: true })).toThrow();
    expect(() =>
      applyRequestSchema.parse({
        manifest: manifest(),
        plannedRevision: 0,
        configDigest: "x".repeat(64),
        planDigest: "a".repeat(64),
        operationId: crypto.randomUUID(),
      }),
    ).toThrow();
  });

  it("plans immutable resource identifiers as replacement", () => {
    const desired = parseDesiredState({
      ...manifest(),
      scopes: {},
      resources: {
        api: {
          key: "api",
          name: "API",
          resourceIdentifier: "https://new.example/api",
          authorizationServer: "https://auth.example",
          downstreamClientId: "api",
          enabled: true,
          skillDiscoveryEnabled: false,
          requestPrefixes: ["https://new.example/api"],
          scopes: [],
        },
      },
    });
    const plan = createPlan(desired, {
      revision: 1,
      objects: [
        {
          address: "resource.api",
          kind: "resource",
          id: "api",
          identity: "api",
          version: 1,
          ownerWorkspaceId: desired.workspace.id,
          state: { ...desired.resources.api, resourceIdentifier: "https://old.example/api" },
        },
      ],
    });
    expect(plan.actions[0]).toMatchObject({ action: "replace" });
  });

  it("refines import addresses to the exact kind prefix at the API schema", () => {
    const workspace = manifest().workspace;
    const base = {
      workspace,
      identity: "expenses:read",
      operationId: crypto.randomUUID(),
    };
    expect(
      importRequestSchema.parse({ ...base, kind: "scope", address: "scope.expenses_read" }),
    ).toMatchObject({ kind: "scope", address: "scope.expenses_read" });
    expect(() =>
      importRequestSchema.parse({ ...base, kind: "scope", address: "resource.expenses_read" }),
    ).toThrow(/exact primitive kind prefix/);
    expect(() =>
      importRequestSchema.parse({ ...base, kind: "emailAssignment", address: "email.person" }),
    ).toThrow();
  });

  it("blocks replacement when the desired natural key already exists", () => {
    const desired = manifest();
    const current = {
      address: "scope.read",
      kind: "scope" as const,
      id: "owned",
      identity: "expenses:old",
      version: 1,
      ownerWorkspaceId: desired.workspace.id,
      state: { key: "expenses:old", description: "Old" },
    };
    for (const collision of [
      {
        kind: "scope" as const,
        id: "manual",
        identity: "expenses:read",
        version: 1,
        state: { key: "expenses:read", description: "Manual" },
      },
      {
        address: "scope.other",
        kind: "scope" as const,
        id: "other",
        identity: "expenses:read",
        version: 1,
        ownerWorkspaceId: "67ade6dc-0000-4000-8000-000000000001",
        state: { key: "expenses:read", description: "Other" },
      },
    ]) {
      const plan = createPlan(desired, { revision: 1, objects: [current, collision] });
      expect(plan.actions).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ action: "replace" })]),
      );
      expect(plan.blockers).toEqual([
        expect.objectContaining({
          address: "scope.read",
          code: collision.ownerWorkspaceId ? "OWNED_BY_OTHER_WORKSPACE" : "MANUAL_COLLISION",
        }),
      ]);
    }
  });

  it("requires a canonical desired snapshot for unmanage", () => {
    const desired = manifest();
    const request = {
      workspaceId: desired.workspace.id,
      address: "scope.read",
      manifest: desired,
      configDigest: digest(desired),
      operationId: crypto.randomUUID(),
    };
    expect(unmanageRequestSchema.parse(request)).toMatchObject(request);
    const canonicalDefaults = parseDesiredState({
      apiVersion: "weldall.dev/v1",
      workspace: desired.workspace,
      resources: {
        api: {
          key: "api",
          name: "API",
          resourceIdentifier: "https://api.example.com/v1",
          authorizationServer: "https://auth.example.com",
          downstreamClientId: "api",
          enabled: true,
          requestPrefixes: ["https://api.example.com/v2", "https://api.example.com/v1"],
          scopes: ["expenses:write", "expenses:read"],
        },
      },
    });
    expect(digest(canonicalDefaults)).toBe(
      "3eebe93e22e7fc279c0b7267f99381a553b55e0caaa894735bf6e6c79d0a3874",
    );
    // Agent discovery switched off is the same manifest; only switched on it is part of it.
    const withAgents = (agentDiscoveryEnabled: boolean) =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace: desired.workspace,
        resources: {
          api: { ...canonicalDefaults.resources.api!, agentDiscoveryEnabled },
        },
      });
    expect(digest(withAgents(false))).toBe(digest(canonicalDefaults));
    expect(withAgents(false).resources.api).not.toHaveProperty("agentDiscoveryEnabled");
    expect(withAgents(true).resources.api).toMatchObject({ agentDiscoveryEnabled: true });
    // The same for app discovery, on its own and next to agent discovery.
    const withApps = (appDiscoveryEnabled: boolean, agentDiscoveryEnabled = false) =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace: desired.workspace,
        resources: {
          api: { ...canonicalDefaults.resources.api!, appDiscoveryEnabled, agentDiscoveryEnabled },
        },
      });
    expect(digest(withApps(false))).toBe(digest(canonicalDefaults));
    expect(digest(withApps(false))).toBe(
      "3eebe93e22e7fc279c0b7267f99381a553b55e0caaa894735bf6e6c79d0a3874",
    );
    expect(withApps(false).resources.api).not.toHaveProperty("appDiscoveryEnabled");
    expect(withApps(true).resources.api).toMatchObject({ appDiscoveryEnabled: true });
    expect(withApps(true).resources.api).not.toHaveProperty("agentDiscoveryEnabled");
    expect(digest(withApps(true))).not.toBe(digest(canonicalDefaults));
    expect(digest(withApps(true))).not.toBe(digest(withAgents(true)));
    expect(digest(withApps(true, true))).not.toBe(digest(withApps(true)));
    const withAutomations = (automationDiscoveryEnabled: boolean) =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace: desired.workspace,
        resources: {
          api: { ...canonicalDefaults.resources.api!, automationDiscoveryEnabled },
        },
      });
    expect(digest(withAutomations(false))).toBe(digest(canonicalDefaults));
    expect(withAutomations(false).resources.api).not.toHaveProperty("automationDiscoveryEnabled");
    expect(withAutomations(true).resources.api).toMatchObject({ automationDiscoveryEnabled: true });
    expect(digest(withAutomations(true))).not.toBe(digest(canonicalDefaults));
    expect(digest(withAutomations(true))).not.toBe(digest(withApps(true)));
    expect(() =>
      unmanageRequestSchema.parse({
        workspaceId: desired.workspace.id,
        address: "scope.read",
        operationId: crypto.randomUUID(),
      }),
    ).toThrow();
  });

  it("rejects empty service relations, noncanonical URLs, and cross-kind state moves", () => {
    expect(() =>
      parseDesiredState({
        apiVersion: "weldall.dev/v1",
        workspace: { id: crypto.randomUUID(), name: "x", issuer: "https://weldall.example.com" },
        resources: {
          api: {
            key: "api",
            name: "API",
            resourceIdentifier: "https://api.example.com/v1",
            authorizationServer: "https://auth.example.com/path",
            downstreamClientId: "api",
            enabled: true,
            requestPrefixes: [],
            scopes: [],
          },
        },
      }),
    ).toThrow();
    expect(() =>
      moveRequestSchema.parse({
        workspaceId: crypto.randomUUID(),
        from: "scope.old",
        to: "resource.new",
        operationId: crypto.randomUUID(),
      }),
    ).toThrow(/same primitive kind/);
  });

  it("plans drift restoration, tombstone recreation, and owned deletion", () => {
    const desired = manifest();
    const drift = createPlan(desired, {
      revision: 3,
      objects: [
        {
          address: "scope.read",
          kind: "scope",
          id: "owned",
          identity: "expenses:read",
          version: 2,
          ownerWorkspaceId: desired.workspace.id,
          state: { key: "expenses:read", description: "changed" },
        },
        {
          address: "scope.old",
          kind: "scope",
          id: "old",
          identity: "expenses:old",
          version: 1,
          ownerWorkspaceId: desired.workspace.id,
          state: {},
        },
      ],
    });
    expect(drift.actions.map(({ address, action }) => [address, action])).toEqual([
      ["scope.read", "update"],
      ["scope.old", "delete"],
    ]);
    const tombstone = createPlan(desired, {
      revision: 4,
      objects: [
        {
          address: "scope.read",
          kind: "scope",
          id: "binding",
          identity: "expenses:read",
          version: 0,
          ownerWorkspaceId: desired.workspace.id,
          state: null,
          tombstone: true,
        },
      ],
    });
    expect(tombstone.actions[0]).toMatchObject({ action: "recreate", drift: true });
  });
});

describe("client policy in IaC", () => {
  const group = { provider: "idp", groupId: "dev", scopes: ["expenses:read"] };
  const issuePath = (value: unknown) => {
    try {
      parseDesiredState(value);
    } catch (error) {
      return (error as { issues: Array<{ path: PropertyKey[] }> }).issues[0]?.path;
    }
    return undefined;
  };
  const cliSettings = {
    logoUrl: "https://example.com/logo.svg",
    darkLogoUrl: "",
    policy: { version: 1, approvalMode: "smart_approve" },
    version: 2,
  };
  const cliAction = (cli: unknown) =>
    createPlan(parseDesiredState({ ...manifest(), cli }), {
      revision: 1,
      objects: [],
      cliSettings,
    }).actions.find((action) => action.address === "cli.default")?.action;

  it("rejects a group policy with an unknown approval mode", () => {
    expect(
      issuePath({
        ...manifest(),
        groupAssignments: { dev: { ...group, policy: { version: 1, approvalMode: "yolo" } } },
      }),
    ).toEqual(["groupAssignments", "dev", "policy", "approvalMode"]);
  });

  it("rejects instructions in the default policy", () => {
    expect(
      issuePath({
        ...manifest(),
        cli: { logoUrl: "", policy: { version: 1, instructions: "x" } },
      }),
    ).toEqual(["cli", "policy"]);
  });

  it("plans an update when only a group policy changes", () => {
    const desired = parseDesiredState({
      ...manifest(),
      groupAssignments: { dev: { ...group, policy: { version: 1, shell: true } } },
    });
    const plan = createPlan(desired, {
      revision: 1,
      objects: [
        {
          address: "groupAssignment.dev",
          kind: "groupAssignment",
          id: "assignment-1",
          identity: "idp:dev",
          version: 3,
          ownerWorkspaceId: desired.workspace.id,
          state: group,
        },
      ],
    });
    expect(plan.actions.find((action) => action.address === "groupAssignment.dev")?.action).toBe(
      "update",
    );
  });

  it("plans a cli update when only the default policy changes", () => {
    expect(
      cliAction({ logoUrl: cliSettings.logoUrl, policy: { version: 1, approvalMode: "auto" } }),
    ).toBe("update");
    expect(cliAction({ logoUrl: cliSettings.logoUrl, policy: null })).toBe("update");
    expect(cliAction({ logoUrl: cliSettings.logoUrl, policy: cliSettings.policy })).toBe("noop");
  });

  it("keeps the default policy when cli.policy is absent", () => {
    expect(cliAction({ logoUrl: cliSettings.logoUrl })).toBe("noop");
  });
});
