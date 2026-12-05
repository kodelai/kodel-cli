/**
 * The registry of the node (`kodel daemon`): `<state base>/projects.yaml`, the projects one node
 * serves (TASK-JEGN). A user-written file with a `version`: a person may edit it, so it is read
 * strictly and every refusal names the key. `kodel project add|rm|pause|resume` and the node (a pause from a client) rewrite it; comments are not
 * kept. Version 3 gave every project its `uuid` (the one of its settings, `project.ts`); a file of an older
 * version is not read.
 */
import { stringify } from "yaml";
import { z } from "zod";
import { KodelError } from "../errors";
import { MANAGER_MODEL_ID } from "../model-id";
import { UUID_PATTERN } from "../project";

/** The one version this build reads and writes. */
export const REGISTRY_VERSION = 3;
export const REGISTRY_VERSIONS = [3] as const;
/** What a node of this build tells its record it reads (`registry` of the node record). */
export const REGISTRY_READ_VERSION = REGISTRY_VERSION;

/** The name of an engine in the `manager:` block: the shape of the names of `engines` profiles. */
export const MANAGER_ENGINE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

const managerEngineSchema = z.object({ model: z.string().regex(MANAGER_MODEL_ID) }).strict();
const managerSchema = z
  .object({ engines: z.record(z.string().regex(MANAGER_ENGINE_NAME), managerEngineSchema) })
  .strict();

/** What the person set for the manager sessions of the node: the model of each engine. */
export interface ManagerConfig {
  engines: Record<string, { model: string }>;
}

export const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PROJECT_ID_MAX = 40;

/** POSIX `/…`, Windows `C:\…` or `C:/…`, or a UNC `\\host\…`; the engine has no `node:path`. */
const isAbsolutePath = (path: string): boolean =>
  path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");

/** Who paused a queue: the name of the paired device, or `terminal` for the command. */
export const PAUSED_BY_MAX = 80;

const pauseSchema = z
  .object({
    by: z.string().min(1).max(PAUSED_BY_MAX),
    at: z.number().int().nonnegative(),
  })
  .strict();

/** A pause of the autostart: who stopped the queue and when (milliseconds). */
export interface AutostartPause {
  by: string;
  at: number;
}

const entrySchema = z
  .object({
    id: z
      .string()
      .regex(
        PROJECT_ID_PATTERN,
        "must be lowercase letters, digits and -, at most 40, not starting with -",
      ),
    /** The project's global id, the same as in its settings; never derived from the path or the id. */
    uuid: z.string().regex(UUID_PATTERN, "must be a lowercase uuid"),
    path: z.string().min(1).refine(isAbsolutePath, "must be an absolute path"),
    /** A pause of the project's autostart, written by the node when a person stops its queue. */
    paused: pauseSchema.optional(),
    /** When a person last resumed the project's queue: a new value also lifts the node's pause after dead workers. */
    resumed_at: z.number().int().nonnegative().optional(),
    // Written by builds before the node's `autostart` setting; passed over and dropped at the next write.
    serve: z.unknown().optional(),
    serve_on_at: z.unknown().optional(),
  })
  .strict();

/** The agents this machine runs at work at once by default: its executor's capacity (`docs/daemon.md`). */
export const DEFAULT_MAX_AGENTS = 4;
export const MAX_AGENTS_LIMIT = 64;

const executorSchema = z
  .object({ max_agents: z.number().int().min(1).max(MAX_AGENTS_LIMIT).optional() })
  .strict();

/** What the person set for the executor of the node: the machine that runs the agents. */
export interface ExecutorSettings {
  /** Agents at work at once on this machine, over every project and every kind of start. */
  max_agents: number;
}

const pluginsSchema = z.object({ trust_from_devices: z.boolean().optional() }).strict();

/** What the person set for the plugins of the node (TASK-PC62). */
export interface NodePluginSettings {
  /** Whether a paired device may confirm trust of a plugin from the window; off unless `true`. */
  trust_from_devices: boolean;
}

