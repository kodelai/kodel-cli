/**
 * Plugins developed on the node (TASK-YX58, `docs/plugins.md`, "Developing a plugin on the node"): a folder an agent
 * writes with the person, a repository kodel keeps beside it, and the versions the person accepted.
 *
 *   <base>/plugins/dev/<id>/               the working folder: the one folder of the state base a sandbox opens, to
 *                                          the development session of this plugin only (`docs/sandbox.md`)
 *   <base>/plugins/repos/<id>.git/         its repository: commits and the tags `v<N>`; never opened to an agent
 *   <base>/plugins/versions/<id>/v<N>/     the copy of version N that runs
 *   <base>/trust/plugins/<id>/v<N>.json    the person's acceptance of version N
 *
 * The repository is kept apart from the working folder on purpose: kodel runs git on it outside any sandbox, and a
 * `.git` an agent could write (its hooks, its config: `core.fsmonitor`, filters, `core.sshCommand`) would run what
 * the agent wrote with the node's rights. Every git call here names the repository and the working folder, reads no
 * system or global config and runs no hook.
 *
 * Accepting a version is one step: the files of the working folder as they are (a snapshot, written into the
 * repository's object store), the person sees what changed and what it reads and where it talks, and their yes
 * commits that snapshot, tags it, keeps its copy and writes the record. The snapshot is the version: what the working
 * folder holds after it does not change what was accepted.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  checkApi,
  PLUGIN_ID,
  PLUGIN_VERSION_RECORD_VERSION,
  type PluginVersionRecord,
  parsePluginVersionRecord,
  pluginVersionRef,
  type TrustSummary,
  type TrustVia,
  trustSummary,
  versionTag,
} from "@kodel-ai/pipeline-core/plugins";
import { toolsPluginFiles } from "./scaffold";
import { copyTree, hashTree, type InspectedPlugin, inspectPlugin } from "./tree";

const run = promisify(execFile);
const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");

/** The branch of a plugin's repository: one line of versions. */
export const DEV_BRANCH = "refs/heads/main";

export const devPaths = (base: string, id: string) => ({
  work: join(base, "plugins", "dev", id),
  repo: join(base, "plugins", "repos", `${id}.git`),
  versions: join(base, "plugins", "versions", id),
  records: join(base, "trust", "plugins", id),
});

export const versionDir = (base: string, id: string, version: number): string =>
  join(devPaths(base, id).versions, versionTag(version));

const recordFile = (base: string, id: string, version: number): string =>
  join(devPaths(base, id).records, `${versionTag(version)}.json`);

function assertId(id: string): void {
  if (!PLUGIN_ID.test(id)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `a plugin id is lowercase letters, digits and dashes, 2 to 31 long: ${JSON.stringify(id)}`,
    );
  }
}

/** Nothing of the repository's, the person's or the system's config runs or changes what git does here. */
const SAFE = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.symlinks=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.excludesFile=/dev/null",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "submodule.recurse=false",
];

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "kodel",
    GIT_AUTHOR_EMAIL: "kodel@localhost",
    GIT_COMMITTER_NAME: "kodel",
    GIT_COMMITTER_EMAIL: "kodel@localhost",
    ...extra,
  };
}

