import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { rmSync } from "node:fs";
import {
  access,
  appendFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { errorMessage } from "../errors.js";
import { printable } from "../git/printable.js";
import { isEpermError } from "../storage/atomic-write.js";
import {
  selectRegistry,
  type FoundRegistries,
  type OpenRegistry,
  type Registry,
} from "../git/registries.js";
import {
  configureGitProxyRepository,
  gitProxySettings,
  parseGitProxyRemote,
} from "../git/repository-setup.js";
import {
  allowedChoices,
  hasConflictMarkers,
  type ConflictChoice,
  type ConflictFile,
} from "./conflicts.js";
import {
  APP_FILE,
  APP_FILE_LIMITS,
  describeAppFileProblems,
  isShareableScope,
  readAppFile,
} from "./app-file.js";
import { PublishError } from "./errors.js";
import {
  looksBinary,
  MAX_PUBLISH_BYTES,
  MAX_SCANNED_FILE_BYTES,
  tooMuch,
  refusalReason,
  type RefusedFile,
} from "./file-safety.js";
import { Folder, LOCAL_SIDE_REF, REPO_SIDE_REF, type TreeEntry } from "./folder.js";
import {
  openRegistryApi,
  type AppStatus,
  type OwnedApp,
  type CreateAppInput,
  type RegistryApi,
  type RegistryApiOptions,
} from "./registry-api.js";
import {
  assertSettingsScopedTo,
  parseRecordedRemote,
  recordedRegistry,
} from "./registry-choice.js";
import {
  describeTransferFailure,
  GitCommandError,
  GitRepository,
  isSupportedGitVersion,
  MINIMUM_GIT_VERSION,
  parseGitVersion,
  REPEATABLE_TRANSFER_CODES,
  TRANSFER_RETRY_DELAY_MS,
} from "./git.js";
import { defaultPrivateGitRoot, PrivateGitDirectory, readExclude } from "./private-git.js";
import { assertOwnObjects, assertSafeRepository } from "./repository-safety.js";
import {
  acquirePublishLock,
  clearPendingConflict,
  CONFIG,
  readPendingConflict,
  APP_RECORD,
  assertStateValue,
  readState,
  REFS,
  stateIncomplete,
  writeState,
  type StateKey,
  writePendingConflict,
} from "./state.js";

export interface PublishOptions extends RegistryApiOptions {
  /** The app's local folder (top level of its git repository). */
  directory: string;
  /** Reaches the registries Weldall lists for the person (direct: the CLI login). */
  registries: OpenRegistry;
  /** Merge the repository's state into the folder and publish nothing. */
  syncOnly?: boolean;
  /**
   * Needed for the first publish only: what creating the app sends (`scopes` are the permissions
   * whose holders see the app, `url` its link). `registry` names the registry's resource key when
   * Weldall lists more than one; a published folder keeps the registry it recorded.
   */
  app?: {
    name?: string;
    description?: string;
    template?: string;
    registry?: string;
    scopes?: string[];
    url?: string;
  };
  pullRequest?: { title?: string; body?: string };
  /** On conflict, write the merge result with markers into the folder for the agent. */
  resolve?: boolean;
  /** Per conflicted file, after `resolve`: how it was decided. */
  decisions?: Readonly<Record<string, ConflictChoice>>;
  /** The same, by the file's 1-based position in `conflict.files`. */
  decisionsAt?: Readonly<Record<number, ConflictChoice>>;
  git?: string;
  environment?: NodeJS.ProcessEnv;
  /** Name of a new publish branch; must start with `weldall/publish-`. */
  branchName?: () => string;
  /** Parent of the CLI's private git directories (default `~/.weldall/git`); tests move it. */
  privateGitRoot?: string;
  /**
   * The credential helper git gets for publish's own fetch and push (`ownGitCredentialHelper`);
   * without it, the name from PATH as in the folder's config.
   */
  credentialHelper?: string;
  /**
   * The permissions the person holds in Weldall (`weldall scopes`), asked only when the
   * `weldall-app.yml` to publish shares the app. The command always passes it; without it the
   * sharing is not checked.
   */
  heldScopes?: () => Promise<readonly string[]>;
}

export type PublishOutcome = "published" | "nothing_to_publish" | "synced" | "conflict" | "refused";

export interface PublishNotice {
  code: string;
  message: string;
  paths: string[];
}

export interface PublishResult {
  outcome: PublishOutcome;
  /** `created` is true when this run created the app (not when it continued an earlier attempt). */
  app: { id: string; name: string; repositoryUrl: string; created: boolean } | null;
  pullRequest: { number: number; webUrl: string; branch: string; created: boolean } | null;
  /** The commit pushed by this run; null when nothing was pushed. */
  commit: string | null;
  /** What this run published: the changes of the pushed commit against the repository. */
  files: Array<{ path: string; change: "added" | "modified" | "deleted" }>;
  /** What the folder took over from the repository (new local commit), when it changed. */
  folder: { updated: string[]; removed: string[] };
  notices: PublishNotice[];
  /** From the registry, e.g. a reviewer request that failed or a part it could not read. */
  warnings: Array<{ code: string; message: string }>;
  links: { preview: string | null; live: string | null };
  conflict: {
    /** True when the merge result with markers is in the folder, waiting for decisions. */
    written: boolean;
    files: Array<ConflictFile & { choices: ConflictChoice[]; decided: boolean }>;
  } | null;
  refused: RefusedFile[] | null;
}

/**
 * `weldall app start`: what starting a folder needs. The app is created at the start, because the
 * registry hands out a template's content only as a new app's repository.
 */
export interface StartOptions
  extends
    Pick<
      PublishOptions,
      "registries" | "git" | "environment" | "privateGitRoot" | "credentialHelper"
    >,
    RegistryApiOptions {
  /** The new folder: it must not exist yet, or be empty. */
  directory: string;
  app: {
    name?: string;
    description?: string;
    template?: string;
    registry?: string;
    scopes?: string[];
    url?: string;
  };
}

/** What `weldall app start --json` prints. */
export interface StartResult {
  outcome: "started";
  app: { id: string; name: string; repositoryUrl: string; created: boolean };
  /** The folder's absolute path. */
  folder: string;
  /** The template the app was made from and the folder's first commit (its state). */
  template: { name: string; commit: string };
  /** How many files the folder holds now. */
  files: number;
  warnings: Array<{ code: string; message: string }>;
  links: { preview: string | null; live: string | null };
}

/** Trailer of the published commit: a reference to the app, no personal data. */
export const publishTrailer = (appId: string) => `Weldall-App: ${appId}`;

export const defaultBranchName = () => {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `weldall/publish-${stamp}-${randomBytes(3).toString("hex")}`;
};

const INTERRUPTED_HINT =
  "Run the same `weldall app publish` again with the same --name and --description (and --registry, if you gave one): the registry answers the same app and the folder records it.";

const SAVE_MESSAGE = "Save local changes before syncing with the app's repository (Weldall)";
const changeName = { A: "added", M: "modified", T: "modified", D: "deleted" } as const;
const readable = (text: string) =>
  text.replaceAll(LOCAL_SIDE_REF, "the local folder").replaceAll(REPO_SIDE_REF, "the repository");

/**
 * Opens the app folder's repository after checking git, that the folder is its top level, and
 * that its own git settings cannot make git start a program (`assertSafeRepository`).
 */
export async function openRepository(
  given: Pick<PublishOptions, "directory" | "git" | "environment" | "privateGitRoot">,
) {
  // Absolute from here on: git runs inside the folder and would read a relative work tree
  // (`--dir my-app`) against that folder instead of the caller's.
  const options = { ...given, directory: resolve(given.directory) };
  // Checked first: git started in a missing folder fails like a missing git.
  const folder = await stat(options.directory).catch(() => null);
  if (!folder?.isDirectory())
    throw new PublishError(
      "folder_missing",
      `${options.directory} does not exist or is not a folder. Name the app's folder.`,
    );
  // Before the first git command: depending on its version, git itself opens this file early and
  // would wait on a FIFO in its place. The check after `rev-parse --git-path` (in
  // `assertSafeRepository`) covers a git directory that is not `<folder>/.git`.
  const gitDirectory = join(options.directory, ".git");
  if ((await stat(gitDirectory).catch(() => null))?.isDirectory())
    await assertOwnObjects(join(gitDirectory, "objects", "info", "alternates"));
  const git = new GitRepository(
    options.git ?? "git",
    options.directory,
    options.environment ?? process.env,
  );
  const version = parseGitVersion(await git.text(["--version"]));
  if (!version || !isSupportedGitVersion(version))
    throw new PublishError(
      "git_too_old",
      `Publishing needs git ${MINIMUM_GIT_VERSION.join(".")} or newer; this git is ${version?.join(".") ?? "unknown"}.`,
    );
  const top = await git.run(["rev-parse", "--show-toplevel"], { allow: [128] });
  if (top.code !== 0)
    throw new PublishError(
      "not_a_repository",
      `${options.directory} is not a git repository. The app folder must be a git repository whose first commit is the template.`,
    );
  const topLevel = top.stdout.toString("utf8").trim();
  if ((await realpath(topLevel)) !== (await realpath(options.directory)))
    throw new PublishError(
      "not_top_level",
      `${options.directory} is inside the git repository ${topLevel}. Publish the app from its top folder.`,
    );
  // Before any command that reads the working tree or writes a ref (so far only `rev-parse`).
  const entries = await assertSafeRepository(git);
  const gitPath = async (path: string) =>
    resolve(options.directory, await git.text(["rev-parse", "--git-path", path]));
  const exclude = await gitPath("info/exclude");
  await readExclude(exclude);
  git.usePrivateDirectory(
    new PrivateGitDirectory({
      root: options.privateGitRoot ?? defaultPrivateGitRoot(),
      workTree: options.directory,
      objects: await gitPath("objects"),
      index: await gitPath("index"),
      exclude,
      entries,
    }),
  );
  return new Folder(git, await git.text(["rev-parse", "--absolute-git-dir"]), entries);
}

/**
 * Invariant for `refs/weldall/base`: it always names a state the folder has actually taken over
 * (the template commit, a fetched or pushed commit after a successful takeover, the conflict's
 * repository state after a verified resolution, or an ancestor of the current base). Merging
 * against a state the folder never had would read the repository's changes as local reverts.
 * `refs/weldall/pr-base` is only a candidate and becomes the base only under that rule.
 *
 * Publishes the folder (or, with `syncOnly`, only brings the repository's state into it). The
 * recipe is the spike's: fetch, merge by content with the last agreed state as base, push the
 * result as one commit on top of the fetched state without force, and only after that let the
 * folder take over the result.
 */
export async function publishApp(options: PublishOptions): Promise<PublishResult> {
  const folder = await openRepository(options);
  try {
    const release = await acquirePublishLock(folder);
    try {
      return await new PublishRun(folder, options).run();
    } finally {
      await release();
    }
  } finally {
    await folder.repository.disposePrivateDirectory();
  }
}

/**
 * Starts an app folder: creates the app at the registry (from `template`, resumable like a first
 * publish), fetches its new repository through the registry's git route into `directory`, and
 * records the template, its commit (the repository's first commit) and the app, so the folder is
 * an app folder that `publishApp` publishes with a pull request. The work happens in a hidden
 * sibling folder that becomes `directory` only when everything is recorded; a stopped start leaves
 * `directory` as it was, and running the same command again continues with the same app.
 */
export async function startApp(options: StartOptions): Promise<StartResult> {
  const name = options.app.name?.trim();
  const description = options.app.description?.trim();
  const template = options.app.template?.trim();
  if (!name || !description || !template)
    throw new PublishError(
      "app_details_missing",
      `Starting an app creates it. Missing: ${[
        name ? null : "--name",
        description ? null : "--description",
        template ? null : "--template",
      ]
        .filter(Boolean)
        .join(", ")}.`,
      {
        hint: "Ask the person for the app's name and what it is for; your Weldall administrator knows which templates exist.",
      },
    );
  // Before anything is asked of the registry: a value the folder cannot record would otherwise
  // leave an app at the registry that no repeat can finish.
  assertStateValue(CONFIG.appName, name);
  assertStateValue(CONFIG.template, template);
  const target = resolve(options.directory);
  const parent = dirname(target);
  if (!(await stat(parent).catch(() => null))?.isDirectory())
    throw new PublishError(
      "folder_missing",
      `${parent} does not exist or is not a folder. Name a new folder inside an existing one.`,
    );
  await assertEmptyOrMissing(target, false);
  await removeStaleWork(parent, target);
  const work = join(parent, `${workPrefix(target)}${randomBytes(4).toString("hex")}`);
  await mkdir(work, { mode: 0o755 });
  // A stop by signal (the agent host gave up waiting) must not leave the hidden folder behind.
  const onSignal = (signal: NodeJS.Signals) => {
    try {
      rmSync(work, { recursive: true, force: true });
    } finally {
      process.exit(signal === "SIGINT" ? 130 : 143);
    }
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  let run: PublishRun | undefined;
  try {
    const init = new GitRepository(options.git ?? "git", work, options.environment ?? process.env);
    await init.run(["init", "--quiet", "--template=", "--initial-branch=main"]);
    await writeFile(
      join(work, ".git", START_MARKER),
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
      { flag: "wx", mode: 0o600 },
    );
    // Never published: macOS may put it into the folder the app moves into.
    await appendFile(join(work, ".git", "info", "exclude"), "\n.DS_Store\n").catch(async () => {
      await mkdir(join(work, ".git", "info"), { recursive: true });
      await writeFile(join(work, ".git", "info", "exclude"), ".DS_Store\n");
    });
    const folder = await openRepository({ ...options, directory: work });
    let result: StartResult;
    try {
      const release = await acquirePublishLock(folder);
      try {
        run = new PublishRun(folder, {
          ...options,
          directory: work,
          app: { ...options.app, name, description, template },
        });
        result = await run.start(target);
      } finally {
        await release();
      }
    } finally {
      await folder.repository.disposePrivateDirectory();
    }
    await rm(join(work, ".git", START_MARKER), { force: true });
    // Something may have written into the target meanwhile: never overwrite a folder's content.
    await assertEmptyOrMissing(target, true);
    await moveInto(work, target);
    return result;
  } catch (error) {
    await rm(work, { recursive: true, force: true });
    throw run?.createdApp ? afterCreation(error, run.createdApp) : error;
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
  }
}

/** Inside a start's work folder's `.git`: names the folder as this command's own. */
const START_MARKER = "weldall-start.json";
/** A work folder older than this belongs to a start that was stopped. */
const STALE_START_MS = 60 * 60_000;
const workPrefix = (target: string) => `.${basename(target)}.weldall-start-`;

/**
 * Removes the work folders that earlier starts of the same target left behind when they were
 * killed: only plain folders with this command's name pattern and its marker, whose process is
 * gone or that are older than an hour.
 */
async function removeStaleWork(parent: string, target: string) {
  const prefix = workPrefix(target);
  for (const entry of await readdir(parent).catch(() => [] as string[])) {
    if (!entry.startsWith(prefix) || !/^[0-9a-f]{8}$/.test(entry.slice(prefix.length))) continue;
    const path = join(parent, entry);
    const stats = await lstat(path).catch(() => null);
    if (!stats?.isDirectory()) continue;
    let marker: { pid?: unknown; startedAt?: unknown };
    try {
      marker = JSON.parse(
        await readFile(join(path, ".git", START_MARKER), "utf8"),
      ) as typeof marker;
    } catch {
      continue;
    }
    const pid = typeof marker.pid === "number" ? marker.pid : null;
    const startedAt = typeof marker.startedAt === "number" ? marker.startedAt : 0;
    let alive = false;
    if (pid !== null)
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (error) {
        alive = (error as NodeJS.ErrnoException).code === "EPERM";
      }
    if (!alive || Date.now() - startedAt > STALE_START_MS)
      await rm(path, { recursive: true, force: true });
  }
}

/** `macOS` writes `.DS_Store` into folders it shows; a folder with only that counts as empty. */
const IGNORED_ENTRIES = new Set([".DS_Store"]);

async function assertEmptyOrMissing(target: string, appExists: boolean) {
  const stats = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stats) return;
  if (!stats.isDirectory() || (await readdir(target)).some((entry) => !IGNORED_ENTRIES.has(entry)))
    throw new PublishError(
      "folder_not_empty",
      `${target} already exists and is not an empty folder. Starting an app needs a new or empty folder${appExists ? "; something wrote into it while the app was being started, so the folder was left as it is" : "; nothing was created"}.`,
      { hint: "Name a new folder for the app." },
    );
}

/**
 * Puts the work folder's content at `target`: a missing target is the renamed work folder; an
 * existing empty one keeps its identity (a shell or editor may have it open, or it may be a mount
 * point) and receives the entries.
 */
async function moveInto(work: string, target: string) {
  const exists = await lstat(target).then(
    () => true,
    () => false,
  );
  if (!exists) {
    await renameRetrying(work, target);
    return;
  }
  for (const entry of await readdir(work))
    await renameRetrying(join(work, entry), join(target, entry));
  await rmdir(work);
}

/** On Windows a rename fails with EPERM while another process briefly holds a handle. */
async function renameRetrying(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!isEpermError(error) || attempt >= 5) throw error;
      await delay(Math.min(50 * 2 ** (attempt - 1), 400));
    }
  }
}

