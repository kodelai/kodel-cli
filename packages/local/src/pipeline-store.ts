/**
 * Where a project's pipelines are kept and the versions the node keeps of them (`docs/pipelines.md`). The person
 * chooses the place in the project's settings (`pipelines.store`): under the state base, with the settings, where a
 * save needs no commit and every saved version is kept here; or in the project's `.kodel/pipelines`, with the
 * repository. Not chosen, the place is found: the project's folder when it has pipelines and the state base has none
 * (a project set up before), else the state base.
 *
 * A version is written when a person saves a pipeline or accepts an agent's proposal: the text, who and when. A file
 * changed by other means (a hand edit, a checkout) has no version until the next save, which keeps the text it
 * replaces first.
 */
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { proposalNameProblem } from "@kodel-ai/pipeline-core";
import type { PipelineStore } from "@kodel-ai/pipeline-core/node";
import { z } from "zod";
import { withDirLock } from "./dir-lock";
import { nodeProjectOfFolder } from "./node-roots";
import { nodeHome, type ProjectHome, projectHome, readProjectSettings } from "./project-settings";

export interface PipelinePlace {
  /** The folder the pipeline files are in. */
  dir: string;
  store: PipelineStore;
  /** Whether the person chose it (`pipelines.store`), or it was found. */
  chosen: boolean;
  /** The two folders, whichever is used. */
  homeDir: string;
  projectDir: string;
  /** The project's folder under the state base, where the versions are kept whatever the place. */
  folder: string;
}

const isPipelineFile = (name: string): boolean => name.endsWith(".yaml") || name.endsWith(".yml");

async function hasPipelines(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).some(isPipelineFile);
  } catch {
    return false;
  }
}

/**
 * The pipeline files of `from` copied into `to`, at the person's word when they choose the other place: only into a
 * place that has none, so nothing there is written over. The files of `from` stay. The names copied, in order.
 */
export async function bringPipelines(from: string, to: string): Promise<string[]> {
  if (await hasPipelines(to)) return [];
  let names: string[];
  try {
    names = (await readdir(from)).filter(isPipelineFile).sort();
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const name of names) {
    const info = await lstat(join(from, name));
    // A link or a folder named like a pipeline is not one to copy.
    if (info.isFile()) files.push(name);
  }
  if (files.length === 0) return [];
  await mkdir(to, { recursive: true });
  for (const name of files) await copyFile(join(from, name), join(to, name));
  return files;
}

/** The place, found from the project's root and the settings of the project on this machine. */
export async function pipelinePlace(
  root: string,
  options: { env?: Record<string, string | undefined>; dataDir?: string; home?: ProjectHome } = {},
): Promise<PipelinePlace> {
  // A data folder of a project of the node says which project it is, whatever the environment's state base.
  const node =
    options.home === undefined && options.dataDir !== undefined
      ? await nodeProjectOfFolder(options.dataDir)
      : undefined;
  const home =
    options.home ??
    (node !== undefined ? nodeHome(node) : await projectHome(root, options.env ?? process.env));
  const settings = await readProjectSettings(home);
  // A project of the node has its data folder under the state base: "in the project" is still its checkout's `.kodel`.
  const dataDir =
    options.dataDir === home.folder
      ? join(home.root, ".kodel")
      : (options.dataDir ?? join(root, ".kodel"));
  const projectDir = join(dataDir, "pipelines");
  const homeDir = join(home.folder, "pipelines");
  const chosen = settings.pipelines.store;
  const store: PipelineStore =
    chosen ??
    ((await hasPipelines(projectDir)) && !(await hasPipelines(homeDir)) ? "project" : "home");
  return {
    dir: store === "project" ? projectDir : homeDir,
    store,
    chosen: chosen !== undefined,
    homeDir,
    projectDir,
    folder: home.folder,
  };
}

// ── versions ────────────────────────────────────────────────────────────────

/** Who saved a version: the person, the agent whose proposal the person accepted, or nobody known (the text before). */
export type VersionAuthor = "person" | "agent" | "before";

export interface PipelineVersion {
  n: number;
  at: number;
  by: VersionAuthor;
  /** sha256 of the text, hex. */
  hash: string;
  summary?: string;
}

const VERSIONS_DIR = "pipeline-versions";
const INDEX = "versions.json";
/** The most versions kept of one pipeline; the oldest go first. */
export const MAX_PIPELINE_VERSIONS = 200;

export const textHash = (text: string): string => createHash("sha256").update(text).digest("hex");

const INDEX_V = 1;

const versionSchema = z
  .object({
    n: z.number().int().positive(),
    at: z.number().finite(),
    by: z.enum(["person", "agent", "before"]),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    summary: z.string().optional(),
  })
  .strict();