async function git(
  base: string,
  id: string,
  args: string[],
  extra: Record<string, string> = {},
): Promise<string> {
  const p = devPaths(base, id);
  try {
    const { stdout } = await run(
      "git",
      [...SAFE, `--git-dir=${p.repo}`, `--work-tree=${p.work}`, ...args],
      { cwd: p.repo, env: gitEnv(extra), timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    return stdout;
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    const text = (err.stderr || err.message).trim().split("\n").slice(-3).join(" ");
    throw new KodelError("PLUGIN_INVALID", `git ${args[0]} of plugin "${id}" failed: ${text}`);
  }
}

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

export interface CreateDevPlugin {
  /** The files to start from, by relative path; a plugin of tools with one tool when absent. */
  files?: Record<string, string>;
  /** A plugin folder to start from: its files are copied (a plugin of tools written before, a git source's copy). */
  from?: string;
  description?: string;
}

/**
 * Start a plugin to develop on the node: its working folder with the files to start from, and its repository. Refuses
 * an id that already has either. Nothing is committed: the first accepted version is the first commit.
 */
export async function createDevPlugin(
  base: string,
  id: string,
  input: CreateDevPlugin = {},
): Promise<{ work: string }> {
  assertId(id);
  const p = devPaths(base, id);
  if ((await exists(p.repo)) || (await exists(p.work))) {
    throw new KodelError("INVALID_ARGUMENTS", `plugin "${id}" is already developed on this node`);
  }
  if (input.from !== undefined) {
    const inspected = await inspectPlugin(input.from, id);
    await copyTree(inspected.root, inspected.tree, p.work);
  } else {
    await mkdir(p.work, { recursive: true, mode: 0o700 });
    for (const [rel, text] of Object.entries(
      input.files ?? toolsPluginFiles(id, input.description),
    )) {
      const to = join(p.work, ...rel.split("/"));
      await mkdir(join(to, ".."), { recursive: true });
      await writeFile(to, text);
    }
  }
  await mkdir(p.repo, { recursive: true, mode: 0o700 });
  await run("git", [...SAFE, "init", "--quiet", "--bare", p.repo], {
    env: gitEnv(),
    timeout: 60_000,
  });
  await git(base, id, ["symbolic-ref", "HEAD", DEV_BRANCH]);
  return { work: p.work };
}

/** The plugins developed on this node, by id. */
export async function devPluginIds(base: string): Promise<string[]> {
  try {
    const names = await readdir(join(base, "plugins", "repos"));
    return names
      .filter((n) => n.endsWith(".git") && PLUGIN_ID.test(n.slice(0, -4)))
      .map((n) => n.slice(0, -4))
      .sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

/** The versions the person accepted, oldest first. */
export async function listVersions(base: string, id: string): Promise<PluginVersionRecord[]> {
  assertId(id);
  let names: string[];
  try {
    names = await readdir(devPaths(base, id).records);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: PluginVersionRecord[] = [];
  for (const n of names) {
    const m = /^v([1-9][0-9]*)\.json$/.exec(n);
    if (m === null) continue;
    const record = await readVersion(base, id, Number(m[1]));
    if (record) out.push(record);
  }
  return out.sort((a, b) => a.version - b.version);
}

export async function readVersion(
  base: string,
  id: string,
  version: number,
): Promise<PluginVersionRecord | undefined> {
  assertId(id);
  let text: string;
  try {
    text = await readFile(recordFile(base, id, version), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  const record = parsePluginVersionRecord(text);
  if (record.plugin !== id || record.version !== version) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `the record of ${pluginVersionRef(id, version)} names another version`,
    );
  }
  return record;
}

export interface DevFileChange {
  /** `A` added, `M` modified, `D` deleted. */
  status: "A" | "M" | "D";
  path: string;
}

export interface DevSnapshot {
  id: string;
  /** The git tree of the files: what the person sees and accepts. */
  tree: string;
  /** The version accepting it makes. */
  next: number;
  /** The last accepted version, absent before the first. */
  last?: PluginVersionRecord;
  changes: DevFileChange[];
  /** The diff against the last version, for a reader (cut when long). */
  diff: string;
  /** The files as they would run, read as data. */
  inspected: InspectedPlugin;
  hashes: { tree: string; manifest: string };
  summary: TrustSummary;
}

const DIFF_LIMIT = 200_000;

/** Write the files of the working folder into the repository's object store, as a tree: nothing is committed. */
async function writeSnapshot(
  base: string,
  id: string,
): Promise<{ tree: string; index: string; dispose(): Promise<void> }> {
  const p = devPaths(base, id);
  if (!(await exists(p.repo))) {
    throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" is not developed on this node`);
  }
  if (!(await exists(p.work))) {
    throw new KodelError("PLUGIN_NOT_FOUND", `the working folder of plugin "${id}" is gone`);
  }
  // The limits of a plugin (size, links, node_modules) before anything is written into the repository.
  await hashTree(p.work, id);
  // An index of its own, in the repository, so that two snapshots never share one.
  const index = join(p.repo, `kodel-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: index };
  const dispose = () => rm(index, { force: true });
  try {
    // Every file, ignored ones too: the version is the folder as the agent and the person tried it.
    await git(base, id, ["add", "--all", "--force", "--", "."], env);
    const staged = await git(base, id, ["ls-files", "--stage", "-z"], env);
    const odd = staged
      .split("\0")
      .filter((l) => /^(120000|160000) /.test(l))
      .map((l) => l.split("\t")[1]);
    if (odd.length > 0) {
      throw new KodelError(
        "PLUGIN_INVALID",
        `plugin "${id}" cannot be accepted: a plugin holds plain files only (${odd.join(", ")})`,
      );
    }
    const tree = (await git(base, id, ["write-tree"], env)).trim();
    return { tree, index, dispose };
  } catch (e) {
    await dispose();
    throw e;
  }
}

/** The files of a tree-ish of the repository, written to `dest` (absent before). */
async function extract(base: string, id: string, treeish: string, dest: string): Promise<void> {
  const index = join(devPaths(base, id).repo, `kodel-index-${randomUUID()}`);
  try {
    await git(base, id, ["read-tree", treeish], { GIT_INDEX_FILE: index });
    await mkdir(dest, { recursive: true, mode: 0o700 });
    await git(base, id, ["checkout-index", "--all", "--force", `--prefix=${dest}/`], {
      GIT_INDEX_FILE: index,
    });
  } finally {
    await rm(index, { force: true });
  }
}

const scratchOf = (base: string, id: string) =>
  join(base, "plugins", "versions", id, `.snapshot-${randomUUID()}`);

/**
 * What accepting the working folder now would make: the next version, the files changed since the last one, and the
 * plugin as it would run (read as data, no code runs). The caller disposes of it.
 */
export async function snapshotDevPlugin(
  base: string,
  id: string,
): Promise<DevSnapshot & { dispose(): Promise<void> }> {
  assertId(id);
  const snap = await writeSnapshot(base, id);
  const dir = scratchOf(base, id);
  const dispose = async () => {
    await snap.dispose();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await extract(base, id, snap.tree, dir);
    const inspected = await inspectPlugin(dir, id);
    checkApi(inspected.manifest);
    const versions = await listVersions(base, id);
    const last = versions.at(-1);
    const changes: DevFileChange[] = [];
    let diff = "";
    if (last === undefined) {
      for (const f of inspected.tree.files) changes.push({ status: "A", path: f.path });
    } else {
      const names = await git(base, id, [
        "diff-tree",
        "-r",
        "-z",
        "--no-renames",
        "--name-status",
        last.commit,
        snap.tree,
      ]);
      const parts = names.split("\0").filter((x) => x !== "");
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const status = parts[i] as string;
        changes.push({
          status: status === "A" || status === "D" ? status : "M",
          path: parts[i + 1] as string,
        });
      }
      diff = await git(base, id, [
        "diff-tree",
        "-p",
        "--no-color",
        "--no-ext-diff",
        last.commit,
        snap.tree,
      ]);
      if (diff.length > DIFF_LIMIT) diff = `${diff.slice(0, DIFF_LIMIT)}\n… (cut)\n`;
    }
    const next = (last?.version ?? 0) + 1;
    const hashes = { tree: inspected.tree.hash, manifest: sha256(inspected.manifestText) };
    const summary = trustSummary({
      manifest: inspected.manifest,
      from: pluginVersionRef(id, next),
      options: {},
      source: {},
      hashes: { ...hashes, config: sha256("") },
      files: inspected.tree.files.length,
      bytes: inspected.tree.bytes,
    });
    return {
      id,
      tree: snap.tree,
      next,
      ...(last === undefined ? {} : { last }),
      changes,
      diff,
      inspected,
      hashes,
      summary,
      dispose,
    };
  } catch (e) {
    await dispose();
    throw e;
  }
}

export interface AcceptInput {
  via: TrustVia;
  now: Date;
  /** The git tree the person was shown: when the folder changed since, nothing is accepted. */
  shown?: string;
  note?: string;
}

/**
 * The person's acceptance of the working folder as the next version: a commit of exactly the snapshot shown, the tag
 * `v<N>`, the copy that runs and the record. Refuses when nothing changed since the last version, or when the folder
 * changed since it was shown.
 */
export async function acceptDevPlugin(
  base: string,
  id: string,
  input: AcceptInput,
): Promise<PluginVersionRecord> {
  const snap = await snapshotDevPlugin(base, id);
  try {
    if (input.shown !== undefined && input.shown !== snap.tree) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        `plugin "${id}" changed since it was shown; look at it again before accepting it`,
        undefined,
        { plugin: id },
      );
    }
    if (snap.last !== undefined && snap.changes.length === 0) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `nothing changed in plugin "${id}" since ${versionTag(snap.last.version)}`,
      );
    }
    const tag = versionTag(snap.next);
    const message = input.note ? `${tag}: ${input.note}` : tag;
    const parent = snap.last === undefined ? [] : ["-p", snap.last.commit];
    const commit = (
      await git(base, id, ["commit-tree", snap.tree, ...parent, "-m", message])
    ).trim();
    // Both refs only move forward from what was read: a second acceptance of the same version fails here.
    await git(base, id, ["update-ref", DEV_BRANCH, commit, snap.last?.commit ?? ""]);
    await git(base, id, ["update-ref", `refs/tags/${tag}`, commit, ""]);
    await copyTree(snap.inspected.root, snap.inspected.tree, versionDir(base, id, snap.next));
    const record: PluginVersionRecord = {
      v: PLUGIN_VERSION_RECORD_VERSION,
      plugin: id,
      version: snap.next,
      commit,
      accepted_at: input.now.toISOString(),
      via: input.via,
      hashes: snap.hashes,
      manifest_version: snap.inspected.manifest.version,
      ...(input.note ? { note: input.note.slice(0, 500) } : {}),
    };
    const file = recordFile(base, id, snap.next);
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    return record;
  } finally {
    await snap.dispose();
  }
}

/**
 * The copy of an accepted version that runs, checked against the record: hashed again, and made again from its tag
 * when it is missing or does not match. Refuses a version that was never accepted, or whose code is not what was.
 */
export async function preparedVersion(
  base: string,
  id: string,
  version: number,
): Promise<{ dir: string; record: PluginVersionRecord }> {
  const record = await readVersion(base, id, version);
  if (record === undefined) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `${pluginVersionRef(id, version)} was never accepted on this node`,
      undefined,
      { plugin: id, command: `kodel plugin accept ${id}` },
    );
  }
  const dir = versionDir(base, id, version);
  const hashOf = async (path: string) => {
    try {
      return (await hashTree(path, id)).hash;
    } catch {
      return undefined;
    }
  };
  if ((await hashOf(dir)) === record.hashes.tree) return { dir, record };
  const tagged = (
    await git(base, id, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/tags/${versionTag(version)}^{commit}`,
    ]).catch(() => "")
  ).trim();
  const scratch = scratchOf(base, id);
  try {
    if (tagged === record.commit) {
      await extract(base, id, record.commit, scratch);
      const tree = await hashTree(scratch, id).catch(() => undefined);
      if (tree?.hash === record.hashes.tree) {
        await copyTree(scratch, tree, dir);
        return { dir, record };
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  throw new KodelError(
    "PLUGIN_UNTRUSTED",
    `the code of ${pluginVersionRef(id, version)} is not what was accepted; accept a version again`,
    undefined,
    { plugin: id },
  );
}

/** Put the files of an accepted version back into the working folder (the agent goes on from there). */
export async function restoreDevPlugin(base: string, id: string, version: number): Promise<void> {
  const { dir } = await preparedVersion(base, id, version);
  const p = devPaths(base, id);
  const tree = await hashTree(dir, id);
  await copyTree(dir, tree, p.work);
}
