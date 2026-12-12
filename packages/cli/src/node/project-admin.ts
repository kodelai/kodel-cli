/**
 * The projects of this machine as the node's page and the desktop window change them (`docs/web.md`,
 * "Projects of this machine"): `kodel project add|rm|pause|resume` and `kodel agent doctor` as calls, an add that
 * prepares an empty folder (`git init`, the basic config of `kodel init --yes`), a check that writes
 * nothing, and the person's settings of a project, which the node keeps under its state base, not in the
 * project (`docs/tasks.md`).
 * Who may call is the handler's business; this module answers with the status and code it refuses with.
 */
import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import {
  type AddedProject,
  addProject,
  bringPipelines,
  CONFIG_FILE,
  canonicalRoot,
  createTaskRegistry,
  DATA_DIR,
  hasMarker,
  localRegistry,
  locateProject,
  pipelinePlace,
  projectHome,
  readProjectSettings,
  readRegistry,
  readServeStart,
  readSourcePolicies,
  realPath,
  removeProject,
  resolveBase,
  SAFE_CONFIG,
  type ServeStartRule,
  setProjectsFolder,
  taskStoreRoot,
  writeProjectSettings,
  writeServeStart,
} from "@kodel-ai/local";
import {
  type EngineView,
  type NodeSettingsView,
  type ProjectCheck,
  type ProjectSettingsView,
  type ProjectView,
  repositoryHost,
  sshAsHttps,
  tokenSecretName,
} from "@kodel-ai/node-client";
import {
  isTerminalState,
  KodelError,
  parsePipeline,
  redactText,
  type SessionListEntry,
} from "@kodel-ai/pipeline-core";
import {
  AGENT_LIMIT_MAX,
  defaultProjectId,
  PIPELINE_STORES,
  PROJECT_ID_PATTERN,
  type ProjectSettings,
  parseProjectSettings,
  projectsFolderOf,
  projectsFolderProblem,
  type Registry,
  type RegistryEntry,
  SYNC_INTERVAL_MAX_S,
  SYNC_INTERVAL_MIN_S,
  TASK_STORES,
} from "@kodel-ai/pipeline-core/node";
import { z } from "zod";
import { type ProbeOptions, probeEngines as probeEnginesReal } from "../engine-probe";
import type { AdminFailure, FilesPlan, NodeAdmin } from "../web/admin";
import type { GitHubAccount } from "./github";

/** What git answered: its exit, or that it could not be started or did not answer in time. */
export type GitAnswer =
  | { kind: "exit"; code: number; stdout: string; stderr: string }
  | { kind: "missing" }
  | { kind: "timeout" }
  | { kind: "error"; message: string };

/**
 * Runs git in `cwd` in a clean environment (no `GIT_DIR` and the like, `LC_ALL=C`), killed after `timeoutMs`;
 * `env` adds variables to that environment.
 */
export type GitRun = (
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: Record<string, string>,
) => Promise<GitAnswer>;

/** What `lstat` and `stat` give that this module looks at. */
export interface FileInfo {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  mode: number;
  mtimeMs: number;
}

/** The file system as this module uses it; a test replaces a part (`EACCES`, `EPERM`, a race). */
export interface AdminFs {
  realPath(path: string): Promise<string>;
  stat(path: string): Promise<FileInfo>;
  lstat(path: string): Promise<FileInfo>;
  readdir(path: string): Promise<string[]>;
  readFile(path: string): Promise<Uint8Array>;
  /** Makes the folder and the ones above it that are missing. */
  mkdirs(path: string): Promise<void>;
  /** Creates the file exclusively (`wx`). */
  writeNew(path: string, data: Uint8Array, mode: number): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  /** Deletes a folder and everything in it. */
  removeTree(path: string): Promise<void>;
}

/** The agents of a project that are at work (their records' names), and the records that cannot be read. */
export interface AgentsAtWork {
  names: string[];
  unreadable: number;
}

/**
 * The agents at work among the session records of a project (`kodel agent ls`): a record that has not ended, or whose
 * process still runs. A record that cannot be read is counted apart: it may be either.
 */
export function agentsAtWorkOf(entries: readonly SessionListEntry[]): AgentsAtWork {
  const names: string[] = [];
  let unreadable = 0;
  for (const entry of entries) {
    if (entry.problem !== undefined) unreadable += 1;
    else if (!isTerminalState(entry.status.state) || entry.status.childAlive === true) {
      names.push(entry.name ?? entry.id);
    }
  }
  return { names, unreadable };
}

export interface AdminOptions {
  /** The state base of the node, where `projects.yaml` is. */
  base: string;
  platform?: NodeJS.Platform;
  environment?: Record<string, string | undefined>;
  /** The home folder; the user's by default. */
  home?: string;
  git?: GitRun;
  /** How long one git command may take; 10 s by default. */
  gitTimeoutMs?: number;
  /** How long a `git clone` may take; 110 s by default, under the window's longest wait for an answer. */
  cloneTimeoutMs?: number;
  fs?: Partial<AdminFs>;
  /** Called by `add` after every check that needs no write, before anything is written; for tests of a race. */
  afterChecks?: (root: string) => Promise<void>;
  probe?: (options: ProbeOptions) => Promise<EngineView[]>;
  now?: () => number;
  /** The node's sign-in to GitHub: a clone with `github`, the settings' GitHub section. */
  github?: GitHubAccount;
  /**
   * The agents of the project at `root` at work now (`kodel agent ls`): its files are deleted only when there is
   * none. Absent: the node cannot tell, and deletes nothing.
   */
  agentsAtWork?: (root: string) => Promise<AgentsAtWork>;
}

const MAX_PATH = 4096;
/** The branch of a worktree kodel made for a run or a session: `kodel/<run or session id>`. */
const KODEL_BRANCH = "refs/heads/kodel/";
const GIT_TIMEOUT_MS = 10_000;
const CLONE_TIMEOUT_MS = 110_000;
const MAX_URL = 2048;
/** The name of the folder a clone makes: one plain segment. */
const FOLDER_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/** What in `.kodel` is history: a config that moves it to the home folder would hide it (`docs/history.md`). */

/** Variables that point git at another repository than the folder it runs in. */
const GIT_POINTERS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_PREFIX",
];

const NOT_SEEN = "the node has not looked at it yet";

/** Messages are kodel's own words; the only caller's text in them is a validated id or a root the caller named. */
const fail = (status: number, code: string, message: string): AdminFailure => ({
  ok: false,
  status,
  code,
  message,
});

/** The environment git runs in: no variable that sends it elsewhere, and its messages in English. */
export function gitEnvironment(
  environment: Record<string, string | undefined>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined || GIT_POINTERS.includes(key) || key === "LANGUAGE") continue;
    clean[key] = value;
  }
  clean.LC_ALL = "C";
  return clean;
}

