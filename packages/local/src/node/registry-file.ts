/**
 * The registry of the node on disk, `<state base>/projects.yaml` (TASK-JEGN): the projects one
 * `kodel daemon` serves. Read on every cycle of the node, so a change by `kodel project add|rm|pause|resume`
 * (or a pause from a client) is picked up without a restart. A change is made under a lock file, from the file as it is then, and
 * written with a rename, so two writers at once both land and a reader never sees half a file.
 */
import { readFileSync } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type ConnectorGrant, KodelError } from "@kodel-ai/pipeline-core";
import {
  type AutostartPause,
  defaultProjectId,
  PAUSED_BY_MAX,
  PROJECT_ID_PATTERN,
  PROJECT_SETTINGS_FILE,
  parseRegistry,
  REGISTRY_VERSION,
  type Registry,
  type RegistryEntry,
  registryText,
} from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import { CONFIG_FILE } from "../config";
import { nodeProjectFolder, writeRoots } from "../node-roots";
import { processIdentity } from "../process-table";
import { ensureProjectIdentity } from "../project-identity";
import { canonicalRoot, DATA_DIR } from "../project-locate";
import { parseStorageLines } from "../storage-paths";
import { type NodeProcessCheck, nodePlace, readNodeRecord } from "./record-file";

export const REGISTRY_FILE = "projects.yaml";

/** How long a change waits for another writer, and when a lock is stale (the task store's rule). */
const LOCK_WAIT_MS = 3_000;
const LOCK_STALE_MS = 15_000;

export const registryFile = (base: string): string => join(base, REGISTRY_FILE);

const LIST_HINT = "see kodel project ls";

/** The registry; a missing file is an empty one. Throws `CONFIG_INVALID` naming the file. */
export async function readRegistry(base: string): Promise<Registry> {
  const file = registryFile(base);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseRegistry(undefined);
    throw error;
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new KodelError(
      "CONFIG_INVALID",
      `${file}: not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return parseRegistry(raw);
  } catch (error) {
    if (error instanceof KodelError) throw new KodelError(error.code, `${file}: ${error.message}`);
    throw error;
  }
}

/** `readRegistry`, synchronously: for the sandbox of a command, asked at its start (TASK-M4CA). */
export function readRegistrySync(base: string): Registry {
  const file = registryFile(base);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseRegistry(undefined);
    throw error;
  }
  try {
    return parseRegistry(parse(text));
  } catch (error) {
    if (error instanceof KodelError) throw new KodelError(error.code, `${file}: ${error.message}`);
    throw new KodelError("CONFIG_INVALID", `${file}: not valid YAML: ${(error as Error).message}`);
  }
}

/**
 * One writer at a time, as the task store does it: a lock file made with `wx` beside the registry;
 * one a crashed process left is taken over once it is old.
 */
async function withLock<T>(base: string, work: () => Promise<T>): Promise<T> {
  const lock = `${registryFile(base)}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // The state base was removed under us (or not made yet): make it, then try again until the deadline.
      if (code === "ENOENT" && Date.now() <= deadline) {
        await mkdir(base, { recursive: true, mode: 0o700 });
        continue;
      }
      if (code !== "EEXIST") throw error;
      const held = await lstat(lock).catch(() => undefined);
      // Released between the two calls: take it again, never unlink it (it may be another writer's by then).
      if (!held) continue;
      if (Date.now() - held.mtimeMs > LOCK_STALE_MS) {
        await unlink(lock).catch(() => undefined);
        continue;
      }
      if (Date.now() > deadline) {
        throw new KodelError(
          "STATE_LOCKED",
          `${registryFile(base)} is being changed by another process; try again in a moment`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 20));
    }
  }
  try {
    return await work();
  } finally {
    await unlink(lock).catch(() => undefined);
  }
}

/**
 * Change the registry: under the lock, `change` gets the file as it is now and returns the new one
 * (or throws to change nothing). Returns what was written.
 */