/** A start that stopped after the registry created the app says so, and how to continue. */
function afterCreation(error: unknown, app: { id: string; name: string }): PublishError {
  const note = ` The app ${printable(app.name, 200)} (${printable(app.id, 64)}) already exists at the registry; running the same command again continues with it.`;
  if (error instanceof PublishError)
    return new PublishError(error.code, `${error.message}${note}`, {
      cause: error,
      ...(error.hint ? { hint: error.hint } : {}),
      details: { ...error.details, appId: app.id },
      ...(error.registries ? { registries: [...error.registries] } : {}),
    });
  return new PublishError(
    "start_failed",
    `Starting the app stopped: ${printable(errorMessage(error), 500)}.${note}`,
    { cause: error, details: { appId: app.id } },
  );
}

/**
 * `created: false` from the registry means "an app of yours with this name already exists": the
 * start or first publish of this request that stopped, or an older app whose name only looks the
 * same. Continue only when the answer is what this request asked for.
 */
function assertSameRequest(
  answered: OwnedApp,
  request: { template: string; name: string; description: string; scopes?: string[]; url?: string },
) {
  const scopes = (values: readonly string[] | undefined) => [...(values ?? [])].sort().join(" ");
  const same =
    answered.name === request.name &&
    answered.template === request.template &&
    answered.description === request.description &&
    scopes(answered.scopes) === scopes(request.scopes) &&
    (answered.url ?? null) === (request.url ?? null);
  if (!same) throw olderApp(answered);
}

