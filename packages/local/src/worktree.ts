/**
 * A git worktree for each run: the directory its commands, checks and snapshots work in.
 *
 * The core only carries the directory as a string; making it, finding it again and judging whether
 * it is still the one that was made are effects, and they live here behind `WorkdirProvider`, so a
 * server can answer the same questions with a runner of its own.
 *
 * Nothing the agent says decides where a command runs. The `cwd` it reports is a hint for reusing a
 * worktree it is already in; it is checked against what git itself lists, and a hint that does not
 * check out is not an error, it just means a new worktree is made.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { KodelError, type WorkspaceRecord, type WorkspaceUser } from "@kodel-ai/pipeline-core";
import { DEFAULT_WORKTREE, type WorktreeConfig } from "./config";
import { git, readHead } from "./git";
import type { ProjectClones } from "./project-repositories";
import { realPath } from "./real-path";
import { checkoutInSandbox, makeCloneWorkspace } from "./workspace-clones";
import {
  createWorkspaceRecord,
  joinWorkspace,
  listWorkspaceRecords,
  readWorkspaceRecord,
  updateWorkspaceRecord,
  workspaceOfFolder,
} from "./workspace-records";
import { type ChosenTemplate, runPostSetup } from "./workspace-templates";
import { worktreesDirOf } from "./worktree-dir";

export interface Workdir {
  /** Absolute, as the file system names it (symbolic links resolved). */
  path: string;
  /** The branch made for the run; only set when the worktree was made for it. */
  branch?: string;
  /** Whether this call made the directory (and so may take it away again). */
  created: boolean;
  /** Something the agent and the person should know about it. */
  note?: string;
  /** The commit the work began at; none for a directory without commits. */
  base?: string;
  /** The branch that commit came from, and that the work goes back into (`{{run.base_branch}}`). */
  baseBranch?: string;
  /** The node's record of the folder (TASK-WS), when the provider keeps records. */
  workspace?: string;
}

/** Where a provider keeps the node's records of the folders it makes (TASK-WS). */
export interface WorkspaceRecordsPlace {
  stateBase: string;
  /** The node's environment: `KODEL_SANDBOX` and `PATH` for `post_setup`. */
  env?: Record<string, string | undefined>;
  /** The project's redaction, for the output of `post_setup`. */
  redact?: (text: string) => string;
  /** The repositories of a project of several: its workspaces are made of clones of them (`project-repositories.ts`). */
  clones?: ProjectClones;
  /**
   * The main branch of a project of one repository on the node (its catalog's `default_branch`): a new worktree starts
   * from it as `origin` has it, fetched first, not from whatever the checkout holds.
   */
  baseBranch?: string;
}

export interface WorkdirProvider {
  /**
   * The directory for a new run: a worktree made for it, or the one the caller is already in.
   * `undefined`: the run works in the repository root (the feature is off, or there is no git).
   * Throws `WORKDIR_CREATE_FAILED` when a directory was due and could not be made.
   */
  prepare(input: {
    runId: string;
    callerCwd?: string;
    task?: string;
    template?: ChosenTemplate;
    /** The task's own workspace when one is free (TASK-WS `per_task`); a new one otherwise. */
    reuse?: TaskReuse;
  }): Promise<Workdir | undefined>;
  /** Throws `WORKDIR_MISSING` or `WORKDIR_INVALID`; called before every command and snapshot. */
  verify(workdir: string): Promise<void>;
  /** Take away what `prepare` made, after a start that did not complete. */
  discard(workdir: Workdir): Promise<void>;
}

/** How a provider asks whether a task's workspace is taken. */
export interface TaskReuse {
  /** Whether a run that has not ended works in it. */
  busy(record: WorkspaceRecord): Promise<boolean>;
}

class SetupFailed extends Error {
  constructor(
    message: string,
    readonly workspace: string,
  ) {
    super(message);
  }
}

/** A branch name as the catalog keeps it (`project-repositories.ts`). */
const BASE_BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
/** How long a new run waits for `origin` before it starts from what was last fetched. */
const FETCH_TIMEOUT_MS = 60_000;

const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";

/** One spelling of a path for comparing: separators as the platform has them, case folded where it is. */
const comparable = (path: string): string => {
  const resolved = resolve(path);
  return FOLDS_CASE ? resolved.toLowerCase() : resolved;
};

export const sameDir = (a: string, b: string): boolean => comparable(a) === comparable(b);