export async function updateRegistry(
  base: string,
  change: (registry: Registry) => Registry | Promise<Registry>,
  options: { node?: NodeProcessCheck } = {},
): Promise<Registry> {
  await mkdir(base, { recursive: true, mode: 0o700 });
  return withLock(base, async () => {
    const current = await readRegistry(base);
    await guardManagerBlock(base, current, options.node);
    const next = await change(current);
    const text = registryText(next);
    const file = registryFile(base);
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
    try {
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
    const written = parseRegistry(parse(text));
    await writeRoots(base, written.projects);
    return written;
  });
}

/** Write the line copy of the registry (`node-roots.ts`) from the registry as it is: the node does it when it starts. */
export async function syncRoots(base: string): Promise<void> {
  await mkdir(base, { recursive: true, mode: 0o700 });
  await withLock(base, async () => writeRoots(base, (await readRegistry(base)).projects));
}

/** Why a change of the registry was refused, for a caller that answers with a code of its own. */
export type RegistryRefusal =
  | "already_registered"
  | "id_taken"
  | "same_history"
  | "bad_id"
  | "no_id_from_name"
  | "unknown_project"
  | "restart_node";

const refused = (reason: RegistryRefusal, message: string) =>
  new KodelError("INVALID_ARGUMENTS", message, undefined, { reason });

export const RESTART_NODE_FIRST =
  "restart the node first: kodel daemon stop, then kodel daemon run";

/**
 * A registry with a `manager:` block is not written while a node that cannot read it may be running: it would
 * stay on the last registry it read (the old node keeps it when it refuses the file) and ignore what the person
 * just changed. Closed when in doubt: a node whose liveness cannot be checked (no recorded identity, no process
 * table) counts as running. No record of a node: nothing to protect. Q-1 A of the plan of stage 4.
 */
async function guardManagerBlock(
  base: string,
  registry: Registry,
  node: NodeProcessCheck | undefined,
): Promise<void> {
  if (registry.managerRaw === undefined) return;
  const read = await readNodeRecord(nodePlace({ base }), node ?? {});
  if (read === undefined) return;
  if (read.kind === "unreadable") {
    throw refused(
      "restart_node",
      `${RESTART_NODE_FIRST} (the record of the node cannot be read: ${read.why})`,
    );
  }
  if ((read.record.registry ?? 1) >= REGISTRY_VERSION) return;
  const windows = (node?.platform ?? process.platform) === "win32";
  const known =
    windows ||
    node?.isSame !== undefined ||
    (read.record.identity !== undefined && processIdentity(process.pid) !== undefined);
  if (read.alive || !known) {
    throw refused(
      "restart_node",
      `${RESTART_NODE_FIRST}: the node (build ${read.record.build}, pid ${read.record.pid}) cannot read a registry with a manager: block`,
    );
  }
}

/** The keys a project of the node does not read: its data is in its folder whatever they say. */
const PLACE_KEYS = ["storage", "project_id"] as const;

/**
 * The config of a checkout as a project of the node keeps it: the text of `<root>/.kodel/config.yaml` without the
 * lines of `storage` and `project_id`; `undefined` when the checkout has none.
 */
export async function importedConfigText(root: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(join(root, DATA_DIR, CONFIG_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // The matcher refuses a key set twice: such a file is not taken in.
  parseStorageLines(text);
  return text
    .split(/(?<=\n)/)
    .filter((line) => !PLACE_KEYS.some((key) => line.startsWith(`${key}:`)))
    .join("");
}

/** The config a new project of the node starts with when its checkout has none. */
export const BASIC_NODE_CONFIG = "version: 1\n";

export interface AddProjectInput {
  /** The checkout; brought to its canonical path. */
  root: string;
  /** The config the project starts with when its folder has none; by default the checkout's (`importedConfigText`), else a basic one. */
  config?: string;
  /** The id; by default made from the folder's name. */
  id?: string;
  /** The environment the settings of the project are found with; the state base is always `base`. */
  env?: Record<string, string | undefined>;
}

function checkFree(registry: Registry, path: string, id: string): void {
  const same = registry.projects.find((other) => other.path === path);
  if (same !== undefined) {
    throw refused(
      "already_registered",
      `${path} is already registered as ${same.id}; ${LIST_HINT}`,
    );
  }
  if (registry.projects.some((other) => other.id === id)) {
    throw refused("id_taken", `the id ${id} is taken; give another with --id (${LIST_HINT})`);
  }
}

export interface AddedProject extends RegistryEntry {
  /** The project's folder under the state base: its config, settings and history. */
  folder: string;
  /** Where its config came from: the checkout's `.kodel/config.yaml`, one given, a basic one, or the folder had one. */
  config: "imported" | "given" | "basic" | "kept";
}

/**
 * Register a checkout. The project's folder is `<base>/projects/<id>`: its config is written there the first time (the
 * checkout's `.kodel/config.yaml` taken in without `storage` and `project_id`, else a basic one), and its uuid is made
 * in its settings there. Refuses one already registered (under any spelling `canonicalRoot` brings to one), a taken or
 * empty id, and a folder that holds the uuid of another registered project.
 */
export async function addProject(base: string, input: AddProjectInput): Promise<AddedProject> {
  const path = await canonicalRoot(input.root);
  let id = input.id;
  if (id === undefined) {
    id = defaultProjectId(basename(path));
    if (id === undefined) {
      throw refused(
        "no_id_from_name",
        `no id can be made from the folder name of ${path}; give one with --id`,
      );
    }
  } else if (!PROJECT_ID_PATTERN.test(id)) {
    throw refused(
      "bad_id",
      `id "${id}" must be lowercase letters, digits and -, at most 40, not starting with -`,
    );
  }
  const chosen = id;
  // Refused before anything is written into the folder of the id: it may be another project's.
  checkFree(await readRegistry(base), path, chosen);
  const folder = nodeProjectFolder(base, chosen);
  const configFile = join(folder, CONFIG_FILE);
  let config: AddedProject["config"] = "kept";
  const kept = await lstat(configFile).then(
    () => true,
    () => false,
  );
  if (!kept) {
    const imported = input.config === undefined ? await importedConfigText(path) : undefined;
    config = input.config !== undefined ? "given" : imported !== undefined ? "imported" : "basic";
    await mkdir(folder, { recursive: true, mode: 0o700 });
    try {
      await writeFile(configFile, input.config ?? imported ?? BASIC_NODE_CONFIG, {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      // Another add of the same project wrote it first: the registry below decides which one is registered.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      config = "kept";
    }
  }
  const identity = await ensureProjectIdentity(
    path,
    {
      ...(input.env ?? process.env),
      KODEL_STATE_DIR: base,
    },
    { root: path, folder, file: join(folder, PROJECT_SETTINGS_FILE) },
  );
  const entry: RegistryEntry = {
    id: chosen,
    uuid: identity.uuid,
    path,
  };
  await updateRegistry(base, async (registry) => {
    checkFree(registry, path, chosen);
    const twin = registry.projects.find((other) => other.uuid === entry.uuid);
    if (twin !== undefined) {
      throw refused(
        "same_history",
        `${twin.id} (${twin.path}) is the same project (uuid ${entry.uuid}): one checkout of it is served; remove it first`,
      );
    }
    return { ...registry, projects: [...registry.projects, entry] };
  });
  return { ...entry, folder, config };
}

const unknownId = (id: string) =>
  refused("unknown_project", `no project ${id} is registered; ${LIST_HINT}`);

/** Unregister a project; returns the entry it removed. */
export async function removeProject(base: string, id: string): Promise<RegistryEntry> {
  let removed: RegistryEntry | undefined;
  await updateRegistry(base, (registry) => {
    removed = registry.projects.find((entry) => entry.id === id);
    if (removed === undefined) throw unknownId(id);
    return { ...registry, projects: registry.projects.filter((entry) => entry.id !== id) };
  });
  return removed as RegistryEntry;
}

/**
 * Pause or resume the autostart of one project (`project`) or of the whole node (no `project`): a pause says who
 * stopped the queue and when; a resume removes it. Returns the pause as written, `undefined` after a resume.
 */
export async function setAutostartPause(
  base: string,
  input: { project?: string; paused: boolean; by: string; at: number },
): Promise<AutostartPause | undefined> {
  const pause: AutostartPause | undefined = input.paused
    ? { by: input.by.slice(0, PAUSED_BY_MAX), at: input.at }
    : undefined;
  await updateRegistry(base, (registry) => {
    if (input.project === undefined) {
      const { paused: _was, ...rest } = registry;
      return pause === undefined ? rest : { ...rest, paused: pause };
    }
    if (!registry.projects.some((entry) => entry.id === input.project)) {
      throw unknownId(input.project);
    }
    return {
      ...registry,
      projects: registry.projects.map((entry) => {
        if (entry.id !== input.project) return entry;
        const { paused: _was, ...rest } = entry;
        return pause === undefined ? { ...rest, resumed_at: input.at } : { ...rest, paused: pause };
      }),
    };
  });
  return pause;
}

/**
 * Set where a clone from the window goes by default (`projects_folder`), or go back to `~/Projects` with
 * `undefined`. Returns the registry as written.
 */
export async function setProjectsFolder(
  base: string,
  folder: string | undefined,
): Promise<Registry> {
  return updateRegistry(base, (registry) => {
    const { projects_folder: _was, ...rest } = registry;
    return folder === undefined ? rest : { ...rest, projects_folder: folder };
  });
}

/** What the person sets for the manager conversations in the window: a key left out stays as it is. */
export interface ManagerSettingsInput {
  /** `""` takes them away. */
  instructions?: string;
  /** `null` goes back to the default. */
  idle_stop_s?: number | null;
  wake?: boolean;
}

/**
 * The person's settings of the node's manager conversations, written into the `manager:` block of the registry beside
 * the connectors granted. A block that cannot be read is not written over: the refusal says why.
 */
export async function setManagerSettings(
  base: string,
  input: ManagerSettingsInput,
): Promise<Registry> {
  return updateRegistry(base, (registry) => {
    if (registry.managerProblem !== undefined) {
      throw new KodelError(
        "CONFIG_INVALID",
        `the manager: block of projects.yaml is not used (${registry.managerProblem}); fix it first`,
      );
    }
    const next: Record<string, unknown> = {
      ...(typeof registry.managerRaw === "object" && registry.managerRaw !== null
        ? (registry.managerRaw as Record<string, unknown>)
        : {}),
    };
    if (input.instructions !== undefined) {
      if (input.instructions.trim() === "") delete next.instructions;
      else next.instructions = input.instructions;
    }
    if (input.idle_stop_s === null) delete next.idle_stop_s;
    else if (input.idle_stop_s !== undefined) next.idle_stop_s = input.idle_stop_s;
    // on is the default: only off is written
    if (input.wake === true) delete next.wake;
    else if (input.wake === false) next.wake = false;
    const { managerRaw: _raw, manager: _manager, ...others } = registry;
    return Object.keys(next).length === 0 ? others : { ...others, managerRaw: next };
  });
}

/**
 * Grant a connector of the node's catalog to the node's manager sessions, or take the grant away (`undefined`):
 * `manager.connectors` of the registry, the person's (TASK-YX58). A `manager:` block that cannot be read is not
 * written over: the refusal says why.
 */
export async function setManagerConnectorGrant(
  base: string,
  id: string,
  grant: ConnectorGrant | undefined,
): Promise<Registry> {
  return updateRegistry(base, (registry) => {
    if (registry.managerProblem !== undefined) {
      throw new KodelError(
        "CONFIG_INVALID",
        `the manager: block of projects.yaml is not used (${registry.managerProblem}); fix it first`,
      );
    }
    const raw =
      typeof registry.managerRaw === "object" && registry.managerRaw !== null
        ? (registry.managerRaw as Record<string, unknown>)
        : {};
    const grants = { ...(registry.manager?.connectors ?? {}) };
    if (grant === undefined) delete grants[id];
    else grants[id] = grant;
    const { connectors: _was, ...rest } = raw;
    const next = Object.keys(grants).length === 0 ? rest : { ...rest, connectors: grants };
    const { managerRaw: _raw, manager: _manager, ...others } = registry;
    return Object.keys(next).length === 0 ? others : { ...others, managerRaw: next };
  });
}