const indexSchema = z
  .object({
    v: z.literal(INDEX_V),
    versions: z.array(versionSchema),
  })
  .strict()
  .refine((index) => index.versions.every((v, i, all) => i === 0 || v.n > (all[i - 1]?.n ?? 0)), {
    message: "the numbers of the versions do not rise",
  });

/**
 * The folder of a pipeline's versions. A name is kept only when it is a pipeline's file name (the rule of a save and of
 * a proposal), so no name leaves the folder of the versions.
 */
function versionsDir(folder: string, name: string): string | undefined {
  return proposalNameProblem(name) === undefined ? join(folder, VERSIONS_DIR, name) : undefined;
}

async function readVersions(dir: string): Promise<PipelineVersion[]> {
  const path = join(dir, INDEX);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${path}: cannot read the list of versions (not JSON)`);
  }
  const v = typeof raw === "object" && raw !== null ? (raw as { v?: unknown }).v : undefined;
  if (typeof v === "number" && Number.isInteger(v) && v > INDEX_V) {
    throw new Error(
      `${path}: not a list of versions this kodel reads: it was written by a newer kodel (v ${v}); upgrade kodel`,
    );
  }
  const parsed = indexSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `${path}: not a list of versions this kodel reads (${parsed.error.issues[0]?.message ?? "invalid"})`,
    );
  }
  return parsed.data.versions.map((version) => ({
    n: version.n,
    at: version.at,
    by: version.by,
    hash: version.hash,
    ...(version.summary === undefined ? {} : { summary: version.summary }),
  }));
}

/** The versions of a pipeline, oldest first; none when nothing was saved here. */
export async function pipelineVersions(folder: string, name: string): Promise<PipelineVersion[]> {
  const dir = versionsDir(folder, name);
  return dir === undefined ? [] : readVersions(dir);
}

/** The text of one version, or undefined when it is not kept. */
export async function pipelineVersionText(
  folder: string,
  name: string,
  n: number,
): Promise<string | undefined> {
  const dir = versionsDir(folder, name);
  if (dir === undefined || !Number.isInteger(n) || n < 1) return undefined;
  return readFile(join(dir, `${n}.yaml`), "utf8").catch(() => undefined);
}

/**
 * Work on one pipeline under a lock its writers share across the node's processes: a save or an accept reads the file
 * it replaces and checks it against what the person saw, so the check and the write must not interleave with another.
 */
export async function withPipelineLock<T>(
  folder: string,
  name: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const problem = proposalNameProblem(name);
  if (problem !== undefined) throw new Error(problem);
  await ownFolder(join(folder, VERSIONS_DIR));
  return withDirLock(join(folder, VERSIONS_DIR, `${name}.save.lock`), fn);
}

/** Write a file through a temporary one and a rename, so a reader never sees half of it. */
export async function writeAtomic(path: string, text: string, mode = 0o600): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const handle = await open(tmp, "wx", mode);
  try {
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

async function ownFolder(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error(`${path} is not a folder of its own`);
}

/**
 * Keep a version of a pipeline: `before`, the text the save replaces, first when the last version kept is not it
 * (a pipeline saved here the first time, or changed by other means since).
 */
export async function recordPipelineVersion(
  folder: string,
  name: string,
  input: { text: string; by: VersionAuthor; at: number; summary?: string; before?: string },
): Promise<PipelineVersion> {
  const dir = versionsDir(folder, name);
  if (dir === undefined) throw new Error(proposalNameProblem(name));
  await ownFolder(dir);
  // Two saves at once would read one list and both write its next number: the read and the writes are one step.
  return withDirLock(`${dir}.lock`, async () => {
    const versions = await readVersions(dir);
    const add = async (
      text: string,
      by: VersionAuthor,
      summary?: string,
    ): Promise<PipelineVersion> => {
      const version: PipelineVersion = {
        n: (versions.at(-1)?.n ?? 0) + 1,
        at: input.at,
        by,
        hash: textHash(text),
        ...(summary === undefined ? {} : { summary }),
      };
      await writeAtomic(join(dir, `${version.n}.yaml`), text);
      versions.push(version);
      return version;
    };
    if (input.before !== undefined && versions.at(-1)?.hash !== textHash(input.before)) {
      await add(input.before, "before");
    }
    const made = await add(input.text, input.by, input.summary);
    const dropped = versions.splice(0, Math.max(0, versions.length - MAX_PIPELINE_VERSIONS));
    await writeAtomic(join(dir, INDEX), `${JSON.stringify({ v: INDEX_V, versions }, null, 1)}\n`);
    for (const old of dropped) await rm(join(dir, `${old.n}.yaml`), { force: true });
    return made;
  });
}

/** Write a pipeline file into the place: its folder made when missing, the file replaced at once. */
export async function writePipelineFile(dir: string, file: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, file), text, 0o644);
}
