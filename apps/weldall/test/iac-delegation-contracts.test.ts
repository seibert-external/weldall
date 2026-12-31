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

  it("does not forbid a scope that limits agents", () => {
    const limited = { ...full, narrowedBy: ["goals:list"] };
    expect(() => manifest({ ...limited, except: ["goals:list"] })).toThrow(
      /goals:list cannot be forbidden: narrowedBy gives it to every agent whose person holds it/,
    );
    expect(() => manifest({ ...limited, except: ["goals:write"] })).not.toThrow();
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
  ])("opens %s, whatever a person decides with it", (scope) => {
    expect(() =>
      manifest({ ...open, scopes: { [scope]: { mode: "full" } } }, { scopes: [scope] }),
    ).not.toThrow();
    expect(() => manifest(full, { scopes: [scope] })).not.toThrow();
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

describe("what a manifest forbids agents", () => {
  const tenant = "6f0c2a4e-0000-4000-8000-000000000001";
  const providers = {
    google: {
      clientId: "id.apps.googleusercontent.com",
      allowedScopes: ["https://www.googleapis.com/auth/gmail.send"],
      defaultScopes: [],
    },
    microsoft: { tenantId: tenant, clientId: tenant, allowedScopes: ["Mail.Send"] },
    atlassian: {
      clientId: "id",
      products: ["jira"],
      allowedScopes: ["read:jira-work"],
      defaultScopes: [],
      grantType: "resource",
    },
    mcp: { url: "https://mcp.example.com/mcp", scopes: [] },
  };
  type ConnectorType = keyof typeof providers;
  const state = (type: ConnectorType, delegation?: unknown) =>
    parseDesiredState({
      apiVersion: "weldall.dev/v1",
      workspace,
      connectors: {
        tool: {
          key: "tool",
          name: "Tool",
          type,
          enabled: true,
          envelopeProvider: "LOCAL_ENV",
          requiredScopes: [],
          provider: providers[type],
          ...(delegation === undefined ? {} : { delegation }),
        },
      },
    });
  const forbid = (type: ConnectorType, ...except: unknown[]) =>
    state(type, { ...full, except }).connectors.tool!.delegation!.except;
  const problem = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      return (error as { issues: { path: unknown[]; message: string }[] }).issues
        .map(({ path, message }) => `${path.join(".")}: ${message}`)
        .join("\n");
    }
    return "";
  };
  const files = "https://www.googleapis.com/drive/v3/files/*";

  it("is sorted and without duplicates, and changes no other manifest", () => {
    expect(
      forbid(
        "google",
        { url: files, method: "DELETE" },
        "mail.send",
        { method: "*", url: "https://sheets.googleapis.com/**" },
        "mail.send",
        { method: "DELETE", url: files },
      ),
    ).toEqual([
      { method: "*", url: "https://sheets.googleapis.com/**" },
      { method: "DELETE", url: files },
      "mail.send",
    ]);
    expect(forbid("microsoft", "mail.send")).toEqual(["mail.send"]);
    expect(forbid("mcp", { tool: "delete_*" }, { tool: "*" })).toEqual([
      { tool: "*" },
      { tool: "delete_*" },
    ]);
    const address = {
      method: "POST",
      url: "https://api.atlassian.com/ex/jira/*/rest/api/3/issue/HR-*/**",
    };
    expect(forbid("atlassian", address)).toEqual([address]);
    // Computed before the block knew what is forbidden.
    expect(digest(state("mcp", full))).toBe(
      "2073f6c3effcfcdcadb5c08063e2af098c6f4356fde79b9c6052fa7a4674a817",
    );
    expect(state("mcp", full).connectors.tool!.delegation).not.toHaveProperty("except");
  });

  it.each<[string, ConnectorType, unknown, string]>([
    ["an unknown action", "google", "mail.read", "no action"],
    ["an action the connector does not have", "atlassian", "mail.send", "Forbid an address"],
    ["an action where there are only tools", "mcp", "mail.send", "Forbid tools"],
    ["a tool where there are only addresses", "google", { tool: "send_mail" }, "no tools"],
    ["an address where there are only tools", "mcp", { method: "*", url: files }, "no addresses"],
    [
      "an address of somebody else",
      "google",
      { method: "GET", url: "https://www.example.com/drive/**" },
      "starts with",
    ],
    [
      "another version of Graph",
      "microsoft",
      { method: "GET", url: "https://graph.microsoft.com/beta/me/messages" },
      "https://graph.microsoft.com/v1.0/",
    ],
    [
      "an address that is refused anyway",
      "google",
      { method: "POST", url: "https://www.googleapis.com/batch/drive/v3" },
      "Leave this address out",
    ],
    [
      "a batch of Graph",
      "microsoft",
      { method: "POST", url: "https://graph.microsoft.com/v1.0/$batch" },
      "Leave this address out",
    ],
    ["no method", "google", { url: files }, "method"],
    ["a method in small letters", "google", { method: "delete", url: files }, "method"],
    ["a method that is none", "google", { method: "HEAD", url: files }, "method"],
    ["a query", "google", { method: "GET", url: `${files}?alt=media` }, "without a query"],
    ["an empty query", "google", { method: "GET", url: `${files}?` }, "without a query"],
    [
      "an address without https",
      "google",
      { method: "GET", url: "http://www.googleapis.com/a" },
      "https",
    ],
    [
      "a spelling the provider would change",
      "google",
      { method: "GET", url: "https://WWW.googleapis.com/a" },
      "https",
    ],
    [
      "** in the middle",
      "google",
      { method: "GET", url: "https://www.googleapis.com/drive/**/a" },
      "last part",
    ],
    [
      "** as a piece of a part",
      "google",
      { method: "GET", url: "https://www.googleapis.com/drive/a**" },
      "last part",
    ],
    [
      "a long address",
      "google",
      { method: "GET", url: `https://www.googleapis.com/${"a".repeat(500)}` },
      "500",
    ],
    ["a tool with a space", "mcp", { tool: "delete issue" }, "tool"],
    ["an empty tool", "mcp", { tool: "" }, "tool"],
    ["two kinds in one", "mcp", { tool: "a", url: files }, "{ tool }"],
    ["something else", "mcp", 7, "{ tool }"],
    ["nothing", "mcp", null, "{ tool }"],
  ])("refuses %s and says why", (_name, type, ban, message) => {
    expect(problem(() => forbid(type, ban))).toContain("connectors.tool.delegation.except.0: ");
    expect(problem(() => forbid(type, ban))).toContain(message);
  });

  it("holds 1 to 50 entries", () => {
    const tools = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ tool: `tool_${index}` }));
    expect(() => forbid("mcp")).toThrow();
    expect(forbid("mcp", ...tools(50))).toHaveLength(50);
    expect(() => forbid("mcp", ...tools(51))).toThrow();
  });

  it("keeps scopes of a resource closed, only next to full access", () => {
    const closed = (except: unknown, block: object = full) =>
      manifest({ ...block, except }).resources.goals!.delegation;
    expect(closed(["goals:write", "goals:list", "goals:write"])).toEqual({
      ...full,
      except: ["goals:list", "goals:write"],
    });
    expect(problem(() => closed(["goals:list"], open))).toContain("next to access: full");
    expect(problem(() => closed(["goals:export"]))).toContain("not a scope of this resource");
    for (const except of [[], [{ tool: "a" }], ["mail send"], "goals:list"])
      expect(() => closed(except), JSON.stringify(except)).toThrow();
  });

  it("is never mistaken for an opening", () => {
    const planned = (
      type: ConnectorType,
      before: unknown[] | undefined,
      after: unknown[] | undefined,
      changed: object = {},
    ) => {
      const block = (except?: unknown[]) => ({ ...full, ...(except ? { except } : {}) });
      return createPlan(state(type, { ...block(after), ...changed }), {
        revision: 1,
        objects: [
          {
            address: "connector.tool",
            kind: "connector",
            id: "connector",
            identity: "tool",
            version: 3,
            ownerWorkspaceId: workspace.id,
            state: state(type, block(before)).connectors.tool,
          },
        ],
      }).actions[0]!;
    };
    const lifted = (...words: string[]) => ({
      action: "update",
      requiresAuthorityConfirmation: true,
      opensForAgents: words.map((text) => `${text} (no longer forbidden)`),
    });
    const remove = { method: "DELETE", url: files };
    // More is forbidden, or the same.
    for (const [before, after] of [
      [undefined, ["mail.send"]],
      [["mail.send"], ["mail.send", remove]],
      [[remove], [{ method: "*", url: files }]],
      [[remove], [{ method: "DELETE", url: "https://www.googleapis.com/drive/v3/**" }]],
      [
        [{ method: "GET", url: "https://www.googleapis.com/drive/v3/files/a*" }],
        [{ method: "GET", url: files }],
      ],
    ] as const) {
      const action = planned("google", before as unknown[], after as unknown as unknown[]);
      expect(action.action).toBe("update");
      expect(action).not.toHaveProperty("opensForAgents");
      expect(action).not.toHaveProperty("requiresAuthorityConfirmation");
    }
    expect(planned("google", ["mail.send"], ["mail.send"]).action).toBe("noop");
    // Less is.
    expect(planned("google", ["mail.send", remove], undefined)).toMatchObject(
      lifted("DELETE www.googleapis.com/drive/v3/files/*", "Send mail"),
    );
    for (const less of [
      { method: "PATCH", url: files },
      { method: "DELETE", url: "https://www.googleapis.com/drive/v3/files/a" },
      { method: "DELETE", url: "https://www.googleapis.com/drive/v3/files/*/permissions/**" },
    ])
      expect(planned("google", [remove], [less]), JSON.stringify(less)).toMatchObject(
        lifted("DELETE www.googleapis.com/drive/v3/files/*"),
      );
    expect(
      planned(
        "google",
        [{ method: "*", url: "https://www.googleapis.com/drive/v3/files/**" }],
        [{ method: "*", url: files }],
      ),
    ).toMatchObject(lifted("Every call to www.googleapis.com/drive/v3/files/**"));
    expect(planned("mcp", [{ tool: "delete_*" }], [{ tool: "*delete*" }])).not.toHaveProperty(
      "opensForAgents",
    );
    expect(planned("mcp", [{ tool: "delete_*" }], [{ tool: "delete_issue" }])).toMatchObject(
      lifted("Tool delete_*"),
    );
    expect(planned("google", ["mail.send"], undefined, { maxDays: 91 })).toMatchObject({
      opensForAgents: ["full access", "Send mail (no longer forbidden)"],
    });
  });

  it("opens a scope of a resource with an approval once it is no longer excepted", () => {
    const planned = (before: object, after: object) =>
      createPlan(manifest(after), {
        revision: 1,
        objects: [
          {
            address: "resource.goals",
            kind: "resource",
            id: "resource",
            identity: "goals",
            version: 3,
            ownerWorkspaceId: workspace.id,
            state: manifest(before).resources.goals!,
          },
        ],
      }).actions.find(({ address }) => address === "resource.goals")!;
    const excepted = { ...full, except: ["goals:write"] };
    expect(planned(excepted, full)).toMatchObject({
      requiresAuthorityConfirmation: true,
      opensForAgents: ["goals:write (full)"],
    });
    expect(planned(full, excepted).action).toBe("update");
    expect(planned(full, excepted)).not.toHaveProperty("opensForAgents");
    expect(planned({ ...excepted, maxDays: 30 }, excepted)).toMatchObject({
      opensForAgents: ["goals:list (full)", "goals:read (full)"],
    });
  });
});

