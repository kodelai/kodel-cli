/**
 * Working-tree snapshots for `diff` baselines.
 *
 * A snapshot is a git tree object built from the working tree (tracked and untracked files that
 * are not ignored, uncommitted changes included) through a private index. The user's own index,
 * working tree and branches are never touched; the only trace is a few unreferenced objects that
 * `git gc` removes. The changes between two snapshots are `git diff --numstat` between the two
 * trees: added plus removed lines per path.
 *
 * Nothing here may run code the repository's own files ask for. The agent can write
 * `.gitattributes` and `.git/config`, and `git add` and `git diff` would run the clean filters,
 * text conversions and external diff programs those name, as the user, outside any sandbox. So the
 * tree is built from plumbing that does not read attributes (`hash-object --no-filters`,
 * `update-index --index-info`), and the diff is told to use neither text conversion nor an external
 * program. The price is that files are read again for every snapshot.
 */

import { lstat, mkdtemp, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeSet } from "@kodel-ai/pipeline-core";
import { type PatchOptions, type PatchOutput, patchBetween as patchTrees } from "./patch";

export {
  checkTreeId,
  commandName,
  type Deadline,
  DeadlineError,
  deadlineIn,
  type GitResult,
  git,
  NO_HOOKS,
  repoPrefix,
  SAFE_CONFIG,
} from "./git-run";

import { checkTreeId, type Deadline, DeadlineError, git, NO_HOOKS } from "./git-run";

/** The most commits a run's journal names; the rest is counted as cut off. */
export const MAX_RUN_COMMITS = 200;

