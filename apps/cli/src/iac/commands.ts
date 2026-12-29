import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline/promises";
import { define } from "gunshi";
import { stringify } from "yaml";
import { CliError } from "../errors.js";
import { IacClient } from "./client.js";
import { secretSections } from "./secret-primitives.js";
import {
  expandIncludes,
  loadWorkspace,
  MANIFEST_FILE,
  newLock,
  serverManifest,
  validateRoot,
  writeLock,
  type Lockfile,
} from "./manifest.js";
import { printLine } from "../stdio.js";

const jsonArgument = {
  type: "boolean",
  description: "Print stable machine-readable JSON",
} as const;
const yesArgument = {
  type: "boolean",
  description: "Approve without an interactive prompt",
} as const;
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, item]) => `${JSON.stringify(name)}:${canonicalJson(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
};
/** What needs an explicit approval in the plan: who can log in, or what agents may use. */
const authorityChanges = (plan: any) => {
  const actions = plan.actions.filter((item: any) => item.requiresAuthorityConfirmation);
  return {
    login: actions.some((item: any) => !item.opensForAgents?.length),
    agents: actions.some((item: any) => item.opensForAgents?.length),
  };
};
export const printPlan = (plan: any) => {
  for (const action of [...plan.actions]
    .filter((item: any) => item.action !== "noop")
    .sort((left: any, right: any) =>
      `${left.address}:${left.action}`.localeCompare(`${right.address}:${right.action}`),
    )) {
    printLine(`${action.action.padEnd(12)} ${action.address} (${action.identity})`);
    if (action.opensForAgents?.length)
      printLine(`${" ".repeat(12)} opens for agents: ${action.opensForAgents.join(", ")}`);
  }
  for (const blocker of [...plan.blockers].sort((left: any, right: any) =>
    `${left.address ?? "workspace"}:${left.code ?? ""}`.localeCompare(
      `${right.address ?? "workspace"}:${right.code ?? ""}`,
    ),
  ))
    printLine(`blocked      ${blocker.address ?? "workspace"}: ${blocker.message}`);
  const { login, agents } = authorityChanges(plan);
  if (login || agents)
    printLine(
      `${login ? `Identity authority change${agents ? " and rights for agents" : ""}` : "Rights for agents"}: explicitly approve this plan with --acknowledge-authority ${plan.digest}`,
    );
  if (!plan.actions.some((item: any) => item.action !== "noop")) printLine("No changes.");
};
const lockWithDiscovery = (lock: Lockfile, installationId: string) => ({
  ...lock,
  server: { ...lock.server, installationId },
});
export const lockFromState = (lock: Lockfile, installationId: string, state: any): Lockfile => ({
  ...lockWithDiscovery(lock, installationId),
  workspace: {
    id: state.workspace.id,
    name: state.workspace.name,
    observedRevision: state.workspace.revision,
  },
  objects: Object.fromEntries(
    state.objects.map((item: any) => [
      item.address,
      {
        kind: item.kind,
        objectId: item.objectId,
        identity: item.identity,
        observedVersion: item.observedVersion,
      },
    ]),
  ),
});

export function stableOperationId(...parts: string[]): string {
  const bytes = createHash("sha256").update(parts.join("\0")).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function writeImportedFragment(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, content, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((await readFile(path, "utf8")) !== content)
      throw new CliError(`Import fragment ${path} already exists; refusing to overwrite it`);
  }
}

export function declaredImportValue(manifest: any, address: string): unknown {
  const sections: Record<string, string> = {
    sharedConnection: "sharedConnections",
    groupProvider: "groupProviders",
    loginProvider: "loginProviders",
    connector: "connectors",
    scope: "scopes",
    resource: "resources",
    machine: "machines",
    skill: "skills",
    emailAssignment: "emailAssignments",
    groupAssignment: "groupAssignments",
  };
  const [kind, name] = address.split(".", 2);
  return kind && name ? manifest[sections[kind]!]?.[name] : undefined;
}

async function rootIncludesPath(root: string, path: string) {
  const document = (await import("yaml")).parse(
    await readFile(join(root, MANIFEST_FILE), "utf8"),
  ) as any;
  const includedPath = relative(root, path).split("\\").join("/");
  const includes = Array.isArray(document.include) ? document.include : [];
  return {
    document,
    includedPath,
    included: (await expandIncludes(root, includes)).some(
      (included) => relative(included, path) === "",
    ),
  };
}

export async function ensureImportedFragmentIncluded(root: string, path: string) {
  const rootPath = join(root, MANIFEST_FILE);
  const { document, includedPath, included } = await rootIncludesPath(root, path);
  if (included) return;
  const includes = Array.isArray(document.include) ? document.include : [];
  document.include = [...includes, includedPath];
  const temporary = join(root, `.weldall.manifest.${randomUUID()}.tmp`);
  await writeFile(temporary, stringify(document), { mode: 0o644, flag: "wx" });
  await rename(temporary, rootPath);
}

export const iacInitCommand = define({
  name: "init",
  description: "Create a native Weldall YAML workspace and lockfile",
  args: { issuer: { type: "string", required: true }, name: { type: "string", required: true } },
  run: async (context) => {
    const root = process.cwd();
    const manifest = {
      apiVersion: "weldall.dev/v1" as const,
      workspace: { name: context.values.name, issuer: context.values.issuer },
      include: ["weldall/**/*.yml"],
    };
    validateRoot(manifest);
    for (const path of [MANIFEST_FILE, "weldall.lock.yml"])
      await access(join(root, path))
        .then(() => {
          throw new CliError(`${path} already exists`);
        })
        .catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
    await mkdir(join(root, "weldall"), { recursive: true });
    await writeFile(join(root, MANIFEST_FILE), stringify(manifest), { flag: "wx" });
    await writeLock(root, newLock(manifest));
    printLine(`Created ${MANIFEST_FILE} and weldall.lock.yml`);
  },
});
export const iacValidateCommand = define({
  name: "validate",
  description: "Validate and canonicalize native Weldall YAML locally",
  args: { json: jsonArgument },
  run: async (context) => {
    const workspace = await loadWorkspace();
    const value = {
      valid: true,
      objectCount: [
        "connectors",
        ...secretSections,
        "scopes",
        "resources",
        "machines",
        "skills",
        "emailAssignments",
        "groupAssignments",
      ].reduce(
        (count, section) => count + Object.keys((workspace.manifest as any)[section] ?? {}).length,
        0,
      ),
      workspace: workspace.manifest.workspace,
    };
    if (context.values.json) printLine(JSON.stringify(value));
    else
      printLine(
        `Valid native Weldall YAML for ${value.workspace.name} (${value.objectCount} objects).`,
      );
  },
});
export const iacPlanCommand = define({
  name: "plan",
  description: "Preview deterministic native Weldall YAML changes",
  args: { json: jsonArgument, detailedExitCode: { type: "boolean", toKebab: true } },
  run: async (context) => {
    const workspace = await loadWorkspace();
    if (!workspace.lock)
      throw new CliError("weldall.lock.yml is required; run weldall init or state pull");
    const client = await IacClient.connect(workspace.manifest, workspace.lock);
    const plan = await client.request("/plan", "POST", {
      manifest: serverManifest(workspace.manifest, workspace.lock),
    });
    if (context.values.json) printLine(JSON.stringify(plan));
    else printPlan(plan);
    if (context.values.detailedExitCode && plan.actions.some((item: any) => item.action !== "noop"))
      process.exitCode = 2;
  },
});
export const iacUpCommand = define({
  name: "up",
  description: "Atomically apply one native Weldall YAML snapshot",
  args: {
    yes: yesArgument,
    acknowledgeAuthority: {
      type: "string",
      toKebab: true,
      description:
        "Explicitly approve login authority changes and rights for agents for this exact plan digest (not implied by --yes)",
    },
  },
  run: async (context) => {
    const workspace = await loadWorkspace();
    if (!workspace.lock) throw new CliError("weldall.lock.yml is required");
    const client = await IacClient.connect(workspace.manifest, workspace.lock);
    const manifest = serverManifest(workspace.manifest, workspace.lock);
    const plan = await client.request("/plan", "POST", { manifest });
    printPlan(plan);
    const changes = plan.actions.filter((item: any) => item.action !== "noop");
    if (plan.blockers.length) throw new CliError("Plan is blocked");
    if (!changes.length) return;
    const { login, agents } = authorityChanges(plan);
    if ((login || agents) && context.values.acknowledgeAuthority !== plan.digest)
      throw new CliError(
        `Explicit ${login ? "identity authority approval" : "approval of rights for agents"} required: --acknowledge-authority ${plan.digest}`,
      );
    if (!context.values.yes) {
      if (!process.stdin.isTTY || !process.stdout.isTTY)
        throw new CliError("Non-interactive apply requires --yes");
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        if ((await prompt.question("Apply this complete snapshot? Type yes: ")).trim() !== "yes")
          throw new CliError("Apply cancelled");
      } finally {
        prompt.close();
      }
    }
    const result = await client.request("/apply", "POST", {
      manifest,
      plannedRevision: plan.revision,
      configDigest: plan.configDigest,
      planDigest: plan.digest,
      ...(context.values.acknowledgeAuthority
        ? { authorityConfirmation: context.values.acknowledgeAuthority }
        : {}),
      operationId: randomUUID(),
    });
    const state = await client.request(`/workspaces/${workspace.lock.workspace.id}/state`, "GET");
    const lock = lockFromState(workspace.lock, client.installationId, state);
    await writeLock(workspace.root, lock);
    printLine(`Applied revision ${result.resultingRevision}.`);
  },
});
const importKinds = [
  "scope",
  "resource",
  "machine",
  "emailAssignment",
  "groupAssignment",
  "skill",
  "connector",
  "sharedConnection",
  "groupProvider",
  "loginProvider",
];
export const iacImportCommand = define({
  name: "import",
  description: "Explicitly claim a manual primitive for this workspace",
  args: {
    kind: { type: "positional", required: true },
    identity: { type: "positional", required: true },
    as: { type: "string", required: true },
  },
  run: async (context) => {
    if (!importKinds.includes(context.values.kind))
      throw new CliError(`Kind must be ${importKinds.join(", ")}`);
    const workspace = await loadWorkspace();
    if (!workspace.lock) throw new CliError("weldall.lock.yml is required");
    const [kind, name] = context.values.as.split(".", 2);
    if (!kind || !name)
      throw new CliError("--as must be a logical address such as scope.expenses_read");
    const sections: Record<string, string> = {
      sharedConnection: "sharedConnections",
      groupProvider: "groupProviders",
      loginProvider: "loginProviders",
      connector: "connectors",
      scope: "scopes",
      resource: "resources",
      machine: "machines",
      skill: "skills",
      emailAssignment: "emailAssignments",
      groupAssignment: "groupAssignments",
    };
    const section = sections[kind];
    if (!section || kind !== context.values.kind)
      throw new CliError("--as kind must match the imported primitive kind");
    const path = join(workspace.root, "weldall", "imports", `${kind}-${name}.yml`);
    const existingDeclaration = declaredImportValue(workspace.manifest, context.values.as);
    let existingFragment: string | undefined;
    try {
      existingFragment = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const existingGeneratedState =
      existingFragment === undefined
        ? undefined
        : declaredImportValue((await import("yaml")).parse(existingFragment), context.values.as);
    const generatedPathIsIncluded = (await rootIncludesPath(workspace.root, path)).included;
    if (
      existingDeclaration !== undefined &&
      (!generatedPathIsIncluded ||
        existingGeneratedState === undefined ||
        canonicalJson(existingDeclaration) !== canonicalJson(existingGeneratedState))
    )
      throw new CliError(`Logical address ${context.values.as} is already declared`);
    const client = await IacClient.connect(workspace.manifest, workspace.lock);
    const result = await client.request("/import", "POST", {
      workspace: { ...workspace.manifest.workspace, id: workspace.lock.workspace.id },
      kind: context.values.kind,
      identity: context.values.identity,
      address: context.values.as,
      operationId: stableOperationId(
        workspace.lock.workspace.id,
        String(workspace.lock.workspace.observedRevision),
        "import",
        context.values.kind,
        context.values.identity,
        context.values.as,
      ),
    });
    const generatedFragment = stringify({ [section]: { [name]: result.state } });
    if (existingFragment !== undefined && existingFragment !== generatedFragment)
      throw new CliError(`Import fragment ${path} does not match the committed import result`);
    await writeImportedFragment(path, generatedFragment);
    await ensureImportedFragmentIncluded(workspace.root, path);
    const state = await client.request(`/workspaces/${workspace.lock.workspace.id}/state`, "GET");
    const repaired = lockFromState(workspace.lock, client.installationId, state);
    await writeLock(workspace.root, repaired);
    printLine(`Imported ${context.values.identity} as ${context.values.as}.`);
  },
});
export const iacUnmanageCommand = define({
  name: "unmanage",
  description: "Preserve a primitive while releasing workspace ownership",
  args: { address: { type: "positional", required: true }, yes: yesArgument },
  run: async (context) => {
    if (!context.values.yes) throw new CliError("unmanage requires --yes");
    const workspace = await loadWorkspace();
    if (!workspace.lock) throw new CliError("weldall.lock.yml is required");
    const sections: any = {
      sharedConnection: "sharedConnections",
      groupProvider: "groupProviders",
      loginProvider: "loginProviders",
      connector: "connectors",
      scope: "scopes",
      resource: "resources",
      machine: "machines",
      skill: "skills",
      emailAssignment: "emailAssignments",
      groupAssignment: "groupAssignments",
    };
    const [kind, name] = context.values.address.split(".", 2);
    if (kind && name && (workspace.manifest as any)[sections[kind]]?.[name])
      throw new CliError("Remove the declaration before unmanaging it");
    const client = await IacClient.connect(workspace.manifest, workspace.lock);
    const manifest = serverManifest(workspace.manifest, workspace.lock);
    // Use the server's canonical digest, as up does: manifest defaults vary across server versions.
    const plan = await client.request("/plan", "POST", { manifest });
    const result = await client.request("/unmanage", "POST", {
      workspaceId: workspace.lock.workspace.id,
      address: context.values.address,
      manifest,
      configDigest: plan.configDigest,
      operationId: stableOperationId(
        workspace.lock.workspace.id,
        String(workspace.lock.workspace.observedRevision),
        "unmanage",
        context.values.address,
      ),
    });
    workspace.lock.workspace.observedRevision = result.revision;
    delete workspace.lock.objects[context.values.address];
    await writeLock(workspace.root, lockWithDiscovery(workspace.lock, client.installationId));
    printLine(`Unmanaged ${context.values.address}.`);
  },
});
const statePull = define({
  name: "pull",
  description: "Reconstruct lockfile mappings from authoritative server ownership",
  args: { workspaceId: { type: "string", toKebab: true } },
  run: async (context) => {
    const workspace = await loadWorkspace();
    if (!workspace.lock && !context.values.workspaceId)
      throw new CliError("state pull without a lock requires --workspace-id <uuid>");
    const generated = newLock(workspace.manifest);
    const lock = workspace.lock ?? {
      ...generated,
      workspace: { ...generated.workspace, id: context.values.workspaceId! },
    };
    if (
      context.values.workspaceId &&
      workspace.lock &&
      workspace.lock.workspace.id !== context.values.workspaceId
    )
      throw new CliError("--workspace-id does not match the existing lockfile");
    const client = await IacClient.connect(workspace.manifest, lock);
    const state = await client.request(`/workspaces/${lock.workspace.id}/state`, "GET");
    const recovered = lockFromState(lock, client.installationId, state);
    await writeLock(workspace.root, recovered);
    printLine(`Pulled revision ${state.workspace.revision}.`);
  },
});
const stateMove = define({
  name: "mv",
  description: "Move a logical address without replacing its remote primitive",
  args: {
    from: { type: "positional", required: true },
    to: { type: "positional", required: true },
  },
  run: async (context) => {
    const workspace = await loadWorkspace();
    if (!workspace.lock) throw new CliError("weldall.lock.yml is required");
    const fromKind = context.values.from.split(".", 1)[0];
    const toKind = context.values.to.split(".", 1)[0];
    if (fromKind !== toKind) throw new CliError("State moves must keep the same primitive kind");
    const client = await IacClient.connect(workspace.manifest, workspace.lock);
    const result = await client.request("/state/move", "POST", {
      workspaceId: workspace.lock.workspace.id,
      from: context.values.from,
      to: context.values.to,
      operationId: stableOperationId(
        workspace.lock.workspace.id,
        String(workspace.lock.workspace.observedRevision),
        "state-move",
        context.values.from,
        context.values.to,
      ),
    });
    workspace.lock.workspace.observedRevision = result.revision;
    const entry = workspace.lock.objects[context.values.from];
    if (entry) {
      workspace.lock.objects[context.values.to] = entry;
      delete workspace.lock.objects[context.values.from];
    }
    await writeLock(workspace.root, lockWithDiscovery(workspace.lock, client.installationId));
    printLine(`Moved ${context.values.from} to ${context.values.to}.`);
  },
});
export const iacStateCommand = define({
  name: "state",
  description: "Recover or move native Weldall workspace state",
  subCommands: { pull: statePull, mv: stateMove },
  run: () => printLine("Run `weldall state --help`."),
});

/** Native IaC commands keyed by the name users type. */
export const iacCommands = {
  init: iacInitCommand,
  validate: iacValidateCommand,
  plan: iacPlanCommand,
  up: iacUpCommand,
  import: iacImportCommand,
  unmanage: iacUnmanageCommand,
  state: iacStateCommand,
} as const;

export const iacCommandNames: readonly string[] = Object.keys(iacCommands);

/**
 * Registers the IaC commands for gunshi. They authenticate with a machine
 * client, so without `WELDALL_M2M_*` credentials they stay invokable but
 * `internal`, which keeps them out of every help listing, including the bare
 * `weldall` output.
 */
export const iacSubCommands = (advertised: boolean) =>
  Object.fromEntries(
    Object.entries(iacCommands).map(([name, command]) => [
      name,
      { ...command, internal: !advertised },
    ]),
  );
