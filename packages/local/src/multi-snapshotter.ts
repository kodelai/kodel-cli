/**
 * The changes of a workspace of several repositories (TASK-WS, `docs/workspaces.md`): one `GitSnapshotter` per clone,
 * and paths that start with the repository's folder (`api/server.ts`). A snapshot of the workspace is the map of the
 * tree of each clone; its id is the sha256 of that map (64 hex digits, the form the engine keeps for a tree), and the map
 * is kept by the node next to the workspace's record, where no sandbox reaches: an id read back from the run's files
 * is only ever a key into the node's own maps.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangeSet, WorkspaceRecord } from "@kodel-ai/pipeline-core";
import {
  checkTreeId,
  type Deadline,
  type FileStat,
  GitSnapshotter,
  MAX_PATCH_BYTES,
  type Snapshotter,
} from "./git";
import type { PatchOptions, PatchOutput } from "./patch";
import { workspacesDir } from "./workspace-records";

/** The tree of nothing: a repository that was not in a snapshot compares as empty. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const DIGEST = /^[0-9a-f]{64}$/;

type TreeMap = Record<string, string>;
interface RepoSnap {
  name: string;
  snap: GitSnapshotter;
}

/** The headers of a diff of one repository, with its folder before every path. */
const withFolder = (text: string, name: string): string =>
  text
    .split("\n")
    .map((line) => {
      const git = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      if (git) return `diff --git a/${name}/${git[1]} b/${name}/${git[2]}`;
      if (line.startsWith("--- a/")) return `--- a/${name}/${line.slice(6)}`;
      if (line.startsWith("+++ b/")) return `+++ b/${name}/${line.slice(6)}`;
      return line;
    })
    .join("\n");

export class MultiSnapshotter implements Snapshotter {
  readonly root: string;
  private readonly repos: RepoSnap[];
  private readonly maps: string;

  constructor(stateBase: string, record: WorkspaceRecord) {
    this.root = record.path;
    this.repos = record.repos.map((r) => ({
      name: r.clone_path,
      snap: new GitSnapshotter(join(record.path, r.clone_path), { exclude: [] }),
    }));
    this.maps = join(workspacesDir(stateBase), `${record.id}.trees`);
  }

  private keep(map: TreeMap): string {
    const text = JSON.stringify(Object.fromEntries(Object.entries(map).sort()));
    const id = createHash("sha256").update(text).digest("hex");
    mkdirSync(this.maps, { recursive: true, mode: 0o700 });
    const file = join(this.maps, `${id}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, file);
    return id;
  }

  private read(id: string, what: string): TreeMap {
    checkTreeId(id, what);
    if (!DIGEST.test(id)) throw new Error(`${what} is not a snapshot of this workspace`);
    let map: unknown;
    try {
      map = JSON.parse(readFileSync(join(this.maps, `${id}.json`), "utf8"));
    } catch {
      throw new Error(`${what} is not a snapshot of this workspace`);
    }
    const out: TreeMap = {};
    for (const [name, tree] of Object.entries(map as Record<string, unknown>)) {
      if (typeof tree !== "string") continue;
      checkTreeId(tree, `${what} of ${name}`);
      out[name] = tree;
    }
    return out;
  }

  /** The repository a path of the workspace is in, and the path inside it. */
  private route(path: string): { repo: RepoSnap; inside: string } {
    const slash = path.indexOf("/");
    const repo = slash < 0 ? undefined : this.repos.find((r) => r.name === path.slice(0, slash));
    if (repo === undefined)
      throw new Error(`not a path inside a repository of the workspace: ${path}`);
    return { repo, inside: path.slice(slash + 1) };
  }

  async isRepo(timeoutMs?: number): Promise<boolean> {
    if (this.repos.length === 0) return false;
    for (const r of this.repos) if (!(await r.snap.isRepo(timeoutMs))) return false;
    return true;
  }

  async snapshot(deadline?: Deadline): Promise<string> {
    const map: TreeMap = {};
    for (const r of this.repos) map[r.name] = await r.snap.snapshot(deadline);
    return this.keep(map);
  }

  async numstat(from: string, to: string): Promise<FileStat[]> {
    const a = this.read(from, "the first snapshot");
    const b = this.read(to, "the second snapshot");
    const out: FileStat[] = [];
    for (const r of this.repos) {
      const x = a[r.name] ?? EMPTY_TREE;
      const y = b[r.name] ?? EMPTY_TREE;
      if (x === y) continue;
      for (const f of await r.snap.numstat(x, y)) out.push({ ...f, path: `${r.name}/${f.path}` });
    }
    return out;
  }

  async changes(from: string, to: string): Promise<ChangeSet> {
    const changes: ChangeSet = {};
    for (const f of await this.numstat(from, to)) {
      const lines = f.binary ? 1 : f.added + f.removed;
      if (lines > 0) changes[f.path] = lines;
    }
    return changes;
  }

  async changesSince(baseline: string): Promise<ChangeSet> {
    return this.changes(baseline, await this.snapshot());
  }

  async patch(
    from: string,
    to: string,
    path: string,
    maxBytes = MAX_PATCH_BYTES,
    redact: (text: string) => string = (text) => text,
    context = 3,
  ): Promise<{ text: string; truncated: boolean }> {
    const { repo, inside } = this.route(path);
    const a = this.read(from, "the first snapshot")[repo.name] ?? EMPTY_TREE;
    const b = this.read(to, "the second snapshot")[repo.name] ?? EMPTY_TREE;
    const out = await repo.snap.patch(a, b, inside, maxBytes, (t: string) => t, context);
    // The paths of the diff are said with the repository's folder, as the list of changes says them.
    const text = redact(withFolder(out.text, repo.name));
    return text.length > maxBytes
      ? { text: text.slice(0, maxBytes), truncated: true }
      : { text, truncated: out.truncated };
  }

  async patchSince(
    baseline: string,
    path: string,
    redact?: (text: string) => string,
    context?: number,
  ): Promise<{ text: string; truncated: boolean }> {
    return this.patch(baseline, await this.snapshot(), path, MAX_PATCH_BYTES, redact, context);
  }

  async patchBetween(from: string, to: string, options: PatchOptions): Promise<PatchOutput> {
    const a = this.read(from, "the start tree");
    const b = this.read(to, "the end tree");
    const parts: Buffer[] = [];
    let left = options.maxBytes;
    let cut = false;
    for (const r of this.repos) {
      const x = a[r.name] ?? EMPTY_TREE;
      const y = b[r.name] ?? EMPTY_TREE;
      if (x === y) continue;
      if (left <= 0) {
        cut = true;
        break;
      }
      const out = await r.snap.patchBetween(x, y, {
        ...options,
        maxBytes: left,
        pathPrefix: `${r.name}/`,
      });
      parts.push(out.patch);
      left -= out.patch.length;
      if (out.cut) {
        cut = true;
        break;
      }
    }
    return { patch: Buffer.concat(parts), cut };
  }
}
