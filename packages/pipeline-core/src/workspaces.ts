/**
 * The working copies a manager reads and runs commands in (TASK-WSPC): the project's main checkout, the worktree of a
 * run and the worktree of a session started by hand or by a manager. Three adapters stand behind the manager's tools:
 * the files of a workspace, its git, and the commands run in it. The local ones read the person's disk
 * (`@kodel-ai/local`); a server can put its own runners behind the same interfaces. Pure: ids, limits, the rules a
 * path must pass and the shapes the adapters answer with. Nothing here touches a file, a process or a clock.
 */
import { KodelError } from "./errors";
import { SESSION_WID_PATTERN } from "./manager-view";
import { UUID_PATTERN } from "./project";
import { RUN_ID_PATTERN } from "./run-id";

/**
 * `main`, `run:<run id>`, `session:<wid>`, or `ws:<id>`: the node's record of the folder (TASK-WS), another name of the
 * run's or the session's copy it was made for.
 */
export type WorkspaceRef =
  | { kind: "main" }
  | { kind: "run"; runId: string }
  | { kind: "session"; wid: string }
  | { kind: "ws"; id: string };

export const WORKSPACE_ID_HINT =
  "a workspace is `main` (the main checkout), `run:<run id>`, `session:<wid>` or `ws:<id>`, as manager_workspaces lists them";

/** The workspace an id names; `INVALID_ARGUMENTS` for anything else. */
export function parseWorkspaceId(id: string): WorkspaceRef {
  if (id === "main") return { kind: "main" };
  if (id.startsWith("run:") && RUN_ID_PATTERN.test(id.slice(4))) {
    return { kind: "run", runId: id.slice(4) };
  }
  if (id.startsWith("session:") && SESSION_WID_PATTERN.test(id.slice(8))) {
    return { kind: "session", wid: id.slice(8) };
  }
  if (id.startsWith("ws:") && UUID_PATTERN.test(id.slice(3))) {
    return { kind: "ws", id: id.slice(3) };
  }
  throw new KodelError(
    "INVALID_ARGUMENTS",
    `"${id.slice(0, 80)}" is not a workspace: ${WORKSPACE_ID_HINT}`,
  );
}

export const workspaceIdOf = (ref: WorkspaceRef): string =>
  ref.kind === "main"
    ? "main"
    : ref.kind === "run"
      ? `run:${ref.runId}`
      : ref.kind === "session"
        ? `session:${ref.wid}`
        : `ws:${ref.id}`;

export const WORKSPACE_LIMITS = {
  /** Paths in one listing. */
  files: { default: 200, max: 2_000 },
  /** Lines of one read. */
  readLines: { default: 400, max: 2_000 },
  /** The most text one read returns, in bytes, before redaction. */
  readBytes: 256 * 1024,
  /** A file larger than this is not read at all. */
  fileBytes: 8 * 1024 * 1024,
  /** Matches of one search. */
  matches: { default: 100, max: 500 },
  /** The longest line of a match that is returned, in characters. */
  matchChars: 400,
  /** The longest pattern of a search, in characters. */
  pattern: 500,
  /** Commits of one log. */
  commits: { default: 30, max: 200 },
  /** The most text of a diff or a commit, in bytes. */
  diffBytes: 256 * 1024,
  /** A path or a glob, in characters. */
  path: 1_000,
  /** A ref or a commit, in characters. */
  ref: 200,
  /** Seconds a command may run: the default and the most. */
  timeoutS: { default: 120, max: 1_800 },
  /** The end of a command's output that is kept, in bytes. */
  outputBytes: 64 * 1024,
  /** The longest command `manager_exec` takes, in characters. */
  command: 4_000,
} as const;

/**
 * The files no read, listing, search or diff of a workspace returns: git's own folder and the places secrets are
 * kept. Globs in the dialect of `globToRegExp`, matched against the path from the workspace's root.
 */
