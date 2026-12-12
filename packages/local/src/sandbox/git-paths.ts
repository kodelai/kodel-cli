/**
 * What a working copy needs of git under a sandbox (TASK-M4CA). A run's worktree keeps its `.git` in the main
 * checkout: a commit from the worktree writes the objects, the worktree's own folder, the run's branch (its ref, the
 * lock git renames onto it) and the branch's log there. `.git/hooks`, `.git/config`, `HEAD` and the other branches stay
 * closed, those of the other runs in the same folder (`refs/heads/kodel/`) included. A folder that is not a linked
 * worktree needs nothing outside itself. (Found for codex's own sandbox first, `codex-worker.ts`.)
 *
 * Everything read here lies in folders an agent of the area may write: the area's `.git` file, and the worktree's own
 * folder in the main checkout (`HEAD`, `commondir`, `gitdir`). None of it is trusted to name a folder to open. The
 * worktree's folder must be `<common>/.git/worktrees/<name>` and point back at this area (an agent cannot write the
 * back pointer of another worktree), `commondir` is not read, the branch must be a plain ref name, and every folder
 * opened must stay inside the common `.git` once links are resolved. Anything else opens nothing.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { WorkspaceRecord } from "@kodel-ai/pipeline-core";
import { workspaceOfFolder } from "../workspace-records";
import {
  canonicalPath,
  type DiskPlatform,
  isInside,
  isSameOrInside,
  readPlainFile,
} from "./policy";

/** The run's branch in the main checkout's `.git`. */
export interface BranchFiles {
  /** Its ref, the ref's lock and its log: the only paths of the branches a commit writes. */
  files: string[];
  /** The folders that hold them, shared with the other branches of the same prefix. */
  folders: string[];
}

export interface GitAccess {
  /** The main checkout of a linked worktree: read only. */
  checkout?: string;
  /** The folders of the main checkout's `.git` a commit writes, and the files of the run's branch (`branch`). */
  write: string[];
  /** The run's branch, when one is opened: its files are in `write`. */
  branch?: BranchFiles;
  /**
   * Kept read-only inside what is opened: the parts of a clone's `.git` the node made and later trusts, and the files
   * that tell git where a worktree's repository is (the area's `.git` pointer, the worktree folder's `commondir`,
   * `gitdir` and `config.worktree`).
   */
  readOnly?: string[];
  /**
   * The area itself is read only, and only `write` is written: a workspace of clones (TASK-WS), whose root holds one
   * folder per repository of its record. A repository the node adds later is not written by a sandbox made before it.
   */
  areaReadOnly?: true;
}

const NONE: GitAccess = { write: [] };

/** The agent writes these files: a link or a FIFO in their place is read as nothing. */
const read = (path: string): string | undefined => readPlainFile(path);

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
  const branch = ref === undefined ? undefined : branchFilesOf(commonDir, ref);
  return withBranch(
    {
      checkout: dirname(commonDir),
      write: existing(write),
      readOnly: worktreePointers(dotGit, gitdir),
    },
    branch,
  );
}

/**
 * The files that say where a linked worktree's repository and configuration are: the area's `.git` pointer, and in
 * the worktree's own folder `commondir`, `gitdir` and `config.worktree`. No commit writes them; the node and the
 * person's own git read them later, so one the agent rewrote would point their git at the agent's configuration.
 */
const worktreePointers = (dotGit: string, gitdir: string): string[] => [
  dotGit,
  ...["commondir", "gitdir", "config.worktree"].map((name) => join(gitdir, name)),
];

const existing = (paths: (string | undefined)[]): string[] => [
  ...new Set(paths.filter((p): p is string => p !== undefined && existsSync(p))),
];

const withBranch = (access: GitAccess, branch: BranchFiles | undefined): GitAccess =>
  branch === undefined
    ? access
    : { ...access, write: [...new Set([...access.write, ...branch.files])], branch };

/**
 * The files of a branch below a folder of `refs/heads` (never `refs/heads` itself: it holds the default branch). Not
 * the folder: it holds the branches of every other run. The folders are resolved, the files never followed: they are the
 * agent's to write, and one it replaced with a link (to `.git/config`, to a file of the person) or a folder closes the
 * branch rather than open what it names (`buildDiskPolicy` does not follow them either).
 */
