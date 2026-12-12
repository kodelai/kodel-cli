/**
 * The archive of a project kept by this file node (`docs/archive.md`): what the node keeps of one project, gathered
 * into the format of `@kodel-ai/pipeline-core` (`archive.ts`), and an archive written back into the empty place of a
 * project on this node. The codec checks every rule; this file only knows where the node keeps each part:
 *
 * - `settings`: the project's settings under the state base (`project-settings.ts`), with its identity;
 * - `pipelines`: the project's pipelines where it keeps them (`pipelines.store`: the checkout's `.kodel/pipelines/`, or
 *   the project's folder under the state base) and the proposals made outside a run;
 * - `tasks`: the task files, when the node keeps them (`tasks.store: home`); in the repository they are code;
 * - `runs` and `attachments`: every run's folder and the index of hook sessions (`sessions.jsonl`);
 * - `sessions`: the folders of the agent sessions that name the project (`docs/session-formats.md`).
 *
 * What is the machine's own stays: the trusted hashes of runs, the name markers and sockets of sessions, locks,
 * worktrees and workspaces. Nothing here drains the project first: that is the caller's (the move).
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rm, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  type ArchiveContentSection,
  type ArchiveEntry,
  type ArchiveManifest,
  decodeProjectArchive,
  encodeProjectArchive,
  isLocalSessionId,
  isRunId,
  KodelError,
  type ProjectArchive,
} from "@kodel-ai/pipeline-core";
import { type ProjectSettings, parseProjectSettings } from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import { pipelinePlace } from "./pipeline-store";
import { ensureProjectIdentity } from "./project-identity";
import { DATA_DIR } from "./project-locate";
import {
  type ProjectHome,
  projectHome,
  readProjectSettings,
  taskStoreRoot,
} from "./project-settings";
import { sessionPlace } from "./session-paths";
import {
  ensurePlace,
  placeOfRoot,
  resolveBase,
  StoragePathsError,
  type StoragePlace,
} from "./storage-paths";

type Env = Record<string, string | undefined>;

/** The sha256 the codec hashes the entries with. */
export const archiveSha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

export interface ProjectArchiveSource {
  root: string;
  env?: Env;
  /** The name people know the project by (the id in the node's registry); the folder's name by default. */
  name?: string;
  /** The clock of the export, ms. */
  now?: () => number;
  /** The user whose session folders are read; this process's by default. */
  uid?: number;
}

export interface ProjectArchiveTarget {
  /** The checkout the project is placed at on this node (a fresh clone of its primary repository). */
  root: string;
  env?: Env;
  uid?: number;
}

const placeOf = async (root: string, env: Env): Promise<StoragePlace> => {
  try {
    return await placeOfRoot(root, env);
  } catch (error) {
    if (error instanceof StoragePathsError) throw new KodelError("CONFIG_INVALID", error.message);
    throw error;
  }
};

/** A lock is the state of a process of this machine, never of the project. */
const isMachineOwn = (name: string): boolean => name.endsWith(".lock");

/**
 * Every regular file under `dir`, by its `/`-separated path from it; nothing for a folder that is not there. A link
 * is refused: the node never writes one into its state, and following one could take a file from elsewhere. A pipe
 * or a socket (the input of a session) is the machine's and is left out.
 */
async function filesUnder(dir: string, prefix = ""): Promise<ArchiveEntry[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const out: ArchiveEntry[] = [];
  for (const name of names) {
    if (isMachineOwn(name)) continue;
    const path = join(dir, name);
    const info = await lstat(path);
    const at = prefix === "" ? name : `${prefix}/${name}`;
    if (info.isSymbolicLink()) {
      throw new KodelError(
        "ARCHIVE_INVALID",
        `project archive: ${path} is a link; it is not archived`,
      );
    }
    if (info.isDirectory()) out.push(...(await filesUnder(path, at)));
    else if (info.isFile()) out.push({ path: at, bytes: new Uint8Array(await readFile(path)) });
  }
  return out;
}