const olderApp = (app: OwnedApp) =>
  new PublishError(
    "app_exists",
    `You already have an app ${printable(app.name, 200)} (${printable(app.id, 64)}) whose name counts as the same (names that differ only in case, accents or punctuation do), and it is not the one this request would create. Nothing was written.`,
    {
      hint: "Choose another name. To work on the existing app, use its folder; `weldall app list` shows it.",
      details: { appId: app.id },
    },
  );

const invalidAppFile = (message: string) =>
  ({ valid: false, problems: [{ field: "file", message }] }) as const;

class PublishRun {
  private readonly git: GitRepository;
  /** Set once the registry answered the app of this start: a stop after it leaves the app there. */
  createdApp: { id: string; name: string } | undefined;
  /** The registry's calls, set by `resolveApp` once Weldall's resource registry named it. */
  private api!: RegistryApi;
  private readonly notices: PublishNotice[] = [];
  private readonly warnings: Array<{ code: string; message: string }> = [];

  constructor(
    private readonly folder: Folder,
    private readonly options: PublishOptions,
  ) {
    this.git = folder.repository;
  }

  private notice(code: string, message: string, paths: string[] = []) {
    this.notices.push({ code, message, paths });
  }

  private result(
    outcome: PublishOutcome,
    app: PublishResult["app"],
    rest: Partial<PublishResult> = {},
  ): PublishResult {
    return {
      outcome,
      app,
      pullRequest: null,
      commit: null,
      files: [],
      folder: { updated: [], removed: [] },
      notices: this.notices,
      warnings: this.warnings,
      links: { preview: null, live: null },
      conflict: null,
      refused: null,
      ...rest,
    };
  }