const isInside = (parent: string, child: string): boolean => {
  const p = comparable(parent);
  const c = comparable(child);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
};

/** A path that may not exist yet, with the part that does exist resolved. */
async function realOfFuture(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realPath(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = resolve(absolute, "..");
    if (parent === absolute) return absolute;
    return join(await realOfFuture(parent), absolute.slice(parent.length + 1));
  }
}

async function commonDir(cwd: string): Promise<string> {
  const { stdout } = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  return realPath(stdout.trim());
}

/** The worktrees git lists for the repository at `cwd`, the main one first. */
async function listWorktrees(cwd: string): Promise<string[]> {
  const { stdout } = await git(["worktree", "list", "--porcelain"], cwd);
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

async function isListed(listed: string[], dir: string): Promise<boolean> {
  for (const path of listed) {
    if (sameDir(await realPath(path).catch(() => path), dir)) return true;
  }
  return false;
}

async function isRepo(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await git(["rev-parse", "--is-inside-work-tree"], cwd);
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

/** The branch a worktree is on, or `(detached)` for a detached head. */
export async function branchOf(cwd: string): Promise<string> {
  try {
    const { stdout } = await git(["symbolic-ref", "--short", "-q", "HEAD"], cwd);
    const name = stdout.trim();
    return name === "" ? "(detached)" : name;
  } catch {
    return "(detached)";
  }
}

export class GitWorktreeProvider implements WorkdirProvider {
  constructor(
    private readonly root: string,
    private readonly config: WorktreeConfig = DEFAULT_WORKTREE,
    private readonly records?: WorkspaceRecordsPlace,
  ) {}

  async prepare(input: {
    runId: string;
    callerCwd?: string;
    task?: string;
    template?: ChosenTemplate;
    reuse?: TaskReuse;
  }): Promise<Workdir | undefined> {
    if (this.config.mode === "off") return undefined;
    // Nothing to isolate in a directory without git; a pipeline without diff checks may well run there.
    if (!(await isRepo(this.root))) return undefined;
    const user: WorkspaceUser = { kind: "run", runId: input.runId };
    if (input.callerCwd !== undefined) {
      // A run started from inside a workspace of clones (a skill) works in it.
      const clones = await this.clonesAround(input.callerCwd);
      const inClones = clones === undefined ? undefined : await this.joined(clones, user);
      if (inClones !== undefined) return inClones;
      const reused = await this.reusable(input.callerCwd);
      const inReused = reused === undefined ? undefined : await this.joined(reused, user);
      if (inReused !== undefined) return inReused;
    }
    if (input.task !== undefined && input.reuse !== undefined) {
      const reused = await this.ofTask(input.task, input.reuse, user);
      if (reused !== undefined) return reused;
    }
    return this.create(input.runId, user, input.task, input.template);
  }

  /**
   * The workspace of a task a new run may work in, taken for it: made by the node for the task, ready, a worktree of
   * this repository still, and held by no run that has not ended (people's sessions may work beside it). The one used
   * last first. It is taken under its record's lock, and only while it is still ready and no run took it since it was
   * found free: the sweep that takes it away, or another start, wins over this one.
   */
  private async ofTask(
    task: string,
    reuse: TaskReuse,
    user: WorkspaceUser,
  ): Promise<Workdir | undefined> {
    if (this.records === undefined) return undefined;
    const project = await realPath(this.root);
    const found = listWorkspaceRecords(this.records.stateBase, project)
      .filter((r) => r.task === task && r.status === "ready" && r.repos.length >= 1)
      .sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at));
    for (const record of found) {
      if (await reuse.busy(record)) continue;
      try {
        await this.verify(record.path);
      } catch {
        continue;
      }
      const repo = record.repos[0];
      if (repo === undefined) continue;
      const taken = await joinWorkspace(this.records.stateBase, record.id, user, undefined, record);
      if (taken === undefined) continue;
      const base = await readHead(record.path);
      return {
        path: record.path,
        created: false,
        branch: repo.branch.replace(/^refs\/heads\//, ""),
        workspace: record.id,
        note: `the run works in the workspace of task ${task} (${record.id}), on its branch`,
        ...(base === undefined ? {} : { base }),
      };
    }
    return undefined;
  }

  /** The workspace of clones of this project a folder lies in, as a folder to reuse. */
  private async clonesAround(cwd: string): Promise<Workdir | undefined> {
    if (this.records === undefined || !isAbsolute(cwd)) return undefined;
    const found = workspaceOfFolder(this.records.stateBase, cwd);
    if (found?.isolation !== "clone" || found.status !== "ready") return undefined;
    if (!sameDir(found.project, await realPath(this.root))) return undefined;
    const branch = found.repos[0]?.branch.replace(/^refs\/heads\//, "");
    return {
      path: found.path,
      created: false,
      workspace: found.id,
      ...(branch === undefined ? {} : { branch }),
    };
  }

  /**
   * Where a new worktree starts. A project of the node names its main branch: that branch as `origin` has it now,
   * fetched first with no hook and no prompt; when `origin` cannot be reached, as it was last fetched, and said so.
   * Otherwise, and for a branch never fetched, the checkout's HEAD and the branch it is on.
   */
  private async startPoint(
    hooks: string,
  ): Promise<{ base?: string; baseBranch?: string; note?: string; fromHead: boolean }> {
    const fromHead = async (note?: string) => {
      const base = await readHead(this.root);
      const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], this.root).then(
        (r) => r.stdout.trim() || undefined,
        () => undefined,
      );
      return {
        ...(base === undefined ? {} : { base }),
        ...(branch === undefined ? {} : { baseBranch: branch }),
        ...(note === undefined ? {} : { note }),
        fromHead: true,
      };
    };
    const wanted = this.records?.baseBranch;
    if (wanted === undefined || !BASE_BRANCH.test(wanted) || wanted.includes(".."))
      return fromHead();
    const ref = `refs/remotes/origin/${wanted}`;
    // git's own words are not passed on: they may hold an address with a credential.
    let unreachable = false;
    try {
      await git(
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--end-of-options",
          "origin",
          `+refs/heads/${wanted}:${ref}`,
        ],
        this.root,
        {
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "/bin/false",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: hooks,
        },
        undefined,
        FETCH_TIMEOUT_MS,
      );
    } catch {
      unreachable = true;
    }
    const base = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], this.root).then(
      (r) => r.stdout.trim() || undefined,
      () => undefined,
    );
    if (base === undefined) {
      const head = await fromHead();
      return {
        ...head,
        note: `origin/${wanted} could not be ${unreachable ? "fetched" : "read"}; the worktree starts from the checkout's HEAD instead`,
      };
    }
    return {
      base,
      baseBranch: wanted,
      ...(unreachable
        ? {
            note: `origin could not be fetched; the worktree starts from origin/${wanted} as it was last fetched`,
          }
        : {}),
      fromHead: false,
    };
  }

  /**
   * A folder that is reused gets its new user in the record; `undefined` when its record refuses one (it is being
   * made, failed, or taken away), so the caller looks elsewhere.
   */
  private async joined(workdir: Workdir, user: WorkspaceUser): Promise<Workdir | undefined> {
    if (this.records === undefined) return workdir;
    const found = workspaceOfFolder(this.records.stateBase, workdir.path);
    if (found === undefined || found.path !== workdir.path) return workdir;
    const taken = await joinWorkspace(this.records.stateBase, found.id, user);
    return taken === undefined ? undefined : { ...workdir, workspace: found.id };
  }

  /** The node's record of a folder it made: what a sandbox opens of git comes from here, not from the folder. */
  private async record(
    path: string,
    branch: string,
    owner: WorkspaceUser,
    task: string | undefined,
    base: string | undefined,
    template: ChosenTemplate | undefined,
  ): Promise<string | undefined> {
    if (this.records === undefined) return undefined;
    const { stdout } = await git(["rev-parse", "--path-format=absolute", "--git-dir"], path);
    const made = createWorkspaceRecord(this.records.stateBase, {
      project: await realPath(this.root),
      path,
      owner,
      ...(task === undefined ? {} : { task }),
      ...(template === undefined
        ? {}
        : {
            template: template.slug,
            ...(template.layer === undefined ? {} : { sandbox_layer: template.layer }),
          }),
      status: template !== undefined && template.post_setup.length > 0 ? "preparing" : "ready",
      repos: [
        {
          clone_path: ".",
          branch: `refs/heads/${branch}`,
          ...(base === undefined ? {} : { base_commit: base }),
          gitdir: await realPath(stdout.trim()),
          common_dir: await commonDir(path),
        },
      ],
    });
    return made.id;
  }

  /**
   * The worktree the caller is in, when it is a linked worktree of this repository, lies inside
   * `worktree.dir`, and is not the one kodel itself works from (the root may be a linked worktree
   * or a subfolder of one).
   */
  private async reusable(callerCwd: string): Promise<Workdir | undefined> {
    try {
      if (!isAbsolute(callerCwd)) return undefined;
      const { stdout } = await git(["rev-parse", "--show-toplevel"], await realPath(callerCwd));
      const top = await realPath(stdout.trim());
      const [main, ...linked] = await listWorktrees(this.root);
      if (main === undefined || sameDir(top, await realPath(main))) return undefined;
      const { stdout: rootTop } = await git(["rev-parse", "--show-toplevel"], this.root);
      if (sameDir(top, await realPath(rootTop.trim()))) return undefined;
      if (!(await isListed(linked, top))) return undefined;
      if (!sameDir(await commonDir(top), await commonDir(this.root))) return undefined;
      // Only the folder the person set aside for worktrees: their own feature worktrees are not ours to run in.
      if (!isInside(await this.resolveDir(), top)) return undefined;
      const base = await readHead(top);
      return { path: top, created: false, ...(base === undefined ? {} : { base }) };
    } catch {
      return undefined;
    }
  }

  private async resolveDir(): Promise<string> {
    const root = await realPath(this.root);
    const dir = await realOfFuture(
      await worktreesDirOf({
        root,
        config: this.config,
        ...(this.records?.env === undefined ? {} : { env: this.records.env }),
      }),
    );
    const named = this.config.dir ?? dir;
    if (sameDir(dir, root)) {
      throw new KodelError(
        "CONFIG_INVALID",
        `worktree.dir "${named}" is the repository root itself`,
      );
    }
    if (isInside(await commonDir(root), dir)) {
      throw new KodelError("CONFIG_INVALID", `worktree.dir "${named}" is inside .git`);
    }
    return dir;
  }

  private async create(
    runId: string,
    owner: WorkspaceUser,
    task?: string,
    template?: ChosenTemplate,
  ): Promise<Workdir> {
    const dir = await this.resolveDir();
    const path = join(dir, runId);
    const branch = `kodel/${runId}`;
    if (this.records?.clones !== undefined) {
      return this.createClones(
        this.records,
        this.records.clones,
        path,
        branch,
        owner,
        task,
        template,
      );
    }
    // A hook the repository carries (post-checkout) would run as the person; it is switched off for
    // this one call with an empty hooks directory.
    const hooks = await mkdtemp(join(tmpdir(), "kodel-hooks-"));
    let made = false;
    try {
      await mkdir(dir, { recursive: true });
      // The branch starts at the SHA that is recorded, not at whatever HEAD is a moment later.
      const start = await this.startPoint(hooks);
      const base = start.base;
      await git(["worktree", "add", "-b", branch, path, base ?? "HEAD"], this.root, {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: hooks,
      });
      made = true;
      const real = await realPath(path);
      const workspace = await this.record(real, branch, owner, task, base, template);
      if (workspace !== undefined && template !== undefined && template.post_setup.length > 0) {
        await this.setUp(workspace, real, template);
      }
      const workdir: Workdir = {
        path: real,
        branch,
        created: true,
        ...(base === undefined ? {} : { base }),
        ...(start.baseBranch === undefined ? {} : { baseBranch: start.baseBranch }),
        ...(workspace === undefined ? {} : { workspace }),
      };
      if (start.note !== undefined) workdir.note = start.note;
      else if (start.fromHead && (await this.rootIsDirty().catch(() => false))) {
        workdir.note =
          "the repository root has uncommitted changes; the worktree starts from HEAD and does not have them";
      }
      return workdir;
    } catch (error) {
      // What this call made is taken away again: `prepare` throwing means nobody else knows of it. A record
      // whose setup failed stays `failed`, to be read.
      if (made) await this.discard({ path, branch, created: true });
      if (error instanceof SetupFailed) {
        throw new KodelError("WORKSPACE_SETUP_FAILED", error.message, undefined, {
          workspace: error.workspace,
        });
      }
      throw new KodelError(
        "WORKDIR_CREATE_FAILED",
        `could not make a worktree for run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await rm(hooks, { recursive: true, force: true });
    }
  }

  /**
   * The directory of a session a person started by hand (no run). `shared`: the worktree of the one open run, when
   * it is one `reusable` accepts (a linked worktree inside `worktree.dir`); nothing is made and `discard` leaves it be.
   * Otherwise a worktree of its own, `kodel/<wid>` from the HEAD of the root. `undefined`: the feature is off or there
   * is no git, so no directory can be given. Throws `WORKDIR_CREATE_FAILED` when one was due and could not be made.
   */
  async prepareSession(input: {
    wid: string;
    /** The workdir of the single open run of the task, when there is one. */
    sharedWith?: string;
    task?: string;
    template?: ChosenTemplate;
  }): Promise<(Workdir & { shared: boolean; branch: string }) | undefined> {
    if (this.config.mode === "off") return undefined;
    if (!(await isRepo(this.root))) return undefined;
    const user: WorkspaceUser = { kind: "session", wid: input.wid };
    if (input.sharedWith !== undefined) {
      const clones = await this.clonesAround(input.sharedWith);
      const inClones = clones === undefined ? undefined : await this.joined(clones, user);
      if (clones !== undefined && inClones !== undefined) {
        return { ...inClones, shared: true, branch: clones.branch ?? "(detached)" };
      }
      const reused = await this.reusable(input.sharedWith);
      const inReused = reused === undefined ? undefined : await this.joined(reused, user);
      if (reused !== undefined && inReused !== undefined) {
        return { ...inReused, shared: true, branch: await branchOf(reused.path) };
      }
    }
    const made = await this.create(input.wid, user, input.task, input.template);
    return { ...made, shared: false, branch: made.branch ?? `kodel/${input.wid}` };
  }

  private async rootIsDirty(): Promise<boolean> {
    // The pathspecs are relative to `root`, the project folder, so a package project looks at itself.
    const { stdout } = await git(
      ["status", "--porcelain", "--ignore-submodules=all", "--", ".", ":(exclude).kodel"],
      this.root,
      { GIT_OPTIONAL_LOCKS: "0" },
    );
    return stdout.trim().length > 0;
  }

  async verify(workdir: string): Promise<void> {
    const clone = this.cloneRecordOf(workdir);
    if (clone !== undefined) return this.verifyClones(workdir, clone);
    let actual: string;
    try {
      actual = await realPath(workdir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new KodelError(
          "WORKDIR_MISSING",
          `the working directory of this run is gone: ${workdir}`,
        );
      }
      throw new KodelError(
        "WORKDIR_INVALID",
        `the working directory of this run cannot be used: ${workdir} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    // The recorded path is a real one; if it now leads somewhere else, something (a symbolic link,
    // say) was put in its place.
    if (!sameDir(actual, workdir)) {
      throw new KodelError(
        "WORKDIR_INVALID",
        `the working directory of this run is not the one that was made: ${workdir} now leads to ${actual}`,
      );
    }
    let listed = false;
    let sameRepo = false;
    try {
      listed = await isListed(await listWorktrees(this.root), actual);
      sameRepo = sameDir(await commonDir(actual), await commonDir(this.root));
    } catch (error) {
      throw new KodelError(
        "WORKDIR_INVALID",
        `could not check the working directory ${workdir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!listed || !sameRepo) {
      throw new KodelError(
        "WORKDIR_INVALID",
        `${workdir} is not a worktree of this repository (git does not list it, or it belongs to another repository)`,
      );
    }
  }

  /**
   * A workspace of clones, one per repository of the project (TASK-WS): the node fetches and clones, the files are
   * checked out in the workspace's sandbox, `post_setup` runs after them.
   */
  private async createClones(
    records: WorkspaceRecordsPlace,
    clones: ProjectClones,
    path: string,
    branch: string,
    owner: WorkspaceUser,
    task: string | undefined,
    template: ChosenTemplate | undefined,
  ): Promise<Workdir> {
    const env = records.env ?? process.env;
    let made: WorkspaceRecord;
    try {
      made = await makeCloneWorkspace({
        stateBase: records.stateBase,
        project: clones.project,
        projectRoot: await realPath(this.root),
        path,
        repos: clones.repos.filter((r) => r.lazy !== true),
        branch,
        owner,
        ...(task === undefined ? {} : { task }),
        ...(template === undefined
          ? {}
          : {
              template: template.slug,
              ...(template.layer === undefined ? {} : { sandbox_layer: template.layer }),
            }),
        stayPreparing: template !== undefined && template.post_setup.length > 0,
        checkout: (dir) => checkoutInSandbox(records.stateBase, path, dir, env),
      });
    } catch (error) {
      throw new KodelError(
        "WORKDIR_CREATE_FAILED",
        `could not make a workspace of the project's repositories for ${branch}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (template !== undefined && template.post_setup.length > 0) {
      try {
        await this.setUp(made.id, made.path, template);
      } catch (error) {
        await rm(made.path, { recursive: true, force: true });
        if (error instanceof SetupFailed) {
          throw new KodelError("WORKSPACE_SETUP_FAILED", error.message, undefined, {
            workspace: error.workspace,
          });
        }
        throw error;
      }
    }
    return {
      path: made.path,
      branch,
      created: true,
      workspace: made.id,
      note: `the run works in a workspace of ${made.repos.length} repositories, each its own git repository in a folder of its own (${made.repos.map((r) => `${r.clone_path}/`).join(", ")}), all on branch ${branch}: commit in each one you change`,
    };
  }

  /**
   * `post_setup` of the template, in the workspace's sandbox. A failure leaves the record `failed` with the end of the
   * output and takes the folder away; the start is refused (`WORKSPACE_SETUP_FAILED`).
   */
  private async setUp(id: string, path: string, template: ChosenTemplate): Promise<void> {
    const records = this.records;
    if (records === undefined) return;
    let failure: string | undefined;
    try {
      failure = await runPostSetup({
        commands: template.post_setup,
        path,
        stateBase: records.stateBase,
        env: records.env ?? process.env,
        ...(records.redact === undefined ? {} : { redact: records.redact }),
      });
    } catch (error) {
      failure = `post_setup could not run: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (failure === undefined) {
      await updateWorkspaceRecord(records.stateBase, id, (r) => ({ ...r, status: "ready" }));
      return;
    }
    await updateWorkspaceRecord(records.stateBase, id, (r) => ({
      ...r,
      status: "failed",
      error_message: failure,
    }));
    throw new SetupFailed(`workspace ${id} (template ${template.slug}): ${failure}`, id);
  }

  /** The record of a workspace of clones whose folder is exactly `path`, by the node's records. */
  private cloneRecordOf(path: string): WorkspaceRecord | undefined {
    if (this.records === undefined) return undefined;
    const found = workspaceOfFolder(this.records.stateBase, path);
    return found?.isolation === "clone" && sameDir(found.path, path) ? found : undefined;
  }

  /** A workspace of clones is still the one the node made: its folder and each clone's `.git` folder. */
  private async verifyClones(workdir: string, record: WorkspaceRecord): Promise<void> {
    let actual: string;
    try {
      actual = await realPath(workdir);
    } catch {
      throw new KodelError(
        "WORKDIR_MISSING",
        `the working directory of this run is gone: ${workdir}`,
      );
    }
    if (!sameDir(actual, record.path)) {
      throw new KodelError(
        "WORKDIR_INVALID",
        `the working directory of this run is not the one that was made: ${workdir} now leads to ${actual}`,
      );
    }
    for (const repo of record.repos) {
      const gitdir = await realPath(join(record.path, repo.clone_path, ".git")).catch(
        () => undefined,
      );
      if (gitdir === undefined || !sameDir(gitdir, repo.gitdir)) {
        throw new KodelError(
          "WORKDIR_INVALID",
          `the repository ${repo.clone_path} of this run's workspace is not the clone that was made`,
        );
      }
    }
  }

  async discard(workdir: Workdir): Promise<void> {
    if (!workdir.created) return;
    if (this.records !== undefined && workdir.workspace !== undefined) {
      const found = readWorkspaceRecord(this.records.stateBase, workdir.workspace);
      if (found?.isolation === "clone") {
        await updateWorkspaceRecord(this.records.stateBase, found.id, (current) => ({
          ...current,
          status: "deleted",
        })).catch(() => undefined);
        await rm(found.path, { recursive: true, force: true });
        return;
      }
    }
    if (this.records !== undefined && workdir.workspace !== undefined) {
      await updateWorkspaceRecord(this.records.stateBase, workdir.workspace, (current) => ({
        ...current,
        status: "deleted",
      })).catch(() => undefined);
    }
    await git(["worktree", "remove", "--force", workdir.path], this.root).catch(async () => {
      await rm(workdir.path, { recursive: true, force: true });
      await git(["worktree", "prune"], this.root).catch(() => undefined);
    });
    if (workdir.branch) {
      await git(["branch", "-D", workdir.branch], this.root).catch(() => undefined);
    }
  }
}
