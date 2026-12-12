/**
 * The working copies of a project on this machine (TASK-WSPC): the main checkout, the worktrees of its runs and the
 * worktrees of its sessions. The three adapters a manager reads and runs through: files, git and commands.
 *
 * Every path an argument names is resolved on the disk, links included, and refused when it lands outside the
 * workspace's root or on a secret file (`SECRET_PATH_GLOBS`). Git runs with the hardened configuration of `git.ts`,
 * never with an external diff, a text conversion, a hook or a submodule, and every command is bounded in time and in
 * output.
 *
 * The folder of a run or a session is the agent's to write, its `.git` too. Git reads its configuration from the folder
 * `.git` names, and `status` and a diff against the files run the clean filters that configuration defines, as the
 * person. So git never finds its folders on its own there: they are the ones the node's record of the workspace names,
 * or a worktree of the project's own repository that points back at the folder, and they are given to git
 * (`GIT_DIR`, `GIT_COMMON_DIR`, `GIT_WORK_TREE`). Anything else is not read with git at all.
 */

import { spawn } from "node:child_process";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import { hostname, platform, release, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProcessSandbox, WorkspaceRecord } from "@kodel-ai/pipeline-core";
import {
  type ChangeCode,
  type ChangesData,
  type CommitDetail,
  type CommitRow,
  type CommitView,
  type DiffFileRow,
  type ExecData,
  type ExecInput,
  type FileListData,
  type FileListInput,
  type FileReadData,
  type FileReadInput,
  type FileSearchData,
  type FileSearchInput,
  type FileViewData,
  type FileViewInput,
  type GitDiffData,
  type GitDiffInput,
  type GitLogData,
  type GitShowData,
  globToRegExp,
  KodelError,
  LOG_PAGE,
  type LogPage,
  SECRET_PATH_GLOBS,
  secretPathReason,
  TREE_ENTRIES_MAX,
  type TreeData,
  type TreeEntry,
  WORKSPACE_LIMITS,
  type WorkspaceChange,
  type WorkspaceExec,
  type WorkspaceFiles,
  type WorkspaceFilesPart,
  type WorkspaceGit,
  type WorkspaceHistoryPart,
  type WorkspaceMachine,
  type WorkspacePlace,
  type WorkspaceRef,
  type WorkspaceRepo,
  type WorkspaceRow,
  workspaceIdOf,
  workspacePath,
} from "@kodel-ai/pipeline-core";
import { runCommand } from "./command";
import { git, NO_HOOKS, SAFE_CONFIG } from "./git";
import { realPath } from "./real-path";
import { commandSandbox } from "./sandbox";
import { resolveBase } from "./storage-paths";
import { workspaceOfFolder } from "./workspace-records";

/** A workspace other than the main checkout, as the host found it (a run's state, a session's record). */
export interface WorkspaceLocation {
  ref: WorkspaceRef;
  /** Absolute. */
  path: string;
  task?: string;
  state?: string;
  /** The node's record of the folder (TASK-WS): `ws:<id>` is another name of this copy. */
  workspace?: string;
}

export interface LocalWorkspacesDeps {
  /** The project's folder in the main checkout. */
  root: string;
  /** The runs and sessions that have a folder of their own, read at each call. */
  others(): Promise<WorkspaceLocation[]>;
  /** The environment commands start from; this process's by default. `KODEL_*` is always left out. */
  environment?: Record<string, string | undefined>;
  /** The project's redaction, for the output of a command as it is cut. */
  redact?: (text: string) => string;
  /** How long one git read may take; 30 s by default. */
  gitTimeoutMs?: number;
  /** The name of the project's repository; the main checkout's folder name by default. */
  repoName?: string;
  /** This machine, as a place shows it; read from the system by default. */
  machine?: () => Pick<WorkspaceMachine, "host" | "user" | "os">;
  /**
   * The sandbox a manager's command runs in (TASK-M4CA); by default the node's, from the registry of the state base
   * of `environment`. A command a manager runs is always an agent's.
   */
  sandbox?: () => ProcessSandbox;
}

export interface LocalWorkspaces {
  files: WorkspaceFiles;
  git: WorkspaceGit;
  exec: WorkspaceExec;
  /** Where a workspace is (RWSP): the machine, the folder, the branch and how far it went. */
  place(ref: WorkspaceRef): Promise<WorkspacePlace>;
  /** Its files and its history, to read, as a person's windows show them (RWSP). */
  browse: WorkspaceFilesPart;
  history: WorkspaceHistoryPart;
}

/** A commit a person names: hex, no option, no expression of git. */
const SHA = /^[0-9a-f]{4,40}$/;
/** Lines of context that make a file's diff hold the whole file. */
const WHOLE = "-U1000000";
/** The most a file's whole diff may take before it is cut. */
const VIEW_BYTES = 2 * 1024 * 1024;

/** A file's text as a diff with every line as context (`added`: every line added, a file git does not know). */
export function wholeFileDiff(path: string, text: string, added = false): string {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return "";
  const n = lines.length;
  const head = added ? `@@ -0,0 +1,${n} @@` : `@@ -1,${n} +1,${n} @@`;
  const mark = added ? "+" : " ";
  return `--- a/${path}\n+++ b/${path}\n${head}\n${lines.map((line) => mark + line).join("\n")}\n`;
}

/** This machine as the system names it; the user is left out where the system cannot tell it. */
export function thisMachine(): Pick<WorkspaceMachine, "host" | "user" | "os"> {
  let user: string | undefined;
  try {
    user = userInfo().username;
  } catch {
    user = undefined;
  }
  return {
    host: hostname(),
    ...(user === undefined || user === "" ? {} : { user }),
    os: `${platform()} ${release()}`,
  };
}

const GIT_TIMEOUT_MS = 30_000;
/** Bytes looked at for a NUL to call a file binary, as git does. */
const BINARY_SNIFF = 8_000;
/** The most entries a walk of a folder outside git looks at. */
const WALK_MAX = 20_000;
/** The most bytes of `git grep` output read before it is stopped. */
const GREP_MAX_BYTES = 4 * 1024 * 1024;

const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";
const comparable = (path: string): string => (FOLDS_CASE ? path.toLowerCase() : path);

/** Whether `child` (real) is `parent` (real) or under it. */
const isInside = (parent: string, child: string): boolean => {
  const p = comparable(parent);
  const c = comparable(child);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
};

const posix = (path: string): string => path.split(sep).join("/");

/** The pathspecs that keep secret files out of git's output, from the top of the repository. */
const CHECK_IGNORE_BATCH = 500;
const EXCLUDES = SECRET_PATH_GLOBS.map((glob) => `:(top,exclude,glob)${glob}`);

/**
 * What of the node's environment a command a manager runs gets: where programs are, who and where it runs, its
 * language and terminal. Nothing else: the node's environment may hold its tokens, and the command is an agent's.
 */
const COMMAND_ENV = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LANGUAGE",
  "TERM",
  "TZ",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
]);

/** The locale's own variables (`LC_ALL`, `LC_CTYPE`, ...), of the same kind as `LANG`. */
const LOCALE_ENV = /^LC_[A-Z]+$/;