const registrySchema = z
  .object({
    version: z.number().int().min(1).max(REGISTRY_VERSION),
    /** Whether the node starts the ready tasks of its projects on its own; default true. */
    autostart: z.boolean().optional(),
    /** A pause of the autostart of every project, written by the node when a person stops the node's queue. */
    paused: pauseSchema.optional(),
    executor: executorSchema.optional(),
    plugins: pluginsSchema.optional(),
    // read apart: a fault in the block switches the managers off, never the projects
    manager: z.unknown().optional(),
    projects: z.array(entrySchema).default([]),
  })
  .strict();

export interface RegistryEntry {
  /** The short handle the person and the URLs use; unique on this node. */
  id: string;
  /** The project's global id (its settings hold the same one). */
  uuid: string;
  /** The canonical path of the checkout (`canonicalRoot`). */
  path: string;
  /** Its queue is paused: the node starts none of its tasks on its own until a person resumes it. */
  paused?: AutostartPause;
  /** When a person last resumed its queue (milliseconds). */
  resumed_at?: number;
}

export interface Registry {
  /** The version as the file said it. */
  version: number;
  projects: RegistryEntry[];
  /** `autostart:` as the file says it; absent: on (`autostartOf`). */
  autostart?: boolean;
  /** The pause of the node's queue, every project's. */
  paused?: AutostartPause;
  /** The `executor:` block as read; absent: the defaults (`maxAgentsOf`). */
  executor?: ExecutorSettings;
  /** The `plugins:` block; absent: trust from a terminal or the node's own machine only. */
  plugins?: NodePluginSettings;
  /** The `manager:` block, when it is there and right. */
  manager?: ManagerConfig;
  /** Why the block is not used (the text names the key); the projects work all the same. */
  managerProblem?: string;
  /** The block as read, kept to be written back word for word, a wrong one too (a person's, never mended). */
  managerRaw?: unknown;
}

export const emptyRegistry = (): Registry => ({ version: REGISTRY_VERSION, projects: [] });

/** The agents the node's executor runs at work at once: the registry's `executor.max_agents`, else the default. */
export const maxAgentsOf = (registry: Pick<Registry, "executor">): number =>
  registry.executor?.max_agents ?? DEFAULT_MAX_AGENTS;

/** Whether the node starts the ready tasks of its projects on its own: the registry's `autostart`, on by default. */
export const autostartOf = (registry: Pick<Registry, "autostart">): boolean =>
  registry.autostart ?? true;

/** The block of a registry that cannot be used, or `undefined` when it is right. */
const managerBlock = (raw: unknown): { manager: ManagerConfig } | { problem: string } => {
  const parsed = managerSchema.safeParse(raw);
  if (parsed.success) return { manager: { engines: parsed.data.engines } };
  const first = parsed.error.issues[0];
  if (first?.code === "unrecognized_keys") {
    const at = where(["manager", ...first.path]);
    return { problem: `${first.keys.map((key) => `${at}.${key}`).join(", ")}: unknown key` };
  }
  return {
    problem: `${where(["manager", ...(first?.path ?? [])])}: ${first?.message ?? "invalid"}`,
  };
};

const where = (path: (string | number)[]): string =>
  path.reduce<string>(
    (text, key) => (typeof key === "number" ? `${text}[${key}]` : text ? `${text}.${key}` : key),
    "",
  );

const invalid = (message: string) => new KodelError("CONFIG_INVALID", message);

/**
 * The registry from the parsed YAML (`null` for an empty file). Throws `CONFIG_INVALID` naming the
 * key; the caller adds the file.
 */