  async run(): Promise<PublishResult> {
    const { options, git } = this;
    await this.assertNoGitOperation();
    const template = await this.readTemplateAgreement();
    const app = await this.resolveApp(template);
    const appRef = {
      id: app.id,
      name: app.name,
      repositoryUrl: app.repositoryUrl,
      created: app.created,
    };

    await configureGitProxyRepository({ repository: git, remoteUrl: app.remoteUrl });

    const resumed = await this.resumeConflict();
    if (resumed) return this.result("conflict", appRef, { conflict: resumed });

    // Where the repository's state comes from, and where a publish goes.
    let prBranch = await readState(git, CONFIG.prBranch);
    const status = await this.api.readStatus(app.id, prBranch ?? undefined);
    let needsPullRequest = false;
    if (prBranch) {
      const pull = status.pullRequest;
      if (!pull) {
        if (status.warnings.some(({ code }) => code.startsWith("pull_requests_")))
          throw new PublishError(
            "pull_request_unknown",
            "Weldall could not read the state of the pull request. Nothing was published; try again later.",
          );
        // Pushed earlier (or about to be, when a run stopped before its push) without a pull request.
        needsPullRequest = true;
      } else if (pull.state === "open") {
        await writeState(git, CONFIG.prNumber, String(pull.number));
        await writeState(git, CONFIG.prUrl, pull.webUrl);
      } else {
        await this.leavePullRequest(app.remoteUrl, prBranch, pull);
        prBranch = null;
      }
    }
    // 1. Fetch the repository's state into a private ref (no remote-tracking branch, no tags).
    let sameBranch = prBranch !== null;
    try {
      await this.fetch(app.remoteUrl, prBranch ? `refs/heads/${prBranch}` : "HEAD", REFS.theirs);
    } catch (error) {
      // A run recorded its branch and stopped before the push: start that branch afresh.
      if (!(
        sameBranch &&
        needsPullRequest &&
        error instanceof PublishError &&
        error.code === "branch_missing"
      ))
        throw error;
      sameBranch = false;
      await this.fetch(app.remoteUrl, "HEAD", REFS.theirs);
    }
    const theirs = (await git.resolve(REFS.theirs))!;
    const theirsTree = await git.treeOf(theirs);
    const base = await this.requireBase();
    const baseTree = await git.treeOf(base);

    // 2. The local side: the folder as it is, with protected paths taken from the repository.
    const protectedPaths = status.publish.protectedPaths;
    const folderTree = await this.folder.snapshotTree();
    const local = await this.folder.replacePaths(folderTree, theirs, protectedPaths);
    const protectedChanges = protectedPaths.length
      ? await this.folder.diff(baseTree, folderTree, protectedPaths)
      : [];
    if (protectedChanges.length)
      this.notice(
        "protected_files_not_published",
        `These files always come from the app's repository (${protectedPaths.join(", ")}), so your local changes to them are not published and the folder gets the repository's version. Your version stays in the folder's local git history.`,
        protectedChanges.map(({ path }) => path),
      );

    // 3. Nothing that looks like a secret or a dump leaves the device.
    if (!options.syncOnly) {
      const refused = await this.refusedFiles(baseTree, local);
      if (refused.length) return this.result("refused", appRef, { refused });
    }

    // 4. Merge by content: base = last agreed state, ours = folder, theirs = repository.
    const merged = await this.folder.merge({ base: baseTree, local, repo: theirsTree });
    if (merged.conflicts.length) {
      const files = merged.conflicts.map((file) => ({
        ...file,
        description: readable(file.description),
      }));
      let written = false;
      if (options.resolve) {
        const saved = await this.folder.saveFolder(SAVE_MESSAGE);
        if (saved.tree !== folderTree)
          throw new PublishError(
            "folder_changed",
            "The folder changed while merging, so the conflict markers were not written. Nothing was published; run publish again.",
          );
        // Stored first: a run stopped while writing restarts cleanly (see resumeConflict).
        await writePendingConflict(this.folder, {
          version: 1,
          base,
          repo: theirs,
          local: saved.commit,
          input: local,
          merge: merged.tree,
          files,
        });
        await this.folder.writeMergeResult(saved.commit, merged.tree);
        written = true;
      }
      return this.result("conflict", appRef, {
        conflict: {
          written,
          files: files.map((file) => ({
            ...file,
            choices: allowedChoices(file.kind),
            decided: false,
          })),
        },
      });
    }

    // 5. Publish: one commit on top of the fetched state, a plain push without force.
    const result = merged.tree;
    // Only a change of the file against the repository is judged (see checkAppFile).
    if (!options.syncOnly) await this.checkAppFile(theirsTree, result);
    let pushed: string | null = null;
    let branch = prBranch;
    const files = options.syncOnly ? [] : await this.folder.diff(theirsTree, result);
    if (!options.syncOnly && result !== theirsTree) {
      const identity = status.publish.commitIdentity;
      if (!identity)
        throw new PublishError(
          "commit_identity_unavailable",
          `Nothing was published: Weldall could not confirm the identity for published commits. ${status.warnings.find(({ code }) => code === "commit_identity_unavailable")?.message ?? "Try again later."}`,
        );
      const title = this.title(app.name, prBranch === null);
      const commit = await this.folder.commitTree(
        result,
        [theirs],
        `${title}\n\n${publishTrailer(app.id)}\n`,
        identity,
      );
      branch ??= (options.branchName ?? defaultBranchName)();
      if (!sameBranch) {
        // Recorded before the push, so a run stopped after it reuses the branch instead of a second one.
        await git.updateRef(REFS.prBase, theirs);
        await writeState(git, CONFIG.prBranch, branch);
        await git.unsetConfig(CONFIG.prNumber);
        await git.unsetConfig(CONFIG.prUrl);
        needsPullRequest = true;
      }
      await this.transfer(
        "push",
        app.remoteUrl,
        [
          "push",
          "--porcelain",
          "--no-verify",
          "--no-signed",
          "--end-of-options",
          app.remoteUrl,
          `${commit}:refs/heads/${branch}`,
        ],
        "write",
      );
      pushed = commit;
    }

    // 6. Only now the folder takes over the result, and the agreed state moves forward.
    const folderChanges = await this.folder.diff(folderTree, result);
    const takeOver = "Take over the state of the app's repository (Weldall)";
    let adopted = await this.folder.adopt(result, folderTree, takeOver, SAVE_MESSAGE);
    if (!adopted.adopted && adopted.edited) {
      // Edited while publishing: bring the newer edits onto the result (base: the folder the
      // merge read). Only a clean merge is taken over; otherwise the folder stays as it is.
      const again = await this.folder.merge({
        base: folderTree,
        local: adopted.savedTree,
        repo: result,
      });
      if (!again.conflicts.length) {
        const retried = await this.folder.adopt(
          again.tree,
          adopted.savedTree,
          takeOver,
          SAVE_MESSAGE,
        );
        if (retried.adopted)
          this.notice(
            "edited_during_publish",
            `Files were edited while ${pushed ? "publishing" : "syncing"}. Those edits are kept in the folder${pushed ? " but were not published; the next publish sends them" : ""}.`,
          );
        adopted = retried;
      }
    }
    if (adopted.adopted) {
      await git.updateRef(REFS.base, pushed ?? theirs);
      const removed = folderChanges
        .filter(({ status: change, path }) => change === "D" && !isBelow(path, protectedPaths))
        .map(({ path }) => path);
      if (removed.length)
        this.notice(
          "removed_by_repository",
          "The app's repository no longer has these files (someone removed them or undid a change there), so they were removed from the folder too. They stay in the folder's local git history.",
          removed,
        );
    } else
      this.notice(
        "folder_not_updated",
        `The folder changed while ${pushed ? "publishing" : "syncing"} (${adopted.reason}), so it did not take over the repository's state and none of your files were changed. ${pushed ? "The state from before your latest edits was published; the" : "The"} next publish brings your latest edits and the repository's state together.`,
      );

    // 7. The pull request, opened by the server; reopening for the same branch is idempotent.
    let pullRequest: PublishResult["pullRequest"] = null;
    if (!options.syncOnly && branch && needsPullRequest) {
      let opened;
      try {
        opened = await this.api.openPullRequest(app.id, {
          head: branch,
          title: this.title(app.name, true),
          body: options.pullRequest?.body ?? "",
        });
      } catch (error) {
        if (!(error instanceof PublishError) || !pushed) throw error;
        // The change was sent: a fixed code, so an agent does not read this as "nothing published".
        throw new PublishError(
          "pull_request_not_opened",
          `Commit ${pushed} was pushed to branch ${branch}, but opening its pull request failed: ${error.message} Run publish again to open it; nothing is pushed twice.`,
          {
            cause: error,
            hint:
              error.hint ?? "Run publish again to open the pull request; nothing is pushed twice.",
            details: { commit: pushed, branch, cause: error.code },
          },
        );
      }
      await writeState(git, CONFIG.prNumber, String(opened.pullRequest.number));
      await writeState(git, CONFIG.prUrl, opened.pullRequest.webUrl);
      this.warnings.push(...opened.warnings);
      pullRequest = {
        number: opened.pullRequest.number,
        webUrl: opened.pullRequest.webUrl,
        branch,
        created: opened.created,
      };
    } else if (!options.syncOnly && branch) {
      const number = await readState(git, CONFIG.prNumber);
      const webUrl = await readState(git, CONFIG.prUrl);
      if (number && webUrl)
        pullRequest = { number: Number(number), webUrl, branch, created: false };
    }

    const links = await this.links(app.id, branch);
    const outcome: PublishOutcome = options.syncOnly
      ? "synced"
      : pushed || pullRequest?.created
        ? "published"
        : "nothing_to_publish";
    return this.result(outcome, appRef, {
      pullRequest,
      commit: pushed,
      files: files.map(({ status: change, path }) => ({ path, change: changeName[change] })),
      folder: adopted.adopted
        ? {
            updated: folderChanges.filter(({ status: s }) => s !== "D").map(({ path }) => path),
            removed: folderChanges.filter(({ status: s }) => s === "D").map(({ path }) => path),
          }
        : { updated: [], removed: [] },
      links,
    });
  }

