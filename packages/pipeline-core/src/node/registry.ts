/**
 * The registry of the node (`kodel daemon`): `<state base>/projects.yaml`, the projects one node
 * serves (TASK-JEGN). A user-written file with a `version`: a person may edit it, so it is read
 * strictly and every refusal names the key. `kodel project add|rm|pause|resume` and the node (a pause from a client) rewrite it; comments are not
 * kept. Version 3 gave every project its `uuid` (the one of its settings, `project.ts`); a file of an older
 * version is not read.
 */

import { stringify } from "yaml";
import { z } from "zod";
import { type ConnectorGrants, connectorGrantsSchema } from "../connector-catalog";
import { KodelError } from "../errors";
import { UUID_PATTERN } from "../project";
import {
  DOCKER_SANDBOX_DEFAULTS,
  defaultSandboxSettings,
  SANDBOX_MODES,
  type SandboxSettings,
} from "../sandbox";
import {
  narrowSandbox,
  TEMPLATE_SLUG,
  type TemplateSandboxLayer,
  templateLayerSchema,
} from "../workspace-template";
import { PROJECT_ID_PATTERN } from "./project-id";

/** The one version this build reads and writes. */
export const REGISTRY_VERSION = 3;
export const REGISTRY_VERSIONS = [3] as const;
/** What a node of this build tells its record it reads (`registry` of the node record). */
export const REGISTRY_READ_VERSION = REGISTRY_VERSION;

/** The most the person's instructions to the managers hold, in bytes: they go into every session's first turn. */
export const MANAGER_INSTRUCTIONS_BYTES = 8 * 1024;
/** How long an idle conversation keeps its process, in seconds: a minute to a week (`IDLE_STOP_LIMITS`). */
export const MANAGER_IDLE_STOP_S = { min: 60, max: 7 * 24 * 3_600 } as const;

const managerSchema = z
  .object({
    /** The connectors of the node's catalog its manager sessions may call (TASK-YX58, `docs/connectors.md`). */
    connectors: connectorGrantsSchema.optional(),
    /** What every manager conversation of the node is told, after kodel's rules. */
    instructions: z
      .string()
      .refine((text) => new TextEncoder().encode(text).length <= MANAGER_INSTRUCTIONS_BYTES, {
        message: `at most ${MANAGER_INSTRUCTIONS_BYTES} bytes`,
      })
      .optional(),
    /** Seconds without a turn after which a conversation frees its process. */
    idle_stop_s: z
      .number()
      .int()
      .min(MANAGER_IDLE_STOP_S.min)
      .max(MANAGER_IDLE_STOP_S.max)
      .optional(),
    /** Whether the holder wakes a conversation when an agent it started needs the person (on by default). */
    wake: z.boolean().optional(),
  })
  .strict();

/**
 * What the person set for the manager sessions of the node: the connectors granted, the instructions every
 * conversation is told, how long an idle one keeps its process and whether it is woken. The engine, the model and the
 * effort are chosen per conversation in the window, which keeps the last choice on the device.
 */
export interface ManagerConfig {
  connectors?: ConnectorGrants;
  instructions?: string;
  idle_stop_s?: number;
  wake?: boolean;
}

export { PROJECT_ID_PATTERN };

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

const sandboxPathSchema = z
  .string()
  .min(1)
  .max(4096)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  .refine((path) => !/[\u0000-\u001f\u007f]/.test(path), "has a control character in it")
  .refine(
    (path) => path.startsWith("/") || path.startsWith("~/"),
    "must be absolute or start with ~/",
  );

const dockerSandboxSchema = z
  .object({
    image: z.string().min(1).max(512),
    memory: z
      .string()
      .regex(/^[1-9][0-9]*[bkmg]?$/, "is not a docker memory size (4g, 512m)")
      .optional(),
    pids: z.number().int().min(16).max(65536).optional(),
    cpus: z.number().positive().max(256).optional(),
  })
  .strict();

const sandboxSchema = z
  .object({
    mode: z.enum(SANDBOX_MODES),
    read_paths: z.array(sandboxPathSchema).max(64).optional(),
    write_paths: z.array(sandboxPathSchema).max(64).optional(),
    docker: dockerSandboxSchema.optional(),
    workspace_paths: z.array(sandboxPathSchema).max(64).optional(),
    templates: z.record(z.string().regex(TEMPLATE_SLUG), templateLayerSchema).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode === "docker" && value.docker === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["docker"],
        message: 'is required with mode "docker" (at least its image)',
      });
    }
    // A template's layer that would widen the node's sandbox refuses the whole registry, not the start.
    for (const [slug, layer] of Object.entries(value.templates ?? {})) {
      try {
        narrowSandbox(
          {
            mode: value.mode,
            read_paths: value.read_paths ?? [],
            write_paths: value.write_paths ?? [],
            ...(value.docker === undefined
              ? {}
              : {
                  docker: {
                    image: value.docker.image,
                    memory: value.docker.memory ?? DOCKER_SANDBOX_DEFAULTS.memory,
                    pids: value.docker.pids ?? DOCKER_SANDBOX_DEFAULTS.pids,
                    cpus: value.docker.cpus ?? DOCKER_SANDBOX_DEFAULTS.cpus,
                  },
                }),
            workspace_paths: value.workspace_paths ?? [],
          },
          layer as TemplateSandboxLayer,
          slug,
        );
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["templates", slug],
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });

