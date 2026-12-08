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
import { canonicalPath, isSameOrInside } from "./policy";

export interface GitAccess {
  /** The main checkout of a linked worktree: read only. */
  checkout?: string;
  /** The folders of the main checkout's `.git` a commit writes. */
  write: string[];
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
