import { describe, expect, it } from "vitest";
import { storedDelegation, type ResourceDelegation } from "../src/server/delegations/contracts";
import { neverDelegable } from "../src/server/delegations/deny-list";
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

  it("needs a term, named services and a sentence for every right", () => {
    const right = open.scopes["goals:read"];
    for (const [name, delegation] of Object.entries({
      "no term": { ...open, maxDays: undefined },
      "no days": { ...open, maxDays: 0 },
      "too many days": { ...open, maxDays: 91 },
      "half a day": { ...open, maxDays: 1.5 },
      "no services named": { ...open, agentServices: undefined },
      "an empty list of services": { ...open, agentServices: [] },
      "too many services": {
        ...open,
        agentServices: Array.from({ length: 21 }, (_, index) => `agent-runner-${index}`),
      },
      "a service that is no client ID": { ...open, agentServices: ["agent runner"] },
      "no rights": { ...open, scopes: {} },
      "no mode": { ...open, scopes: { "goals:read": { says } } },
      "another mode": { ...open, scopes: { "goals:read": { ...right, mode: "write" } } },
      "no sentence": { ...open, scopes: { "goals:read": { mode: "read" } } },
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
      "an unknown field of a right": {
        ...open,
        scopes: { "goals:read": { ...right, confidential: true } },
      },
    }))
      expect(() => manifest(delegation), name).toThrow();
  });

  it("opens only scopes of the resource", () => {
    expect(() => manifest({ ...open, scopes: { "goals:export": { mode: "read", says } } })).toThrow(
      /goals:export is not a scope of this resource/,
    );
  });

  it("refuses scopes that must never be delegated", () => {
    for (const scope of ["goals:write", "weldall:login"])
      expect(() => manifest({ ...open, scopes: { [scope]: { mode: "read", says } } })).toThrow(
        new RegExp(`${scope} can never be delegated`),
      );
  });

  it("refuses a scope that another one narrows", () => {
    expect(() =>
      manifest({
        ...open,
        scopes: { "goals:read": { mode: "read", says, narrowedBy: ["goals:list"] } },
      }),
    ).toThrow(/goals:read is narrowed by goals:list.*cannot be opened yet/);
    expect(() =>
      manifest({ ...open, scopes: { "goals:read": { mode: "read", says, narrowedBy: [] } } }),
    ).toThrow();
  });
});

describe("scopes that must never be delegated", () => {
  it.each([
    "weldall:administer",
    "weldall:login",
    "weldall:anything-new",
    "contracts:sign",
    "contracts:signature",
    "polls:vote",
    "leave:approve",
    "leave:approvals",
    "secrets:list",
    "vault:api-key",
    "vault:api_keys",
    "docs:publish",
    "users:impersonate",
    "users:impersonation",
    "users.admin:read",
    "goals:read.write",
    "goals:create",
    "mail:send",
    "goals:delete",
  ])("refuses %s", (scope) => {
    expect(neverDelegable(scope)).toEqual(expect.stringMatching(/\w/));
  });

  it.each([
    "goals:read",
    "design:list",
    "keyboard:read",
    "monkeys:read",
    "sender-statistics:view",
    "expenses:read",
    "weldallish:read",
  ])("leaves %s to the administrator", (scope) => {
    expect(neverDelegable(scope)).toBeNull();
  });
});

describe("stored rights for agents", () => {
  const row = (
    says: string | null,
    delegationMaxDays: number | null = 90,
    delegationServices = ["b", "a"],
  ) => ({
    delegationMaxDays,
    delegationServices,
    scopes: [
      { delegationSays: says, scope: { key: "goals:read" } },
      { delegationSays: null, scope: { key: "goals:list" } },
    ],
  });

  it("reads back what the manifest opened", () => {
    expect(storedDelegation(row(says))).toEqual({ ...open, agentServices: ["a", "b"] });
  });

  it("reads anything incomplete as closed", () => {
    expect(storedDelegation(row(null))).toBeUndefined();
    expect(storedDelegation(row(says, null))).toBeUndefined();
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