  /**
   * Stops before anything is pushed when this publish changes `weldall-app.yml` in a way the
   * registry would not take. An unchanged file is not judged: the repository's copy is the state
   * the registry already accepted (or judges anyway), and a publish that only changes the app must
   * not fail on it. A changed file must be one the registry reads; a file the repository has must
   * stay (without it the registry stops listing the app after the merge); and permissions the
   * change adds must be ones the person holds. The registry checks sharing only when it creates an
   * app; after that, whoever can merge decides it, so this is the check for changes. A file
   * missing on both sides is left alone: the registry writes it when it creates the app.
   */
  private async checkAppFile(repositoryTree: string, resultTree: string) {
    const [before, after] = await Promise.all([
      this.folder.entry(repositoryTree, APP_FILE),
      this.folder.entry(resultTree, APP_FILE),
    ]);
    if (before?.mode === after?.mode && before?.object === after?.object) return;
    const regular = (entry: typeof before): entry is NonNullable<typeof before> =>
      entry !== null && (entry.mode === "100644" || entry.mode === "100755");
    if (regular(before) && !regular(after))
      throw new PublishError(
        "app_file_removed",
        `Nothing was published: the app's repository has ${APP_FILE}, but this publish would remove it or replace it with something that is not a file. Without it the registry stops listing the app once the pull request is merged, so the file must stay.`,
        {
          hint: `Put ${APP_FILE} back in the folder as a file with the app's details. To stop offering the app, the person asks their Weldall administrator; publishing does not do that.`,
        },
      );
    if (!after) return;
    const added = await this.readChangedAppFile(after);
    const previous = regular(before) ? await this.readAppFileEntry(before) : null;
    const accepted = new Set(previous?.valid ? previous.app.scopes : []);
    const newScopes = added.scopes.filter((scope) => !accepted.has(scope));
    if (!newScopes.length || !this.options.heldScopes) return;
    let held: Set<string>;
    try {
      held = new Set(await this.options.heldScopes());
    } catch (error) {
      // Unreachable stays `network`; anything else means the change could not be checked.
      if (error instanceof PublishError && error.code === "network") throw error;
      throw new PublishError(
        "app_file_scope_unverifiable",
        `Nothing was published: this publish shares the app with ${newScopes.join(", ")} in ${APP_FILE}, and Weldall could not say which permissions you hold, so the change could not be checked (${printable(errorMessage(error), 300)}).`,
        {
          cause: error,
          hint: "Try again later. If it keeps failing, `weldall scopes` shows what Weldall answers; otherwise ask your Weldall administrator.",
        },
      );
    }
    const notHeld = newScopes.filter((scope) => !held.has(scope));
    if (!notHeld.length) return;
    const usable = [...held].filter(isShareableScope).sort();
    throw new PublishError(
      "app_file_scope_not_held",
      `Nothing was published: this publish shares the app with ${notHeld.join(", ")} in ${APP_FILE}, which you do not hold. An app can be shared only with permissions you hold yourself.`,
      {
        hint: usable.length
          ? "The person decides who sees the app: one or more permissions they hold (error.scopes.held with --json, or `weldall scopes`), or none. Change scopes only as they decide, and publish again only once they have."
          : "The person holds no permission an app can be shared with: they decide whether only they see the app (no scopes) or ask their Weldall administrator. Publish again only once they have decided.",
        scopes: { notHeld, held: usable },
      },
    );
  }

  /** Reads one `weldall-app.yml` entry under the registry's rules; links and large files fail. */
  private async readAppFileEntry(entry: TreeEntry) {
    // A link would make the Git host serve another file, or none; a large file is not read.
    if (entry.mode === "120000")
      return invalidAppFile("must be a regular file, not a symbolic link");
    if (entry.mode !== "100644" && entry.mode !== "100755")
      return invalidAppFile("must be a regular file");
    if (entry.size === null || entry.size > APP_FILE_LIMITS.fileBytes)
      return invalidAppFile(`the file is larger than ${APP_FILE_LIMITS.fileBytes} bytes`);
    return readAppFile(
      (await this.folder.readBlobs([entry.object])).get(entry.object) ?? Buffer.alloc(0),
    );
  }

  /** The changed file's content, or `app_file_invalid` naming each problem. */
  private async readChangedAppFile(entry: TreeEntry) {
    const read = await this.readAppFileEntry(entry);
    if (read.valid) return read.app;
    throw new PublishError(
      "app_file_invalid",
      `Nothing was published: the changed ${APP_FILE} is not valid, so the registry would stop listing the app once the pull request is merged. ${printable(describeAppFileProblems(read.problems), 2_000)}.`,
      {
        hint: `The file must keep this format: version: 1, name (one line), description, optionally scopes (a list of permission keys whose holders see the app) and url (https), and no other fields. Tell the person what is wrong; change the file only as they decide, and publish again only once they have.`,
        problems: read.problems.map(({ field, message }) => ({
          field: printable(field, 100),
          message: printable(message, 500),
        })),
      },
    );
  }

  /** The work of {@link startApp} inside the new repository; `target` is where it will live. */
  async start(target: string): Promise<StartResult> {
    const { git, options } = this;
    const app = options.app!;
    await this.openRegistry((found) =>
      selectRegistry(found, { key: app.registry, need: "changes" }),
    );
    assertStateValue(CONFIG.registry, this.api.registry.key);
    const request = {
      template: app.template!,
      name: app.name!,
      description: app.description!,
      ...(app.scopes?.length ? { scopes: app.scopes } : {}),
      ...(app.url ? { url: app.url } : {}),
    };
    const { created, app: answered } = await this.api.createApp(request);
    if (!created) assertSameRequest(answered, request);
    if (!answered.repository)
      throw new PublishError(
        "not_publishable",
        `The registry created app ${printable(answered.id)} without a repository, so there is nothing to start from.`,
        { hint: "Ask your Weldall administrator." },
      );
    this.createdApp = { id: answered.id, name: answered.name };
    const remoteUrl = this.remoteOf(answered.repository.name);
    await configureGitProxyRepository({ repository: git, remoteUrl });
    await this.fetch(remoteUrl, "HEAD", REFS.theirs);
    const theirs = (await git.resolve(REFS.theirs))!;
    if (!created) await this.assertUntouched(answered, theirs);
    // The repository was made from the template: its only first commit holds the template state.
    const roots = (
      await git.text(["rev-list", "--max-parents=0", "--end-of-options", theirs])
    ).split("\n");
    if (roots.length !== 1 || !roots[0])
      throw new PublishError(
        "template_missing",
        `The app's repository has ${roots.length} first commits, so Weldall cannot tell which one is the template state. Nothing was recorded.`,
        { hint: "Tell your Weldall administrator." },
      );
    const templateName = answered.template ?? app.template!;
    const record: Array<[StateKey, string]> = [
      [CONFIG.template, templateName],
      [CONFIG.templateCommit, roots[0]],
      [CONFIG.appName, answered.name],
      [CONFIG.registry, this.api.registry.key],
      [CONFIG.remoteUrl, remoteUrl],
      [CONFIG.repositoryUrl, answered.repository.url],
      [CONFIG.appId, answered.id],
    ];
    for (const [key, value] of record) assertStateValue(key, value);
    // The folder is empty: its branch and working tree become the repository's state.
    await git.updateRef("HEAD", theirs);
    await git.run(["read-tree", "--reset", "-u", "--end-of-options", theirs], { isolated: true });
    await git.run(["update-index", "-q", "--refresh"], { allow: [1], isolated: true });
    await git.updateRef(REFS.base, theirs);
    for (const [key, value] of record) await writeState(git, key, value);
    const files = (await this.folder.entries(theirs)).size;
    const links = await this.links(answered.id, null);
    return {
      outcome: "started",
      app: {
        id: answered.id,
        name: answered.name,
        repositoryUrl: answered.repository.url,
        created,
      },
      folder: target,
      template: { name: templateName, commit: roots[0] },
      files,
      warnings: this.warnings,
      links,
    };
  }

