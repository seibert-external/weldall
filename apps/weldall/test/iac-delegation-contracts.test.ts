import { describe, expect, it } from "vitest";
import {
  connectorDelegationState,
  isWeldallScope,
  openScopes,
  saysItWrites,
  storedDelegation,
  type ResourceDelegation,
} from "../src/server/delegations/contracts";
import { digest, parseDesiredState } from "../src/server/iac/contracts";
import { createPlan, type CurrentObject } from "../src/server/iac/planner";

const workspace = {
  id: "67ade6dc-0000-4000-8000-000000000000",
  name: "platform",
  issuer: "https://weldall.example.com",
};
const says = "Read goals and activities of colleagues";
const open = {
  maxDays: 90,
  agentServices: ["agent-runner"],
  scopes: { "goals:read": { mode: "read", says } },
};
const full = { access: "full", maxDays: 90, agentServices: ["agent-runner"] };
const manifest = (delegation?: unknown, resource: Record<string, unknown> = {}) =>
  parseDesiredState({
    apiVersion: "weldall.dev/v1",
    workspace,
    scopes: { read: { key: "goals:read", description: "Read goals" } },
    resources: {
      goals: {
        key: "goals",
        name: "Goals",
        resourceIdentifier: "https://goals.example.com/api",
        authorizationServer: "https://goals.example.com",
        downstreamClientId: "weldall-cli-at-goals",
        enabled: true,
        requestPrefixes: ["https://goals.example.com/api"],
        scopes: ["goals:read", "goals:list", "goals:write", "weldall:login"],
        ...(delegation === undefined ? {} : { delegation }),
        ...resource,
      },
    },
    machines: {
      agent_runner: {
        clientId: "agent-runner",
        name: "Agent runner",
        enabled: true,
        resources: [],
        scopes: ["weldall:delegations"],
      },
    },
  });

describe("rights for agents in the manifest", () => {
  it("keeps the checksum of every manifest that opens nothing", () => {
    // Computed before the manifest knew the block.
    expect(digest(manifest())).toBe(
      "81ce132a1080aa114fd4fc8d3fcf570fd5d78c33d3f486151b37ecf31b06ab6a",
    );
    expect(manifest().resources.goals).not.toHaveProperty("delegation");
    expect(digest(manifest(open))).not.toBe(digest(manifest()));
  });

  it("canonicalizes the agent services", () => {
    const listed = (agentServices: string[]) => manifest({ ...open, agentServices });
    expect(listed(["b", "a", "b"]).resources.goals!.delegation).toEqual({
      ...open,
      agentServices: ["a", "b"],
    });
    expect(digest(listed(["b", "a"]))).toBe(digest(listed(["a", "b"])));
  });

  it("opens every scope in one line, and keeps that line short", () => {
    expect(manifest(full).resources.goals!.delegation).toEqual(full);
    const narrowed = { ...full, narrowedBy: ["goals:own-team", "goals:list", "goals:own-team"] };
    const scopes = ["goals:read", "goals:list", "goals:own-team"];
    expect(manifest(narrowed, { scopes }).resources.goals!.delegation).toEqual({
      ...full,
      narrowedBy: ["goals:list", "goals:own-team"],
    });
  });

  it("opens single scopes for reading or in full, with or without a sentence", () => {
    const scopes = {
      "goals:read": { mode: "read" },
      "goals:write": { mode: "full" },
      "goals:list": { mode: "full", says: "List and sort the goals of colleagues" },
    };
    expect(manifest({ ...open, scopes }).resources.goals!.delegation).toEqual({ ...open, scopes });
  });

  it("needs a term, named services and a mode for every right", () => {
    const right = open.scopes["goals:read"];
    for (const [name, delegation] of Object.entries({
      "no term": { ...open, maxDays: undefined },
      "no days": { ...open, maxDays: 0 },
      "too many days": { ...open, maxDays: 366 },
      "half a day": { ...open, maxDays: 1.5 },
      "no services named": { ...open, agentServices: undefined },
      "an empty list of services": { ...open, agentServices: [] },
      "too many services": {
        ...open,
        agentServices: Array.from({ length: 21 }, (_, index) => `agent-runner-${index}`),
      },
      "a service that is no client ID": { ...open, agentServices: ["agent runner"] },
      "no rights": { ...open, scopes: {} },
      "neither form": { ...open, scopes: undefined },
      "both forms": { ...open, access: "full" },
      "another access": { ...full, access: "read" },
      "access that is only hinted at": { ...full, access: true },
      "no mode": { ...open, scopes: { "goals:read": { says } } },
      "another mode": { ...open, scopes: { "goals:read": { ...right, mode: "write" } } },
      "a short sentence": { ...open, scopes: { "goals:read": { ...right, says: "Read it" } } },
      "a long sentence": {
        ...open,
        scopes: { "goals:read": { ...right, says: "a".repeat(161) } },
      },
      "hidden text": {
        ...open,
        scopes: { "goals:read": { ...right, says: "Read goals \u202eslaog daeR" } },
      },
      "a line break": {
        ...open,
        scopes: { "goals:read": { ...right, says: "Read goals\nand more" } },
      },
      "an unknown field": { ...open, rules: [] },
      "no limiting scope": { ...open, narrowedBy: [] },
      "a limiting scope that is no scope": { ...open, narrowedBy: ["own team"] },
      "an unknown field of a right": {
        ...open,
        scopes: { "goals:read": { ...right, confidential: true } },
      },
    }))
      expect(() => manifest(delegation), name).toThrow();
  });

  it("allows the longest term", () => {
    expect(() => manifest({ ...open, maxDays: 365 })).not.toThrow();
  });

  it("says which form is missing or too much", () => {
    for (const delegation of [
      { ...open, scopes: undefined },
      { ...open, access: "full" },
    ])
      expect(() => manifest(delegation)).toThrow(/Give either access: full or single scopes/);
  });

  it("names only scopes of the resource", () => {
    const right = open.scopes["goals:read"];
    for (const delegation of [
      { ...open, scopes: { "goals:export": right } },
      { ...open, narrowedBy: ["goals:export"] },
      { ...full, narrowedBy: ["goals:export"] },
    ])
      expect(() => manifest(delegation)).toThrow(/goals:export is not a scope of this resource/);
  });

  it("never opens Weldall's own scopes", () => {
    for (const delegation of [
      { ...open, scopes: { "weldall:login": { mode: "full" } } },
      { ...full, narrowedBy: ["weldall:login"] },
    ])
      expect(() => manifest(delegation)).toThrow(
        /weldall:login can never be delegated: it is a scope of Weldall itself/,
      );
    // The short form skips them.
    expect(() => manifest(full)).not.toThrow();
  });

  it("does not call a writing scope reading", () => {
    expect(() => manifest({ ...open, scopes: { "goals:write": { mode: "read" } } })).toThrow(
      /goals:write says that it changes something \(\\"write\\"\)\. Open it with mode: full/,
    );
    expect(() => manifest({ ...open, scopes: { "goals:write": { mode: "full" } } })).not.toThrow();
  });

  it.each([
    "contracts:sign",
    "polls:vote",
    "leave:approve",
    "users.admin:read",
    "vault:api-token",
    "docs:publish",
    "users:impersonate",
  ])("opens %s", (scope) => {
    for (const mode of ["read", "full"])
      expect(() =>
        manifest({ ...open, scopes: { [scope]: { mode } } }, { scopes: [scope] }),
      ).not.toThrow();
  });
});

