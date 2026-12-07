/**
 * What a working copy needs of git under a sandbox (TASK-M4CA). A run's worktree keeps its `.git` in the main
 * checkout: a commit from the worktree writes the objects, the worktree's own folder and the folder of the run's
 * branch and its log there. `.git/hooks`, `.git/config`, `HEAD` and the other branches stay closed. A folder that is
 * not a linked worktree needs nothing outside itself. (Found for codex's own sandbox first, `codex-worker.ts`.)
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface GitAccess {
  /** The main checkout of a linked worktree: read only. */
  checkout?: string;
  /** The folders of the main checkout's `.git` a commit writes. */
  write: string[];
}

const read = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

export function gitAccessOf(area: string): GitAccess {
  const dotGit = join(area, ".git");
  let isFile = false;
  try {
    isFile = statSync(dotGit).isFile();
  } catch {
    return { write: [] };
  }
  if (!isFile) return { write: [] };
  const pointer = /^gitdir:\s*(.+)$/m.exec(read(dotGit) ?? "")?.[1]?.trim();
  if (pointer === undefined) return { write: [] };
  const gitdir = isAbsolute(pointer) ? pointer : resolve(area, pointer);
  const common = read(join(gitdir, "commondir"))?.trim();
  const commonDir = common === undefined || common === "" ? gitdir : resolve(gitdir, common);
  const write = [join(commonDir, "objects"), gitdir];
  const ref = /^ref:\s*(refs\/heads\/\S+)\s*$/m.exec(read(join(gitdir, "HEAD")) ?? "")?.[1];
  const branchDir = ref === undefined ? "" : dirname(ref);
  if (branchDir.startsWith("refs/heads/")) {
    const logs = join(commonDir, "logs", branchDir);
    try {
      mkdirSync(logs, { recursive: true });
    } catch {
      // git makes it at the first commit; the sandbox then refuses that commit's log
    }
    write.push(join(commonDir, branchDir), logs);
  }
  // The checkout is the folder holding the common `.git`; a bare or separate git dir has none to read.
  const checkout = commonDir.endsWith(`${"/"}.git`) ? dirname(commonDir) : undefined;
  return {
    ...(checkout === undefined ? {} : { checkout }),
    write: write.filter((path) => existsSync(path)),
  };
}
