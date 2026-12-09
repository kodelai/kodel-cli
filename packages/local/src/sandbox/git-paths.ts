/**
 * What a working copy needs of git under a sandbox (TASK-M4CA). A run's worktree keeps its `.git` in the main
 * checkout: a commit from the worktree writes the objects, the worktree's own folder and the folder of the run's
 * branch and its log there. `.git/hooks`, `.git/config`, `HEAD` and the other branches stay closed. A folder that is
 * not a linked worktree needs nothing outside itself. (Found for codex's own sandbox first, `codex-worker.ts`.)
 *
 * Everything read here lies in folders an agent of the area may write: the area's `.git` file, and the worktree's own
 * folder in the main checkout (`HEAD`, `commondir`, `gitdir`). None of it is trusted to name a folder to open. The
 * worktree's folder must be `<common>/.git/worktrees/<name>` and point back at this area (an agent cannot write the
 * back pointer of another worktree), `commondir` is not read, the branch must be a plain ref name, and every folder
 * opened must stay inside the common `.git` once links are resolved. Anything else opens nothing.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { WorkspaceRecord } from "@kodel-ai/pipeline-core";
import { workspaceOfFolder } from "../workspace-records";
import { canonicalPath, isSameOrInside } from "./policy";

export interface GitAccess {
  /** The main checkout of a linked worktree: read only. */
  checkout?: string;
  /** The folders of the main checkout's `.git` a commit writes. */
  write: string[];
  /** Inside the area, kept read-only: the parts of a clone's `.git` the node made and later trusts. */
  readOnly?: string[];
  /**
   * The area itself is read only, and only `write` is written: a workspace of clones (TASK-WS), whose root holds one
   * folder per repository of its record. A repository the node adds later is not written by a sandbox made before it.
   */
  areaReadOnly?: true;
}

const NONE: GitAccess = { write: [] };

const read = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const real = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