describe("connectors for agents in the manifest", () => {
  const connector = (delegation?: unknown) =>
    parseDesiredState({
      apiVersion: "weldall.dev/v1",
      workspace,
      connectors: {
        jira: {
          key: "jira",
          name: "Jira",
          type: "mcp",
          enabled: true,
          envelopeProvider: "LOCAL_ENV",
          requiredScopes: [],
          provider: { url: "https://mcp.example.com/mcp", scopes: [] },
          ...(delegation === undefined ? {} : { delegation }),
        },
      },
    });

  it("keeps the checksum of every manifest that opens nothing", () => {
    // Computed before the manifest knew the block.
    expect(digest(connector())).toBe(
      "e418a637dc78958a5e12e16aa707e51bcdc888e43ce55ca8b39b872b98c93ec8",
    );
    expect(connector().connectors.jira).not.toHaveProperty("delegation");
  });

  it("opens a connector only with access: full", () => {
    expect(
      connector({ ...full, agentServices: ["b", "a", "b"] }).connectors.jira!.delegation,
    ).toEqual({ ...full, agentServices: ["a", "b"] });
    expect(() => connector({ ...full, maxDays: 365 })).not.toThrow();
    for (const [name, delegation] of Object.entries({
      "nothing written out": { ...full, access: undefined },
      "another access": { ...full, access: "read" },
      "no term": { ...full, maxDays: undefined },
      "too many days": { ...full, maxDays: 366 },
      "no services named": { ...full, agentServices: [] },
      "single scopes": { ...full, scopes: open.scopes },
      "limiting scopes": { ...full, narrowedBy: ["goals:own-team"] },
    }))
      expect(() => connector(delegation), name).toThrow();
  });
});

describe("what a scope says about itself", () => {
  it.each([
    ["goals:read.write", "write"],
    ["goals:create", "create"],
    ["mail:Send", "send"],
    ["goals:delete_all", "delete"],
  ])("reads that %s changes something", (scope, word) => {
    expect(saysItWrites(scope)).toBe(word);
  });

  it.each(["goals:read", "sender-statistics:view", "contracts:sign", "vault:api-key"])(
    "reads nothing into %s",
    (scope) => {
      expect(saysItWrites(scope)).toBeNull();
    },
  );

  it("knows Weldall's own scopes, also future ones", () => {
    expect(isWeldallScope("weldall:anything-new")).toBe(true);
    expect(isWeldallScope("weldallish:read")).toBe(false);
  });
});