export const SECRET_PATH_GLOBS: readonly string[] = [
  ".git",
  ".git/**",
  "**/.git",
  "**/.git/**",
  "**/.env",
  "**/.env.*",
  "**/.envrc",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/*.jks",
  "**/*.keystore",
  "**/*.kdbx",
  "**/id_rsa*",
  "**/id_dsa*",
  "**/id_ecdsa*",
  "**/id_ed25519*",
  "**/.npmrc",
  "**/.pypirc",
  "**/.netrc",
  "**/.pgpass",
  "**/.ssh/**",
  "**/.aws/**",
  "**/.docker/config.json",
  "**/.dockercfg",
  "**/.git-credentials",
  "**/.kube/**",
  "**/.gnupg/**",
  "**/*.env",
  "**/*.tfstate",
  "**/*.tfstate.*",
  "**/secrets.*",
  "**/credentials",
  "**/credentials.*",
];

/** Whether a glob names a path under its own rules: `**` any number of folders, `*` and `?` within one, `{a,b}`. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  let i = 0;
  let braces = 0;
  while (i < glob.length) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` is zero or more folders; a trailing `**` is anything.
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
        continue;
      }
      out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "{") {
      braces += 1;
      out += "(?:";
    } else if (c === "}" && braces > 0) {
      braces -= 1;
      out += ")";
    } else if (c === "," && braces > 0) out += "|";
    else out += /[.+^$()|[\]\\]/.test(c) ? `\\${c}` : c;
    i += 1;
  }
  // No case folding: a workspace's files are matched as git names them.
  return new RegExp(`^${out}$`);
}

const SECRET_PATTERNS = SECRET_PATH_GLOBS.map(globToRegExp);

/** Why a path (relative to the workspace's root, `/`-separated) is not returned, or nothing. */
export function secretPathReason(path: string): string | undefined {
  const clean = path.replace(/^\.\/+/, "");
  if (SECRET_PATTERNS.some((pattern) => pattern.test(clean))) {
    return `${clean} is not read here: git's own folder and files that hold secrets (.env, keys, certificates, credentials) are refused`;
  }
  return undefined;
}

/**
 * A path an argument names, as the adapters take it: relative, `/`-separated, with no `..` that leaves the root.
 * The adapter still resolves it on the disk (links included) and refuses what lands outside.
 */