/** The git runner of the node: `git` on its PATH, in the clean environment of `gitEnvironment`. */
export function gitRunner(environment: Record<string, string | undefined>): GitRun {
  const env = gitEnvironment(environment);
  return (args, cwd, timeoutMs, extra) =>
    new Promise((resolveAnswer) => {
      const child = execFile(
        "git",
        [...SAFE_CONFIG, ...args],
        {
          cwd,
          env: extra === undefined ? env : { ...env, ...extra },
          encoding: "utf8",
          windowsHide: true,
          timeout: timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolveAnswer({ kind: "exit", code: 0, stdout, stderr });
            return;
          }
          const failure = error as NodeJS.ErrnoException & { killed?: boolean; code?: unknown };
          if (failure.code === "ENOENT") resolveAnswer({ kind: "missing" });
          else if (failure.killed === true) resolveAnswer({ kind: "timeout" });
          else if (typeof failure.code === "number") {
            resolveAnswer({ kind: "exit", code: failure.code, stdout, stderr });
          } else resolveAnswer({ kind: "error", message: failure.message });
        },
      );
      child.stdin?.on("error", () => undefined);
      child.stdin?.end();
    });
}

const realFs: AdminFs = {
  realPath,
  stat: (path) => stat(path),
  lstat: (path) => lstat(path),
  readdir: (path) => readdir(path),
  mkdirs: async (path) => {
    await mkdir(path, { recursive: true });
  },
  readFile: (path) => readFile(path),
  writeNew: (path, data, mode) => writeFile(path, data, { flag: "wx", mode }),
  chmod: (path, mode) => chmod(path, mode),
  rename: (from, to) => rename(from, to),
  unlink: (path) => unlink(path),
  removeTree: (path) => rm(path, { recursive: true }),
};

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code;

type GitState =
  | { kind: "repository"; top: string }
  | { kind: "none" }
  | { kind: "missing" }
  | { kind: "unusable"; why: string };

/** A usable folder, brought to its real path, or why it is not one. */
type Folder = { ok: true; path: string } | { ok: false; problem: string };

/** The project root of a usable folder: the folder itself, a main checkout's, or a marker above it. */
type Rooted = { kind: "root"; root: string; kodel: boolean } | { kind: "above"; root: string };