const under = (prefix: string, entries: ArchiveEntry[]): ArchiveEntry[] =>
  entries.map((entry) => ({ path: `${prefix}/${entry.path}`, bytes: entry.bytes }));

/** The folders of `dir` whose name passes `keep`, sorted. */
async function foldersIn(dir: string, keep: (name: string) => boolean): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && keep(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** The project of a session folder, from its `session.json`; `undefined` when it names none or cannot be read. */
async function sessionProject(folder: string): Promise<string | undefined> {
  try {
    const record = JSON.parse(await readFile(join(folder, "session.json"), "utf8")) as {
      project?: unknown;
    };
    return typeof record.project === "string" ? record.project : undefined;
  } catch {
    return undefined;
  }
}

const sessionsDir = (root: string, env: Env, uid: number | undefined): string =>
  sessionPlace({ base: resolveBase(env), root, ...(uid === undefined ? {} : { uid }) }).dir;

/** What this node keeps of the project at `root`, as the codec takes it. */
export async function collectProjectArchive(source: ProjectArchiveSource): Promise<ProjectArchive> {
  const env = source.env ?? process.env;
  const identity = await ensureProjectIdentity(source.root, env);
  const home = await projectHome(source.root, env);
  const settings = await readProjectSettings(home);
  const place = await placeOf(home.root, env);

  const runs: ArchiveEntry[] = [];
  const attachments: ArchiveEntry[] = [];
  for (const runId of await foldersIn(place.runsRoot, isRunId)) {
    for (const entry of under(runId, await filesUnder(join(place.runsRoot, runId)))) {
      (entry.path.startsWith(`${runId}/attachments/`) ? attachments : runs).push(entry);
    }
  }
  try {
    runs.push({
      path: "sessions.jsonl",
      bytes: new Uint8Array(await readFile(place.sessionsPath)),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // The pipelines where the project keeps them: the checkout's, or the node's (`pipelines.store: home`).
  const pipelines = await pipelinePlace(home.root, { env, home });

  const sessions: ArchiveEntry[] = [];
  const dir = sessionsDir(home.root, env, source.uid);
  for (const id of await foldersIn(dir, isLocalSessionId)) {
    if ((await sessionProject(join(dir, id))) !== identity.uuid) continue;
    sessions.push(...under(id, await filesUnder(join(dir, id))));
  }

  return {
    project: {
      uuid: identity.uuid,
      name: source.name ?? basename(home.root),
      epoch: identity.epoch,
      repositories: identity.repositories,
    },
    exportedAt: (source.now ?? Date.now)(),
    sections: {
      settings: [{ path: "settings.yaml", bytes: new Uint8Array(await readFile(home.file)) }],
      pipelines: [
        ...under("pipelines", await filesUnder(pipelines.dir)),
        ...under("proposals", await filesUnder(place.proposalsRoot)),
      ],
      tasks:
        settings.tasks.store === "home"
          ? await filesUnder(join(taskStoreRoot(home, settings), "tasks"))
          : [],
      runs,
      attachments,
      sessions,
    },
  };
}

/** The archive of the project at `root`, as bytes. */
export async function exportProjectArchive(source: ProjectArchiveSource): Promise<Uint8Array> {
  return encodeProjectArchive(await collectProjectArchive(source), archiveSha256);
}

const exists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

const hasAny = async (dir: string): Promise<boolean> => {
  try {
    return (await readdir(dir)).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

const hasPipelineFiles = async (dir: string): Promise<boolean> => {
  try {
    return (await readdir(dir)).some((name) => name.endsWith(".yaml") || name.endsWith(".yml"));
  } catch {
    return false;
  }
};

const refused = (message: string): KodelError =>
  new KodelError("ARCHIVE_INVALID", `project archive: ${message}`);

/** Whether `child` is `parent` or lies under it, by the names alone. */
const within = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Refuses a place for a new file (or folder) that goes through a link or a file: every part of its path below the
 * folder it is placed from (the checkout, which an agent writes, or the state base) must be a real folder or not there
 * yet, and the last one a regular file (a folder) or not there.
 */
async function assertPlainPath(
  path: string,
  anchors: readonly string[],
  kind: "file" | "folder" = "file",
): Promise<void> {
  const anchor = anchors.filter((a) => within(a, path)).sort((a, b) => b.length - a.length)[0];
  if (anchor === undefined) {
    throw refused(`${path} is neither in the project's checkout nor under the node's state`);
  }
  const parts = relative(anchor, path).split(sep);
  let at = anchor;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(at);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (info.isSymbolicLink()) throw refused(`${at} is a link; nothing is written through it`);
    const folder = i < parts.length - 1 || kind === "folder";
    if (folder && !info.isDirectory()) throw refused(`${at} is in the way: it is not a folder`);
    if (!folder && !info.isFile()) throw refused(`${at} is in the way: it is not a file`);
  }
}

/** What an import made, to be taken away again when it fails half way. */
class Made {
  private readonly files: string[] = [];
  private readonly folders: string[] = [];

  /** A folder and the ones above it that were not there, noted. */
  async folder(dir: string): Promise<void> {
    const first = await mkdir(dir, { recursive: true, mode: 0o700 });
    if (first === undefined) return;
    const chain: string[] = [];
    for (let at = dir; ; at = dirname(at)) {
      chain.unshift(at);
      if (at === first || dirname(at) === at) break;
    }
    this.folders.push(...chain);
  }

  /** A new private file with these bytes; one that is there already is never replaced. */
  async file(path: string, bytes: Uint8Array): Promise<void> {
    await this.folder(dirname(path));
    const handle = await open(path, "wx", 0o600);
    this.files.push(path);
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
  }

  /** Takes away what was made, files first, then the folders from the deepest; a folder another wrote into stays. */
  async undo(also: readonly string[] = []): Promise<void> {
    for (const file of this.files.reverse()) await rm(file, { force: true }).catch(() => undefined);
    for (const folder of [...this.folders.reverse(), ...also]) {
      await rmdir(folder).catch(() => undefined);
    }
  }
}

interface Targets {
  home: ProjectHome;
  place: StoragePlace;
  tasks: string;
  sessions: string;
  pipelines: string;
}

/** Where each entry of the archive goes on this node. */
function targetOf(section: ArchiveContentSection, path: string, at: Targets): string {
  const rest = path.split("/");
  switch (section) {
    case "settings":
      return at.home.file;
    case "pipelines":
      return rest[0] === "proposals"
        ? join(at.place.proposalsRoot, ...rest.slice(1))
        : join(at.pipelines, ...rest.slice(1));
    case "tasks":
      return join(at.tasks, ...rest);
    case "runs":
      return path === "sessions.jsonl" ? at.place.sessionsPath : join(at.place.runsRoot, ...rest);
    case "attachments":
      return join(at.place.runsRoot, ...rest);
    case "sessions":
      return join(at.sessions, ...rest);
  }
}

/**
 * Where the archive's pipelines go: the place its settings choose, else the one this node would find for them (the
 * checkout's when it has pipelines, as a clone of a project that keeps them there has).
 */
async function pipelinesTarget(
  home: ProjectHome,
  settings: ProjectSettings,
  anchors: readonly string[],
): Promise<string> {
  const projectDir = join(home.root, DATA_DIR, "pipelines");
  const homeDir = join(home.folder, "pipelines");
  let store = settings.pipelines.store;
  if (store === undefined) {
    // What the checkout holds is looked at only through real folders of its own.
    await assertPlainPath(projectDir, anchors, "folder");
    store = (await hasPipelineFiles(projectDir)) ? "project" : "home";
  }
  return store === "project" ? projectDir : homeDir;
}

/**
 * Place an archive into the project at `root` on this node, which must hold none of the project's state yet: no
 * settings, no run, no proposal, no pipeline or task file of the node, no session of the project. A pipeline file the
 * checkout already has must be the archive's, byte for byte, and is kept; one it lacks is written. Everything is
 * checked before the first file is written, nothing is written through a link, no file is ever replaced, and an import
 * that fails half way takes away what it wrote. The epoch is the archive's: taking the next one is the move's step, not
 * this.
 */
export async function importProjectArchive(
  bytes: Uint8Array,
  target: ProjectArchiveTarget,
): Promise<{ manifest: ArchiveManifest; written: number }> {
  const env = target.env ?? process.env;
  const { manifest, archive } = decodeProjectArchive(bytes, archiveSha256);
  const home = await projectHome(target.root, env);
  const place = await placeOf(home.root, env);
  const settingsEntry = archive.sections.settings[0] as ArchiveEntry;
  const settings = parseProjectSettings(parse(new TextDecoder().decode(settingsEntry.bytes)));
  const tasksOnNode = settings.tasks.store === "home";
  const anchors = [home.root, resolveBase(env), ...(place.base === undefined ? [] : [place.base])];
  const at: Targets = {
    home,
    place,
    tasks: join(taskStoreRoot(home, settings), "tasks"),
    sessions: sessionsDir(home.root, env, target.uid),
    pipelines: await pipelinesTarget(home, settings, anchors),
  };

  if (await exists(home.file)) {
    throw refused(
      `${home.file} is there already: this node keeps settings of a project at ${home.root}`,
    );
  }
  // Tasks in the repository are code: a clone has them, and the archive holds none.
  if (!tasksOnNode && archive.sections.tasks.length > 0) {
    throw refused("it holds task files, but its settings keep the tasks in the repository");
  }
  const empty = [
    place.runsRoot,
    place.proposalsRoot,
    join(home.folder, "pipelines"),
    ...(tasksOnNode ? [at.tasks] : []),
  ];
  for (const dir of empty) {
    if (await hasAny(dir)) throw refused(`${dir} is not empty: the place of the project is taken`);
  }
  if (await exists(place.sessionsPath)) throw refused(`${place.sessionsPath} is there already`);
  for (const id of await foldersIn(at.sessions, isLocalSessionId)) {
    if ((await sessionProject(join(at.sessions, id))) === archive.project.uuid) {
      throw refused(`session ${id} of the project is on this node already`);
    }
  }

  const writes: { path: string; bytes: Uint8Array }[] = [];
  const sections = Object.entries(archive.sections) as [ArchiveContentSection, ArchiveEntry[]][];
  for (const [section, entries] of sections) {
    for (const entry of entries) {
      const path = targetOf(section, entry.path, at);
      await assertPlainPath(path, anchors);
      if (section === "pipelines" && entry.path.startsWith("pipelines/")) {
        let have: Uint8Array | undefined;
        try {
          have = new Uint8Array(await readFile(path));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (have !== undefined) {
          if (Buffer.compare(have, entry.bytes) !== 0) {
            throw refused(
              `${path} differs from the archive's ${entry.path}; commit or remove it first`,
            );
          }
          continue;
        }
      } else if (await exists(path)) {
        throw refused(`${path} is there already`);
      }
      writes.push({ path, bytes: entry.bytes });
    }
  }

  // The folders `ensurePlace` makes that are not there yet: taken away again with the rest.
  const placeFolders =
    place.mode === "home" && place.base !== undefined && place.tree !== undefined
      ? [
          join(place.base, "projects"),
          place.tree,
          place.runsRoot,
          dirname(place.proposalsRoot),
          place.proposalsRoot,
        ]
      : [];
  const missing: string[] = [];
  for (const dir of placeFolders) if (!(await exists(dir))) missing.push(dir);
  const made = new Made();
  try {
    await ensurePlace(place);
    for (const write of writes) await made.file(write.path, write.bytes);
  } catch (error) {
    await made.undo(missing.reverse());
    throw error;
  }
  return { manifest, written: writes.length };
}