const executorSchema = z
  .object({
    max_agents: z.number().int().min(1).max(MAX_AGENTS_LIMIT).optional(),
    /** The sandbox of what the executor starts (TASK-M4CA, `docs/sandbox.md`). */
    sandbox: sandboxSchema.optional(),
    /** Where the node makes the workspaces of its projects (TASK-WS, `docs/workspaces.md`). */
    workspaces_dir: sandboxPathSchema.optional(),
  })
  .strict();

/** What the person set for the executor of the node: the machine that runs the agents. */
export interface ExecutorSettings {
  /** Agents at work at once on this machine, over every project and every kind of start. */
  max_agents?: number;
  /** The sandbox, as written; absent: the default (`sandboxOf`). */
  sandbox?: SandboxSettings;
  /** Where the workspaces of the projects are made (`~/…` or absolute); absent: `~/kodel-workspaces`. */
  workspaces_dir?: string;
}

/** Where a clone goes by default when the registry says nothing: `~` is the node's home folder. */
export const DEFAULT_PROJECTS_FOLDER = "~/Projects";
const PROJECTS_FOLDER_MAX = 4096;

/** The client id of a GitHub OAuth app (`Iv1.…`, `Ov23…`, or 20 hex characters): not a secret. */
export const GITHUB_CLIENT_ID = /^[A-Za-z0-9._-]{8,64}$/;

const githubSchema = z
  .object({ client_id: z.string().regex(GITHUB_CLIENT_ID, "is not a client id of a GitHub app") })
  .strict();

/** A folder of the registry: absolute, or under `~`, the home folder of the node's machine. */
export const projectsFolderProblem = (path: string): string | undefined => {
  if (path === "" || path.length > PROJECTS_FOLDER_MAX)
    return "must be a path of at most 4096 characters";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f]/.test(path)) return "has a control character in it";
  if (path === "~" || path.startsWith("~/") || isAbsolutePath(path)) return undefined;
  return "must be an absolute path, or start with ~/";
};