const MAX_REFLOG_ENTRIES = MAX_RUN_COMMITS * 4;

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The commit HEAD points at in `cwd`; none for no repository, no git, or a branch without commits. */
export async function readHead(cwd: string, timeoutMs?: number): Promise<string | undefined> {
  try {
    const { stdout } = await git(
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      cwd,
      { GIT_OPTIONAL_LOCKS: "0" },
      undefined,
      timeoutMs,
    );
    const sha = stdout.trim();
    return SHA.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

export interface RunCommits {
  head?: string;
  commits?: string[];
  truncated?: boolean;
}

/**
 * HEAD of `cwd` and the commits made since `base`: first those reachable from HEAD, then the ones
 * the HEAD reflog shows were left behind (amended, reset away). The reflog of a worktree is its own;
 * in the repository root it also holds older moves, so only entries from `sinceSeconds` on count.
 * With the reflog off or expired the first part stands alone. The reflog also shows where HEAD went
 * by a checkout or a merge, so commits the agent only moved onto are listed with its own. Nothing
 * here throws: these facts are a record, they never fail a step.
 */
export async function readRunCommits(
  cwd: string,
  base: string | undefined,
  sinceSeconds: number,
  /** When given, every git call is held to it, and a call cut off by it throws `DeadlineError`. */
  deadline?: Deadline,
): Promise<RunCommits> {
  const left = () => {
    if (deadline === undefined) return undefined;
    const ms = deadline.remainingMs();
    if (ms <= 0) throw new DeadlineError();
    return ms;
  };
  const head = await readHead(cwd, left());
  if (head === undefined) return {};
  if (base === undefined || !SHA.test(base)) return { head };
  const env = { GIT_OPTIONAL_LOCKS: "0" };
  const seen = new Set<string>([base]);
  const commits: string[] = [];
  const add = (sha: string | undefined) => {
    if (sha === undefined || !SHA.test(sha) || seen.has(sha)) return;
    seen.add(sha);
    commits.push(sha);
  };
  try {
    const { stdout } = await git(
      ["rev-list", `--max-count=${MAX_RUN_COMMITS + 1}`, `${base}..${head}`],
      cwd,
      env,
      undefined,
      left(),
    );
    for (const line of stdout.split("\n")) add(line.trim());
  } catch (error) {
    if (error instanceof DeadlineError) throw error;
    // base unknown to this repository (a shallow clone, say): the reflog may still tell
  }
  let reflogCut = false;
  try {
    const { stdout } = await git(
      [
        "reflog",
        "show",
        "--date=unix",
        "--format=%H %gd",
        `--max-count=${MAX_REFLOG_ENTRIES}`,
        "HEAD",
      ],
      cwd,
      env,
      undefined,
      left(),
    );
    const rows = stdout.split("\n").filter(Boolean);
    let oldest = Number.POSITIVE_INFINITY;
    for (const line of rows) {
      const [sha, selector] = line.trim().split(" ");
      const at = Number(/@\{(\d+)\}$/.exec(selector ?? "")?.[1]);
      if (!Number.isFinite(at)) continue;
      oldest = Math.min(oldest, at);
      if (at >= sinceSeconds) add(sha);
    }
    // Cut only if what was read still reaches back into the run; older entries are not the run's.
    reflogCut = rows.length >= MAX_REFLOG_ENTRIES && oldest >= sinceSeconds;
  } catch (error) {
    if (error instanceof DeadlineError) throw error;
    // no reflog (core.logAllRefUpdates=false, or nothing yet)
  }
  const truncated = commits.length > MAX_RUN_COMMITS || reflogCut;
  return { head, commits: commits.slice(0, MAX_RUN_COMMITS), ...(truncated ? { truncated } : {}) };
}

/** The most of a file's diff that is read for display; a larger one is cut and says so. */
export const MAX_PATCH_BYTES = 512 * 1024;

/** Context lines that make a diff hold the whole file: every line, changed or not, in one hunk. */
export const FULL_CONTEXT = 1_000_000;

/** One path changed between two snapshots: its lines added and removed, or that it is binary (no counts then). */
export interface FileStat {
  path: string;
  added: number;
  removed: number;
  binary?: true;
}

export interface SnapshotterOptions {
  /** Directories that are never part of a snapshot (relative to the repository root). */
  exclude?: string[];
}

/** A path that `hash-object --stdin-paths` could misread: it takes one path a line, and unquotes. */
const awkwardPath = (path: string) => /[\n\r]/.test(path) || path.startsWith('"');

/**
 * What a run's changes are read with (TASK-WS): one repository (`GitSnapshotter`) or the repositories of a workspace of
 * several (`MultiSnapshotter`, whose paths start with the repository's folder). A snapshot is an id the store keeps.
 */
export interface Snapshotter {
  /** The folder the run works in. */
  readonly root: string;
  isRepo(timeoutMs?: number): Promise<boolean>;
  snapshot(deadline?: Deadline): Promise<string>;
  changes(from: string, to: string): Promise<ChangeSet>;
  numstat(from: string, to: string): Promise<FileStat[]>;
  changesSince(baseline: string): Promise<ChangeSet>;
  patch(
    from: string,
    to: string,
    path: string,
    maxBytes?: number,
    redact?: (text: string) => string,
    context?: number,
  ): Promise<{ text: string; truncated: boolean }>;
  patchSince(
    baseline: string,
    path: string,
    redact?: (text: string) => string,
    context?: number,
  ): Promise<{ text: string; truncated: boolean }>;
  /** The whole patch between two snapshots, computed without the repository's own config (`patch.ts`). */
  patchBetween(from: string, to: string, options: PatchOptions): Promise<PatchOutput>;
}

export class GitSnapshotter implements Snapshotter {
  private readonly exclude: string[];

  constructor(
    readonly root: string,
    options: SnapshotterOptions = {},
  ) {
    // Relative to `root`, which is the project folder: a package project excludes its own `.kodel`.
    this.exclude = options.exclude ?? [".kodel"];
  }

  async isRepo(timeoutMs?: number): Promise<boolean> {
    try {
      const { stdout } = await git(
        ["rev-parse", "--is-inside-work-tree"],
        this.root,
        {},
        undefined,
        timeoutMs,
      );
      return stdout.trim() === "true";
    } catch (error) {
      // Out of time is not "not a repository": it is what the deadline is for.
      if (error instanceof DeadlineError) throw error;
      return false;
    }
  }

  private excluded(path: string): boolean {
    return this.exclude.some((dir) => path === dir || path.startsWith(`${dir}/`));
  }

  /** The tree object of the working tree as it is now. */
  async snapshot(deadline?: Deadline): Promise<string> {
    // One deadline for all the git calls and the loop between them: a tree of thousands of files or
    // links is many calls, and a limit on each would not bound the whole.
    // No hooks: `update-index` runs `post-index-change` of the repository even on a private index,
    // and the agent can write that file. A snapshot is now taken at every hand-in.
    const call = (args: string[], env: Record<string, string> = {}, input?: string) => {
      const full = [...NO_HOOKS, ...args];
      if (deadline === undefined) return git(full, this.root, env, input);
      const left = deadline.remainingMs();
      if (left <= 0) return Promise.reject(new DeadlineError());
      return git(full, this.root, env, input, left);
    };
    if (deadline !== undefined && deadline.remainingMs() <= 0) throw new DeadlineError();
    if (
      !(await this.isRepo(deadline === undefined ? undefined : Math.max(deadline.remainingMs(), 1)))
    ) {
      // A look cut short by the deadline is not an answer that this is no repository.
      if (deadline !== undefined && deadline.remainingMs() <= 0) throw new DeadlineError();
      throw new Error(`the diff check needs a git repository, and ${this.root} is not inside one`);
    }
    // The listing is relative to the directory we are in; the index wants paths from the top of the
    // repository, so the way down to this directory goes in front of each.
    const { stdout: prefixOut } = await call(["rev-parse", "--show-prefix"]);
    const prefix = prefixOut.trim();
    const { stdout: listed } = await call(
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        GIT_OPTIONAL_LOCKS: "0",
      },
    );
    const paths = [...new Set(listed.split("\0").filter(Boolean))].filter((p) => !this.excluded(p));

    const regular: { path: string; mode: string }[] = [];
    const entries: { mode: string; sha: string; path: string }[] = [];
    for (const path of paths) {
      if (deadline !== undefined && deadline.remainingMs() <= 0) throw new DeadlineError();
      const info = await lstat(join(this.root, path)).catch(() => undefined);
      if (!info) continue; // tracked, but deleted from the working tree
      if (info.isSymbolicLink()) {
        const target = await readlink(join(this.root, path));
        const { stdout } = await call(["hash-object", "-w", "--no-filters", "--stdin"], {}, target);
        entries.push({ mode: "120000", sha: stdout.trim(), path: `${prefix}${path}` });
      } else if (info.isFile()) {
        regular.push({ path, mode: info.mode & 0o111 ? "100755" : "100644" });
      }
      // directories (a submodule, say) and special files are not part of a snapshot
    }

    const plain = regular.filter((f) => !awkwardPath(f.path));
    if (plain.length > 0) {
      const { stdout } = await call(
        ["hash-object", "-w", "--no-filters", "--stdin-paths"],
        {},
        `${plain.map((f) => join(this.root, f.path)).join("\n")}\n`,
      );
      const shas = stdout.split("\n").filter(Boolean);
      if (shas.length !== plain.length)
        throw new Error("git hash-object answered for fewer files than asked");
      for (const [i, f] of plain.entries()) {
        entries.push({ mode: f.mode, sha: shas[i] as string, path: `${prefix}${f.path}` });
      }
    }
    for (const f of regular.filter((r) => awkwardPath(r.path))) {
      const { stdout } = await call([
        "hash-object",
        "-w",
        "--no-filters",
        "--",
        join(this.root, f.path),
      ]);
      entries.push({ mode: f.mode, sha: stdout.trim(), path: `${prefix}${f.path}` });
    }

    const scratch = await mkdtemp(join(tmpdir(), "kodel-index-"));
    try {
      const env = { GIT_INDEX_FILE: join(scratch, "index"), GIT_OPTIONAL_LOCKS: "0" };
      await call(
        ["update-index", "--add", "-z", "--index-info"],
        env,
        entries.map((e) => `${e.mode} ${e.sha}\t${e.path}\0`).join(""),
      );
      const { stdout: tree } = await call(["write-tree"], env);
      return tree.trim();
    } finally {
      // A folder that cannot be removed (a file still open on Windows) must not replace the tree that
      // was made: a snapshot is taken at every hand-in now.
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
        () => undefined,
      );
    }
  }

  /** Changed lines per path between two snapshots; a binary file counts as one line. */
  async changes(from: string, to: string): Promise<ChangeSet> {
    const changes: ChangeSet = {};
    for (const f of await this.numstat(from, to)) {
      const lines = f.binary ? 1 : f.added + f.removed;
      if (lines > 0) changes[f.path] = lines;
    }
    return changes;
  }

  /** The lines added and removed in each path between two snapshots; a binary file says so, with no counts. */
  async numstat(from: string, to: string): Promise<FileStat[]> {
    // The ids come from `snapshots.json`, which the agent can write: one like `--output=...` would
    // make git write a file as the user.
    checkTreeId(from, "the first snapshot");
    checkTreeId(to, "the second snapshot");
    const { stdout } = await git(
      [
        "diff",
        "--numstat",
        "--no-renames",
        "--no-textconv",
        "--no-ext-diff",
        "--relative",
        "-z",
        "--end-of-options",
        from,
        to,
      ],
      this.root,
    );
    const out: FileStat[] = [];
    for (const entry of stdout.split("\0")) {
      if (!entry) continue;
      const [added, removed, ...rest] = entry.split("\t");
      const path = rest.join("\t");
      if (!path) continue;
      if (added === "-" || removed === "-") out.push({ path, added: 0, removed: 0, binary: true });
      else out.push({ path, added: Number(added), removed: Number(removed) });
    }
    return out;
  }

  /** What changed in the working tree since the snapshot `baseline`. */
  async changesSince(baseline: string): Promise<ChangeSet> {
    return this.changes(baseline, await this.snapshot());
  }

  /**
   * The unified diff of one path between two snapshots, cut at `maxBytes`. The path is one the change
   * list named: a path that leaves the repository, or could be taken for an option, is refused.
   * `redact` is applied to the whole diff before it is cut: a secret that straddles the cut would
   * otherwise be left as a prefix that no rule matches.
   */
  async patch(
    from: string,
    to: string,
    path: string,
    maxBytes = MAX_PATCH_BYTES,
    redact: (text: string) => string = (text) => text,
    /** Lines of context around each change; `FULL_CONTEXT` gives the whole file. */
    context = 3,
  ): Promise<{ text: string; truncated: boolean }> {
    if (path === "" || path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`not a path inside the repository: ${path}`);
    }
    const { stdout } = await git(
      [
        "diff",
        "--no-renames",
        "--no-textconv",
        "--no-ext-diff",
        "--no-color",
        "--relative",
        `-U${Math.max(0, Math.min(Math.trunc(context), FULL_CONTEXT))}`,
        from,
        to,
        "--",
        path,
      ],
      this.root,
    );
    const text = redact(stdout);
    return text.length > maxBytes
      ? { text: text.slice(0, maxBytes), truncated: true }
      : { text, truncated: false };
  }

  patchBetween(from: string, to: string, options: PatchOptions): Promise<PatchOutput> {
    return patchTrees(this.root, from, to, options);
  }

  /** The diff of one path from the snapshot `baseline` to the working tree as it is now. */
  async patchSince(
    baseline: string,
    path: string,
    redact?: (text: string) => string,
    context?: number,
  ): Promise<{ text: string; truncated: boolean }> {
    return this.patch(baseline, await this.snapshot(), path, MAX_PATCH_BYTES, redact, context);
  }
}
