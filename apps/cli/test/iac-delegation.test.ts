import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_DELEGATION_FEATURE } from "@weldall/sdk";
import { stringify } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IacClient } from "../src/iac/client.js";
import { iacUpCommand, printPlan } from "../src/iac/commands.js";
import {
  canonicalManifestDigest,
  loadWorkspace,
  newLock,
  serverManifest,
  writeLock,
} from "../src/iac/manifest.js";
import {
  connectorDelegationSchema,
  resourceDelegationSchema,
} from "../../weldall/src/server/delegations/contracts.js";

const says = "Read goals and activities of colleagues";
const delegation = {
  maxDays: 90,
  agentServices: ["agent-runner", "another-service"],
  scopes: { "goals:read": { mode: "read", says } },
};
const goals = {
  key: "goals",
  name: "Goals",
  resourceIdentifier: "https://goals.example.com/api",
  authorizationServer: "https://goals.example.com",
  downstreamClientId: "weldall-cli-at-goals",
  enabled: true,
  requestPrefixes: ["https://goals.example.com/api"],
  scopes: ["goals:read"],
};
const full = { access: "full", maxDays: 90, agentServices: ["agent-runner"] };
const jira = {
  key: "jira",
  name: "Jira",
  type: "mcp",
  enabled: true,
  envelopeProvider: "LOCAL_ENV",
  requiredScopes: ["goals:read"],
  provider: { url: "https://mcp.example.com/mcp", scopes: [] },
};
const base = {
  apiVersion: "weldall.dev/v1" as const,
  workspace: { name: "platform", issuer: "https://weldall.example.com" },
};