const settingsPatchSchema = z
  .object({
    tasks: z
      .object({
        store: z.enum(TASK_STORES).optional(),
        // each source is checked by the codec of the settings, which names the key it refuses
        sources: z.array(z.record(z.unknown())).min(1).max(16).optional(),
        default_create: z.string().max(64).optional(),
      })
      .strict()
      .refine((tasks) => Object.keys(tasks).length > 0)
      .optional(),
    agents: z
      .object({
        max: z.number().int().min(1).max(AGENT_LIMIT_MAX).nullable().optional(),
        max_runs: z.number().int().min(1).max(AGENT_LIMIT_MAX).optional(),
        max_parallel: z.number().int().min(1).max(AGENT_LIMIT_MAX).optional(),
      })
      .strict()
      .refine((agents) => Object.keys(agents).length > 0)
      .optional(),
    pipelines: z
      .object({ store: z.enum(PIPELINE_STORES), bring: z.boolean().optional() })
      .strict()
      .optional(),
    // The branch work starts from, per repository of the catalog (`docs/workspaces.md`); checked by the identity's codec.
    repositories: z
      .array(
        z
          .object({ name: z.string().min(1).max(64), default_branch: z.string().min(1).max(200) })
          .strict(),
      )
      .min(1)
      .max(16)
      .optional(),
    sync: z
      .object({
        enabled: z.boolean().optional(),
        interval_s: z.number().int().min(SYNC_INTERVAL_MIN_S).max(SYNC_INTERVAL_MAX_S).optional(),
      })
      .strict()
      .refine((sync) => Object.keys(sync).length > 0)
      .optional(),
    // The keys of a rule are the config's own; its values are checked by the parser of the config when it is written.
    serve: z
      .object({
        start: z
          .array(
            z
              .object({
                pipeline: z.string().min(1).max(64),
                engine: z.string().min(1).max(32).optional(),
                match: z
                  .object({
                    source: z.array(z.string().max(32)).optional(),
                    status: z.array(z.string().max(64)).optional(),
                    priority: z.array(z.string().max(64)).optional(),
                    parent: z.string().max(64).optional(),
                    approval: z.enum(["required", "any"]).optional(),
                  })
                  .strict()
                  .optional(),
              })
              .strict(),
          )
          .max(64)
          .nullable(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (patch) =>
      patch.tasks !== undefined ||
      patch.agents !== undefined ||
      patch.pipelines !== undefined ||
      patch.repositories !== undefined ||
      patch.sync !== undefined ||
      patch.serve !== undefined,
  );

const addSchema = z.object({ path: z.string(), id: z.string().optional() }).strict();

const cloneSchema = z
  .object({
    url: z.string(),
    path: z.string(),
    name: z.string().optional(),
    token: z.string().optional(),
    token_env: z.string().optional(),
    github: z.boolean().optional(),
  })
  .strict();

const nodeSettingsSchema = z.object({ projects_folder: z.string().nullable() }).strict();

/** The variable the clone's own helper reads its token from: set for that one git command, never written. */
const CLONE_TOKEN_ENV = "KODEL_CLONE_TOKEN";
/** A token git is given for a clone: one word of printable text. */
const MAX_TOKEN = 4096;
/** A variable the agents of the project are given the token in (`token_env`): a plain name. */
const TOKEN_ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;

/**
 * A git credential helper that answers `get` with the token in the variable `name`, and nothing when it is
 * empty, so git goes on as it would without one (TASK-PSBC). The token is read from the environment of the git
 * command; the helper holds only the name of the variable.
 */
export function envCredentialHelper(name: string): string {
  const v = `$${name}`;
  return `!f() { test "$1" = get || exit 0; test -n "${v}" || exit 0; echo username=x-access-token; echo "password=${v}"; }; f`;
}

/** Why a token for a clone is refused, if it is: only over https, one word, and a variable name that is plain. */
export function cloneTokenProblem(
  url: string,
  token: string | undefined,
  tokenEnv: string | undefined,
): string | undefined {
  if (token === undefined && tokenEnv === undefined) return undefined;
  if (!/^https:\/\//i.test(url)) return "a token is given to git only over https://";
  if (/^https:\/\/[^/]*@/i.test(url)) return "give the token in its own field, not in the address";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  const notOneWord = /[\s\u0000-\u001f\u007f]/;
  if (token !== undefined && (token === "" || token.length > MAX_TOKEN || notOneWord.test(token))) {
    return `the token must be one word of at most ${MAX_TOKEN} characters`;
  }
  if (
    tokenEnv !== undefined &&
    // GIT_TOKEN, the name of a host with no tool of its own, is none of git's variables.
    (!TOKEN_ENV_NAME.test(tokenEnv) ||
      (/^(KODEL_|GIT_)/.test(tokenEnv) && tokenEnv !== "GIT_TOKEN"))
  ) {
    return "the variable for the agents is a name such as GITHUB_TOKEN (not one of git's or kodel's own)";
  }
  return undefined;
}

/**
 * Why a repository address is refused, if it is: only a network address git reads as one (`https://`, `http://`,
 * `ssh://`, `git://`, or `user@host:path`), so no local path, no `file://` and no `ext::` command reaches git.
 */
export function repositoryUrlProblem(url: string): string | undefined {
  if (url === "") return "the address of the repository is empty";
  if (url.length > MAX_URL) return `the address is longer than ${MAX_URL} characters`;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\s\u0000-\u001f\u007f]/.test(url)) return "the address has a space or a control character";
  if (url.startsWith("-")) return "the address starts with -";
  if (url.includes("::")) return "the address names a git transport (::), which is not cloned here";
  if (/^(https?|ssh|git):\/\/[^/]+\/.+/i.test(url)) return undefined;
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^/].*/.test(url)) return undefined;
  return "give the address as https://host/owner/repo, ssh://host/owner/repo or git@host:owner/repo";
}

/** The folder name a clone of `url` takes by default, as `git clone` itself names it; undefined when none fits. */
export function cloneFolderName(url: string): string | undefined {
  const tail = url
    .replace(/[/\\]+$/, "")
    .split(/[/:]/)
    .pop()
    ?.replace(/\.git$/i, "");
  return tail !== undefined && FOLDER_NAME.test(tail) ? tail : undefined;
}

/** What git said when a clone failed, in kodel's words: its own text may hold the address and a secret in it. */
export function cloneFailure(stderr: string): { code: string; message: string } {
  if (
    /Authentication failed|could not read (Username|Password)|terminal prompts disabled|Permission denied \(publickey|Host key verification failed|HTTP Basic: Access denied/i.test(
      stderr,
    )
  ) {
    return {
      code: "clone_auth",
      message:
        "git could not sign in to the repository: give a token that may read it, or set up access for git on the node's machine (a credential helper, or an SSH key in the agent), and try again",
    };
  }
  if (
    /Could not resolve host|unable to access|Connection (refused|timed out)|Network is unreachable/i.test(
      stderr,
    )
  ) {
    return { code: "clone_unreachable", message: "git could not reach the host of the repository" };
  }
  if (
    /not found|does not exist|Could not read from remote repository|does not appear to be a git repository/i.test(
      stderr,
    )
  ) {
    return {
      code: "clone_not_found",
      message: "there is no repository at this address, or this machine may not read it",
    };
  }
  return { code: "clone_failed", message: "git clone did not succeed; nothing was cloned" };
}

export function createNodeAdmin(options: AdminOptions): NodeAdmin {
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  /** The environment the node's projects are found with: its own state base, whatever the process's says. */
  const nodeEnv = { ...environment, KODEL_STATE_DIR: options.base };
  const fs: AdminFs = { ...realFs, ...options.fs };
  const runGit = options.git ?? gitRunner(environment);
  const gitTimeoutMs = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const probe = options.probe ?? probeEnginesReal;
  const now = options.now ?? Date.now;
  const paths = platform === "win32" ? win32 : posix;

  const realOrSelf = async (path: string): Promise<string> => {
    try {
      return await fs.realPath(path);
    } catch {
      return paths.resolve(path);
    }
  };

  const exists = async (path: string): Promise<FileInfo | undefined> => {
    try {
      return await fs.lstat(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
      throw error;
    }
  };

  const isInside = (parent: string, child: string): boolean => {
    const rel = paths.relative(parent, child);
    return (
      rel === "" || (rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel))
    );
  };

  /** The places the node keeps its own state: never a project. */
  const stateBases = async (): Promise<string[]> => {
    const bases = [options.base];
    try {
      bases.push(resolveBase(environment, options.home));
    } catch {
      // No home folder and no KODEL_STATE_DIR: the node's own base is the one there is.
    }
    return Promise.all(bases.map(realOrSelf));
  };

  const home = () => options.home ?? homedir();

  /** `~` and `~/…` are the home folder of the node's machine, as a shell reads them; anything else as given. */
  const expandHome = (given: string): string => {
    if (given === "~") return home();
    if (given.startsWith("~/") || (platform === "win32" && given.startsWith("~\\"))) {
      return paths.join(home(), given.slice(2));
    }
    return given;
  };

  /** The syntax of a path as the person typed it: absolute, short, nothing a shell or a network share would read. */
  function syntaxProblem(typed: string): string | undefined {
    const given = expandHome(typed);
    if (given === "") return "the path is empty";
    if (given.length > MAX_PATH) return `the path is longer than ${MAX_PATH} characters`;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
    if (/[\u0000-\u001f\u007f]/.test(given)) return "the path has a control character in it";
    if (given.startsWith("~"))
      return "the path starts with ~ and a name: give ~/ or the full path of the folder";
    if (platform === "win32") {
      if (given.startsWith("\\\\") || given.startsWith("//")) {
        return "a network path is not a folder of this machine";
      }
      if (!/^[A-Za-z]:[\\/]/.test(given)) {
        return "the path is not absolute: give it with its drive, as C:\\folder";
      }
      return undefined;
    }
    if (!paths.isAbsolute(given))
      return "the path is not absolute: give the full path of the folder";
    return undefined;
  }

  const unreadable = (error: unknown): string | undefined => {
    const code = errorCode(error);
    if (code === "EPERM" && platform === "darwin") {
      return "macOS does not let the node read this folder: allow it in System Settings, Privacy & Security, Files and Folders (or Full Disk Access)";
    }
    if (code === "EACCES" || code === "EPERM") return "the node may not read this folder";
    return undefined;
  };

  /** AC-3: an existing, readable folder, at its real path, that may be a project. */
  async function usableFolder(typed: string): Promise<Folder> {
    const syntax = syntaxProblem(typed);
    const given = expandHome(typed);
    if (syntax !== undefined) return { ok: false, problem: syntax };
    let real: string;
    try {
      real = await fs.realPath(paths.resolve(given));
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { ok: false, problem: "there is no folder at this path" };
      }
      return { ok: false, problem: unreadable(error) ?? "the path cannot be read" };
    }
    try {
      if (!(await fs.stat(real)).isDirectory()) {
        return { ok: false, problem: "the path is a file, not a folder" };
      }
      await fs.readdir(real);
    } catch (error) {
      return { ok: false, problem: unreadable(error) ?? "the folder cannot be read" };
    }
    if (paths.dirname(real) === real) {
      return { ok: false, problem: "the root of the file system cannot be a project" };
    }
    if (real === (await realOrSelf(options.home ?? homedir()))) {
      return { ok: false, problem: "the home folder cannot be a project: choose a folder in it" };
    }
    for (const base of await stateBases()) {
      if (isInside(base, real)) {
        return { ok: false, problem: "this is where the node keeps its own state, not a project" };
      }
    }
    if (real.split(paths.sep).includes(".git")) {
      return { ok: false, problem: "this folder is inside the .git folder of a repository" };
    }
    try {
      const data = await exists(join(real, DATA_DIR));
      if (data !== undefined && !data.isDirectory()) {
        return {
          ok: false,
          problem: `${DATA_DIR} in this folder is not a folder (a link or a file)`,
        };
      }
      const config =
        data === undefined ? undefined : await exists(join(real, DATA_DIR, CONFIG_FILE));
      if (config !== undefined && !config.isFile()) {
        return {
          ok: false,
          problem: `${DATA_DIR}/${CONFIG_FILE} in this folder is not a file (a link or a folder)`,
        };
      }
    } catch (error) {
      return { ok: false, problem: unreadable(error) ?? "the folder cannot be read" };
    }
    return { ok: true, path: real };
  }

  /** AC-4: the root `kodel project add` would take, or the marker above that makes this folder no root. */
  async function rootOf(folder: string): Promise<Rooted> {
    const home = await realOrSelf(options.home ?? homedir());
    const found = await locateProject(folder, { home, base: options.base });
    if (found === undefined) {
      // A linked worktree of a project whose config the main checkout has: the project is that checkout, and
      // writing a config here would register one folder and set up another.
      const canonical = await canonicalRoot(folder, nodeEnv);
      if (canonical !== folder) return { kind: "above", root: canonical };
      return { kind: "root", root: folder, kodel: false };
    }
    if (await hasMarker(folder)) return { kind: "root", root: found.root, kodel: true };
    return { kind: "above", root: found.root };
  }

  /** Whether the folder is a repository now or within about two seconds: a `git init` of another add is on its way. */
  async function repositoryAppears(folder: string): Promise<boolean> {
    for (let i = 0; i < 20; i += 1) {
      if ((await gitState(folder)).kind === "repository") return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  /** AC-5: a repository, "not a repository" by git's own answer, or anything else, which is refused. */
  async function gitState(folder: string): Promise<GitState> {
    const answer = await runGit(["rev-parse", "--show-toplevel"], folder, gitTimeoutMs);
    if (answer.kind === "missing") return { kind: "missing" };
    if (answer.kind === "timeout") {
      return { kind: "unusable", why: "git did not answer in time in this folder" };
    }
    if (answer.kind === "error") return { kind: "unusable", why: "git could not be run" };
    if (answer.code === 0) {
      const top = answer.stdout.trim();
      if (top === "" || !paths.isAbsolute(top)) {
        return { kind: "unusable", why: "git gave no repository for this folder" };
      }
      return { kind: "repository", top: await realOrSelf(top) };
    }
    const said = answer.stderr;
    if (/dubious ownership|safe\.directory/i.test(said)) {
      return {
        kind: "unusable",
        why: "git does not open this repository: it belongs to another user (safe.directory)",
      };
    }
    if (answer.code === 128 && /not a git repository/i.test(said)) return { kind: "none" };
    if (/must be run in a work tree/i.test(said)) {
      return { kind: "unusable", why: "this folder is in a repository with no working tree" };
    }
    return { kind: "unusable", why: "git cannot tell whether this folder is in a repository" };
  }

  const gitFailure = (state: GitState): AdminFailure | undefined => {
    if (state.kind === "missing") {
      return fail(422, "git_missing", "git is not on the PATH of the node; install git first");
    }
    if (state.kind === "unusable") return fail(422, "git_unusable", state.why);
    return undefined;
  };

  /** The names of the pipelines in `.kodel/pipelines` that parse; a broken file is left out. */
  async function pipelineNames(root: string): Promise<string[]> {
    const dir = join(root, DATA_DIR, "pipelines");
    let files: string[];
    try {
      files = (await fs.readdir(dir)).filter((n) => n.endsWith(".yaml") || n.endsWith(".yml"));
    } catch {
      return [];
    }
    const registry = localRegistry();
    const names: string[] = [];
    for (const file of files.sort()) {
      try {
        if (!(await fs.lstat(join(dir, file))).isFile()) continue;
        const text = Buffer.from(await fs.readFile(join(dir, file))).toString("utf8");
        const spec = parsePipeline(text, { registry });
        if (!names.includes(spec.name)) names.push(spec.name);
      } catch {
        // A file that does not parse is no pipeline the project can start.
      }
    }
    return names;
  }

  type RegistryRead = { ok: true; registry: Registry } | AdminFailure;

  const NO_GITHUB = fail(404, "not_found", "This node does not sign in to GitHub.");

  async function nodeSettingsOf(read: Registry): Promise<NodeSettingsView> {
    const folder = projectsFolderOf(read);
    return {
      projects_folder: folder,
      projects_folder_path: paths.resolve(expandHome(folder)),
      projects_folder_default: read.projects_folder === undefined,
      github: options.github ? await options.github.view() : { available: false, connected: false },
    };
  }

  async function registry(): Promise<RegistryRead> {
    try {
      return { ok: true, registry: await readRegistry(options.base) };
    } catch (error) {
      return registryFailure(error);
    }
  }

  const registryFailure = (error: unknown): AdminFailure => {
    if (error instanceof KodelError && error.code === "STATE_LOCKED") {
      return fail(
        503,
        "registry_busy",
        "the list of projects is being changed; try again in a moment",
      );
    }
    return fail(
      503,
      "registry_unreadable",
      "the node cannot read its list of projects (projects.yaml)",
    );
  };

  const unknownProject = () => fail(404, "unknown_project", "no such project is registered");

  /** The refusals of the registry's own functions, by `details.reason` (by their text before it was given). */
  function registryRefusal(error: unknown, id: string | undefined): AdminFailure {
    if (!(error instanceof KodelError) || error.code !== "INVALID_ARGUMENTS") {
      return registryFailure(error);
    }
    const reason = typeof error.details?.reason === "string" ? error.details.reason : undefined;
    const said = error.message;
    const is = (name: string, pattern: RegExp) =>
      reason === name || (reason === undefined && pattern.test(said));
    if (is("already_registered", /is already registered as /)) {
      return fail(409, "already_registered", "this folder is already registered");
    }
    if (is("id_taken", /^the id .* is taken/)) {
      return fail(409, "id_taken", `the id ${id ?? ""} is taken; give another with id`);
    }
    if (is("same_history", /keeps its history under the same project_id/)) {
      return fail(
        409,
        "same_history",
        "another registered checkout keeps its history under the same project_id (storage: home): remove it first or give this clone another project_id",
      );
    }
    if (reason === "restart_node") return fail(409, "restart_node", said);
    if (is("no_id_from_name", /^no id can be made/)) {
      return fail(422, "bad_id", "no id can be made from the folder name; give one with id");
    }
    if (is("bad_id", /must be lowercase letters/)) return badId();
    if (is("unknown_project", /^no project .* is registered/)) return unknownProject();
    return registryFailure(error);
  }

  const badId = () =>
    fail(
      422,
      "bad_id",
      "the id must be lowercase letters, digits and -, at most 40, not starting with -",
    );

  const viewOf = (entry: RegistryEntry, reason: string): ProjectView => ({
    id: entry.id,
    uuid: entry.uuid,
    state: "off",
    reason,
  });

  return {
    async engines() {
      return { ok: true, engines: await probe({ environment, platform }) };
    },

    async check(path) {
      if (typeof path !== "string") return fail(400, "bad_request", "give the folder as path");
      const folder = await usableFolder(path);
      if (!folder.ok) {
        const check: ProjectCheck = {
          // Not a usable folder: what the caller typed, which may be anything, goes back redacted.
          path: redactText(path),
          git: false,
          kodel: false,
          pipelines: [],
          problem: folder.problem,
        };
        return { ok: true, check };
      }
      const rooted = await rootOf(folder.path);
      const git = await gitState(folder.path);
      const root = rooted.root;
      const kodel = rooted.kind === "root" && rooted.kodel;
      const check: ProjectCheck = {
        path: folder.path,
        root,
        git: git.kind === "repository",
        kodel,
        pipelines: kodel ? await pipelineNames(root) : [],
      };
      if (git.kind === "repository" && git.top !== folder.path) check.repo_root = git.top;
      const read = await registry();
      if (!read.ok) return read;
      const canonical = await canonicalRoot(root, nodeEnv);
      const registered = read.registry.projects.find((entry) => entry.path === canonical);
      if (registered !== undefined) check.registered = registered.id;

      if (rooted.kind === "above") {
        check.problem = `this folder is inside the project at ${rooted.root}: add that folder, the project root`;
        return { ok: true, check };
      }
      const refused = gitFailure(git);
      if (refused !== undefined) {
        check.problem = refused.message;
        return { ok: true, check };
      }
      if (registered !== undefined || kodel) {
        check.init = { git: registered === undefined && git.kind === "none", kodel: false };
      } else {
        check.init = { git: git.kind === "none", kodel: true };
      }
      return { ok: true, check };
    },

    async add(input) {
      const parsed = addSchema.safeParse(input);
      if (!parsed.success) {
        return fail(400, "bad_request", "give the folder as path, and id only as the API says");
      }
      const { path, id: givenId } = parsed.data;
      const folder = await usableFolder(path);
      if (!folder.ok) return fail(422, "path_not_usable", folder.problem);
      const rooted = await rootOf(folder.path);
      if (rooted.kind === "above") {
        return fail(
          422,
          "not_project_root",
          `this folder is inside the project at ${rooted.root}: add that folder, the project root`,
        );
      }
      const root = rooted.root;
      const git = await gitState(folder.path);
      const gitRefused = gitFailure(git);
      if (gitRefused !== undefined) return gitRefused;

      const canonical = await canonicalRoot(root, nodeEnv);
      let id = givenId;
      if (id === undefined) {
        id = defaultProjectId(basename(canonical));
        if (id === undefined) {
          return fail(422, "bad_id", "no id can be made from the folder name; give one with id");
        }
      } else if (!PROJECT_ID_PATTERN.test(id)) {
        return badId();
      }
      const read = await registry();
      if (!read.ok) return read;
      if (read.registry.projects.some((entry) => entry.path === canonical)) {
        return fail(409, "already_registered", "this folder is already registered");
      }
      if (read.registry.projects.some((entry) => entry.id === id)) {
        return fail(409, "id_taken", `the id ${id} is taken; give another with id`);
      }
      await options.afterChecks?.(root);

      const done = { git: false, kodel: false };
      if (git.kind === "none") {
        // Another add of the same folder may have made the repository since the check.
        const again = await gitState(folder.path);
        if (again.kind === "none") {
          const made = await runGit(["init", "--quiet"], root, gitTimeoutMs);
          const ok = made.kind === "exit" && made.code === 0;
          // Two adds at once may both run it; the one that loses finds the repository made, once the other
          // `git init` has written it (a moment in which the folder is not yet a repository).
          if (!ok && !(await repositoryAppears(folder.path))) {
            return fail(
              422,
              "init_failed",
              "git init did not succeed in this folder; nothing was registered",
            );
          }
          done.git = ok;
        } else if (again.kind !== "repository") {
          return gitFailure(again) ?? fail(422, "git_unusable", "git cannot open this folder");
        }
      }
      // The config is written in the project's folder on the node, never in the checkout (`node-roots.ts`).
      let entry: AddedProject;
      try {
        entry = await addProject(options.base, {
          root: canonical,
          env: environment,
          id,
        });
      } catch (error) {
        return registryRefusal(error, id);
      }
      done.kodel = entry.config === "basic";
      // A checkout the node cloned is kept up to date with origin; a folder that was there is the person's to pull.
      if (await takeCloned(options.base, canonical).catch(() => false)) {
        try {
          const found = await homeOf(entry.id);
          if (!found.ok) throw new Error(found.message);
          const { home } = found;
          const current = await readProjectSettings(home);
          await writeProjectSettings(home, {
            ...current,
            sync: { ...current.sync, enabled: true },
          });
        } catch {
          // The project is added all the same; the person turns sync on in its settings.
        }
      }
      return { ok: true, project: viewOf(entry, NOT_SEEN), init: done };
    },

    async clone(input) {
      const parsed = cloneSchema.safeParse(input);
      if (!parsed.success) {
        return fail(
          400,
          "bad_request",
          "give the repository as url, the folder to clone into as path, and name only as the API says",
        );
      }
      const { url: given, path, name: givenName, token: givenToken, github } = parsed.data;
      const urlProblem = repositoryUrlProblem(given);
      if (urlProblem !== undefined) return fail(422, "bad_url", urlProblem);
      if (github === true && givenToken !== undefined) {
        return fail(
          422,
          "bad_token",
          "give a token or clone with the node's GitHub sign-in, not both",
        );
      }
      let token = givenToken;
      if (github === true) {
        token = await options.github?.token();
        if (token === undefined) {
          return fail(
            409,
            "github_not_connected",
            "the node is not signed in to GitHub: connect GitHub in the node's settings",
          );
        }
      }
      // A token signs in over https only: an ssh address given with one is cloned over https.
      const url = token === undefined ? given : (sshAsHttps(given) ?? given);
      if (github === true && (repositoryHost(url) !== "github.com" || !/^https:\/\//i.test(url))) {
        return fail(
          422,
          "bad_url",
          "the node's GitHub sign-in clones only from https://github.com",
        );
      }
      const tokenEnv =
        parsed.data.token_env ?? (token === undefined ? undefined : tokenSecretName(url));
      const tokenProblem = cloneTokenProblem(url, givenToken, tokenEnv);
      if (tokenProblem !== undefined) return fail(422, "bad_token", tokenProblem);
      const name = givenName ?? cloneFolderName(url);
      if (name === undefined || !FOLDER_NAME.test(name)) {
        return fail(
          422,
          "bad_name",
          "no folder name can be made from the address: give one with name (letters, digits, ., _ and -)",
        );
      }
      const syntax = syntaxProblem(path);
      if (syntax !== undefined) return fail(422, "path_not_usable", syntax);
      // The folder to clone into may not be there yet (a first clone into ~/Projects): the nearest one above
      // that is there is checked, and the rest is made just before git runs.
      let parent: string;
      let missing: string[] = [];
      try {
        let at = paths.resolve(expandHome(path));
        for (;;) {
          try {
            parent = await fs.realPath(at);
            break;
          } catch (error) {
            const code = errorCode(error);
            const up = paths.dirname(at);
            if (code !== "ENOENT" || up === at) throw error;
            missing = [paths.basename(at), ...missing];
            at = up;
          }
        }
        if (!(await fs.stat(parent)).isDirectory()) {
          return fail(422, "path_not_usable", "the path is a file, not a folder");
        }
        await fs.readdir(parent);
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT" || code === "ENOTDIR") {
          return fail(422, "path_not_usable", "there is no folder at this path");
        }
        return fail(422, "path_not_usable", unreadable(error) ?? "the folder cannot be read");
      }
      parent = missing.length === 0 ? parent : paths.join(parent, ...missing);
      for (const base of await stateBases()) {
        if (isInside(base, parent)) {
          return fail(
            422,
            "path_not_usable",
            "this is where the node keeps its own state, not a place for a project",
          );
        }
      }
      if (parent.split(paths.sep).includes(".git")) {
        return fail(
          422,
          "path_not_usable",
          "this folder is inside the .git folder of a repository",
        );
      }
      const target = join(parent, name);
      try {
        if (missing.length === 0 && (await exists(target)) !== undefined) {
          return fail(
            409,
            "path_exists",
            `${name} already exists in this folder: choose another name`,
          );
        }
      } catch (error) {
        return fail(422, "path_not_usable", unreadable(error) ?? "the folder cannot be read");
      }
      if (missing.length > 0) {
        try {
          await fs.mkdirs(parent);
        } catch (error) {
          return fail(
            422,
            "path_not_usable",
            unreadable(error) ?? "the folder to clone into cannot be made",
          );
        }
      }
      // A token is git's for this one command: the helpers of the node's machine are set aside (none of them may
      // keep it), and ours reads it from the command's environment. Neither the address nor a file holds it.
      const withToken =
        token === undefined
          ? []
          : [
              "-c",
              "credential.helper=",
              "-c",
              `credential.helper=${envCredentialHelper(CLONE_TOKEN_ENV)}`,
            ];
      const answer = await runGit(
        [
          "-c",
          "protocol.ext.allow=never",
          "-c",
          "protocol.file.allow=never",
          ...withToken,
          "clone",
          "--quiet",
          "--",
          url,
          name,
        ],
        parent,
        options.cloneTimeoutMs ?? CLONE_TIMEOUT_MS,
        // The node has no terminal: a prompt for a password or a host key would wait until the timeout.
        {
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          ...(token === undefined ? {} : { [CLONE_TOKEN_ENV]: token }),
          ...(environment.GIT_SSH_COMMAND === undefined && environment.GIT_SSH === undefined
            ? { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }
            : {}),
        },
      );
      if (answer.kind === "missing") {
        return fail(422, "git_missing", "git is not on the PATH of the node; install git first");
      }
      if (answer.kind === "timeout") {
        return fail(
          504,
          "clone_timeout",
          "the clone took too long: clone it in a terminal, then open the folder",
        );
      }
      if (answer.kind === "error") return fail(422, "clone_failed", "git could not be run");
      if (answer.code !== 0) {
        const failure = cloneFailure(answer.stderr);
        return fail(422, failure.code, failure.message);
      }
      const cloned = await realOrSelf(target);
      if (tokenEnv !== undefined) {
        // The agents push with the token the project passes on to them in `tokenEnv` (a project's secret, TASK-PSBC):
        // the checkout's config names the variable, never its value. An empty first helper sets the machine's aside.
        const scope = `credential.${new URL(url).origin}.helper`;
        for (const value of ["", envCredentialHelper(tokenEnv)]) {
          const set = await runGit(
            ["config", "--local", "--add", scope, value],
            cloned,
            gitTimeoutMs,
          );
          if (set.kind !== "exit" || set.code !== 0) {
            return fail(
              422,
              "clone_config_failed",
              "the repository was cloned, but git could not record how its agents sign in",
            );
          }
        }
      }
      // The add that follows keeps this checkout up to date with origin: the node made it, nobody works in it by hand.
      await markCloned(options.base, cloned).catch(() => undefined);
      return {
        ok: true,
        path: cloned,
        url,
        ...(tokenEnv === undefined ? {} : { secret: tokenEnv }),
      };
    },

    async nodeSettings() {
      const read = await registry();
      if (!read.ok) return read;
      return { ok: true, settings: await nodeSettingsOf(read.registry) };
    },

    async setNodeSettings(patch) {
      const parsed = nodeSettingsSchema.safeParse(patch);
      if (!parsed.success) {
        return fail(400, "bad_request", "give the folder for clones as projects_folder, or null");
      }
      const folder = parsed.data.projects_folder?.trim();
      if (folder !== undefined) {
        const problem = projectsFolderProblem(folder) ?? syntaxProblem(folder);
        if (problem !== undefined) return fail(422, "path_not_usable", problem);
      }
      try {
        const written = await setProjectsFolder(options.base, folder === "" ? undefined : folder);
        return { ok: true, settings: await nodeSettingsOf(written) };
      } catch (error) {
        return registryRefusal(error, undefined);
      }
    },

    async github() {
      if (!options.github) return NO_GITHUB;
      return { ok: true, github: await options.github.view() };
    },

    async connectGitHub(by) {
      if (!options.github) return NO_GITHUB;
      return options.github.connect(by);
    },

    async disconnectGitHub() {
      if (!options.github) return NO_GITHUB;
      return options.github.disconnect();
    },

    async githubRepos() {
      if (!options.github) return NO_GITHUB;
      return options.github.repos();
    },

    async remove(id) {
      try {
        await removeProject(options.base, id);
      } catch (error) {
        return registryRefusal(error, undefined);
      }
      return { ok: true };
    },

    async planDelete(id) {
      const read = await registry();
      if (!read.ok) return read;
      const entry = read.registry.projects.find((project) => project.id === id);
      if (entry === undefined) return unknownProject();
      const others = read.registry.projects.filter((project) => project.id !== id);
      return planFor(id, entry.path, others);
    },

    async deleteFiles(plan) {
      // The project left the registry by now: every project still in it, one added again under this id too, is another.
      const read = await registry();
      if (!read.ok) return read;
      const again = await planFor(plan.id, plan.root, read.registry.projects);
      if (!again.ok) return again;
      const deleted: string[] = [];
      for (const path of [...again.plan.worktrees, again.plan.root]) {
        try {
          await fs.removeTree(path);
        } catch {
          const done = deleted.length === 0 ? "nothing was" : `${deleted.join(", ")} were`;
          return fail(
            500,
            "delete_failed",
            `${path} could not be deleted, or only in part (the node may not write there); ${done} deleted before it`,
          );
        }
        deleted.push(path);
      }
      return { ok: true, deleted };
    },

    async has(id) {
      const read = await registry();
      if (!read.ok) return read;
      return { ok: true, known: read.registry.projects.some((entry) => entry.id === id) };
    },

    async settings(id) {
      const found = await homeOf(id);
      if (!found.ok) return found;
      try {
        return {
          ok: true,
          ...(await viewOfSettings(found.home, await readProjectSettings(found.home))),
        };
      } catch (error) {
        return settingsRefusal(error);
      }
    },

    async setSettings(id, patch) {
      const parsed = settingsPatchSchema.safeParse(patch);
      if (!parsed.success) {
        return fail(
          400,
          "bad_request",
          `only tasks.store (home or project), tasks.sources, tasks.default_create, agents.max, agents.max_runs, agents.max_parallel (1 to 64; max may be null), pipelines.store (home or project, with bring to copy the pipelines over), repositories (each name with its default_branch), sync.enabled and sync.interval_s (${SYNC_INTERVAL_MIN_S} to ${SYNC_INTERVAL_MAX_S}) and serve.start (rules of pipeline, engine and match) can be set here`,
        );
      }
      const found = await homeOf(id);
      if (!found.ok) return found;
      const { home } = found;
      try {
        const current = await readProjectSettings(home);
        const change = parsed.data.tasks ?? {};
        const limits = parsed.data.agents ?? {};
        const max = limits.max === undefined ? current.agents.max : (limits.max ?? undefined);
        // Who the project is is the machine's; of its repositories the person sets only the branch work starts from.
        const branches = parsed.data.repositories ?? [];
        const project = current.project;
        if (branches.length > 0 && project === undefined) {
          return fail(422, "settings_invalid", "the project has no repositories yet");
        }
        for (const b of branches) {
          if (!project?.repositories.some((r) => r.name === b.name)) {
            return fail(
              422,
              "settings_invalid",
              `repositories: the project has no repository "${b.name}"`,
            );
          }
        }
        const next: ProjectSettings = parseProjectSettings({
          version: current.version,
          ...(project === undefined
            ? {}
            : {
                project: {
                  ...project,
                  repositories: project.repositories.map((r) => {
                    const given = branches.find((b) => b.name === r.name);
                    return given === undefined ? r : { ...r, default_branch: given.default_branch };
                  }),
                },
              }),
          tasks: {
            store: change.store ?? current.tasks.store,
            // The policies of a source are not changed here (`POST …/sources/{source}/policies` does): what the
            // settings hold of them stays as it was, so a trust that pins them is not broken by a change of another key.
            sources:
              change.sources?.map((given) => {
                const was = current.tasks.sources.find((s) => s.kind === given.kind);
                return was === undefined
                  ? given
                  : { ...given, create: was.create, transition: was.transition };
              }) ?? current.tasks.sources,
            default_create: change.default_create ?? current.tasks.default_create,
          },
          agents: {
            ...(max === undefined ? {} : { max }),
            max_runs: limits.max_runs ?? current.agents.max_runs,
            max_parallel: limits.max_parallel ?? current.agents.max_parallel,
          },
          ...((parsed.data.pipelines?.store ?? current.pipelines.store) === undefined
            ? {}
            : { pipelines: { store: parsed.data.pipelines?.store ?? current.pipelines.store } }),
          sync: {
            enabled: parsed.data.sync?.enabled ?? current.sync.enabled,
            interval_s: parsed.data.sync?.interval_s ?? current.sync.interval_s,
          },
          // The grants of connectors are changed by their own calls; a save of the rest keeps them.
          ...(current.connectors === undefined ? {} : { connectors: current.connectors }),
        });
        // Checked as the tracker reads it: a kind this node does not know, or a block it refuses, is not written.
        const kinds = createTaskRegistry(taskStoreRoot(home, next));
        for (const source of next.tasks.sources) {
          // A plugin's source is checked by the plugin layer (its manifest, its options, its trust), not here.
          if (source.kind.startsWith("plugin:") && source.from !== undefined) continue;
          try {
            await kinds.create(source.kind, {
              options: source.options,
              ...(source.prefix === undefined ? {} : { prefix: source.prefix }),
              clock: now,
              random: Math.random,
            });
          } catch (error) {
            if (!(error instanceof KodelError)) throw error;
            throw new KodelError(error.code, `tasks.sources (${source.name}): ${error.message}`);
          }
        }
        const before = await pipelinePlace(home.root, { home });
        const rules = parsed.data.serve?.start;
        if (rules !== undefined) {
          const refused = await serveStartProblem(home, before, next, rules);
          if (refused !== undefined) return refused;
          await writeServeStart(home.folder, rules);
        }
        const written = await writeProjectSettings(home, next);
        // At the person's word, the pipelines of the place left are copied into the new one when it has none.
        const to = parsed.data.pipelines?.store;
        if (parsed.data.pipelines?.bring === true && to !== undefined && to !== before.store) {
          await bringPipelines(
            before.store === "home" ? before.homeDir : before.projectDir,
            to === "home" ? before.homeDir : before.projectDir,
          );
        }
        return { ok: true, ...(await viewOfSettings(home, written)) };
      } catch (error) {
        return settingsRefusal(error);
      }
    },
  };

  type Planned = { ok: true; plan: FilesPlan } | AdminFailure;

  /** The guards of a delete (`docs/web.md`, "Remove a project and its files"), on the folder and on each worktree. */
  async function planFor(id: string, root: string, others: RegistryEntry[]): Promise<Planned> {
    const folder = await deleteProblem(root, others, "folder");
    if (folder !== undefined) return folder;
    const real = await realOrSelf(root);
    const listed = await outsideWorktrees(real);
    if (!listed.ok) return listed;
    for (const worktree of listed.worktrees) {
      const problem = await deleteProblem(worktree, others, "worktree");
      if (problem !== undefined) return problem;
    }
    const agents = await agentsOf(real);
    if (agents !== undefined) return agents;
    return { ok: true, plan: { id, root: real, worktrees: listed.worktrees } };
  }

  /** Why the folder at `path` may not be deleted, if it may not. `others`: the registered projects it must not touch. */
  async function deleteProblem(
    path: string,
    others: RegistryEntry[],
    what: "folder" | "worktree",
  ): Promise<AdminFailure | undefined> {
    const named = what === "folder" ? `the project's folder ${path}` : `the worktree ${path}`;
    let info: FileInfo | undefined;
    try {
      info = await exists(path);
    } catch (error) {
      return fail(422, "path_unreadable", unreadable(error) ?? `${named} cannot be read`);
    }
    if (info === undefined) {
      return fail(
        409,
        "folder_missing",
        `${named} is not there; remove the project without deleting files`,
      );
    }
    if (info.isSymbolicLink()) {
      return fail(
        422,
        "path_is_symlink",
        `${named} is a symbolic link; only a real folder is deleted`,
      );
    }
    if (!info.isDirectory()) return fail(422, "not_a_folder", `${named} is not a folder`);
    const real = await realOrSelf(path);
    if (real !== paths.resolve(path)) {
      return fail(
        422,
        "path_is_symlink",
        `a folder above ${named} is a symbolic link; only a folder at its real path is deleted`,
      );
    }
    const homeReal = await realOrSelf(home());
    if (paths.dirname(real) === real || isInside(real, homeReal)) {
      return fail(
        422,
        "path_protected",
        `${named} is the root of the file system, the home folder or a folder above it; it is never deleted`,
      );
    }
    for (const base of await stateBases()) {
      if (isInside(base, real) || isInside(real, base)) {
        return fail(
          422,
          "path_in_state_base",
          `${named} is where the node keeps its own state, or holds it; it is never deleted`,
        );
      }
    }
    try {
      if ((await exists(join(real, ".git"))) === undefined) {
        return fail(422, "not_a_checkout", `${named} has no .git; only a git checkout is deleted`);
      }
    } catch (error) {
      return fail(422, "path_unreadable", unreadable(error) ?? `${named} cannot be read`);
    }
    for (const other of others) {
      const theirs = await realOrSelf(other.path);
      if (isInside(real, theirs)) {
        return fail(
          409,
          "holds_project",
          `${named} holds the registered project ${other.id}; remove that one first`,
        );
      }
      if (isInside(theirs, real)) {
        return fail(
          409,
          "holds_project",
          `${named} is inside the registered project ${other.id}; it is not deleted`,
        );
      }
    }
    return undefined;
  }

  /**
   * The worktrees kodel made for the runs and sessions of the repository at `root` that lie outside it: linked ones on
   * a branch `kodel/<name>` in a folder `<name>`. None when `root` is itself a linked worktree (its `.git` is a file):
   * the repository, and the worktrees made from it, are another checkout's.
   */
  async function outsideWorktrees(
    root: string,
  ): Promise<{ ok: true; worktrees: string[] } | AdminFailure> {
    const unknown = fail(
      422,
      "worktrees_unknown",
      "git could not list the worktrees of the project, so the node cannot tell what to delete with it",
    );
    let own: FileInfo | undefined;
    try {
      own = await exists(join(root, ".git"));
    } catch {
      return unknown;
    }
    if (own === undefined || !own.isDirectory()) return { ok: true, worktrees: [] };
    const answer = await runGit(["worktree", "list", "--porcelain"], root, gitTimeoutMs);
    if (answer.kind !== "exit" || answer.code !== 0) return unknown;
    const worktrees: string[] = [];
    // The first block is the main checkout, the folder itself.
    for (const block of answer.stdout.split(/\n\s*\n/).slice(1)) {
      const lines = block.split("\n");
      const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
      const branch = lines.find((l) => l.startsWith("branch "))?.slice("branch ".length);
      if (path === undefined || branch === undefined || !paths.isAbsolute(path)) continue;
      if (!branch.startsWith(KODEL_BRANCH)) continue;
      const name = branch.slice(KODEL_BRANCH.length);
      if (name === "" || paths.basename(path) !== name) continue;
      if (isInside(root, await realOrSelf(path))) continue;
      try {
        // A worktree whose folder is already gone has nothing to delete.
        if ((await exists(path)) === undefined) continue;
      } catch {
        return unknown;
      }
      if (!worktrees.includes(path)) worktrees.push(path);
    }
    return { ok: true, worktrees };
  }

  /** A refusal while an agent of the project is at work, or while the node cannot tell. */
  async function agentsOf(root: string): Promise<AdminFailure | undefined> {
    const cannot = fail(
      409,
      "agents_unknown",
      "the node cannot tell whether agents of the project are at work, so it deletes nothing",
    );
    if (options.agentsAtWork === undefined) return cannot;
    let found: AgentsAtWork;
    try {
      found = await options.agentsAtWork(root);
    } catch {
      return cannot;
    }
    if (found.names.length > 0) {
      return fail(
        409,
        "agents_at_work",
        `agents of the project are at work (${found.names.join(", ")}); stop them or let them finish, then try again`,
      );
    }
    if (found.unreadable > 0) {
      return fail(
        409,
        "agents_unknown",
        "a record of the project's agents cannot be read (kodel agent ls), so the node cannot tell that none is at work",
      );
    }
    return undefined;
  }

  type HomeFound = { ok: true; home: Awaited<ReturnType<typeof projectHome>> } | AdminFailure;

  /** The folder of a registered project's settings, under the node's own state base. */
  async function homeOf(id: string): Promise<HomeFound> {
    const read = await registry();
    if (!read.ok) return read;
    const entry = read.registry.projects.find((project) => project.id === id);
    if (entry === undefined) return unknownProject();
    try {
      return {
        ok: true,
        home: await projectHome(entry.path, { ...environment, KODEL_STATE_DIR: options.base }),
      };
    } catch (error) {
      return settingsRefusal(error);
    }
  }

  async function viewOfSettings(
    home: Awaited<ReturnType<typeof projectHome>>,
    settings: ProjectSettings,
  ): Promise<ProjectSettingsView> {
    const folder = join(taskStoreRoot(home, settings), "tasks");
    const homeDir = options.home ?? homedir();
    const tilde = (path: string) =>
      homeDir !== "" && path.startsWith(`${homeDir}${paths.sep}`)
        ? `~${path.slice(homeDir.length)}`
        : path;
    const place = await pipelinePlace(home.root, { home });
    const stems = async (dir: string) =>
      (await readdir(dir).catch(() => [] as string[]))
        .filter((n) => n.endsWith(".yaml") || n.endsWith(".yml"))
        .map((n) => n.replace(/\.ya?ml$/, ""))
        .sort();
    // Who may create and move tasks is the node's record (`plugins/policies.ts`), the settings only its first value.
    const kept = await readSourcePolicies(
      options.base,
      paths.relative(options.base, home.folder).split(paths.sep).join("/"),
    ).catch(() => undefined);
    const tasks = {
      ...settings.tasks,
      sources: settings.tasks.sources.map((source) => {
        const node = kept?.sources[source.kind];
        return {
          ...source,
          create: node?.create ?? source.create,
          transition: node?.transition ?? source.transition,
        };
      }),
    };
    return {
      settings: {
        tasks,
        agents: settings.agents,
        pipelines: { store: place.store, chosen: place.chosen },
        sync: settings.sync,
        serve: await readServeStart(home.folder).then(
          (start) => (start === undefined ? {} : { start }),
          (error: unknown) => ({
            problem: redactText(error instanceof Error ? error.message : String(error)),
          }),
        ),
      },
      folder: tilde(home.root),
      tasks_folder: tilde(folder),
      pipelines: {
        folder: tilde(place.dir),
        in_project: await stems(place.projectDir),
        on_machine: await stems(place.homeDir),
      },
      adapters: createTaskRegistry(home.folder).kinds(),
    };
  }

  /**
   * Why the window may not write these `serve.start` rules: a project whose config is not the node's own (it would be a
   * file of the checkout), a pipeline the project does not have, a source it does not keep.
   */
  async function serveStartProblem(
    home: Awaited<ReturnType<typeof projectHome>>,
    place: Awaited<ReturnType<typeof pipelinePlace>>,
    next: ProjectSettings,
    rules: ServeStartRule[] | null,
  ): Promise<AdminFailure | undefined> {
    if (
      !isInside(await realOrSelf(join(options.base, "projects")), await realOrSelf(home.folder))
    ) {
      return fail(
        409,
        "config_in_checkout",
        "the serve block of this project is in its checkout's .kodel/config.yaml: change it there",
      );
    }
    const pipelines = new Set(
      (await readdir(place.dir).catch(() => [] as string[]))
        .filter((n) => n.endsWith(".yaml") || n.endsWith(".yml"))
        .map((n) => n.replace(/\.ya?ml$/, "")),
    );
    const sources = new Set(next.tasks.sources.map((s) => s.name));
    for (const [n, rule] of (rules ?? []).entries()) {
      if (!pipelines.has(rule.pipeline)) {
        return fail(
          422,
          "settings_invalid",
          `serve.start.${n}: the project has no pipeline "${rule.pipeline}"`,
        );
      }
      const unknown = rule.match?.source?.find((name) => !sources.has(name));
      if (unknown !== undefined) {
        return fail(
          422,
          "settings_invalid",
          `serve.start.${n}.match.source: the project has no task source "${unknown}"`,
        );
      }
    }
    return undefined;
  }

  /** A refusal of the settings in kodel's words (a CONFIG_INVALID names the file and the key, nothing else). */
  function settingsRefusal(error: unknown): AdminFailure {
    if (error instanceof KodelError) {
      return fail(422, "settings_invalid", redactText(error.message));
    }
    return fail(
      422,
      "settings_unusable",
      "the settings cannot be read or written here (the folder may be read-only or full)",
    );
  }
}

/** The folders the node cloned and no add has taken yet (`clone` then `add`, the window's two calls). */
const clonedFile = (base: string) => join(base, "web", "cloned.json");
const CLONED_KEPT = 64;

async function readCloned(base: string): Promise<string[]> {
  try {
    const raw: unknown = JSON.parse(await readFile(clonedFile(base), "utf8"));
    return Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

async function writeCloned(base: string, list: string[]): Promise<void> {
  await mkdir(join(base, "web"), { recursive: true, mode: 0o700 });
  await writeFile(clonedFile(base), JSON.stringify(list.slice(-CLONED_KEPT)), { mode: 0o600 });
}

async function markCloned(base: string, path: string): Promise<void> {
  const real = await realPath(path).catch(() => path);
  const list = (await readCloned(base)).filter((p) => p !== real);
  await writeCloned(base, [...list, real]);
}

/** Whether the node cloned `path`; it is taken off the list, so only the first add of it counts. */
async function takeCloned(base: string, path: string): Promise<boolean> {
  const real = await realPath(path).catch(() => path);
  const list = await readCloned(base);
  if (!list.includes(real)) return false;
  await writeCloned(
    base,
    list.filter((p) => p !== real),
  );
  return true;
}