export function parseRegistry(raw: unknown): Registry {
  if (raw === null || raw === undefined) return emptyRegistry();
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("not a mapping");
  const version = (raw as { version?: unknown }).version;
  if (version === undefined) throw invalid(`version: missing; add "version: ${REGISTRY_VERSION}"`);
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw invalid(
      `version: ${JSON.stringify(version)} is not a version; write "version: ${REGISTRY_VERSION}"`,
    );
  }
  if (version > REGISTRY_VERSION) {
    throw invalid(`version ${version}: written by a newer kodel, upgrade kodel`);
  }
  if (version < REGISTRY_VERSION) {
    throw invalid(
      `version ${version}: this kodel reads version ${REGISTRY_VERSION} only (every project has a uuid); remove the file and register the projects again with kodel project add`,
    );
  }
  const parsed = registrySchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    if (first?.code === "unrecognized_keys") {
      const at = where(first.path);
      const keys = first.keys.map((key) => (at ? `${at}.${key}` : key));
      throw invalid(`${keys.join(", ")}: unknown key${keys.length > 1 ? "s" : ""}`);
    }
    throw invalid(`${where(first?.path ?? []) || "?"}: ${first?.message ?? "invalid"}`);
  }
  const projects = parsed.data.projects.map(
    (entry): RegistryEntry => ({
      id: entry.id,
      uuid: entry.uuid,
      path: entry.path,
      ...(entry.paused === undefined ? {} : { paused: { ...entry.paused } }),
      ...(entry.resumed_at === undefined ? {} : { resumed_at: entry.resumed_at }),
    }),
  );
  const ids = new Map<string, number>();
  const uuids = new Map<string, number>();
  const paths = new Map<string, number>();
  projects.forEach((entry, index) => {
    const uuid = uuids.get(entry.uuid);
    if (uuid !== undefined) {
      throw invalid(
        `projects[${index}].uuid: "${entry.uuid}" is already the uuid of projects[${uuid}]`,
      );
    }
    uuids.set(entry.uuid, index);
    const id = ids.get(entry.id);
    if (id !== undefined) {
      throw invalid(`projects[${index}].id: "${entry.id}" is already the id of projects[${id}]`);
    }
    ids.set(entry.id, index);
    const path = paths.get(entry.path);
    if (path !== undefined) {
      throw invalid(
        `projects[${index}].path: ${entry.path} is already registered as projects[${path}]`,
      );
    }
    paths.set(entry.path, index);
  });
  const registry: Registry = {
    version,
    projects,
    ...(parsed.data.autostart === undefined ? {} : { autostart: parsed.data.autostart }),
    ...(parsed.data.paused === undefined ? {} : { paused: { ...parsed.data.paused } }),
    ...(parsed.data.executor?.max_agents === undefined
      ? {}
      : { executor: { max_agents: parsed.data.executor.max_agents } }),
    ...(parsed.data.plugins?.trust_from_devices === true
      ? { plugins: { trust_from_devices: true } }
      : {}),
  };
  if (parsed.data.manager !== undefined) {
    registry.managerRaw = parsed.data.manager;
    const block = managerBlock(parsed.data.manager);
    if ("manager" in block) registry.manager = block.manager;
    else registry.managerProblem = block.problem;
  }
  return registry;
}

/**
 * The id a project gets from its folder's name: lowercase, every other character a `-`, repeats
 * collapsed, no `-` at either end, at most 40. `undefined` when nothing is left (the person gives `--id`).
 */
export function defaultProjectId(folderName: string): string | undefined {
  const id = folderName
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .slice(0, PROJECT_ID_MAX)
    .replace(/-+$/, "");
  return id === "" ? undefined : id;
}

/** The text of the registry as the node writes it; a pause is written only while it holds. */
export function registryText(registry: Registry): string {
  const executor =
    registry.executor === undefined ? undefined : { max_agents: registry.executor.max_agents };
  const plugins = registry.plugins?.trust_from_devices ? { trust_from_devices: true } : undefined;
  const head = {
    version: registry.version,
    ...(registry.autostart === undefined ? {} : { autostart: registry.autostart }),
    ...(registry.paused === undefined ? {} : { paused: { ...registry.paused } }),
    ...(executor === undefined ? {} : { executor }),
    ...(plugins === undefined ? {} : { plugins }),
    ...(registry.managerRaw === undefined ? {} : { manager: registry.managerRaw }),
  };
  const entries = registry.projects.map((entry) => ({
    id: entry.id,
    uuid: entry.uuid,
    path: entry.path,
    ...(entry.paused === undefined ? {} : { paused: { ...entry.paused } }),
    ...(entry.resumed_at === undefined ? {} : { resumed_at: entry.resumed_at }),
  }));
  const checked = parseRegistry({ ...head, projects: entries });
  return stringify({ ...head, version: checked.version, projects: entries });
}