const projectsFolderSchema = z.string().superRefine((path, ctx) => {
  const problem = projectsFolderProblem(path);
  if (problem !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});

const registrySchema = z
  .object({
    version: z.number().int().min(1).max(REGISTRY_VERSION),
    /** Whether the node starts the ready tasks of its projects on its own; default true. */
    autostart: z.boolean().optional(),
    /** A pause of the autostart of every project, written by the node when a person stops the node's queue. */
    paused: pauseSchema.optional(),
    executor: executorSchema.optional(),
    /** Where a clone from the window goes by default; written from the node's settings in the window. */
    projects_folder: projectsFolderSchema.optional(),
    /** The GitHub OAuth app the node signs in with (`docs/daemon.md`, "Connect GitHub"). */
    github: githubSchema.optional(),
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
  /** Where a clone goes by default (`projectsFolderOf`), as written: `~` allowed. */
  projects_folder?: string;
  /** The GitHub OAuth app of the node; the environment's `KODEL_GITHUB_CLIENT_ID` comes first. */
  github?: { client_id: string };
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

/** The sandbox of what the executor starts: the registry's `executor.sandbox`, else the default (`disk`). */
export const sandboxOf = (registry: Pick<Registry, "executor">): SandboxSettings =>
  registry.executor?.sandbox ?? defaultSandboxSettings();

/** Where a clone goes by default: the registry's `projects_folder`, else `~/Projects`. */
export const projectsFolderOf = (registry: Pick<Registry, "projects_folder">): string =>
  registry.projects_folder ?? DEFAULT_PROJECTS_FOLDER;

/** Whether the node starts the ready tasks of its projects on its own: the registry's `autostart`, on by default. */
export const autostartOf = (registry: Pick<Registry, "autostart">): boolean =>
  registry.autostart ?? true;

/** The block of a registry that cannot be used, or `undefined` when it is right. */
const managerBlock = (raw: unknown): { manager: ManagerConfig } | { problem: string } => {
  const parsed = managerSchema.safeParse(raw);
  if (parsed.success) {
    return {
      manager: {
        ...(parsed.data.connectors === undefined ? {} : { connectors: parsed.data.connectors }),
        ...(parsed.data.instructions === undefined || parsed.data.instructions.trim() === ""
          ? {}
          : { instructions: parsed.data.instructions }),
        ...(parsed.data.idle_stop_s === undefined ? {} : { idle_stop_s: parsed.data.idle_stop_s }),
        ...(parsed.data.wake === undefined ? {} : { wake: parsed.data.wake }),
      },
    };
  }
  const first = parsed.error.issues[0];
  if (
    first?.code === "unrecognized_keys" &&
    first.path.length === 0 &&
    first.keys.includes("engines")
  ) {
    return {
      problem:
        "manager.engines: no longer read; remove it (a conversation's engine and model are chosen under its message field)",
    };
  }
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
    ...(parsed.data.executor === undefined ? {} : { executor: executorOf(parsed.data.executor) }),
    ...(parsed.data.projects_folder === undefined
      ? {}
      : { projects_folder: parsed.data.projects_folder }),
    ...(parsed.data.github === undefined
      ? {}
      : { github: { client_id: parsed.data.github.client_id } }),
  };
  if (parsed.data.manager !== undefined) {
    registry.managerRaw = parsed.data.manager;
    const block = managerBlock(parsed.data.manager);
    if ("manager" in block) registry.manager = block.manager;
    else registry.managerProblem = block.problem;
  }
  return registry;
}

const executorOf = (raw: z.infer<typeof executorSchema>): ExecutorSettings => ({
  ...(raw.max_agents === undefined ? {} : { max_agents: raw.max_agents }),
  ...(raw.workspaces_dir === undefined ? {} : { workspaces_dir: raw.workspaces_dir }),
  ...(raw.sandbox === undefined
    ? {}
    : {
        sandbox: {
          mode: raw.sandbox.mode,
          read_paths: [...(raw.sandbox.read_paths ?? [])],
          write_paths: [...(raw.sandbox.write_paths ?? [])],
          ...(raw.sandbox.docker === undefined
            ? {}
            : {
                docker: {
                  image: raw.sandbox.docker.image,
                  memory: raw.sandbox.docker.memory ?? DOCKER_SANDBOX_DEFAULTS.memory,
                  pids: raw.sandbox.docker.pids ?? DOCKER_SANDBOX_DEFAULTS.pids,
                  cpus: raw.sandbox.docker.cpus ?? DOCKER_SANDBOX_DEFAULTS.cpus,
                },
              }),
          ...(raw.sandbox.workspace_paths === undefined
            ? {}
            : { workspace_paths: [...raw.sandbox.workspace_paths] }),
          ...(raw.sandbox.templates === undefined
            ? {}
            : { templates: raw.sandbox.templates as Record<string, TemplateSandboxLayer> }),
        },
      }),
});

/** The block as the node writes it back: the lists only when they hold something. */
const executorText = (executor: ExecutorSettings): Record<string, unknown> => ({
  ...(executor.max_agents === undefined ? {} : { max_agents: executor.max_agents }),
  ...(executor.workspaces_dir === undefined ? {} : { workspaces_dir: executor.workspaces_dir }),
  ...(executor.sandbox === undefined
    ? {}
    : {
        sandbox: {
          mode: executor.sandbox.mode,
          ...(executor.sandbox.read_paths.length === 0
            ? {}
            : { read_paths: [...executor.sandbox.read_paths] }),
          ...(executor.sandbox.write_paths.length === 0
            ? {}
            : { write_paths: [...executor.sandbox.write_paths] }),
          ...(executor.sandbox.docker === undefined
            ? {}
            : { docker: { ...executor.sandbox.docker } }),
          ...(executor.sandbox.workspace_paths === undefined ||
          executor.sandbox.workspace_paths.length === 0
            ? {}
            : { workspace_paths: [...executor.sandbox.workspace_paths] }),
          ...(executor.sandbox.templates === undefined
            ? {}
            : { templates: executor.sandbox.templates }),
        },
      }),
});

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
  const executor = registry.executor === undefined ? undefined : executorText(registry.executor);
  const head = {
    version: registry.version,
    ...(registry.autostart === undefined ? {} : { autostart: registry.autostart }),
    ...(registry.paused === undefined ? {} : { paused: { ...registry.paused } }),
    ...(executor === undefined ? {} : { executor }),
    ...(registry.projects_folder === undefined
      ? {}
      : { projects_folder: registry.projects_folder }),
    ...(registry.github === undefined ? {} : { github: { client_id: registry.github.client_id } }),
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