let root: string;
let previous: string;
let written: string[];
beforeEach(async () => {
  previous = process.cwd();
  root = await mkdtemp(join(tmpdir(), "weldall-iac-delegation-"));
  process.chdir(root);
  written = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
});
afterEach(async () => {
  process.chdir(previous);
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

/** A manifest with these blocks at the resource and, if it has one, at the connector. */
async function workspace(block?: unknown, connector?: { delegation?: unknown }) {
  await writeFile(
    join(root, "weldall.yml"),
    stringify({
      ...base,
      resources: { goals: { ...goals, ...(block === undefined ? {} : { delegation: block }) } },
      ...(connector ? { connectors: { jira: { ...jira, ...connector } } } : {}),
    }),
  );
  await writeLock(root, newLock(base));
  return loadWorkspace(root);
}

describe("rights for agents in the manifest", () => {
  it("sends the block in the form of the server, and only when it is there", async () => {
    const opened = await workspace({
      ...delegation,
      agentServices: ["another-service", "agent-runner"],
      scopes: { "goals:read": { says: ` ${says} `, mode: "read" } },
    });
    const sent = serverManifest(opened.manifest, opened.lock!).resources.goals;
    expect(sent.delegation).toEqual(delegation);
    expect(resourceDelegationSchema.parse(sent.delegation)).toEqual(sent.delegation);

    const closed = await workspace();
    expect(serverManifest(closed.manifest, closed.lock!).resources.goals).not.toHaveProperty(
      "delegation",
    );
    expect(canonicalManifestDigest(closed.manifest)).not.toBe(
      canonicalManifestDigest(opened.manifest),
    );
  });

  it("keeps the digest of manifests without a block", async () => {
    // Computed before the CLI knew the block for connectors.
    const { manifest } = await workspace(undefined, {});
    expect(canonicalManifestDigest(manifest)).toBe(
      "2b62320c3d6d20736eb72fad645df6a49f23c916cce941f882c0a7fb04d16cb0",
    );
  });

  it("sends the short form, its limiting scopes and full access as the server keeps them", async () => {
    const { manifest, lock } = await workspace(
      { ...full, narrowedBy: ["goals:region", "goals:own-team", "goals:region"] },
      { delegation: { ...full, agentServices: ["b", "a", "b"] } },
    );
    const { resources, connectors } = serverManifest(manifest, lock!);
    expect(resources.goals.delegation).toEqual({
      ...full,
      narrowedBy: ["goals:own-team", "goals:region"],
    });
    expect(connectors!.jira.delegation).toEqual({ ...full, agentServices: ["a", "b"] });
    expect(resourceDelegationSchema.parse(resources.goals.delegation)).toEqual(
      resources.goals.delegation,
    );
    expect(connectorDelegationSchema.parse(connectors!.jira.delegation)).toEqual(
      connectors!.jira.delegation,
    );

    const scopes = { "goals:read": { mode: "full" } };
    const single = await workspace({ ...delegation, scopes });
    const sent = serverManifest(single.manifest, single.lock!).resources.goals.delegation;
    expect(sent).toEqual({ ...delegation, scopes });
    expect(resourceDelegationSchema.parse(sent)).toEqual(sent);
  });

  it("sends what is forbidden as the server keeps it", async () => {
    const files = "https://www.googleapis.com/drive/v3/files/*";
    const except = [
      { url: files, method: "DELETE" },
      "mail.send",
      { tool: "send_*" },
      { tool: "delete_*" },
      { method: "*", url: files },
      { method: "DELETE", url: files },
      "mail.send",
    ];
    const { manifest, lock } = await workspace(
      { ...full, except: ["goals:write", "goals:own-team", "goals:write"] },
      { delegation: { ...full, agentServices: ["agent-runner"], except } },
    );
    const { resources, connectors } = serverManifest(manifest, lock!);
    expect(connectors!.jira.delegation.except).toEqual([
      { method: "*", url: files },
      { method: "DELETE", url: files },
      { tool: "delete_*" },
      { tool: "send_*" },
      "mail.send",
    ]);
    expect(connectorDelegationSchema.parse(connectors!.jira.delegation)).toEqual(
      connectors!.jira.delegation,
    );
    expect(resources.goals.delegation.except).toEqual(["goals:own-team", "goals:write"]);
    expect(resourceDelegationSchema.parse(resources.goals.delegation)).toEqual(
      resources.goals.delegation,
    );
    // The server knows which actions there are, and later ones may know more kinds.
    const later = await workspace(undefined, {
      delegation: { ...full, except: ["chat.send", { path: "/a" }] },
    });
    expect(serverManifest(later.manifest, later.lock!).connectors!.jira.delegation.except).toEqual([
      { path: "/a" },
      "chat.send",
    ]);
  });

  it("refuses a block of the wrong shape and leaves the rules to the server", async () => {
    for (const invalid of [
      null,
      [],
      "agent-runner",
      { ...delegation, maxDays: "90" },
      { ...delegation, agentServices: "agent-runner" },
      { ...delegation, agentServices: [1] },
      { ...delegation, scopes: ["goals:read"] },
      { ...delegation, scopes: { "goals:read": says } },
      { ...delegation, scopes: { "goals:read": { says } } },
      { ...delegation, scopes: { "goals:read": { mode: "read", says: 1 } } },
      { ...delegation, scopes: undefined },
      { ...delegation, access: "full" },
      { ...full, access: true },
      { ...full, narrowedBy: "goals:region" },
      { ...full, except: "goals:write" },
      { ...full, except: [{ tool: "a" }] },
    ])
      await expect(workspace(invalid), JSON.stringify(invalid)).rejects.toThrow(
        "Invalid resources.delegation",
      );
    for (const invalid of [
      null,
      { ...full, access: undefined },
      { ...full, maxDays: "90" },
      { ...full, except: "mail.send" },
      { ...full, except: [1] },
      { ...full, except: [["mail.send"]] },
      { ...full, except: [{ tool: 1 }] },
    ])
      await expect(
        workspace(undefined, { delegation: invalid }),
        JSON.stringify(invalid),
      ).rejects.toThrow("Invalid connectors.delegation");
    // The server names the reason, and later servers may allow more.
    const { manifest, lock } = await workspace({
      ...delegation,
      scopes: { "goals:read": { mode: "ask", says, since: "2027-01-01" } },
    });
    expect(serverManifest(manifest, lock!).resources.goals.delegation.scopes).toEqual({
      "goals:read": { mode: "ask", says, since: "2027-01-01" },
    });
  });

  it("describes the block in the published schema", async () => {
    const schema = JSON.parse(
      await readFile(
        new URL("../../../schemas/weldall-manifest-v1.schema.json", import.meta.url),
        "utf8",
      ),
    );
    const { delegation: block } = schema.properties.resources.additionalProperties.properties;
    expect(block.required).toEqual(["maxDays", "agentServices"]);
    expect(block.oneOf).toEqual([{ required: ["access"] }, { required: ["scopes"] }]);
    expect(block.additionalProperties).toBe(false);
    expect(block.properties.scopes.additionalProperties.required).toEqual(["mode"]);
    expect(schema.properties.resources.additionalProperties.required).not.toContain("delegation");
    const { delegation: opened } = schema.properties.connectors.additionalProperties.properties;
    expect(opened.required).toEqual(Object.keys(full));
    expect(opened.additionalProperties).toBe(false);
    expect(opened.properties.except).toMatchObject({ minItems: 1, maxItems: 50 });
    expect(block.properties.except).toMatchObject({ minItems: 1, maxItems: 50 });
    expect(schema.properties.connectors.additionalProperties.required).not.toContain("delegation");
  });
});

describe("servers with and without agents", () => {
  const discovery = (features: string[]) =>
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        issuer: base.workspace.issuer,
        token_endpoint: `${base.workspace.issuer}/api/auth/oauth2/token`,
        weldall_iac: {
          endpoint: `${base.workspace.issuer}/api/iac/v1`,
          installationId: "00000000-0000-4000-8000-000000000001",
          scope: "weldall:iac",
          features,
        },
      }),
    );
  beforeEach(() => {
    const key = { kty: "EC", crv: "P-256", x: "x", y: "y" };
    vi.stubEnv("WELDALL_M2M_CLIENT_ID", "runner");
    vi.stubEnv("WELDALL_M2M_KID", "current");
    vi.stubEnv("WELDALL_M2M_PRIVATE_JWK", JSON.stringify({ ...key, d: "d" }));
    vi.stubEnv("WELDALL_M2M_PUBLIC_JWK", JSON.stringify(key));
  });
  afterEach(() => vi.unstubAllEnvs());

  it("refuses to open rights on an older server before authenticating", async () => {
    const { manifest, lock } = await workspace(delegation);
    const fetcher = discovery(["mcp", "workload-federation-v1"]);
    await expect(IacClient.connect(manifest, lock)).rejects.toThrow(
      /Upgrade the Weldall server.*agents/,
    );
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("asks for an upgrade before it opens a connector", async () => {
    const { manifest, lock } = await workspace(undefined, { delegation: full });
    discovery(["mcp", "mcp-server-v1"]);
    await expect(IacClient.connect(manifest, lock)).rejects.toThrow(
      "Upgrade the Weldall server before opening rights for agents.",
    );
    discovery(["mcp", "mcp-server-v1", AGENT_DELEGATION_FEATURE]);
    await expect(IacClient.connect(manifest, lock)).resolves.toBeInstanceOf(IacClient);
    const closed = await workspace(undefined, {});
    discovery(["mcp", "mcp-server-v1"]);
    await expect(IacClient.connect(closed.manifest, closed.lock)).resolves.toBeInstanceOf(
      IacClient,
    );
  });

  it("works with an older server as long as the manifest opens nothing", async () => {
    const { manifest, lock } = await workspace();
    discovery([]);
    await expect(IacClient.connect(manifest, lock)).resolves.toBeInstanceOf(IacClient);
  });

  it("opens rights on a server that announces agents", async () => {
    const { manifest, lock } = await workspace(delegation);
    discovery([AGENT_DELEGATION_FEATURE]);
    await expect(IacClient.connect(manifest, lock)).resolves.toBeInstanceOf(IacClient);
  });
});

describe("approval of rights for agents", () => {
  const digest = "a".repeat(64);
  const plan = {
    digest,
    configDigest: "c".repeat(64),
    revision: 0,
    actions: [
      {
        action: "update",
        address: "resource.goals",
        identity: "goals",
        requiresAuthorityConfirmation: true,
        opensForAgents: ["goals:list", "goals:read"],
      },
    ],
    blockers: [],
  };

  it("shows what a plan opens and how to approve it", () => {
    printPlan(plan);
    expect(written.join("")).toBe(
      [
        "update       resource.goals (goals)",
        "             opens for agents: goals:list, goals:read",
        `Rights for agents: explicitly approve this plan with --acknowledge-authority ${digest}`,
        "",
      ].join("\n"),
    );
  });

  it("shows full access to a connector and to single scopes the same way", () => {
    const [resource] = plan.actions;
    printPlan({
      ...plan,
      actions: [
        { ...resource, opensForAgents: ["goals:read", "goals:write (full)"] },
        {
          ...resource,
          address: "connector.jira",
          identity: "jira",
          opensForAgents: ["full access"],
        },
      ],
    });
    expect(written.join("")).toContain(
      [
        "update       connector.jira (jira)",
        "             opens for agents: full access",
        "update       resource.goals (goals)",
        "             opens for agents: goals:read, goals:write (full)",
        "Rights for agents: explicitly approve",
      ].join("\n"),
    );
  });

  it("names both reasons when a plan also changes who can log in", () => {
    const login = {
      action: "update",
      address: "loginProvider.sso",
      identity: "sso",
      requiresAuthorityConfirmation: true,
    };
    printPlan({ ...plan, actions: [login] });
    expect(written.join("")).toContain("\nIdentity authority change: explicitly approve");
    written = [];
    printPlan({ ...plan, actions: [login, ...plan.actions] });
    expect(written.join("")).toContain(
      "\nIdentity authority change and rights for agents: explicitly approve",
    );
  });

  it.each([undefined, "b".repeat(64)])(
    "does not open anything with --yes alone (%s)",
    async (approval) => {
      await workspace(delegation);
      const request = vi.fn(async () => plan);
      vi.spyOn(IacClient, "connect").mockResolvedValue({ request } as unknown as IacClient);
      await expect(
        (iacUpCommand as any).run({ values: { yes: true, acknowledgeAuthority: approval } }),
      ).rejects.toThrow(
        `Explicit approval of rights for agents required: --acknowledge-authority ${digest}`,
      );
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("explains the flag in the help", () => {
    expect((iacUpCommand as any).args.acknowledgeAuthority.description).toMatch(/agents/);
  });
});