describe("stored rights for agents", () => {
  const scope = (key: string, delegationMode: "READ" | "FULL" | null, delegationSays?: string) => ({
    scopeId: `id of ${key}`,
    delegationMode,
    delegationSays: delegationSays ?? null,
    scope: { key, description: `Description of ${key}` },
  });
  const row = (changed: Partial<Parameters<typeof openScopes>[0]> = {}) => ({
    delegationMaxDays: 90,
    delegationServices: ["b", "a"],
    delegationFull: false,
    delegationNarrowedBy: ["goals:own-team", "goals:elsewhere"],
    scopes: [
      scope("goals:read", "READ", says),
      scope("goals:write", "FULL"),
      scope("goals:own-team", null),
      scope("weldall:login", null),
    ],
    ...changed,
  });

  it("reads back what the manifest opened", () => {
    const common = { maxDays: 90, agentServices: ["a", "b"], narrowedBy: ["goals:own-team"] };
    expect(storedDelegation(row())).toEqual({
      ...common,
      scopes: { "goals:read": { mode: "read", says }, "goals:write": { mode: "full" } },
    });
    expect(storedDelegation(row({ delegationFull: true }))).toEqual({ ...common, access: "full" });
    expect(storedDelegation(row({ delegationNarrowedBy: [] }))).not.toHaveProperty("narrowedBy");
  });

  it("lists the open scopes with what people read about them", () => {
    expect(openScopes(row())).toEqual([
      { id: "id of goals:read", key: "goals:read", mode: "READ", says },
      {
        id: "id of goals:write",
        key: "goals:write",
        mode: "FULL",
        says: "Description of goals:write",
      },
    ]);
    // In full, whatever a single scope says, and never one of Weldall's own.
    expect(openScopes(row({ delegationFull: true }))).toEqual(
      ["goals:read", "goals:write", "goals:own-team"].map((key) => ({
        id: `id of ${key}`,
        key,
        mode: "FULL",
        says: `Description of ${key}`,
      })),
    );
  });

  it("reads anything incomplete as closed", () => {
    for (const closed of [
      row({ scopes: [scope("goals:read", null, says)] }),
      row({ delegationMaxDays: null }),
      row({ delegationMaxDays: null, delegationFull: true }),
    ]) {
      expect(storedDelegation(closed)).toBeUndefined();
      expect(openScopes(closed)).toEqual([]);
    }
  });

  it("reads connectors the same way", () => {
    expect(
      connectorDelegationState({ delegationMaxDays: 30, delegationServices: ["b", "a"] }),
    ).toEqual({ delegation: { access: "full", maxDays: 30, agentServices: ["a", "b"] } });
    expect(
      connectorDelegationState({ delegationMaxDays: null, delegationServices: ["a"] }),
    ).toEqual({});
  });
});