export function workspacePath(raw: string | undefined): string {
  if (raw === undefined) return "";
  const text = raw.replace(/\\/g, "/").trim();
  if (text.includes("\0"))
    throw new KodelError("PATH_REFUSED", "a path cannot hold a NUL character");
  if (text.startsWith("/") || /^[A-Za-z]:/.test(text)) {
    throw new KodelError(
      "PATH_REFUSED",
      `${text.slice(0, 200)}: give a path relative to the workspace's root`,
    );
  }
  const parts: string[] = [];
  for (const part of text.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) {
        throw new KodelError("PATH_REFUSED", `${text.slice(0, 200)} leaves the workspace`);
      }
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

/** A git ref or commit an argument names: no option, no range, no path. */
export function checkRef(raw: string, what: string): string {
  if (
    raw.length === 0 ||
    raw.length > WORKSPACE_LIMITS.ref ||
    raw.startsWith("-") ||
    raw.includes("..") ||
    !/^[A-Za-z0-9._/@^~{}-]+$/.test(raw)
  ) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${what} "${raw.slice(0, 80)}" is not a ref: a branch, a tag, a commit, or one of them with ~N or ^`,
    );
  }
  return raw;
}

/** One workspace as `manager_workspaces` lists it. */
export interface WorkspaceRow {
  id: string;
  kind: WorkspaceRef["kind"];
  /** The branch checked out; absent when detached or not a repository. */
  branch?: string;
  /** What the workspace is compared with: a branch (`main`) or an upstream. */
  base?: string;
  ahead?: number;
  behind?: number;
  /** Whether it has changes not committed (untracked files included). */
  dirty?: boolean;
  /** The task of its run or session, when it has one. */
  task?: string;
  /** The node's record of the folder (`ws:<id>` names it too), when the node made it. */
  workspace?: string;
  /** The status of its run, or the state of its session. */
  state?: string;
  /** Why the rest could not be told (the folder is gone, git failed). */
  problem?: string;
}

export interface FileListInput {
  /** A folder, relative to the root; the root without it. */
  path: string;
  glob?: string;
  limit: number;
}

export interface FileListData {
  files: string[];
  /** More paths matched than `limit`. */
  truncated: boolean;
  /** Paths left out because they are secret files. */
  hidden: number;
  /** Whether `.gitignore` was honoured (a folder outside git has none). */
  gitignore: boolean;
}

export interface FileReadInput {
  path: string;
  /** The first line, from 1. */
  from: number;
  lines: number;
}

export type FileReadData =
  | {
      kind: "text";
      path: string;
      from: number;
      /** The last line returned (`from - 1` when none). */
      to: number;
      total_lines: number;
      text: string;
      /** The bytes cap cut the range short. */
      truncated: boolean;
      bytes: number;
    }
  | { kind: "binary"; path: string; bytes: number }
  | { kind: "too_large"; path: string; bytes: number };

export interface FileSearchInput {
  pattern: string;
  /** A regular expression (POSIX extended, as `git grep -E`) instead of plain text. */
  regex: boolean;
  ignoreCase: boolean;
  path: string;
  glob?: string;
  limit: number;
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface FileSearchData {
  matches: SearchMatch[];
  truncated: boolean;
  hidden: number;
}

/** The files of the workspaces of a project. Paths are checked again by the adapter: inside the root, links resolved. */
export interface WorkspaceFiles {
  workspaces(): Promise<WorkspaceRow[]>;
  list(workspace: WorkspaceRef, input: FileListInput): Promise<FileListData>;
  read(workspace: WorkspaceRef, input: FileReadInput): Promise<FileReadData>;
  search(workspace: WorkspaceRef, input: FileSearchInput): Promise<FileSearchData>;
}

export interface CommitRow {
  sha: string;
  author: string;
  date: string;
  subject: string;
}

export interface GitLogData {
  ref: string;
  commits: CommitRow[];
  truncated: boolean;
}

/**
 * The repository a git read is about: in a workspace of several repositories (TASK-WS) one of its clones, by name;
 * left out for a working copy of one repository.
 */
export interface GitRepoInput {
  repo?: string;
}

export type GitDiffInput = GitRepoInput &
  (
    | { against: "base"; path: string }
    | { against: "uncommitted"; path: string }
    | { against: "refs"; from: string; to?: string; path: string }
  );

export interface DiffFileRow {
  path: string;
  added?: number;
  removed?: number;
  binary?: boolean;
}

export interface GitDiffData {
  /** What was compared, in words git understands (`<base>...` or `HEAD`). */
  compared: string;
  files: DiffFileRow[];
  /** Files changed and not yet known to git, for `uncommitted` and `base`. */
  untracked?: string[];
  diff: string;
  truncated: boolean;
}

export interface GitShowData {
  sha: string;
  author: string;
  date: string;
  message: string;
  files: DiffFileRow[];
  diff: string;
  truncated: boolean;
}

/** The git of a workspace: reads only. */
export interface WorkspaceGit {
  log(
    workspace: WorkspaceRef,
    input: GitRepoInput & { ref?: string; limit: number },
  ): Promise<GitLogData>;
  diff(workspace: WorkspaceRef, input: GitDiffInput): Promise<GitDiffData>;
  show(workspace: WorkspaceRef, input: GitRepoInput & { commit: string }): Promise<GitShowData>;
}

export interface ExecInput {
  /** A shell command line, run by the platform's shell in the workspace's root. */
  command: string;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
}

export interface ExecData {
  exit: number;
  timedOut: boolean;
  aborted: boolean;
  /** The end of stdout and stderr together, redacted by the adapter as it cuts. */
  output: string;
  truncated: boolean;
  durationMs: number;
}

/** Commands in a workspace: no stdin, the engine's own variables left out of the environment. */
export interface WorkspaceExec {
  run(workspace: WorkspaceRef, input: ExecInput): Promise<ExecData>;
}

/** What one command of a manager leaves behind: a line of the audit and, in a run's worktree, an event of its journal. */
export interface ManagerCommandRecord {
  workspace: string;
  /** `named`: one of the project's `commands`; `exec`: a command line of the manager's own. */
  kind: "named" | "exec";
  /** The name of a named command. */
  name?: string;
  command: string;
  exit: number;
  timedOut: boolean;
  durationMs: number;
}

/** The project's named commands as committed (`commands` of the config at `HEAD`), or why there are none. */
export interface CommittedCommands {
  commands: Record<string, string>;
  /** Why the list is empty for a reason other than none being written down. */
  note?: string;
}

/** The name of a command of the config: what `commands` takes as a key. */
export const COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
