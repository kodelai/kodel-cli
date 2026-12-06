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
  /** `run:<id>`, `session:<wid>` or `main`. */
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
  /** The status of its run, or the state of its session. */
  state?: string;
  capabilities: WorkspaceCapabilities;
}

/** The parts of a working copy a person reaches. Contract 1: where it is. */
export interface WorkspaceAdapter {
  readonly contract: 1;
  /** `local`, or a backend's own name. */
  readonly kind: string;
  /** `UNKNOWN_WORKSPACE` for one this project does not have, or whose folder is gone. */
  place(ref: WorkspaceRef): Promise<WorkspacePlace>;
}

/** A backend that serves nothing in a working copy yet: where it is, and no button. */
export const NO_WORKSPACE_PARTS: WorkspaceCapabilities = Object.freeze({
  files: false,
  git: false,
  terminal: false,
});