function branchFilesOf(commonDir: string, ref: string): BranchFiles | undefined {
  if (!plainBranch(ref) || !dirname(ref).startsWith("refs/heads/")) return undefined;
  const below = (root: string, path: string): string | undefined => {
    const canonical = canonicalPath(path);
    return isInside(canonicalPath(join(commonDir, root)), canonical) ? canonical : undefined;
  };
  const refsDir = join(commonDir, dirname(ref));
  const logsDir = join(commonDir, "logs", dirname(ref));
  const logsRoot = join("logs", "refs", "heads");
  if (below(logsRoot, logsDir) === undefined) return undefined;
  try {
    mkdirSync(logsDir, { recursive: true });
  } catch {
    // git makes it at the first commit; the sandbox then refuses that commit's log
  }
  // Looked at again once made: a link that appeared on the way is caught here.
  const refs = existsSync(refsDir) ? below(join("refs", "heads"), refsDir) : undefined;
  const logs = existsSync(logsDir) ? below(logsRoot, logsDir) : undefined;
  if (refs === undefined || logs === undefined) return undefined;
  const name = basename(ref);
  const files = [join(refs, name), join(refs, `${name}.lock`), join(logs, name)];
  if (files.some((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile() === false)) {
    return undefined;
  }
  return { files, folders: [refs, logs] };
}

/**
 * What a sandbox of a platform opens of git. Seatbelt opens the files of the run's branch one by one. A bind mount
 * cannot: git renames the ref's lock onto the ref, and a file mounted on its own cannot be replaced (EBUSY). On Linux
 * the folders of the branch are opened, and every other entry in them is mounted read-only again, so the branches of
 * the other runs stay closed. One made after the start is not: bubblewrap and docker fix their mounts at the start.
 */
export function gitGrantFor(
  access: GitAccess,
  platform: DiskPlatform,
): { write: string[]; readOnly: string[] } {
  const readOnly = [...(access.readOnly ?? [])];
  if (access.branch === undefined || platform === "darwin") {
    return { write: access.write, readOnly };
  }
  const own = new Set(access.branch.files);
  const write = [...access.write.filter((p) => !own.has(p)), ...access.branch.folders];
  for (const folder of access.branch.folders) {
    let names: string[] = [];
    try {
      names = readdirSync(folder);
    } catch {
      // gone: the mount of the folder fails or opens nothing
    }
    for (const name of names) {
      const path = join(folder, name);
      // A link is not another run's branch: the folder is writable to the agent, and a link it planted there would
      // have the sandbox mount whatever it names. Writing through one lands where its target is closed.
      if (own.has(path) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() !== false) {
        continue;
      }
      readOnly.push(path);
    }
  }
  return { write: [...new Set(write)], readOnly: [...new Set(readOnly)] };
}

/**
 * A main checkout (its own `.git` folder, not a linked worktree): its hooks and config would run the agent's code later
 * as the person, so both stay read-only in every mode, and so do `commondir` and `config.worktree`, which would send
 * the person's git to a configuration the agent wrote. The same holds for the git folders of its submodules
 * (`.git/modules/...`). A missing `hooks` folder is made first: a mount of a missing path opens nothing, and the agent
 * could then make the folder itself. A missing `commondir` or `config.worktree` cannot be made (git reads an empty one
 * as broken): Seatbelt closes its path all the same, a mount cannot (`docs/sandbox.md`).
 */
export function mainCheckoutReadOnly(area: string, access: GitAccess): string[] {
  if (access.checkout !== undefined || access.write.length > 0 || access.areaReadOnly === true) {
    return [];
  }
  const ownGit = join(area, ".git");
  try {
    if (!statSync(ownGit).isDirectory()) return [];
  } catch {
    return [];
  }
  const out: string[] = [];
  gitFolderReadOnly(ownGit, out, 0);
  return out;
}

/** The most git folders of submodules kept read-only: a bound on what a planted tree of folders costs a start. */
const MAX_MODULES = 64;
const MODULE_DEPTH = 4;

function gitFolderReadOnly(gitDir: string, out: string[], depth: number): void {
  const hooks = join(gitDir, "hooks");
  try {
    mkdirSync(hooks, { recursive: true });
  } catch {
    // a file in its place: kept read-only as it is
  }
  out.push(hooks, ...["config", "commondir", "config.worktree"].map((n) => join(gitDir, n)));
  if (depth >= MODULE_DEPTH) return;
  // A submodule's name may hold slashes (`modules/libs/a`): a folder with a `HEAD` is a git folder, else looked into.
  const walk = (dir: string, level: number): void => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (out.length >= MAX_MODULES * 4) return;
      const path = join(dir, name);
      if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (lstatSync(join(path, "HEAD"), { throwIfNoEntry: false })?.isFile()) {
        gitFolderReadOnly(path, out, depth + 1);
      } else if (level < MODULE_DEPTH) {
        walk(path, level + 1);
      }
    }
  };
  walk(join(gitDir, "modules"), 0);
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
  let branch: BranchFiles | undefined;
  const pointers: string[] = [];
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
    pointers.push(...worktreePointers(dotGit, repo.gitdir));
    const files = branchFilesOf(commonDir, repo.branch);
    if (files !== undefined) {
      branch = {
        files: [...(branch?.files ?? []), ...files.files],
        folders: [...new Set([...(branch?.folders ?? []), ...files.folders])],
      };
    }
    checkout ??= dirname(commonDir);
  }
  return withBranch(
    {
      ...(checkout === undefined ? {} : { checkout }),
      write: existing(write),
      readOnly: pointers,
    },
    branch,
  );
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
    // Not there in a clone, and git reads them when they are: Seatbelt closes the path, a mount cannot.
    readOnly.push(...["commondir", "config.worktree"].map((n) => join(canonicalPath(dotGit), n)));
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