describe("plans that open rights for agents", () => {
  const second = { "goals:list": { mode: "read", says: "List goals of colleagues" } } as const;
  const current = (
    delegation: ResourceDelegation | undefined,
    changed: Partial<CurrentObject> = {},
  ): CurrentObject => {
    const state = manifest(delegation).resources.goals!;
    return {
      address: "resource.goals",
      kind: "resource",
      id: "resource",
      identity: state.key,
      version: 3,
      ownerWorkspaceId: workspace.id,
      state,
      ...changed,
    };
  };
  const planned = (delegation: unknown, object?: CurrentObject, resource?: object) => {
    const plan = createPlan(manifest(delegation, resource as Record<string, unknown>), {
      revision: 1,
      objects: object ? [object] : [],
    });
    return plan.actions.find(({ address }) => address === "resource.goals")!;
  };
  const stored = manifest(open).resources.goals!.delegation;
  const needsApproval = (opensForAgents: string[]) => ({
    requiresAuthorityConfirmation: true,
    opensForAgents,
  });

  it("asks for approval when a resource is created, replaced or recreated open", () => {
    expect(planned(open)).toMatchObject({ action: "create", ...needsApproval(["goals:read"]) });
    expect(
      planned(open, current(stored), { resourceIdentifier: "https://goals.example.com/v2" }),
    ).toMatchObject({ action: "replace", ...needsApproval(["goals:read"]) });
    expect(planned(open, current(stored, { state: null, tombstone: true }))).toMatchObject({
      action: "recreate",
      ...needsApproval(["goals:read"]),
    });
  });

  it("asks for approval of every new right, service and longer term", () => {
    expect(planned(open, current(undefined))).toMatchObject({
      action: "update",
      ...needsApproval(["goals:read"]),
    });
    expect(
      planned({ ...open, scopes: { ...open.scopes, ...second } }, current(stored)),
    ).toMatchObject(needsApproval(["goals:list"]));
    const both = { ...stored!, maxDays: 30, scopes: { ...stored!.scopes, ...second } };
    for (const more of [{ maxDays: 31 }, { agentServices: ["agent-runner", "another"] }])
      expect(planned({ ...both, ...more }, current(both))).toMatchObject(
        needsApproval(["goals:list", "goals:read"]),
      );
  });

  it("asks for approval of full access, also where reading was open", () => {
    const writing = (mode: string) => ({ ...open, scopes: { "goals:list": { mode } } });
    const reading = manifest(writing("read")).resources.goals!.delegation;
    expect(planned(writing("full"), current(undefined))).toMatchObject(
      needsApproval(["goals:list (full)"]),
    );
    expect(planned(writing("full"), current(reading))).toMatchObject(
      needsApproval(["goals:list (full)"]),
    );
    expect(planned(full, current(reading))).toMatchObject(
      needsApproval(["goals:list (full)", "goals:read (full)", "goals:write (full)"]),
    );
    // The other way round nothing opens.
    const everything = manifest(full).resources.goals!.delegation;
    for (const less of [writing("read"), writing("full")])
      expect(planned(less, current(everything))).not.toHaveProperty("opensForAgents");
    expect(planned(full, current(everything)).action).toBe("noop");
  });

  it("asks for approval of a scope that full access opens with it", () => {
    const everything = manifest(full).resources.goals!;
    const scopes = [...everything.scopes, "goals:export"];
    expect(planned(full, current(everything.delegation), { scopes })).toMatchObject({
      action: "update",
      ...needsApproval(["goals:export (full)"]),
    });
  });

  it("asks again when a limiting scope is dropped, not when one is added", () => {
    const narrowed = { ...open, narrowedBy: ["goals:list"] };
    const limited = manifest(narrowed).resources.goals!.delegation;
    expect(planned(open, current(limited))).toMatchObject(needsApproval(["goals:read"]));
    const added = planned(narrowed, current(stored));
    expect(added.action).toBe("update");
    expect(added).not.toHaveProperty("requiresAuthorityConfirmation");
  });

  it("asks for approval of a connector", () => {
    const connector = (delegation?: object) => ({
      key: "jira",
      name: "Jira",
      type: "mcp" as const,
      enabled: true,
      envelopeProvider: "LOCAL_ENV" as const,
      requiredScopes: [],
      provider: { url: "https://mcp.example.com/mcp", scopes: [] },
      ...(delegation ? { delegation } : {}),
    });
    const plannedConnector = (after?: object, before?: object, bound = true) => {
      const state = (delegation?: object) =>
        parseDesiredState({
          apiVersion: "weldall.dev/v1",
          workspace,
          connectors: { jira: connector(delegation) },
        });
      return createPlan(state(after), {
        revision: 1,
        objects: bound
          ? [
              {
                address: "connector.jira",
                kind: "connector",
                id: "connector",
                identity: "jira",
                version: 3,
                ownerWorkspaceId: workspace.id,
                state: state(before).connectors.jira,
              },
            ]
          : [],
      }).actions[0]!;
    };
    const access = needsApproval(["full access"]);
    expect(plannedConnector(full, undefined, false)).toMatchObject({ action: "create", ...access });
    expect(plannedConnector(full)).toMatchObject({ action: "update", ...access });
    expect(plannedConnector({ ...full, maxDays: 91 }, full)).toMatchObject(access);
    expect(
      plannedConnector({ ...full, agentServices: ["agent-runner", "another"] }, full),
    ).toMatchObject(access);
    for (const less of [undefined, { ...full, maxDays: 30 }]) {
      const action = plannedConnector(less, full);
      expect(action.action).toBe("update");
      expect(action).not.toHaveProperty("requiresAuthorityConfirmation");
    }
    expect(plannedConnector(full, full).action).toBe("noop");
  });

  it("asks for nothing when rights are closed or only described anew", () => {
    for (const less of [
      undefined,
      { ...open, maxDays: 30 },
      { ...open, scopes: { "goals:read": { mode: "read", says: "Read the goals of the team" } } },
    ]) {
      const action = planned(less, current(stored));
      expect(action.action).toBe("update");
      expect(action).not.toHaveProperty("requiresAuthorityConfirmation");
      expect(action).not.toHaveProperty("opensForAgents");
    }
    expect(planned(open, current(stored)).action).toBe("noop");
    // Any other change of an open resource stays what it was.
    expect(planned(open, current(stored), { name: "Goals of the team" })).not.toHaveProperty(
      "requiresAuthorityConfirmation",
    );
  });
});