/** The environment of a command: the given one's names of `COMMAND_ENV` and the locale, never the engine's own. */
export function commandEnvironment(
  environment: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    const name = key.toUpperCase();
    if (value === undefined || !(COMMAND_ENV.has(name) || LOCALE_ENV.test(name))) continue;
    out[key] = value;
  }
  return out;
}

/** How git is run in one working copy: the folder it starts in, and the environment that names its git folders. */
interface GitAt {
  cwd: string;
  env: Record<string, string>;
}

/** Git as the workspace adapters run it, or why a folder's git is not read. */
type GitOf = { at: GitAt; problem?: undefined } | { at?: undefined; problem: string };

const QUIET: Record<string, string> = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

/** Every git read of a workspace: no hook, and no submodule entered (git would use the submodule's own config there). */
const READ_CONFIG = ["-c", "submodule.recurse=false", ...NO_HOOKS];

/** The diff options of every diff and status: what a repository could make git run, off. */
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"];

const lstatOf = (path: string) => lstat(path).catch(() => undefined);
const realOf = (path: string) => realPath(path).catch(() => undefined);

/** The folder a `.git` file names (`gitdir: <path>`), resolved; none for a link, a folder or anything else. */
async function gitFilePointer(dotGit: string): Promise<string | undefined> {
  const info = await lstatOf(dotGit);
  if (info === undefined || !info.isFile() || info.size > 4_096) return undefined;
  const text = await readFile(dotGit, "utf8").catch(() => "");
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
  if (pointer === undefined) return undefined;
  return realOf(isAbsolute(pointer) ? pointer : resolve(dirname(dotGit), pointer));
}

/**
 * Whether git reads a configuration per worktree in this repository (`extensions.worktreeConfig` of its own config, read
 * as git reads it): that file lies in the worktree's git folder, which the agent of the worktree writes. `undefined`
 * when git cannot tell (a file it cannot read or parse, a git that did not answer): the folder is then not read.
 */
async function configPerWorktree(
  commonDir: string,
  timeoutMs: number,
): Promise<boolean | undefined> {
  try {
    const out = await gitBounded(
      [
        "config",
        "--file",
        join(commonDir, "config"),
        "--bool",
        "--get",
        "extensions.worktreeconfig",
      ],
      // Its folders given, so git finds none on its own from inside a folder the agent may write (a clone's `.git`).
      { cwd: commonDir, env: { GIT_DIR: commonDir, GIT_COMMON_DIR: commonDir } },
      4_096,
      timeoutMs,
    );
    if (out.code === 1 && out.stdout.trim() === "") return false;
    if (out.code !== 0) return undefined;
    return out.stdout.trim() === "true";
  } catch {
    return undefined;
  }
}

/** The nearest folder from `folder` up that holds a `.git` of any kind: where git would find its repository. */
async function nearestGitTop(folder: string): Promise<string | undefined> {
  let dir = folder;
  for (;;) {
    if ((await lstatOf(join(dir, ".git"))) !== undefined) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** Run git and keep at most `maxBytes` of its output; stop it there. Exit 1 with no output is "nothing found". */
function gitBounded(
  args: string[],
  at: GitAt,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ stdout: string; cut: boolean; code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...SAFE_CONFIG, ...READ_CONFIG, ...args], {
      cwd: at.cwd,
      env: { ...process.env, ...QUIET, ...at.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let kept = 0;
    let cut = false;
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new KodelError(
          "INVALID_ARGUMENTS",
          `git ${args[0]} did not answer in ${timeoutMs / 1000} s`,
        ),
      );
    }, timeoutMs);
    timer.unref();
    child.stdout.on("data", (data: Buffer) => {
      if (cut) return;
      const room = maxBytes - kept;
      if (data.length > room) {
        chunks.push(data.subarray(0, room));
        kept = maxBytes;
        cut = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(data);
      kept += data.length;
    });
    child.stderr.on("data", (data: Buffer) => {
      if (stderr.length < 4_000) stderr += data.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(chunks).toString("utf8"),
        cut,
        code: cut ? 0 : code,
        stderr,
      });
    });
  });
}

const gitFailed = (what: string, stderr: string): KodelError =>
  new KodelError(
    "INVALID_ARGUMENTS",
    `git ${what} failed: ${stderr.trim().slice(0, 500) || "no reason given"}`,
  );

