/**
 * The projects of this machine as the node's page and the desktop window change them (`docs/web.md`,
 * "Projects of this machine"): `kodel project add|rm|serve` and `kodel agent doctor` as calls, an add that
 * prepares an empty folder (`git init`, the basic config of `kodel init --yes`), a check that writes
 * nothing, and the one edit of a person's config the node makes, `tasks.enabled` (`docs/daemon.md`).
 * Who may call is the handler's business; this module answers with the status and code it refuses with.
 */
import { execFile } from "node:child_process";
import { chmod, lstat, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import {
  addProject,
  CONFIG_FILE,
  canonicalRoot,
  DATA_DIR,
  editTasksEnabled as editTasksEnabledReal,
  hasMarker,
  loadConfig,
  localRegistry,
  locateProject,
  type ProjectConfig,
  parseConfigText,
  readRegistry,
  realPath,
  removeProject,
  resolveBase,
  SAFE_CONFIG,
  setProjectServe,
  type TasksEdit,
} from "@kodel-ai/local";
import type {
  EngineView,
  ProjectCheck,
  ProjectSettings,
  ProjectView,
  SettingsWarning,
} from "@kodel-ai/node-client";
import { KodelError, parsePipeline, redactText } from "@kodel-ai/pipeline-core";
import {
  defaultProjectId,
  PROJECT_ID_PATTERN,
  type Registry,
  type RegistryEntry,
} from "@kodel-ai/pipeline-core/node";
import { z } from "zod";
import { type ProbeOptions, probeEngines as probeEnginesReal } from "../engine-probe";
import { type BasicConfigOptions, writeBasicConfig as writeBasicConfigReal } from "../init/basic";
import type { AdminFailure, NodeAdmin } from "../web/admin";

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
  /** Creates the file exclusively (`wx`). */
  writeNew(path: string, data: Uint8Array, mode: number): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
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
  /** Called by `settings` after the file was read again and before the rename; for tests of a race. */
  beforeRename?: (file: string) => Promise<void>;
  /** Called by `add` after every check that needs no write, before anything is written; for tests of a race. */
  afterChecks?: (root: string) => Promise<void>;
  probe?: (options: ProbeOptions) => Promise<EngineView[]>;
  writeBasicConfig?: (root: string, options: BasicConfigOptions) => Promise<{ created: boolean }>;
  editTasksEnabled?: (bytes: Uint8Array, on: boolean) => TasksEdit;
  parseConfig?: (text: string) => ProjectConfig;
  now?: () => number;
  /** The random part of a temp file's name; for tests. */
  random?: () => string;
}

const MAX_PATH = 4096;
const GIT_TIMEOUT_MS = 10_000;
const CLONE_TIMEOUT_MS = 110_000;
const MAX_URL = 2048;
/** The name of the folder a clone makes: one plain segment. */
const FOLDER_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
/** A temp file of a settings edit older than this was left by a crash and is removed. */
const STALE_TEMP_MS = 60 * 60 * 1000;
export const SETTINGS_TEMP_PREFIX = `.${CONFIG_FILE}.kodel-tmp-`;

/** What in `.kodel` is history: a config that moves it to the home folder would hide it (`docs/history.md`). */
const HISTORY_ENTRIES = ["runs", "proposals", "tasks", "sessions.jsonl"];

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
  readFile: (path) => readFile(path),
  writeNew: (path, data, mode) => writeFile(path, data, { flag: "wx", mode }),
  chmod: (path, mode) => chmod(path, mode),
  rename: (from, to) => rename(from, to),
  unlink: (path) => unlink(path),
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

const settingsSchema = z.object({ tasks: z.boolean() }).strict();

const addSchema = z
  .object({ path: z.string(), serve: z.boolean().optional(), id: z.string().optional() })
  .strict();