/** A branch git itself would accept and that names no folder outside `refs/heads`. */
const BRANCH = /^refs\/heads\/(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const plainBranch = (ref: string): boolean =>
  BRANCH.test(ref) && !ref.split("/").some((part) => part.includes("..") || part.endsWith(".lock"));

export function gitAccessOf(area: string): GitAccess {
  const dotGit = join(area, ".git");
  try {
    // lstat: a link named `.git` is not a worktree's pointer file.
    if (!lstatSync(dotGit, { throwIfNoEntry: false })?.isFile()) return NONE;
  } catch {
    return NONE;
  }
  const pointer = /^gitdir:\s*(.+)$/m.exec(read(dotGit) ?? "")?.[1]?.trim();
  if (pointer === undefined) return NONE;
  const gitdir = real(isAbsolute(pointer) ? pointer : resolve(area, pointer));
  if (gitdir === undefined) return NONE;
  // `<common>/.git/worktrees/<name>`, with `<common>/.git` a real folder (resolved above).
  const worktrees = dirname(gitdir);
  const commonDir = dirname(worktrees);
  if (basename(worktrees) !== "worktrees" || basename(commonDir) !== ".git") return NONE;
  // The back pointer: git writes `<area>/.git` there when it adds the worktree.
  const back = read(join(gitdir, "gitdir"))?.trim();
  const areaGit = real(dotGit);
  if (back === undefined || areaGit === undefined || real(back) !== areaGit) return NONE;

  const within = (path: string): string | undefined => {
    const canonical = canonicalPath(path);
    return isSameOrInside(commonDir, canonical) ? canonical : undefined;
  };
  const write = [within(join(commonDir, "objects")), gitdir];
  const ref = /^ref:\s*(\S+)\s*$/m.exec(read(join(gitdir, "HEAD")) ?? "")?.[1];
  if (ref !== undefined && plainBranch(ref)) {
    const branchDir = dirname(ref);
    if (branchDir.startsWith("refs/heads/")) {
      const refs = within(join(commonDir, branchDir));
      const logs = within(join(commonDir, "logs", branchDir));
      if (refs !== undefined && logs !== undefined) {
        try {
          mkdirSync(logs, { recursive: true });
        } catch {
          // git makes it at the first commit; the sandbox then refuses that commit's log
        }
        // Made now: a link that appeared on the way is caught by the second look.
        write.push(within(refs), within(logs));
      }
    }
  }
  return {
    checkout: dirname(commonDir),
    write: [...new Set(write.filter((p): p is string => p !== undefined && existsSync(p)))],
  };
}

/** A folder whose `.git` is not the pointer the node made: nothing is started in it. */
export class GitPointerRefused extends Error {}

/**
 * What a workspace the node made needs of git, from the node's record of it (TASK-WS): the worktree's folder and the
 * branch are the ones the node wrote down, not what `.git` and `HEAD` say now. The `.git` file of each repository
 * must still lead to the folder of the record; a pointer that was changed refuses the start.
 */
export function gitAccessOfRecord(record: WorkspaceRecord): GitAccess {
  if (record.isolation === "clone") return cloneAccessOf(record);
  const write: (string | undefined)[] = [];
  let checkout: string | undefined;
  for (const repo of record.repos) {
    const dir = repo.clone_path === "." ? record.path : join(record.path, repo.clone_path);
    const dotGit = join(dir, ".git");
    const refuse = (why: string): never => {
      throw new GitPointerRefused(
        `the git pointer of ${dir} is not the one kodel made for workspace ${record.id}: ${why}`,
      );
    };
    if (!lstatSync(dotGit, { throwIfNoEntry: false })?.isFile()) refuse(".git is not a file");
    const pointer = /^gitdir:\s*(.+)$/m.exec(read(dotGit) ?? "")?.[1]?.trim();
    if (pointer === undefined) refuse(".git names no folder");
    const target = real(
      isAbsolute(pointer as string) ? (pointer as string) : resolve(dir, pointer as string),
    );
    if (target !== repo.gitdir) refuse(`.git leads to ${target ?? "nothing"}`);
    const commonDir = repo.common_dir;
    if (dirname(dirname(repo.gitdir)) !== commonDir) refuse("the record's folders do not match");
    const within = (path: string): string | undefined => {
      const canonical = canonicalPath(path);
      return isSameOrInside(commonDir, canonical) ? canonical : undefined;
    };
    write.push(within(join(commonDir, "objects")), repo.gitdir);
    if (plainBranch(repo.branch)) {
      const branchDir = dirname(repo.branch);
      const refs = within(join(commonDir, branchDir));
      const logs = within(join(commonDir, "logs", branchDir));
      if (refs !== undefined && logs !== undefined) {
        try {
          mkdirSync(logs, { recursive: true });
        } catch {
          // git makes it at the first commit; the sandbox then refuses that commit's log
        }
        write.push(within(refs), within(logs));
      }
    }
    checkout ??= dirname(commonDir);
  }
  return {
    ...(checkout === undefined ? {} : { checkout }),
    write: [...new Set(write.filter((p): p is string => p !== undefined && existsSync(p)))],
  };
}

/**
 * A workspace of clones: each clone's `.git` is a folder inside the workspace, so nothing outside it is opened. The
 * `.git` must still be the real folder of the record (not a link, not a pointer file), and what the node made in it
 * and trusts later is kept read-only.
 */
function cloneAccessOf(record: WorkspaceRecord): GitAccess {
  const readOnly: string[] = [];
  const write: string[] = [];
  for (const repo of record.repos) {
    const dir = join(record.path, repo.clone_path);
    const dotGit = join(dir, ".git");
    const refuse = (why: string): never => {
      throw new GitPointerRefused(
        `the git folder of ${dir} is not the one kodel made for workspace ${record.id}: ${why}`,
      );
    };
    if (!lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory())
      refuse(".git is not a folder");
    if (real(dotGit) !== repo.gitdir || repo.gitdir !== repo.common_dir) refuse("it moved");
    write.push(canonicalPath(dir));
    for (const sub of ["config", "hooks", "info", join("objects", "info")]) {
      const path = join(dotGit, sub);
      if (existsSync(path)) readOnly.push(canonicalPath(path));
    }
  }
  return { write, readOnly, areaReadOnly: true };
}

/**
 * What an area needs of git: from the node's record of the workspace it lies in when there is one, else from the
 * folder itself (`gitAccessOf`, for the main checkout and for folders made before records).
 */
export function gitAccessFor(stateBase: string | undefined, area: string): GitAccess {
  const found = stateBase === undefined ? undefined : workspaceOfFolder(stateBase, area);
  return found === undefined ? gitAccessOf(area) : gitAccessOfRecord(found);
}