  /**
   * An app the registry answered as existing (`created: false`) is continued only while its
   * repository is as the registry made it: the template commit, at most the registry's commit of
   * `weldall-app.yml` on top, and no pull request. Anything else is an older app with that name.
   */
  private async assertUntouched(app: OwnedApp, theirs: string) {
    const commits = (await this.git.text(["rev-list", "--end-of-options", theirs]))
      .split("\n")
      .filter(Boolean);
    let untouched = commits.length === 1;
    if (commits.length === 2) {
      const changed = await this.folder.diff(
        await this.git.treeOf(commits[1]!),
        await this.git.treeOf(commits[0]!),
      );
      untouched = changed.length === 1 && changed[0]!.path === "weldall-app.yml";
    }
    if (untouched) untouched = (await this.api.readStatus(app.id)).pullRequest === null;
    if (!untouched) throw olderApp(app);
  }

  private title(appName: string, forPullRequest: boolean) {
    const title = this.options.pullRequest?.title?.trim();
    if (title) return title.slice(0, 200);
    return forPullRequest ? `Publish ${appName}` : `Update ${appName}`;
  }

  private async assertNoGitOperation() {
    for (const name of [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
    ]) {
      const exists = await access(join(this.folder.gitDirectory, name)).then(
        () => true,
        () => false,
      );
      if (exists)
        throw new PublishError(
          "git_operation_in_progress",
          `A git operation is in progress in this folder (${name}). Finish or abort it first (for example \`git merge --abort\`).`,
        );
    }
  }

  /** The agreement with app templates: first commit = template state, template name and commit recorded. */
  private async readTemplateAgreement() {
    const { git } = this;
    const head = await git.resolve("HEAD");
    if (!head)
      throw new PublishError(
        "template_missing",
        "The folder has no commit. Its first commit must be the template state.",
      );
    const recorded = await readState(git, CONFIG.templateCommit);
    const name = await readState(git, CONFIG.template);
    const missing = [
      ...(recorded ? [] : [`${CONFIG.templateCommit} (the commit that holds the template state)`]),
      ...(name || this.options.app?.template ? [] : [`${CONFIG.template} (the template's name)`]),
    ];
    if (missing.length)
      throw new PublishError(
        "template_missing",
        `The folder does not record where it came from. Missing in its git config: ${missing.join("; ")}. Publish does not guess a starting point.`,
        {
          hint: `Set them with \`git config ${CONFIG.template} <name>\` and \`git config ${CONFIG.templateCommit} <first commit>\`.`,
        },
      );
    const commit = await git.resolve(recorded!);
    if (!commit)
      throw new PublishError(
        "template_missing",
        `${CONFIG.templateCommit} names ${recorded}, which is not a commit in this folder.`,
      );
    const parents = (
      await git.text(["rev-list", "--parents", "-n", "1", "--end-of-options", commit])
    ).split(" ");
    if (parents.length !== 1)
      throw new PublishError(
        "template_missing",
        `${CONFIG.templateCommit} must be the folder's first commit (the template state), but ${commit} has a parent.`,
      );
    if (!(await git.isAncestor(commit, head)))
      throw new PublishError(
        "template_missing",
        `The template commit ${commit} is not part of the folder's history (HEAD ${head}).`,
      );
    const option = this.options.app?.template;
    if (option && name && option !== name)
      throw new PublishError(
        "template_mismatch",
        `The folder was made from template "${name}", not "${option}".`,
      );
    return { name: option ?? name!, commit };
  }

  private async checkRemote(remoteUrl: string | null) {
    const current = await this.git.config("remote.weldall.url");
    if (current === null) return;
    let proxy = true;
    try {
      parseGitProxyRemote(current);
    } catch {
      proxy = false;
    }
    if (!proxy || (remoteUrl !== null && current !== remoteUrl))
      throw new PublishError(
        "remote_conflict",
        `The folder already has a git remote named "weldall" (${printable(current)}) that is not this app's git URL. Publish does not overwrite it; rename or remove it (\`git remote rename weldall <other>\`), then publish again.`,
      );
  }

  /** Opens the registry, refusing a folder whose settings name another address than its git route. */
  private async openRegistry(choose: (found: FoundRegistries) => Registry) {
    this.api = await openRegistryApi(this.options.registries, choose, "changes", this.options);
    assertSettingsScopedTo(this.folder.configEntries, this.api.registry);
  }

  /**
   * The git URL of the app's repository: below the registry's git route (`<git><owner>/<name>.git`),
   * from the repository name the registry answered, which must be a plain `owner/name`.
   */
  private remoteOf(repositoryName: string): string {
    const { registry } = this.api;
    const remoteUrl = `${registry.git}${repositoryName}.git`;
    let scope: string | null = null;
    try {
      scope = parseGitProxyRemote(remoteUrl).scope;
    } catch {
      // Reported below.
    }
    if (scope === null || scope !== registry.git)
      throw new PublishError(
        "remote_untrusted",
        `The registry ${printable(registry.name)} answered a repository name (${printable(repositoryName)}) that gives no git address below its git route ${registry.git}, so Weldall does not use it. Nothing was published.`,
        { hint: "Ask your Weldall administrator to check the registry." },
      );
    return remoteUrl;
  }

