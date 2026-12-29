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
import { resourceDelegationSchema } from "../../weldall/src/server/delegations/contracts.js";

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

async function workspace(block?: unknown) {
  await writeFile(
    join(root, "weldall.yml"),
    stringify({
      ...base,
      resources: { goals: { ...goals, ...(block === undefined ? {} : { delegation: block }) } },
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
      { ...delegation, scopes: { "goals:read": { mode: "read" } } },
    ])
      await expect(workspace(invalid), JSON.stringify(invalid)).rejects.toThrow(
        "Invalid resources.delegation",
      );
    // The server names the reason, and later servers may allow more.
    const { manifest, lock } = await workspace({
      ...delegation,
      scopes: { "goals:read": { mode: "write", says, narrowedBy: ["goals:region"] } },
    });
    expect(serverManifest(manifest, lock!).resources.goals.delegation.scopes).toEqual({
      "goals:read": { mode: "write", says, narrowedBy: ["goals:region"] },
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
    expect(block.required).toEqual(Object.keys(delegation));
    expect(block.additionalProperties).toBe(false);
    expect(block.properties.scopes.additionalProperties.required).toEqual(["mode", "says"]);
    expect(schema.properties.resources.additionalProperties.required).not.toContain("delegation");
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