export function localWorkspaces(deps: LocalWorkspacesDeps): LocalWorkspaces {
  const timeoutMs = deps.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const gitText = async (args: string[], at: GitAt): Promise<string> =>
    (await git([...READ_CONFIG, ...args], at.cwd, { ...QUIET, ...at.env }, undefined, timeoutMs))
      .stdout;
  const gitMaybe = async (args: string[], at: GitAt): Promise<string | undefined> => {
    try {
      return (await gitText(args, at)).trim();
    } catch {
      return undefined;
    }
  };
  /** The main checkout is the person's: git finds its own folders there. */
  const mainAt = (): GitAt => ({ cwd: deps.root, env: {} });
  const stateBase = (): string | undefined => {
    try {
      return resolveBase(deps.environment ?? process.env);
    } catch {
      return undefined;
    }
  };

  /**
   * Git of the folder of a run or a session (or a folder in it), with its git folders given to git: those of the node's
   * record of the workspace when it has one, else those of a worktree of the main checkout's repository whose own
   * folder points back here. A `.git` that leads anywhere else is not read: the agent may have made it.
   */
  const pinnedGit = async (folder: string): Promise<GitOf> => {
    const refused = (why: string): GitOf => ({ problem: `its git is not read: ${why}` });
    const pin = async (gitdir: string, common: string, top: string): Promise<GitOf> => {
      const perWorktree = await configPerWorktree(common, timeoutMs);
      if (perWorktree === undefined)
        return refused("the repository's configuration cannot be read");
      if (perWorktree) {
        return refused(
          "the repository keeps a configuration per worktree (extensions.worktreeConfig), which the agent can write",
        );
      }
      return {
        at: {
          cwd: folder,
          env: { GIT_DIR: gitdir, GIT_COMMON_DIR: common, GIT_WORK_TREE: top },
        },
      };
    };
    const base = stateBase();
    let record: WorkspaceRecord | undefined;
    try {
      record = base === undefined ? undefined : workspaceOfFolder(base, folder);
    } catch {
      return refused("the node's records of workspaces cannot be read");
    }
    if (record?.isolation === "worktree") {
      const repo = record.repos.find((r) => r.clone_path === ".");
      if (repo === undefined) return refused("the node's record of it names no repository");
      const gitdir = await gitFilePointer(join(record.path, ".git"));
      if (
        gitdir === undefined ||
        comparable(gitdir) !== comparable(repo.gitdir) ||
        comparable(dirname(dirname(repo.gitdir))) !== comparable(repo.common_dir)
      ) {
        return refused(".git is not the pointer kodel made for this workspace");
      }
      return pin(repo.gitdir, repo.common_dir, record.path);
    }
    if (record?.isolation === "clone") {
      const repo = record.repos.find(
        (r) => !/[\\/]/.test(r.clone_path) && isInside(join(record.path, r.clone_path), folder),
      );
      // The root of a workspace of clones is no repository: each clone in it is one.
      if (repo === undefined || repo.clone_path === "." || repo.clone_path === "..") {
        return { problem: "not a git repository" };
      }
      const dir = join(record.path, repo.clone_path);
      const info = await lstatOf(join(dir, ".git"));
      const real = await realOf(join(dir, ".git"));
      if (
        info?.isDirectory() !== true ||
        real === undefined ||
        comparable(real) !== comparable(repo.gitdir) ||
        comparable(repo.gitdir) !== comparable(repo.common_dir)
      ) {
        return refused(".git is not the folder kodel made for this clone");
      }
      return pin(repo.gitdir, repo.common_dir, dir);
    }
    const top = await nearestGitTop(folder);
    if (top === undefined) return { problem: "not a git repository" };
    const mainTop = await gitMaybe(["rev-parse", "--show-toplevel"], mainAt());
    const mainReal = mainTop === undefined || mainTop === "" ? undefined : await realOf(mainTop);
    // A run or a session that works in the main checkout itself.
    if (mainReal !== undefined && comparable(mainReal) === comparable(top)) {
      return { at: { cwd: folder, env: {} } };
    }
    const commonOut = await gitMaybe(
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      mainAt(),
    );
    const common =
      commonOut === undefined || commonOut === "" ? undefined : await realOf(commonOut);
    if (common === undefined) return refused("the project's checkout is not a git repository");
    const dotGit = join(top, ".git");
    const gitdir = await gitFilePointer(dotGit);
    if (
      gitdir === undefined ||
      comparable(dirname(gitdir)) !== comparable(join(common, "worktrees"))
    ) {
      return refused(".git does not lead to a worktree of the project's repository");
    }
    // The back pointer git keeps in the worktree's folder: another worktree's folder names its own `.git`.
    const back = await readFile(join(gitdir, "gitdir"), "utf8").catch(() => undefined);
    const backReal = back === undefined ? undefined : await realOf(back.trim());
    const dotReal = await realOf(dotGit);
    if (
      backReal === undefined ||
      dotReal === undefined ||
      comparable(backReal) !== comparable(dotReal)
    ) {
      return refused("the worktree git keeps for it belongs to another folder");
    }
    return pin(gitdir, common, top);
  };

  /** Git of a workspace's folder (or a folder in it), or why it is not read: not a repository, or not one kodel made. */
  const gitOf = async (ref: WorkspaceRef, folder: string): Promise<GitOf> => {
    const found = ref.kind === "main" ? { at: { cwd: folder, env: {} } } : await pinnedGit(folder);
    if (found.at === undefined) return found;
    return (await gitMaybe(["rev-parse", "--is-inside-work-tree"], found.at)) === "true"
      ? found
      : { problem: "not a git repository" };
  };

  /** The folder of a workspace, real; `UNKNOWN_WORKSPACE` for one that is not there. */
  const folderOf = async (
    ref: WorkspaceRef,
  ): Promise<{ path: string; location?: WorkspaceLocation }> => {
    let path: string;
    let location: WorkspaceLocation | undefined;
    if (ref.kind === "main") path = deps.root;
    else {
      const id = workspaceIdOf(ref);
      location = (await deps.others()).find((other) =>
        ref.kind === "ws" ? other.workspace === ref.id : workspaceIdOf(other.ref) === id,
      );
      if (location === undefined) {
        throw new KodelError(
          "UNKNOWN_WORKSPACE",
          `there is no workspace ${id} in this project: manager_workspaces lists them`,
        );
      }
      path = location.path;
    }
    try {
      const real = await realPath(path);
      if (!(await stat(real)).isDirectory()) throw new Error("not a folder");
      return { path: real, ...(location === undefined ? {} : { location }) };
    } catch {
      throw new KodelError(
        "UNKNOWN_WORKSPACE",
        `the folder of workspace ${workspaceIdOf(ref)} is gone or cannot be read`,
      );
    }
  };

  /** A path of the workspace on the disk, links resolved, inside and not secret. */
  const resolveInside = async (base: string, rel: string): Promise<string> => {
    const lexical = join(base, ...rel.split("/"));
    let real: string;
    try {
      real = await realPath(lexical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new KodelError("FILE_NOT_FOUND", `${rel} is not in the workspace`);
      }
      throw new KodelError("PATH_REFUSED", `${rel} cannot be read`);
    }
    if (!isInside(base, real)) {
      throw new KodelError("PATH_REFUSED", `${rel} leads outside the workspace (through a link)`);
    }
    const secret = secretPathReason(posix(relative(base, real)));
    if (secret !== undefined) throw new KodelError("PATH_REFUSED", secret);
    return real;
  };

  /** Every file under `rel` of a folder outside git, links to folders not followed. */
  const walk = async (base: string, rel: string): Promise<{ files: string[]; cut: boolean }> => {
    const files: string[] = [];
    const queue = [rel];
    let seen = 0;
    while (queue.length > 0) {
      const dir = queue.shift() as string;
      let entries: import("node:fs").Dirent[];
      try {
        entries = await readdir(join(base, dir), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        seen += 1;
        if (seen > WALK_MAX) return { files, cut: true };
        const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (entry.name !== ".git" && entry.name !== "node_modules") queue.push(path);
        } else if (entry.isFile() || entry.isSymbolicLink()) files.push(path);
      }
    }
    return { files, cut: false };
  };

  /** The files of a workspace under a folder, as git sees them when it is a repository. */
  const listed = async (
    ref: WorkspaceRef,
    base: string,
    rel: string,
  ): Promise<{ files: string[]; gitignore: boolean; cut: boolean }> => {
    if (rel !== "") await resolveInside(base, rel);
    const { at } = await gitOf(ref, base);
    if (at !== undefined) {
      const out = await gitBounded(
        [
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
          "--",
          rel === "" ? "." : rel,
        ],
        at,
        64 * 1024 * 1024,
        timeoutMs,
      );
      if (out.code !== 0) throw gitFailed("ls-files", out.stderr);
      const files = [...new Set(out.stdout.split("\0").filter((p) => p !== ""))].sort();
      return { files, gitignore: true, cut: out.cut };
    }
    const walked = await walk(base, rel);
    return { files: walked.files, gitignore: false, cut: walked.cut };
  };

  /** What a workspace is compared with: the upstream of the main checkout, the main checkout's branch for the others. */
  const baseOf = async (ref: WorkspaceRef, at: GitAt): Promise<string | undefined> => {
    if (ref.kind === "main") {
      return gitMaybe(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], at);
    }
    const branch = await gitMaybe(["rev-parse", "--abbrev-ref", "HEAD"], mainAt());
    if (branch === undefined || branch === "") return undefined;
    return branch === "HEAD" ? gitMaybe(["rev-parse", "HEAD"], mainAt()) : branch;
  };

  const numstat = (text: string): DiffFileRow[] =>
    text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const [added, removed, ...rest] = line.split("\t");
        const path = rest.join("\t");
        return added === "-"
          ? { path, binary: true }
          : { path, added: Number(added), removed: Number(removed) };
      })
      .filter((row) => secretPathReason(row.path) === undefined);

  const untrackedOf = async (at: GitAt, rel: string): Promise<string[]> => {
    const out = await gitMaybe(
      ["ls-files", "--others", "--exclude-standard", "--", rel === "" ? "." : rel],
      at,
    );
    return (out ?? "")
      .split("\n")
      .filter((p) => p !== "" && secretPathReason(p) === undefined)
      .slice(0, WORKSPACE_LIMITS.files.default);
  };

  const files: WorkspaceFiles = {
    async workspaces(): Promise<WorkspaceRow[]> {
      const rows: WorkspaceRow[] = [];
      const all: WorkspaceLocation[] = [
        { ref: { kind: "main" }, path: deps.root },
        ...(await deps.others()),
      ];
      for (const location of all) {
        const row: WorkspaceRow = {
          id: workspaceIdOf(location.ref),
          kind: location.ref.kind,
          ...(location.task === undefined ? {} : { task: location.task }),
          ...(location.workspace === undefined ? {} : { workspace: location.workspace }),
          ...(location.state === undefined ? {} : { state: location.state }),
        };
        let cwd: string;
        try {
          cwd = (await folderOf(location.ref)).path;
        } catch (error) {
          rows.push({ ...row, problem: error instanceof Error ? error.message : String(error) });
          continue;
        }
        const { at, problem } = await gitOf(location.ref, cwd);
        if (at === undefined) {
          rows.push({ ...row, problem });
          continue;
        }
        const branch = await gitMaybe(["rev-parse", "--abbrev-ref", "HEAD"], at);
        if (branch !== undefined && branch !== "HEAD") row.branch = branch;
        const status = await gitMaybe(["status", "--porcelain", "--ignore-submodules=all"], at);
        if (status !== undefined) row.dirty = status !== "";
        const base = await baseOf(location.ref, at);
        if (base !== undefined && base !== "") {
          row.base = base;
          const counts = await gitMaybe(
            ["rev-list", "--left-right", "--count", `${base}...HEAD`, "--"],
            at,
          );
          const [behind, ahead] = (counts ?? "").split(/\s+/).map(Number);
          if (Number.isFinite(behind) && Number.isFinite(ahead)) {
            row.behind = behind as number;
            row.ahead = ahead as number;
          }
        }
        rows.push(row);
      }
      return rows;
    },

    async list(ref, input: FileListInput): Promise<FileListData> {
      const { path: base } = await folderOf(ref);
      const found = await listed(ref, base, input.path);
      const glob = input.glob === undefined ? undefined : globToRegExp(input.glob);
      let hidden = 0;
      const kept: string[] = [];
      let truncated = found.cut;
      for (const file of found.files) {
        if (secretPathReason(file) !== undefined) {
          hidden += 1;
          continue;
        }
        if (glob !== undefined && !glob.test(file)) continue;
        if (kept.length >= input.limit) {
          truncated = true;
          break;
        }
        kept.push(file);
      }
      return { files: kept, truncated, hidden, gitignore: found.gitignore };
    },

    async read(ref, input: FileReadInput): Promise<FileReadData> {
      const { path: base } = await folderOf(ref);
      const real = await resolveInside(base, input.path);
      const info = await stat(real);
      if (!info.isFile()) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `${input.path} is not a file (a folder: list it with manager_files)`,
        );
      }
      if (info.size > WORKSPACE_LIMITS.fileBytes) {
        return { kind: "too_large", path: input.path, bytes: info.size };
      }
      const handle = await open(real, "r");
      let buffer: Buffer;
      try {
        buffer = await handle.readFile();
      } finally {
        await handle.close();
      }
      if (buffer.subarray(0, BINARY_SNIFF).includes(0)) {
        return { kind: "binary", path: input.path, bytes: buffer.length };
      }
      const all = buffer.toString("utf8").split("\n");
      if (all.length > 0 && all.at(-1) === "") all.pop();
      const start = input.from - 1;
      const out: string[] = [];
      let bytes = 0;
      let truncated = false;
      for (let i = start; i < all.length && out.length < input.lines; i += 1) {
        const line = all[i] as string;
        const size = Buffer.byteLength(line) + 1;
        if (bytes + size > WORKSPACE_LIMITS.readBytes) {
          truncated = true;
          break;
        }
        out.push(line);
        bytes += size;
      }
      return {
        kind: "text",
        path: input.path,
        from: input.from,
        to: input.from - 1 + out.length,
        total_lines: all.length,
        text: out.join("\n"),
        truncated,
        bytes: buffer.length,
      };
    },

    async search(ref, input: FileSearchInput): Promise<FileSearchData> {
      const { path: base } = await folderOf(ref);
      if (input.path !== "") await resolveInside(base, input.path);
      const { at } = await gitOf(ref, base);
      if (at === undefined) return searchWalk(base, input);
      const prefix = input.path === "" ? "" : `${input.path}/`;
      const spec =
        input.glob === undefined
          ? input.path === ""
            ? "."
            : input.path
          : `:(glob)${prefix}${input.glob}`;
      const out = await gitBounded(
        [
          "grep",
          "-n",
          "-z",
          "-I",
          "--no-color",
          "--untracked",
          ...(input.ignoreCase ? ["-i"] : []),
          input.regex ? "-E" : "-F",
          "-e",
          input.pattern,
          "--",
          spec,
          ...EXCLUDES,
        ],
        at,
        GREP_MAX_BYTES,
        timeoutMs,
      );
      if (out.code !== 0 && out.code !== 1) throw gitFailed("grep", out.stderr);
      const matches: FileSearchData["matches"] = [];
      let hidden = 0;
      let truncated = out.cut;
      for (const line of out.stdout.split("\n")) {
        if (line === "") continue;
        const [path, number, ...rest] = line.split("\0");
        if (path === undefined || number === undefined) continue;
        if (secretPathReason(path) !== undefined) {
          hidden += 1;
          continue;
        }
        if (matches.length >= input.limit) {
          truncated = true;
          break;
        }
        matches.push({
          path,
          line: Number(number),
          text: rest.join("\0").slice(0, WORKSPACE_LIMITS.matchChars),
        });
      }
      return { matches, truncated, hidden };
    },
  };

  /** A search of a folder outside git: plain text only, file by file. */
  const searchWalk = async (base: string, input: FileSearchInput): Promise<FileSearchData> => {
    if (input.regex) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        "this workspace is not a git repository: only a plain-text search works here",
      );
    }
    const walked = await walk(base, input.path);
    const glob = input.glob === undefined ? undefined : globToRegExp(input.glob);
    const needle = input.ignoreCase ? input.pattern.toLowerCase() : input.pattern;
    const matches: FileSearchData["matches"] = [];
    let hidden = 0;
    for (const file of walked.files) {
      if (secretPathReason(file) !== undefined) {
        hidden += 1;
        continue;
      }
      if (glob !== undefined && !glob.test(file)) continue;
      let buffer: Buffer;
      try {
        const real = await resolveInside(base, file);
        if ((await stat(real)).size > WORKSPACE_LIMITS.fileBytes) continue;
        const handle = await open(real, "r");
        try {
          buffer = await handle.readFile();
        } finally {
          await handle.close();
        }
      } catch {
        continue;
      }
      if (buffer.subarray(0, BINARY_SNIFF).includes(0)) continue;
      const lines = buffer.toString("utf8").split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] as string;
        if (!(input.ignoreCase ? line.toLowerCase() : line).includes(needle)) continue;
        if (matches.length >= input.limit) return { matches, truncated: true, hidden };
        matches.push({ path: file, line: i + 1, text: line.slice(0, WORKSPACE_LIMITS.matchChars) });
      }
    }
    return { matches, truncated: walked.cut, hidden };
  };

  /** The node's record of a workspace of several repositories (TASK-WS) whose folder is `cwd`; none for the others. */
  const clonesAt = (cwd: string): WorkspaceRecord | undefined => {
    try {
      const found = workspaceOfFolder(resolveBase(deps.environment ?? process.env), cwd);
      return found?.isolation === "clone" && found.path === cwd ? found : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * The repository a git read is about: the workspace's folder, or in a workspace of several repositories the clone
   * `repo` names, with the commit it started at (what `against: base` compares with there).
   */
  const gitRepoOf = async (
    ref: WorkspaceRef,
    repo: string | undefined,
  ): Promise<{ at: GitAt; base?: string }> => {
    const { path } = await folderOf(ref);
    const clones = clonesAt(path);
    if (clones !== undefined) {
      const names = clones.repos.map((r) => r.clone_path);
      const one = clones.repos.find((r) => r.clone_path === repo);
      if (one === undefined) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          repo === undefined
            ? `workspace ${workspaceIdOf(ref)} holds several repositories (${names.join(", ")}): name one with \`repo\``
            : `workspace ${workspaceIdOf(ref)} has no repository ${repo}: it holds ${names.join(", ")}`,
        );
      }
      const cwd = await realPath(join(path, one.clone_path)).catch(() => undefined);
      const found = cwd === undefined || dirname(cwd) !== path ? undefined : await gitOf(ref, cwd);
      if (found?.at === undefined) {
        throw new KodelError(
          "GIT_REQUIRED",
          `the clone ${one.clone_path} of workspace ${workspaceIdOf(ref)} is gone or is not a git repository${found?.problem === undefined ? "" : ` (${found.problem})`}`,
        );
      }
      return { at: found.at, ...(one.base_commit === undefined ? {} : { base: one.base_commit }) };
    }
    if (repo !== undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `workspace ${workspaceIdOf(ref)} is one repository: leave out \`repo\``,
      );
    }
    const { at, problem } = await gitOf(ref, path);
    if (at === undefined) {
      throw new KodelError(
        "GIT_REQUIRED",
        problem === "not a git repository"
          ? `workspace ${workspaceIdOf(ref)} is not a git repository`
          : `workspace ${workspaceIdOf(ref)}: ${problem}`,
      );
    }
    return { at };
  };
  const repoOf = async (ref: WorkspaceRef): Promise<GitAt> => (await gitRepoOf(ref, undefined)).at;

  const gitApi: WorkspaceGit = {
    async log(ref, input): Promise<GitLogData> {
      const { at } = await gitRepoOf(ref, input.repo);
      const rev = input.ref ?? "HEAD";
      const out = await gitBounded(
        [
          "log",
          "--no-color",
          `--max-count=${input.limit + 1}`,
          "--format=%H%x1f%an%x1f%aI%x1f%s%x1e",
          "--end-of-options",
          rev,
          "--",
        ],
        at,
        4 * 1024 * 1024,
        timeoutMs,
      );
      if (out.code !== 0) throw gitFailed("log", out.stderr);
      const commits: CommitRow[] = out.stdout
        .split("\x1e")
        .map((record) => record.replace(/^\n/, ""))
        .filter((record) => record !== "")
        .map((record) => {
          const [sha = "", author = "", date = "", subject = ""] = record.split("\x1f");
          return { sha, author, date, subject };
        });
      return {
        ref: rev,
        commits: commits.slice(0, input.limit),
        truncated: commits.length > input.limit || out.cut,
      };
    },

    async diff(ref, input: GitDiffInput): Promise<GitDiffData> {
      const { at, base: cloneBase } = await gitRepoOf(ref, input.repo);
      if (input.path !== "") {
        const secret = secretPathReason(input.path);
        if (secret !== undefined) throw new KodelError("PATH_REFUSED", secret);
      }
      const spec = [input.path === "" ? "." : input.path, ...EXCLUDES];
      let sides: string[];
      let compared: string;
      if (input.against === "refs") {
        sides = [input.from, input.to ?? "HEAD"];
        compared = `${input.from}..${input.to ?? "HEAD"}`;
      } else if (input.against === "uncommitted") {
        sides = ["HEAD"];
        compared = "HEAD";
      } else {
        const base = input.repo === undefined ? await baseOf(ref, at) : cloneBase;
        if (base === undefined || base === "") {
          throw new KodelError(
            "INVALID_ARGUMENTS",
            `workspace ${workspaceIdOf(ref)} has no base to compare with (no upstream): use against: refs`,
          );
        }
        const mergeBase = await gitMaybe(["merge-base", base, "HEAD"], at);
        if (mergeBase === undefined || mergeBase === "") {
          throw new KodelError(
            "INVALID_ARGUMENTS",
            `workspace ${workspaceIdOf(ref)} shares no commit with ${base}`,
          );
        }
        sides = [mergeBase];
        compared = `${base}...`;
      }
      const stat = await gitBounded(
        ["diff", ...DIFF_FLAGS, "--numstat", "--end-of-options", ...sides, "--", ...spec],
        at,
        4 * 1024 * 1024,
        timeoutMs,
      );
      if (stat.code !== 0) throw gitFailed("diff", stat.stderr);
      const text = await gitBounded(
        ["diff", ...DIFF_FLAGS, "--end-of-options", ...sides, "--", ...spec],
        at,
        WORKSPACE_LIMITS.diffBytes,
        timeoutMs,
      );
      if (text.code !== 0) throw gitFailed("diff", text.stderr);
      return {
        compared,
        files: numstat(stat.stdout),
        ...(input.against === "refs" ? {} : { untracked: await untrackedOf(at, input.path) }),
        diff: text.stdout,
        truncated: text.cut,
      };
    },

    async show(ref, input): Promise<GitShowData> {
      const { at } = await gitRepoOf(ref, input.repo);
      const head = await gitBounded(
        [
          "show",
          "--no-color",
          "--no-patch",
          "--format=%H%x1f%an%x1f%aI%x1f%B",
          "--end-of-options",
          input.commit,
          "--",
        ],
        at,
        256 * 1024,
        timeoutMs,
      );
      if (head.code !== 0) throw gitFailed("show", head.stderr);
      const [sha = "", author = "", date = "", ...message] = head.stdout.split("\x1f");
      const spec = [".", ...EXCLUDES];
      const stat = await gitBounded(
        ["show", ...DIFF_FLAGS, "--numstat", "--format=", "--end-of-options", sha, "--", ...spec],
        at,
        4 * 1024 * 1024,
        timeoutMs,
      );
      const text = await gitBounded(
        ["show", ...DIFF_FLAGS, "--format=", "--end-of-options", sha, "--", ...spec],
        at,
        WORKSPACE_LIMITS.diffBytes,
        timeoutMs,
      );
      if (text.code !== 0) throw gitFailed("show", text.stderr);
      return {
        sha,
        author,
        date,
        message: message.join("\x1f").trim(),
        files: numstat(stat.stdout),
        diff: text.stdout.replace(/^\n+/, ""),
        truncated: text.cut,
      };
    },
  };

  // Made at the first command: a state base that cannot be resolved refuses the command, not the server.
  let made: ((area?: string) => ProcessSandbox) | undefined;
  const sandboxOfNode: (area: string) => ProcessSandbox =
    deps.sandbox ??
    ((area: string) => {
      made ??= commandSandbox({
        stateBase: resolveBase(deps.environment ?? process.env),
        // The node's own override (`KODEL_SANDBOX`) holds unless the environment given names another.
        env: { KODEL_SANDBOX: process.env.KODEL_SANDBOX, ...(deps.environment ?? process.env) },
      });
      return made(area);
    });
  const exec: WorkspaceExec = {
    async run(ref, input: ExecInput): Promise<ExecData> {
      const { path: cwd } = await folderOf(ref);
      const result = await runCommand(input.command, {
        cwd,
        timeoutMs: input.timeoutMs,
        maxTailBytes: input.maxBytes,
        env: commandEnvironment(deps.environment ?? process.env),
        inheritEnv: false,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(deps.redact === undefined ? {} : { redact: deps.redact }),
        sandbox: () => ({ sandbox: sandboxOfNode(cwd), area: cwd }),
      });
      return {
        exit: result.exit,
        timedOut: result.timedOut,
        aborted: result.aborted,
        output: result.tail,
        truncated: result.truncated,
        durationMs: result.durationMs,
      };
    },
  };

  /** The repository of a workspace's folder: its branch, its base and how far it went from there. */
  const repoAt = async (
    ref: WorkspaceRef,
    cwd: string,
  ): Promise<{ repo: WorkspaceRepo; at?: GitAt }> => {
    const name = deps.repoName ?? basename(deps.root);
    const { at, problem } = await gitOf(ref, cwd);
    if (at === undefined) {
      return { repo: { name, path: "", branch: null, uncommitted: 0, problem } };
    }
    return { repo: await repoFacts(ref, at, name), at };
  };

  const repoFacts = async (ref: WorkspaceRef, at: GitAt, name: string): Promise<WorkspaceRepo> => {
    const repo: WorkspaceRepo = { name, path: "", branch: null, uncommitted: 0 };
    const branch = await gitMaybe(["rev-parse", "--abbrev-ref", "HEAD"], at);
    if (branch !== undefined && branch !== "" && branch !== "HEAD") repo.branch = branch;
    const head = await gitMaybe(["rev-parse", "--short", "HEAD"], at);
    if (head !== undefined && head !== "") repo.head = head;
    const status = await gitMaybe(
      ["status", "--porcelain", "--ignore-submodules=all", "--", ".", ...EXCLUDES],
      at,
    );
    repo.uncommitted = (status ?? "").split("\n").filter((line) => line.trim() !== "").length;
    const base = await baseOf(ref, at);
    if (base === undefined || base === "") return repo;
    const fork = await gitMaybe(["merge-base", base, "HEAD"], at);
    repo.base = {
      ref: base,
      ...(fork === undefined || fork === "" ? {} : { commit: fork.slice(0, 7) }),
    };
    const counts = await gitMaybe(
      ["rev-list", "--left-right", "--count", `${base}...HEAD`, "--"],
      at,
    );
    const [behind, ahead] = (counts ?? "").split(/\s+/).map(Number);
    if (Number.isFinite(behind) && Number.isFinite(ahead)) {
      repo.behind = behind as number;
      repo.ahead = ahead as number;
    }
    if (fork !== undefined && fork !== "") {
      // From the fork to the files as they are: what the work changed, committed or not (untracked files left out).
      const stat = await gitMaybe(
        ["diff", ...DIFF_FLAGS, "--numstat", fork, "--", ".", ...EXCLUDES],
        at,
      );
      if (stat !== undefined) {
        const rows = numstat(stat);
        repo.changes = {
          files: rows.length,
          added: rows.reduce((sum, row) => sum + (row.added ?? 0), 0),
          removed: rows.reduce((sum, row) => sum + (row.removed ?? 0), 0),
        };
      }
    }
    return repo;
  };

  /** Whether a folder is a linked worktree: its git folder is not the common one. */
  const isWorktree = async (at: GitAt): Promise<boolean> => {
    const dirs = await gitMaybe(
      ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      at,
    );
    const [own, common] = (dirs ?? "").split("\n");
    return own !== undefined && common !== undefined && own !== "" && own !== common;
  };

  /** What a workspace is compared with: the fork from its base, or HEAD where there is no base. */
  const forkOf = async (ref: WorkspaceRef, at: GitAt): Promise<string> => {
    const base = await baseOf(ref, at);
    if (base !== undefined && base !== "") {
      const fork = await gitMaybe(["merge-base", base, "HEAD"], at);
      if (fork !== undefined && fork !== "") return fork;
    }
    return "HEAD";
  };

  /** The full name of a commit given by its hex name; a blob or a tree is refused, or `git show` prints it whole. */
  const commitNameOf = async (raw: string, at: GitAt): Promise<string> => {
    const notCommit = () =>
      new KodelError(
        "INVALID_ARGUMENTS",
        `"${raw.slice(0, 80)}" is not a commit: give its hex name`,
      );
    if (!SHA.test(raw)) throw notCommit();
    const full = await gitMaybe(
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${raw}^{commit}`],
      at,
    );
    if (full === undefined || full === "") throw notCommit();
    return full;
  };

  /** The files the work changed, from the fork to the files as they are; untracked ones as `?`. */
  const changesOf = async (ref: WorkspaceRef): Promise<ChangesData> => {
    const at = await repoOf(ref);
    const against = await forkOf(ref, at);
    const spec = ["--", ".", ...EXCLUDES];
    const names = await gitBounded(
      ["diff", ...DIFF_FLAGS, "--no-renames", "--name-status", "-z", against, ...spec],
      at,
      4 * 1024 * 1024,
      timeoutMs,
    );
    if (names.code !== 0) throw gitFailed("diff", names.stderr);
    const stats = new Map(
      numstat(
        (
          await gitBounded(
            ["diff", ...DIFF_FLAGS, "--no-renames", "--numstat", against, ...spec],
            at,
            4 * 1024 * 1024,
            timeoutMs,
          )
        ).stdout,
      ).map((row) => [row.path, row]),
    );
    const dirty = new Set(
      (
        (await gitMaybe(
          ["diff", ...DIFF_FLAGS, "--name-only", "--no-renames", "HEAD", ...spec],
          at,
        )) ?? ""
      )
        .split("\n")
        .filter((p) => p !== ""),
    );
    const files: WorkspaceChange[] = [];
    const parts = names.stdout.split("\0");
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i] ?? "";
      const path = parts[i + 1] ?? "";
      if (path === "" || secretPathReason(path) !== undefined) continue;
      const code: ChangeCode = status === "A" ? "A" : status === "D" ? "D" : "M";
      const row = stats.get(path);
      files.push({
        path,
        code,
        ...(row?.added === undefined ? {} : { added: row.added, removed: row.removed ?? 0 }),
        ...(row?.binary ? { binary: true } : {}),
        uncommitted: dirty.has(path),
      });
    }
    const untracked = await gitBounded(
      ["ls-files", "-z", "--others", "--exclude-standard", "--", "."],
      at,
      4 * 1024 * 1024,
      timeoutMs,
    );
    for (const path of untracked.stdout.split("\0")) {
      if (path === "" || secretPathReason(path) !== undefined) continue;
      files.push({ path, code: "?", uncommitted: true });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    const cut = files.length > WORKSPACE_LIMITS.files.max;
    return {
      against: against === "HEAD" ? "HEAD" : against.slice(0, 7),
      files: cut ? files.slice(0, WORKSPACE_LIMITS.files.max) : files,
      truncated: cut || names.cut || untracked.cut,
    };
  };

  const browse: WorkspaceFilesPart = {
    async tree(ref, dir): Promise<TreeData> {
      const { path: base } = await folderOf(ref);
      const rel = workspacePath(dir);
      const real = rel === "" ? base : await resolveInside(base, rel);
      if (!(await stat(real)).isDirectory()) {
        throw new KodelError("INVALID_ARGUMENTS", `${rel} is not a folder`);
      }
      const dirents = await readdir(real, { withFileTypes: true });
      let hidden = 0;
      const kept: TreeEntry[] = [];
      for (const d of dirents) {
        const path = rel === "" ? d.name : `${rel}/${d.name}`;
        if (secretPathReason(path) !== undefined || secretPathReason(`${path}/x`) !== undefined) {
          hidden += 1;
          continue;
        }
        const kind = d.isSymbolicLink() ? "link" : d.isDirectory() ? "dir" : "file";
        const entry: TreeEntry = { name: d.name, kind };
        if (kind === "file") {
          const info = await lstat(join(real, d.name)).catch(() => undefined);
          if (info !== undefined) entry.size = info.size;
        }
        kept.push(entry);
      }
      // What git ignores is left out (`node_modules`, builds); a folder outside git shows everything.
      let ignored = 0;
      let entries = kept;
      const { at } = await gitOf(ref, base);
      if (at !== undefined) {
        // A folder with its slash: a pattern such as `build/` names folders only.
        const pathOf = (e: TreeEntry) =>
          `${rel === "" ? e.name : `${rel}/${e.name}`}${e.kind === "dir" ? "/" : ""}`;
        const paths = kept.map(pathOf);
        // One line per ignored path (`-z` needs `--stdin`); a name git would quote is shown, not hidden.
        // In batches: a folder of many thousands of entries would overflow the command line.
        const gone = new Set<string>();
        for (let i = 0; i < paths.length; i += CHECK_IGNORE_BATCH) {
          const batch = paths.slice(i, i + CHECK_IGNORE_BATCH);
          const out = await gitBounded(
            ["check-ignore", "--", ...batch],
            at,
            4 * 1024 * 1024,
            timeoutMs,
          );
          for (const p of out.stdout.split("\n")) if (p !== "") gone.add(p);
        }
        entries = kept.filter(
          (e) => !gone.has(pathOf(e)) && !gone.has(pathOf(e).replace(/\/$/, "")),
        );
        ignored = kept.length - entries.length;
        // Each entry says whether the work changed it, a folder whether something under it changed.
        const changes = await changesOf(ref).catch(() => undefined);
        for (const change of changes?.files ?? []) {
          const inside =
            rel === ""
              ? change.path
              : change.path.startsWith(`${rel}/`)
                ? change.path.slice(rel.length + 1)
                : undefined;
          if (inside === undefined) continue;
          const [first, ...rest] = inside.split("/");
          const entry = entries.find((e) => e.name === first);
          if (entry === undefined) continue;
          if (rest.length === 0) entry.change = change.code;
          else entry.change ??= "M";
        }
      }
      entries.sort((a, b) =>
        (a.kind === "dir") !== (b.kind === "dir")
          ? a.kind === "dir"
            ? -1
            : 1
          : a.name < b.name
            ? -1
            : 1,
      );
      const truncated = entries.length > TREE_ENTRIES_MAX;
      return {
        path: rel,
        entries: truncated ? entries.slice(0, TREE_ENTRIES_MAX) : entries,
        truncated,
        hidden,
        ignored,
      };
    },

    async view(ref, input: FileViewInput): Promise<FileViewData> {
      const { path: base } = await folderOf(ref);
      const rel = workspacePath(input.path);
      if (rel === "") throw new KodelError("INVALID_ARGUMENTS", "which file?");
      const secret = secretPathReason(rel);
      if (secret !== undefined) throw new KodelError("PATH_REFUSED", secret);
      // The path is one file, never a pattern: `*` would name every changed file, a secret one too.
      const spec = [`:(literal)${rel}`, ...EXCLUDES];
      const { at } = await gitOf(ref, base);
      if (input.sha !== undefined) {
        if (at === undefined)
          throw new KodelError(
            "GIT_REQUIRED",
            `workspace ${workspaceIdOf(ref)} is not a git repository`,
          );
        const sha = await commitNameOf(input.sha, at);
        const parent = await gitMaybe(["rev-parse", "--verify", "--quiet", `${sha}^1`], at);
        const args =
          parent === undefined || parent === ""
            ? ["show", ...DIFF_FLAGS, WHOLE, "--format=", "--end-of-options", sha, "--", ...spec]
            : ["diff", ...DIFF_FLAGS, WHOLE, "--end-of-options", parent, sha, "--", ...spec];
        const out = await gitBounded(args, at, VIEW_BYTES, timeoutMs);
        if (out.code !== 0) throw gitFailed("diff", out.stderr);
        if (out.stdout === "") return { kind: "missing" };
        if (/^Binary files /m.test(out.stdout)) return { kind: "binary", bytes: 0 };
        return { kind: "text", text: out.stdout, truncated: out.cut };
      }
      // The file as it is in the folder, against the fork: what the work did to it, committed or not.
      let real: string | undefined;
      try {
        real = await resolveInside(base, rel);
      } catch (error) {
        if (!(error instanceof KodelError && error.code === "FILE_NOT_FOUND")) throw error;
      }
      if (real !== undefined) {
        const info = await stat(real);
        if (!info.isFile()) throw new KodelError("INVALID_ARGUMENTS", `${rel} is not a file`);
        if (info.size > WORKSPACE_LIMITS.fileBytes) return { kind: "too_large", bytes: info.size };
        const sniff = await open(real, "r");
        try {
          const head = Buffer.alloc(Math.min(info.size, BINARY_SNIFF));
          await sniff.read(head, 0, head.length, 0);
          if (head.includes(0)) return { kind: "binary", bytes: info.size };
        } finally {
          await sniff.close();
        }
      }
      if (at !== undefined) {
        const against = await forkOf(ref, at);
        const out = await gitBounded(
          [
            "diff",
            ...DIFF_FLAGS,
            WHOLE,
            "--no-renames",
            "--end-of-options",
            against,
            "--",
            ...spec,
          ],
          at,
          VIEW_BYTES,
          timeoutMs,
        );
        if (out.code !== 0) throw gitFailed("diff", out.stderr);
        if (out.stdout !== "") return { kind: "text", text: out.stdout, truncated: out.cut };
      }
      if (real === undefined) return { kind: "missing" };
      // Unchanged, or new to git: the whole text, all context or all added.
      const tracked =
        at !== undefined &&
        (await gitMaybe(["ls-files", "--error-unmatch", "--", `:(literal)${rel}`], at)) !==
          undefined;
      const text = await readFile(real, "utf8");
      return {
        kind: "text",
        text: wholeFileDiff(rel, text, at !== undefined && !tracked),
        truncated: false,
      };
    },
  };

  const LOG_FORMAT = "--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1f%P%x1e";
  const commitOf = (record: string, own: Set<string>): CommitView => {
    const [sha = "", short = "", subject = "", author = "", at = "0", parents = ""] =
      record.split("\x1f");
    return {
      sha,
      short,
      subject,
      author,
      time: Number(at) * 1000,
      parents: parents.split(" ").filter((p) => p !== ""),
      own: own.has(sha),
    };
  };
  /** The commits made on the branch after its fork (at most the first thousand). */
  const ownOf = async (ref: WorkspaceRef, git: GitAt): Promise<Set<string>> => {
    const against = await forkOf(ref, git);
    if (against === "HEAD") return new Set();
    const out = await gitMaybe(["rev-list", "--max-count=1000", `${against}..HEAD`], git);
    return new Set((out ?? "").split("\n").filter((s) => s !== ""));
  };

  const history: WorkspaceHistoryPart = {
    changes: changesOf,

    async log(ref, input): Promise<LogPage> {
      const repo = await repoOf(ref);
      const limit = Math.max(1, Math.min(input.limit, LOG_PAGE.max));
      const skip = Math.max(0, Math.min(input.skip, 100_000));
      const out = await gitBounded(
        [
          "log",
          "--no-color",
          LOG_FORMAT,
          `--skip=${skip}`,
          `--max-count=${limit + 1}`,
          "HEAD",
          "--",
        ],
        repo,
        4 * 1024 * 1024,
        timeoutMs,
      );
      // A branch with no commit yet has no log: an empty page.
      if (out.code !== 0) return { commits: [], more: false };
      const own = await ownOf(ref, repo);
      const commits = out.stdout
        .split("\x1e")
        .map((record) => record.replace(/^\n/, ""))
        .filter((record) => record !== "")
        .map((record) => commitOf(record, own));
      return { commits: commits.slice(0, limit), more: commits.length > limit };
    },

    async show(ref, raw): Promise<CommitDetail> {
      const repo = await repoOf(ref);
      const sha = await commitNameOf(raw, repo);
      const head = await gitBounded(
        [
          "show",
          "--no-color",
          "--no-patch",
          `${LOG_FORMAT.slice(0, -4)}%x1f%B`,
          "--end-of-options",
          sha,
          "--",
        ],
        repo,
        256 * 1024,
        timeoutMs,
      );
      if (head.code !== 0)
        throw new KodelError("INVALID_ARGUMENTS", `there is no commit ${sha} here`);
      // Six fields, then the message, which may hold anything.
      const fields = head.stdout.split("\x1f");
      const view = commitOf(fields.slice(0, 6).join("\x1f"), await ownOf(ref, repo));
      const body = fields.slice(6).join("\x1f").trim();
      const parent = view.parents[0];
      const stat = await gitBounded(
        parent === undefined
          ? [
              "show",
              ...DIFF_FLAGS,
              "--numstat",
              "--format=",
              "--end-of-options",
              view.sha,
              "--",
              ".",
              ...EXCLUDES,
            ]
          : [
              "diff",
              ...DIFF_FLAGS,
              "--numstat",
              "--end-of-options",
              parent,
              view.sha,
              "--",
              ".",
              ...EXCLUDES,
            ],
        repo,
        4 * 1024 * 1024,
        timeoutMs,
      );
      return {
        ...view,
        message: body,
        files: numstat(stat.stdout).map((row) => ({
          path: row.path,
          ...(row.added === undefined ? {} : { added: row.added, removed: row.removed ?? 0 }),
          ...(row.binary ? { binary: true } : {}),
        })),
      };
    },
  };

  async function place(asked: WorkspaceRef): Promise<WorkspacePlace> {
    const { path: cwd, location } = await folderOf(asked);
    // `ws:<id>` names the copy of a run or a session: the place is that copy's.
    const ref = asked.kind === "ws" && location !== undefined ? location.ref : asked;
    const clones = clonesAt(cwd);
    if (clones !== undefined) {
      const repos: WorkspaceRepo[] = [];
      for (const r of clones.repos) {
        const { repo: one } = await repoAt(ref, join(cwd, r.clone_path));
        const { base: _base, ahead: _ahead, behind: _behind, ...rest } = one;
        repos.push({ ...rest, name: r.clone_path, path: r.clone_path });
      }
      return {
        id: workspaceIdOf(ref),
        kind: ref.kind,
        machine: { kind: "folder", ...(deps.machine ?? thisMachine)() },
        root: cwd,
        repos,
        workspace: clones.id,
        ...(location?.task === undefined ? {} : { task: location.task }),
        ...(location?.state === undefined ? {} : { state: location.state }),
        // Its files to read; the git tools read one repository at a time, named by `repo`.
        capabilities: { files: "read", git: true, terminal: false },
      };
    }
    const { repo, at } = await repoAt(ref, cwd);
    const kind =
      at === undefined
        ? "folder"
        : ref.kind === "main"
          ? "checkout"
          : (await isWorktree(at))
            ? "worktree"
            : "checkout";
    // A session that works in the worktree of an open run says so: it is that run's copy, not one of its own.
    let shared: string | undefined;
    if (ref.kind === "session") {
      for (const other of await deps.others()) {
        if (other.ref.kind !== "run") continue;
        const real = await realPath(other.path).catch(() => undefined);
        if (real !== undefined && comparable(real) === comparable(cwd)) {
          shared = workspaceIdOf(other.ref);
          break;
        }
      }
    } else if (ref.kind === "run" && comparable(cwd) === comparable(await realPath(deps.root))) {
      shared = "main";
    }
    return {
      id: workspaceIdOf(ref),
      kind: ref.kind,
      machine: { kind, ...(deps.machine ?? thisMachine)() },
      root: cwd,
      repos: [repo],
      ...(shared === undefined ? {} : { shared }),
      ...(location?.task === undefined ? {} : { task: location.task }),
      ...(location?.workspace === undefined ? {} : { workspace: location.workspace }),
      ...(location?.state === undefined ? {} : { state: location.state }),
      // Its files and its history, to read; editing and a terminal come later.
      capabilities: { files: "read", git: repo.problem === undefined, terminal: false },
    };
  }

  return { files, git: gitApi, exec, place, browse, history };
}