  private async resolveApp(template: { name: string; commit: string }) {
    const { git, options } = this;
    const id = await readState(git, CONFIG.appId);
    if (id) {
      const remoteUrl = await readState(git, CONFIG.remoteUrl);
      const key = await readState(git, CONFIG.registry);
      if (!remoteUrl || !key) throw stateIncomplete(id);
      // Before Weldall is asked: a folder with these settings is refused whatever it says.
      parseRecordedRemote(remoteUrl);
      await this.checkRemote(remoteUrl);
      await this.requireBase();
      await this.openRegistry((found) =>
        recordedRegistry(found, { key, remoteUrl, explicit: options.app?.registry }),
      );
      const ignored = [
        ["--name", options.app?.name],
        ["--description", options.app?.description],
        ["--share", options.app?.scopes?.length ? "set" : undefined],
        ["--url", options.app?.url],
      ]
        .filter(([, value]) => value !== undefined)
        .map(([option]) => option!);
      if (ignored.length)
        this.notice(
          "first_publish_options_ignored",
          `${ignored.join(", ")} only count when the app is created, and this folder's app exists already, so they were not used. The app's name, description, sharing (scopes) and link are in weldall-app.yml in the folder: change them there and publish, and they change once the pull request is merged.`,
        );
      return {
        id,
        name: (await readState(git, CONFIG.appName)) ?? id,
        remoteUrl,
        repositoryUrl: (await readState(git, CONFIG.repositoryUrl)) ?? "",
        created: false,
      };
    }

    if (options.syncOnly)
      throw new PublishError(
        "not_published",
        "This folder has not been published yet, so there is no repository state to fetch.",
      );
    const name = options.app?.name?.trim();
    const description = options.app?.description?.trim();
    // The app id is recorded last; other app values without it are left by a first publish that
    // stopped while recording. Repeating it gets the same app from the registry and records it.
    const interrupted = (
      await Promise.all(APP_RECORD.map((key) => git.config(key).then((value) => value !== null)))
    ).some(Boolean);
    if (!name || !description)
      throw new PublishError(
        "app_details_missing",
        `${interrupted ? "An earlier first publish of this folder stopped before it recorded the app. " : ""}The first publish creates the app. Missing: ${[name ? null : "--name", description ? null : "--description"].filter(Boolean).join(", ")}.`,
        interrupted ? { hint: INTERRUPTED_HINT } : {},
      );
    await this.checkRemote(null);
    const base = await git.resolve(REFS.base);
    if (base && base !== template.commit)
      throw new PublishError(
        "state_incomplete",
        `${REFS.base} exists but no app is recorded. Publish does not guess which state is agreed with a repository.`,
      );
    // Before the registry is asked: a value the folder cannot record would leave an app behind.
    assertStateValue(CONFIG.appName, name);
    assertStateValue(CONFIG.template, template.name);

    await this.openRegistry((found) =>
      selectRegistry(found, { key: options.app?.registry, need: "changes" }),
    );
    assertStateValue(CONFIG.registry, this.api.registry.key);
    const input: CreateAppInput = {
      template: template.name,
      name,
      description,
      ...(options.app?.scopes?.length ? { scopes: options.app.scopes } : {}),
      ...(options.app?.url ? { url: options.app.url } : {}),
    };
    // Resumable: the registry continues an earlier attempt with the same name (`created: false`),
    // but it answers the same for an older app whose name counts as the same.
    const { created, app } = await this.api.createApp(input);
    if (!created) assertSameRequest(app, input);
    if (!app.repository)
      throw new PublishError(
        "not_publishable",
        `The registry created app ${printable(app.id)} without a repository, so there is nothing to publish to.`,
        { hint: "Ask your Weldall administrator." },
      );
    const remoteUrl = this.remoteOf(app.repository.name);
    await this.checkRemote(remoteUrl);
    if (!created) {
      await this.fetch(remoteUrl, "HEAD", REFS.theirs);
      await this.assertUntouched(app, (await git.resolve(REFS.theirs))!);
    }
    // Every value is checked before the first is written, and the app id comes last: a run
    // stopped in between leaves no app id, so the next run repeats the first publish, which the
    // registry answers with the same app (see `INTERRUPTED_HINT`).
    const record: Array<[StateKey, string]> = [
      ...((await git.config(CONFIG.template))
        ? []
        : [[CONFIG.template, template.name] as [StateKey, string]]),
      [CONFIG.appName, app.name],
      [CONFIG.registry, this.api.registry.key],
      [CONFIG.remoteUrl, remoteUrl],
      [CONFIG.repositoryUrl, app.repository.url],
      [CONFIG.appId, app.id],
    ];
    for (const [key, value] of record) assertStateValue(key, value);
    if (!base) await git.updateRef(REFS.base, template.commit);
    for (const [key, value] of record) await writeState(git, key, value);
    return {
      id: app.id,
      name: app.name,
      remoteUrl,
      repositoryUrl: app.repository.url,
      created,
    };
  }

  private async requireBase(): Promise<string> {
    const base = await this.git.resolve(REFS.base);
    if (!base)
      throw new PublishError(
        "base_missing",
        `The folder lost its record of the state last agreed with the app's repository (${REFS.base}). Publish does not guess it, because a wrong guess can undo other people's changes. Nothing was published.`,
        {
          hint: "Restore the ref from a backup of the folder, or ask for help to start a fresh folder from the app's repository.",
        },
      );
    return base;
  }

  /** The current pull request was merged or closed: decide the base for the next one. */
  private async leavePullRequest(
    remoteUrl: string,
    branch: string,
    pull: NonNullable<AppStatus["pullRequest"]>,
  ): Promise<void> {
    const { git } = this;
    const base = await this.requireBase();
    let fallback = pull.state === "closed";
    if (pull.state === "merged") {
      // The race: a push may land after the merge. Only a base inside the merged head is safe.
      if (!(await git.resolve(pull.headCommit))) {
        try {
          await this.fetch(remoteUrl, `refs/heads/${branch}`, REFS.prHead);
        } catch (error) {
          if (!(error instanceof PublishError && error.code === "branch_missing")) throw error;
        }
      }
      fallback =
        !(await git.resolve(pull.headCommit)) || !(await git.isAncestor(base, pull.headCommit));
      if (fallback)
        this.notice(
          "merged_without_last_publish",
          `Pull request #${pull.number} was merged without the last published change. Your changes since the state the pull request started from are offered again.`,
        );
    } else
      this.notice(
        "pull_request_closed",
        `Pull request #${pull.number} was closed without merging. Its changes are offered again in a new pull request.`,
      );
    if (fallback) {
      const prBase = await git.resolve(REFS.prBase);
      if (!prBase)
        throw new PublishError(
          "base_missing",
          `The folder lost the state pull request #${pull.number} started from (${REFS.prBase}). Publish does not guess it.`,
        );
      // Invariant: the base is always a state the folder has taken over. Falling back is only
      // right when the folder took over a state built on the pull request's start; when the
      // takeover after the push was refused, the base is older and already offers the changes
      // again, while pr-base would make the repository's newer changes look like local reverts.
      if (await git.isAncestor(prBase, base)) await git.updateRef(REFS.base, prBase, base);
    }
    await git.unsetConfig(CONFIG.prBranch);
    await git.unsetConfig(CONFIG.prNumber);
    await git.unsetConfig(CONFIG.prUrl);
    await git.deleteRef(REFS.prHead);
  }