describe("what a scope says about itself", () => {
  it.each([
    ["goals:read.write", "write"],
    ["goals:create", "create"],
    ["mail:Send", "send"],
    ["goals:delete_all", "delete"],
    ["contracts:approve", "approve"],
    ["contracts:sign", "sign"],
    ["wiki:publish", "publish"],
    ["users:admin", "admin"],
    ["tickets:manage", "manage"],
    ["files:upload", "upload"],
    ["pay:transfer", "transfer"],
    ["invoices:cancel", "cancel"],
    ["users:invite", "invite"],
    ["users:impersonate", "impersonate"],
    ["polls:vote", "vote"],
    // The verb first, or something after it.
    ["manage:users", "manage"],
    ["approve:contracts", "approve"],
    ["Publish:wiki", "publish"],
    ["admin:org", "admin"],
    ["contracts:approve_all", "approve"],
    ["contracts:approve.own", "approve"],
    ["wiki:publish-any", "publish"],
    ["tickets:manage.own", "manage"],
  ])("reads that %s changes something", (scope, word) => {
    expect(saysItWrites(scope)).toBe(word);
  });

  // A word that also names a thing counts only where a scope names its action.
  it.each([
    "goals:read",
    "sender-statistics:view",
    "vault:api-key",
    "users.admin:read",
    "merge-requests:read",
    "sign-in-logs:read",
    "blog.post:view",
    "add-ons:list",
    "admin:read",
    "admin:users.read",
    "admin:read_all",
    "transfer:view",
    "invoices:list-cancelled",
    "sign-in-logs:export",
  ])("reads nothing into %s", (scope) => {
    expect(saysItWrites(scope)).toBeNull();
  });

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
    delegationExcept: [] as string[],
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
    const delegationExcept = ["goals:write", "goals:read", "goals:elsewhere"];
    expect(storedDelegation(row({ delegationFull: true, delegationExcept }))).toEqual({
      ...common,
      access: "full",
      except: ["goals:read", "goals:write"],
    });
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

  it("leaves out what is excepted from full access", () => {
    const keys = openScopes(
      row({ delegationFull: true, delegationExcept: ["goals:write", "goals:elsewhere"] }),
    ).map(({ key }) => key);
    expect(keys).toEqual(["goals:read", "goals:own-team"]);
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
      connectorDelegationState({
        delegationMaxDays: 30,
        delegationServices: ["b", "a"],
        delegationExcept: [],
      }),
    ).toEqual({ delegation: { access: "full", maxDays: 30, agentServices: ["a", "b"] } });
    expect(
      connectorDelegationState({
        delegationMaxDays: 30,
        delegationServices: ["a"],
        delegationExcept: ["mail.send"],
      }),
    ).toEqual({
      delegation: { access: "full", maxDays: 30, agentServices: ["a"], except: ["mail.send"] },
    });
    expect(
      connectorDelegationState({
        delegationMaxDays: null,
        delegationServices: ["a"],
        delegationExcept: ["mail.send"],
      }),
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