const cloneSchema = z
  .object({ url: z.string(), path: z.string(), name: z.string().optional() })
  .strict();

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
        "git could not sign in to the repository: the node asks for no password, so set up access for git on this machine (a credential helper, or an SSH key in the agent) and try again",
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
  const fs: AdminFs = { ...realFs, ...options.fs };
  const runGit = options.git ?? gitRunner(environment);
  const gitTimeoutMs = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const probe = options.probe ?? probeEnginesReal;
  const writeBasicConfig = options.writeBasicConfig ?? writeBasicConfigReal;
  const editTasksEnabled = options.editTasksEnabled ?? editTasksEnabledReal;
  const parseConfig = options.parseConfig ?? parseConfigText;
  const now = options.now ?? Date.now;
  const random = options.random ?? (() => Math.random().toString(36).slice(2, 10));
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

  /** The syntax of a path as the person typed it: absolute, short, nothing a shell or a network share would read. */
  function syntaxProblem(given: string): string | undefined {
    if (given === "") return "the path is empty";
    if (given.length > MAX_PATH) return `the path is longer than ${MAX_PATH} characters`;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
    if (/[\u0000-\u001f\u007f]/.test(given)) return "the path has a control character in it";
    if (given.startsWith("~")) return "the path starts with ~: give the full path of the folder";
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
  async function usableFolder(given: string): Promise<Folder> {
    const syntax = syntaxProblem(given);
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
    const found = await locateProject(folder, { home });
    if (found === undefined) {
      // A linked worktree of a project whose config the main checkout has: the project is that checkout, and
      // writing a config here would register one folder and set up another.
      const canonical = await canonicalRoot(folder);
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

  async function hasHistory(root: string): Promise<boolean> {
    for (const name of HISTORY_ENTRIES) {
      try {
        if ((await exists(join(root, DATA_DIR, name))) !== undefined) return true;
      } catch {
        // Cannot tell: assume there is history, so a config is never written over it with storage moved.
        return true;
      }
    }
    return false;
  }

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

  async function configOf(root: string): Promise<ProjectConfig | undefined> {
    try {
      const file = join(root, DATA_DIR, CONFIG_FILE);
      if (!(await fs.lstat(file)).isFile()) return undefined;
      return parseConfig(Buffer.from(await fs.readFile(file)).toString("utf8"));
    } catch {
      return undefined;
    }
  }

  type RegistryRead = { ok: true; registry: Registry } | AdminFailure;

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
    state: "off",
    reason,
    serve: entry.serve === true,
  });

  async function homeProjectId(root: string): Promise<string | undefined> {
    try {
      const config = await loadConfig(join(root, DATA_DIR));
      return config.storage === "home" ? config.project_id : undefined;
    } catch {
      return undefined;
    }
  }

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
      if (kodel) {
        const config = await configOf(root);
        if (config !== undefined) check.tasks = config.tasks.enabled;
      }
      if (git.kind === "repository" && git.top !== folder.path) check.repo_root = git.top;
      const read = await registry();
      if (!read.ok) return read;
      const canonical = await canonicalRoot(root);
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
        check.init = {
          git: git.kind === "none",
          kodel: true,
          storage: (await hasHistory(root)) ? "project" : "home",
        };
      }
      return { ok: true, check };
    },

    async add(input) {
      const parsed = addSchema.safeParse(input);
      if (!parsed.success) {
        return fail(
          400,
          "bad_request",
          "give the folder as path, and serve and id only as the API says",
        );
      }
      const { path, serve, id: givenId } = parsed.data;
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

      const canonical = await canonicalRoot(root);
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
      if (rooted.kodel) {
        const projectId = await homeProjectId(root);
        if (projectId !== undefined) {
          for (const other of read.registry.projects) {
            if ((await homeProjectId(other.path)) === projectId) {
              return registryRefusal(
                new KodelError("INVALID_ARGUMENTS", "", undefined, { reason: "same_history" }),
                id,
              );
            }
          }
        }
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
      if (!rooted.kodel) {
        try {
          const storage = (await hasHistory(root)) ? "project" : "home";
          done.kodel = (await writeBasicConfig(root, { tasks: false, storage })).created;
        } catch {
          return fail(
            422,
            "init_failed",
            `${DATA_DIR}/${CONFIG_FILE} could not be written in this folder; nothing was registered`,
          );
        }
      }
      let entry: RegistryEntry;
      try {
        entry = await addProject(options.base, {
          root: canonical,
          id,
          ...(serve === undefined ? {} : { serve }),
        });
      } catch (error) {
        return registryRefusal(error, id);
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
      const { url, path, name: givenName } = parsed.data;
      const urlProblem = repositoryUrlProblem(url);
      if (urlProblem !== undefined) return fail(422, "bad_url", urlProblem);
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
      let parent: string;
      try {
        parent = await fs.realPath(paths.resolve(path));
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
        if ((await exists(target)) !== undefined) {
          return fail(
            409,
            "path_exists",
            `${name} already exists in this folder: choose another name`,
          );
        }
      } catch (error) {
        return fail(422, "path_not_usable", unreadable(error) ?? "the folder cannot be read");
      }
      const answer = await runGit(
        [
          "-c",
          "protocol.ext.allow=never",
          "-c",
          "protocol.file.allow=never",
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
      return { ok: true, path: await realOrSelf(target) };
    },

    async remove(id) {
      try {
        await removeProject(options.base, id);
      } catch (error) {
        return registryRefusal(error, undefined);
      }
      return { ok: true };
    },

    async serve(id, on) {
      try {
        const entry = await setProjectServe(options.base, id, on);
        return { ok: true, project: viewOf(entry, "the node has not looked at the change yet") };
      } catch (error) {
        return registryRefusal(error, undefined);
      }
    },

    async has(id) {
      const read = await registry();
      if (!read.ok) return read;
      return { ok: true, known: read.registry.projects.some((entry) => entry.id === id) };
    },

    async settings(id, patch) {
      const parsed = settingsSchema.safeParse(patch);
      if (!parsed.success) {
        return fail(400, "bad_request", "only tasks can be set here, as true or false");
      }
      const on = parsed.data.tasks;
      const read = await registry();
      if (!read.ok) return read;
      const entry = read.registry.projects.find((project) => project.id === id);
      if (entry === undefined) return unknownProject();

      const dataDir = join(entry.path, DATA_DIR);
      const file = join(dataDir, CONFIG_FILE);
      const unusable = (why: string) => fail(422, "config_unusable", why);
      try {
        const data = await exists(dataDir);
        if (data === undefined || !data.isDirectory()) {
          return unusable(`the project has no ${DATA_DIR} folder (or it is a link)`);
        }
        const config = await exists(file);
        if (config === undefined || !config.isFile()) {
          return unusable(`the project has no ${DATA_DIR}/${CONFIG_FILE} file (or it is a link)`);
        }
      } catch {
        return unusable(`the project's ${DATA_DIR}/${CONFIG_FILE} cannot be read`);
      }
      await removeStaleTemps(dataDir);

      let info: FileInfo;
      let before: Uint8Array;
      try {
        info = await fs.stat(file);
        before = await fs.readFile(file);
      } catch {
        return unusable(`the project's ${DATA_DIR}/${CONFIG_FILE} cannot be read`);
      }
      const edit = editTasksEnabled(before, on);
      if (!edit.ok) return unusable(`the config cannot be changed here: ${edit.reason}`);
      const warnings = on ? warningsOf(edit.config, entry) : [];
      const answer = {
        ok: true as const,
        settings: { tasks: on } satisfies ProjectSettings,
        warnings,
      };
      if (!edit.changed) return answer;

      const temp = join(dataDir, `${SETTINGS_TEMP_PREFIX}${process.pid}-${random()}`);
      const busy = () =>
        fail(
          409,
          "settings_busy",
          "the config was being changed at the same time; nothing was written, try again",
        );
      let written = false;
      try {
        const mode = info.mode & 0o777;
        await fs.writeNew(temp, edit.bytes, mode);
        written = true;
        await fs.chmod(temp, mode);
        let now: Uint8Array;
        try {
          const still = await fs.lstat(file);
          if (!still.isFile()) return busy();
          now = await fs.readFile(file);
        } catch {
          return busy();
        }
        if (!Buffer.from(now).equals(Buffer.from(before))) return busy();
        await options.beforeRename?.(file);
        try {
          await fs.rename(temp, file);
          written = false;
        } catch (error) {
          const code = errorCode(error);
          if (code === "EPERM" || code === "EBUSY" || code === "EACCES") return busy();
          throw error;
        }
      } catch {
        // The OS's own words carry the path: the person is told in kodel's.
        return unusable("the config cannot be written here (the folder may be read-only or full)");
      } finally {
        if (written) await fs.unlink(temp).catch(() => undefined);
      }
      return answer;
    },
  };

  /** The temp files a crashed edit left beside the config, an hour old or older. */
  async function removeStaleTemps(dataDir: string): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(dataDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith(SETTINGS_TEMP_PREFIX)) continue;
      const path = join(dataDir, name);
      try {
        const info = await fs.lstat(path);
        if (info.isFile() && now() - info.mtimeMs > STALE_TEMP_MS) await fs.unlink(path);
      } catch {
        // Gone already, or another edit's: either way not ours to report.
      }
    }
  }
}

/** AC-26: the person's settings that waited for the tracker and act once it is on. */
export function warningsOf(config: ProjectConfig, entry: RegistryEntry): SettingsWarning[] {
  const warnings: SettingsWarning[] = [];
  if (config.decisions.agent.start_task) {
    warnings.push({
      code: "manager_may_start_tasks",
      text: "decisions.agent.start_task is on in the config: a manager agent may now start tasks without kodel task approve",
    });
  }
  const anyApproval = config.serve.start.some((rule) => rule.match.approval === "any");
  if (entry.serve === true && config.serve.enabled && anyApproval) {
    warnings.push({
      code: "serve_may_start_tasks",
      text: "serve is on for this project and a serve.start rule takes any approval: the node may now start matching tasks in background agents without kodel task approve",
    });
  }
  return warnings;
}