  /**
   * Continues after `resolve`. The base moves to the conflict's repository state only when the
   * folder verifiably builds on the written merge result: HEAD still descends from the saved
   * folder, and no change the merge brought in from the repository was undone. Otherwise the
   * resolution was discarded, and the merge starts over from the old base, so no change in the
   * repository is reverted. Returns the conflict when decisions are still missing.
   */
  private async resumeConflict(): Promise<PublishResult["conflict"] | null> {
    const { git, folder, options } = this;
    const pending = await readPendingConflict(folder);
    const decisions: Record<string, ConflictChoice> = { ...options.decisions };
    const positions = Object.entries(options.decisionsAt ?? {});
    if (!pending) {
      if (Object.keys(decisions).length || positions.length)
        throw new PublishError(
          "no_conflict",
          "There is no conflict resolution in progress, so there is nothing to decide. Publish with --resolve first.",
        );
      return null;
    }
    // A file named by its position in the conflict list, for paths an agent cannot repeat exactly.
    for (const [position, choice] of positions) {
      const file = pending.files[Number(position) - 1];
      if (!file || (decisions[file.path] !== undefined && decisions[file.path] !== choice))
        throw new PublishError(
          "invalid_decision",
          file
            ? `File ${position} of the conflict (${file.path}) is decided twice, differently.`
            : `The conflict lists ${pending.files.length} files, so there is no file ${position}.`,
        );
      decisions[file.path] = choice;
    }
    const base = await this.requireBase();
    const folderTree = await folder.snapshotTree();
    const conflicted = new Set(pending.files.map(({ path }) => path));
    const savedTree = await git.treeOf(pending.local);
    const brought = (await folder.diff(savedTree, pending.merge)).filter(
      ({ path }) => !conflicted.has(path),
    );
    const kept = new Set((await folder.diff(savedTree, folderTree)).map(({ path }) => path));
    const undone = brought.filter(({ path }) => !kept.has(path)).map(({ path }) => path);
    const buildsOnMerge =
      base === pending.base && (await git.isAncestor(pending.local, "HEAD")) && !undone.length;
    if (!buildsOnMerge) {
      await clearPendingConflict(folder);
      this.notice(
        "resolution_discarded",
        "The folder no longer contains the repository's changes from the conflict resolution (it was reset or rewritten), so the merge starts over from the last agreed state. No repository change is undone.",
        undone,
      );
      return null;
    }

    const unknown = Object.keys(decisions).filter((path) => !conflicted.has(path));
    if (unknown.length)
      throw new PublishError(
        "invalid_decision",
        `These files are not part of the conflict: ${unknown.join(", ")}.`,
      );
    const files = pending.files.map((file) => ({
      ...file,
      choices: allowedChoices(file.kind),
      decided: decisions[file.path] !== undefined,
    }));
    for (const file of files) {
      const choice = decisions[file.path];
      if (choice !== undefined && !file.choices.includes(choice))
        throw new PublishError(
          "invalid_decision",
          `${file.path} is a ${file.kind} conflict; decide it with one of: ${file.choices.join(", ")}.`,
        );
    }
    if (files.some(({ decided }) => !decided)) return { written: true, files };

    const markers: string[] = [];
    const entries = await folder.entries(folderTree);
    const keptAsIs = pending.files.filter(
      ({ path, kind }) => decisions[path] === "folder" && kind === "content" && entries.has(path),
    );
    const blobs = await folder.readBlobs(keptAsIs.map(({ path }) => entries.get(path)!.object));
    for (const { path } of keptAsIs) {
      const blob = blobs.get(entries.get(path)!.object);
      if (blob && !looksBinary(blob) && hasConflictMarkers(blob.toString("utf8")))
        markers.push(path);
    }
    if (markers.length)
      throw new PublishError(
        "conflict_markers_left",
        `These files still contain conflict markers: ${markers.join(", ")}. Resolve them, or decide them with local or repo.`,
      );

    const repoTree = await git.treeOf(pending.repo);
    const resolved = await folder.setPaths(
      folderTree,
      pending.files
        .filter(({ path }) => decisions[path] !== "folder")
        .map(({ path }) => ({
          path,
          from: decisions[path] === "local" ? pending.input : repoTree,
        })),
    );
    const adopted = await folder.adopt(
      resolved,
      folderTree,
      "Resolve conflicts with the app's repository (Weldall)",
      "Save the conflict resolution (Weldall)",
    );
    if (!adopted.adopted)
      throw new PublishError(
        "folder_changed",
        `The folder changed while applying the decisions (${adopted.reason}). Run publish again.`,
      );
    await git.updateRef(REFS.base, pending.repo, base);
    await clearPendingConflict(folder);
    this.notice(
      "conflict_resolved",
      "The conflict resolution was taken over; publishing continues from it.",
      pending.files.map(({ path }) => path),
    );
    return null;
  }

  private async refusedFiles(baseTree: string, local: string): Promise<RefusedFile[]> {
    const changes = (await this.folder.diff(baseTree, local)).filter(
      ({ status }) => status !== "D",
    );
    if (!changes.length) return [];
    const entries = await this.folder.entries(local);
    const inBase = await this.folder.entries(baseTree);
    const candidates = changes
      .map(({ path }) => ({ path, entry: entries.get(path) }))
      .filter(
        (item): item is { path: string; entry: NonNullable<typeof item.entry> } =>
          item.entry !== undefined,
      );
    const total = candidates.reduce((sum, { entry }) => sum + (entry.size ?? 0), 0);
    if (total > MAX_PUBLISH_BYTES)
      throw tooMuch(candidates.map(({ path, entry }) => ({ path, size: entry.size ?? 0 })));
    const small = candidates.filter(
      ({ entry }) =>
        entry.mode !== "160000" && entry.size !== null && entry.size <= MAX_SCANNED_FILE_BYTES,
    );
    const blobs = await this.folder.readBlobs(small.map(({ entry }) => entry.object));
    const refused: RefusedFile[] = [];
    for (const { path, entry } of candidates) {
      const blob = blobs.get(entry.object);
      const reason = refusalReason({
        path,
        mode: entry.mode,
        inBase: inBase.has(path),
        size: entry.size ?? 0,
        text:
          blob && (entry.mode === "120000" || !looksBinary(blob)) ? blob.toString("utf8") : null,
      });
      if (reason) refused.push({ path, reason });
    }
    return refused;
  }

  /**
   * Fetches `source` (`refs/heads/<branch>`, or `HEAD` for the repository's default branch) into
   * the private git directory, then sets `ref` in the folder. The private directory has no refs of
   * the folder, so the states the folder already has are named as negotiation tips; otherwise
   * every fetch would download the whole history.
   */
  private async fetch(remoteUrl: string, source: string, ref: string) {
    const { git } = this;
    const tips = new Set<string>();
    for (const known of [REFS.base, REFS.theirs, REFS.prBase, "HEAD"]) {
      const commit = await git.resolve(known);
      if (commit) tips.add(commit);
    }
    await this.transfer("fetch", remoteUrl, [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--no-auto-maintenance",
      ...[...tips].map((tip) => `--negotiation-tip=${tip}`),
      "--end-of-options",
      remoteUrl,
      `+${source}:${ref}`,
    ]);
    const fetched = await git.text(
      ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
      {
        isolated: true,
      },
    );
    await git.updateRef(ref, fetched);
  }

  /**
   * Fetch and push run in the private git directory with the proxy settings on the command
   * line: the folder's config, which an agent may change meanwhile, cannot add a credential
   * helper, a URL rewrite or a remote setting.
   */
  private async transfer(
    operation: "fetch" | "push",
    remoteUrl: string,
    args: string[],
    access: "read" | "write" = "read",
  ) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.git.run(args, {
          network: true,
          access,
          isolated: true,
          config: gitProxySettings(remoteUrl, this.options.credentialHelper),
        });
        return;
      } catch (error) {
        if (!(error instanceof GitCommandError)) throw error;
        const failure = describeTransferFailure(operation, error);
        // A fetch, or a push of one fixed commit without force, can be repeated once.
        if (attempt > 1 || !REPEATABLE_TRANSFER_CODES.has(failure.code)) throw failure;
        await (this.options.sleep ?? ((milliseconds) => delay(milliseconds)))(
          TRANSFER_RETRY_DELAY_MS,
        );
      }
    }
  }

  /** Preview and live links once the CI reported them; the publish stands without them. */
  private async links(appId: string, branch: string | null) {
    try {
      const status = await this.api.readStatus(appId, branch ?? undefined);
      for (const item of status.warnings)
        if (!this.warnings.some(({ code }) => code === item.code)) this.warnings.push(item);
      return status.links;
    } catch {
      return { preview: null, live: null };
    }
  }
}

const isBelow = (path: string, prefixes: readonly string[]) =>
  prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
