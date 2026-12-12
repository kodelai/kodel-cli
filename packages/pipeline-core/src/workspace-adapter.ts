/**
 * Where a run or a session works, as a person sees it (RWSP): the machine, the folder, and for each repository in it
 * the branch, what it started from and how far it went. The first part of the adapter a person reaches a working copy
 * through; its files, its history and a terminal in it come in later parts, each behind a capability, so that a
 * backend says what it lacks instead of failing. The local node implements it in `@kodel-ai/local`; Kodel Server can
 * put its runners behind the same shapes. Pure: shapes only.
 */
import type { WorkspaceRef } from "./workspaces";

/**
 * What a backend serves a person in one working copy. A part it does not serve is `false`: the page shows no button
 * for it. `terminal` is `shell` for a shell of its own in the folder, `engine` where only the agent's own terminal
 * can be opened (Kodel Server).
 */
export interface WorkspaceCapabilities {
  files: false | "read" | "edit";
  git: boolean;
  terminal: false | "shell" | "engine";
}

/** The machine a working copy is on, as the backend that serves it knows it. */
export interface WorkspaceMachine {
  /**
   * `checkout`: the project's own folder; `worktree`: a git worktree beside it; `folder`: a folder outside git;
   * `container` and `runner`: a backend's own placement (Kodel Server).
   */
  kind: "checkout" | "worktree" | "folder" | "container" | "runner";
  /** The host name of the machine. */
  host: string;
  /** The user the work runs as there. */
  user?: string;
  /** The system, in a few words (`darwin 24.5.0`). */
  os?: string;
  /** How the work is kept apart from the machine, where the backend knows (`docker`). */
  isolation?: string;
}

/** One repository of a working copy. */
export interface WorkspaceRepo {
  name: string;
  /** Its folder from the working copy's root; `""` when it is the root. */
  path: string;
  /** The branch checked out; null when the head is detached. */
  branch: string | null;
  /** The commit checked out, short. */
  head?: string;
  /** What it is compared with: a branch (or a commit) and the commit the work forked from. */
  base?: { ref: string; commit?: string };
  /** Commits on the branch past the base, and on the base past the fork. */
  ahead?: number;
  behind?: number;
  /** Files changed and not committed, untracked ones included. */
  uncommitted: number;
  /** The change from the base to the files as they are now, committed or not. */
  changes?: { files: number; added: number; removed: number };
  /** Why the rest could not be told (not a repository, git failed). */
  problem?: string;
}

/** Where a run or a session works. */
export interface WorkspacePlace {
  /** `run:<id>`, `session:<wid>` or `main` (a `ws:<id>` asked for answers as the copy it names). */
  id: string;
  kind: WorkspaceRef["kind"];
  machine: WorkspaceMachine;
  /** The folder, as the machine has it. */
  root: string;
  repos: WorkspaceRepo[];
  /** The working copy of another workspace this one works in: a session in the worktree of an open run. */
  shared?: string;
  /** The task of its run or session. */
  task?: string;
  /** The node's record of the folder (`ws:<id>`), when the node made it. */
  workspace?: string;
  /** The status of its run, or the state of its session. */
  state?: string;
  capabilities: WorkspaceCapabilities;
}

/** How a file stands to the base: modified, added, deleted, or new and unknown to git (`?`). */
export type ChangeCode = "M" | "A" | "D" | "?";

/** One entry of a folder. A folder's `change` says something under it changed. */
export interface TreeEntry {
  name: string;
  kind: "file" | "dir" | "link";
  /** Bytes, for a file. */
  size?: number;
  change?: ChangeCode;
}

/** One level of a folder, its folders first. */
export interface TreeData {
  /** The folder, from the root; `""` for the root. */
  path: string;
  entries: TreeEntry[];
  /** More entries than one answer holds. */
  truncated: boolean;
  /** Entries left out because they are secret files (`.env`, keys) or git's own folder. */
  hidden: number;
  /** Entries left out because git ignores them (`node_modules`). */
  ignored: number;
}

/** A file the work changed: from the fork to the files as they are, committed or not. */
export interface WorkspaceChange {
  path: string;
  code: ChangeCode;
  added?: number;
  removed?: number;
  binary?: boolean;
  /** Changed in the folder and not committed yet. */
  uncommitted: boolean;
}

export interface ChangesData {
  /** What the files are compared with: the fork from the base, or `HEAD` where there is no base. */
  against: string;
  files: WorkspaceChange[];
  truncated: boolean;
}

/** A commit of a working copy's branch. */
export interface CommitView {
  sha: string;
  short: string;
  subject: string;
  author: string;
  /** Milliseconds. */
  time: number;
  parents: string[];
  /** Made on the branch after it forked from the base: the work's own. */
  own: boolean;
}

export interface LogPage {
  commits: CommitView[];
  /** Older commits follow: ask again with `skip`. */
  more: boolean;
}

export interface CommitDetail extends CommitView {
  /** The whole message. */
  message: string;
  /** The files it changed, against its first parent. */
  files: { path: string; added?: number; removed?: number; binary?: boolean }[];
}

/** A file as a window shows it: the change from the fork (or, with `sha`, the change a commit made), whole. */
export interface FileViewInput {
  path: string;
  /** A commit of the branch: the change it made to the file. */
  sha?: string;
}

/**
 * A unified diff of the file with every line as context, so that its whole text is in it (an unchanged file is all
 * context, a new one all added); or why it is not shown.
 */
export type FileViewData =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "binary"; bytes: number }
  | { kind: "too_large"; bytes: number }
  | { kind: "missing" };

/** The files of a working copy, read. */
export interface WorkspaceFilesPart {
  tree(ref: WorkspaceRef, dir: string): Promise<TreeData>;
  view(ref: WorkspaceRef, input: FileViewInput): Promise<FileViewData>;
}

/** The history of a working copy's branch, read. */
export interface WorkspaceHistoryPart {
  changes(ref: WorkspaceRef): Promise<ChangesData>;
  log(ref: WorkspaceRef, input: { skip: number; limit: number }): Promise<LogPage>;
  show(ref: WorkspaceRef, sha: string): Promise<CommitDetail>;
}

/** Commits of one page of a log: the default and the most. */
export const LOG_PAGE = { default: 30, max: 100 } as const;
/** Entries of one level of a folder. */
export const TREE_ENTRIES_MAX = 2_000;

/**
 * The parts of a working copy a person reaches. Contract 1: where it is, and, where the backend serves them, its files
 * and its history to read (`capabilities.files` is `read`, `capabilities.git` is true).
 */
export interface WorkspaceAdapter {
  readonly contract: 1;
  /** `local`, or a backend's own name. */
  readonly kind: string;
  /** `UNKNOWN_WORKSPACE` for one this project does not have, or whose folder is gone. */
  place(ref: WorkspaceRef): Promise<WorkspacePlace>;
  files?: WorkspaceFilesPart;
  history?: WorkspaceHistoryPart;
}

/** A backend that serves nothing in a working copy yet: where it is, and no button. */
export const NO_WORKSPACE_PARTS: WorkspaceCapabilities = Object.freeze({
  files: false,
  git: false,
  terminal: false,
});
