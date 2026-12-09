/**
 * The settings of one project that belong to the person, not to the project's repository: kept by the
 * machine under the state base (`<base>/projects/<project_id>/settings.yaml` or
 * `<base>/checkouts/<key>/settings.yaml`, `docs/tasks.md`), never committed. They say where the
 * tasks are kept and which adapter keeps them, the limits of the project's agents at the host
 * (`docs/serve.md`, "The limits"), and who the project is (`project:`, its uuid, the host's epoch and its
 * repositories, `project.ts`), made once by the machine and never by hand. A user-written file with a `version`,
 * read strictly; a missing file is the defaults, with no identity yet. Version 2 brought `project:`, version 3 the
 * task sources (`tasks.sources`, several trackers at once, in place of one `tasks.adapter`); an older file is not read.
 */

import { stringify } from "yaml";
import { z } from "zod";
import { type ConnectorGrants, connectorGrantsSchema } from "../connector-catalog";
import { KodelError } from "../errors";
import { type ProjectIdentity, parseProjectIdentity } from "../project";
import { TASK_SOURCE_POLICIES, type TaskSourcePolicy } from "../tasks";

export const PROJECT_SETTINGS_VERSION = 3;
export const PROJECT_SETTINGS_FILE = "settings.yaml";

/** Where the files of the `local` task adapter are kept: under the state base, or in the project's `.kodel`. */
export const TASK_STORES = ["home", "project"] as const;
export type TaskStore = (typeof TASK_STORES)[number];

/**
 * Where the project's pipelines are kept: under the state base, with the settings (the node keeps their versions, no
 * commit is needed), or in the project's `.kodel/pipelines`, with the repository.
 */
export const PIPELINE_STORES = ["home", "project"] as const;
export type PipelineStore = (typeof PIPELINE_STORES)[number];

/** The name of an adapter kind: the shape the registry of adapters takes. */
export const TASK_ADAPTER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** The kind of a task source: an adapter this host knows (`local`), or one a plugin brings (`plugin:<id>`). */
export const TASK_SOURCE_KIND = /^(?:plugin:)?[a-z][a-z0-9_-]{0,31}$/;

/** The name a source is known by (`task_create`'s `source`, `default_create`, `match.source`). */
export const TASK_SOURCE_NAME = TASK_ADAPTER_NAME;

/** The start of the keys of a source, before the dash (`KDL` of `KDL-7K3Q`). */
export const TASK_SOURCE_PREFIX = /^[A-Z][A-Z0-9_]{0,31}$/;

/** The source that is always there: the tracker kodel keeps itself. */
export const LOCAL_SOURCE = "local";

export { TASK_SOURCE_POLICIES, type TaskSourcePolicy };

/** The policies of a source the person did not set: the local tracker lets the agent, another one only the person. */
export const defaultSourcePolicy = (kind: string): TaskSourcePolicy =>
  kind === LOCAL_SOURCE ? "agent" : "person";

export interface TaskSourceSettings {
  /** The adapter that keeps the tasks of this source. */
  kind: string;
  /** The name it is known by; its kind without `plugin:` by default. */
  name: string;
  /** The prefix of its keys; for `local`, the prefix of the keys it makes (its default when absent). */
  prefix?: string;
  /** The block of the adapter, unchecked here: the adapter checks its own. */
  options: Record<string, unknown>;
  /** Who may create tasks here; `agent` for the local source and `person` for another by default. */
  create: TaskSourcePolicy;
  /** Who may move the status of its tasks; the defaults of `create`. */
  transition: TaskSourcePolicy;
  /** For a `plugin:<id>` source: where its code is, a folder or `git:<url>#<commit>` (TASK-PC62). */
  from?: string;
}

export interface TaskSettings {
  /** Where the files of the `local` source are kept; `home` by default. */
  store: TaskStore;
  /** The sources of the project's tasks, the `local` one always among them (first unless the person put it elsewhere). */
  sources: TaskSourceSettings[];
  /** The source `task_create` and `kodel task add` use when they name none; `local` by default. */
  default_create: string;
}

/** The name of a source of this kind when the settings give none. */
export const sourceNameOfKind = (kind: string): string =>
  kind.startsWith("plugin:") ? kind.slice("plugin:".length) : kind;

/** The bounds of each limit of a project's agents. */
export const AGENT_LIMIT_MAX = 64;

/**
 * The limits of the project's agents, kept by the host (the node), not in the repository: neither a commit nor an
 * agent's edit of the project widens them.
 */
export interface ProjectAgentLimits {
  /**
   * The cap of the project's agents at work at once (runs' agents and sessions started by hand), on top of the
   * executor's `max_agents`; absent: only the executor's limit holds.
   */
  max?: number;
  /** Open runs of the project that have an agent, waiting ones too: how many gates may pile up. Default 1. */
  max_runs: number;
  /** Steps of one fork held at once by the subagents of one session (`pipeline_take_step`). Default 8. */
  max_parallel: number;
}

export const DEFAULT_AGENT_LIMITS: Readonly<ProjectAgentLimits> = { max_runs: 1, max_parallel: 8 };

export interface PipelineSettings {
  /**
   * Where the pipelines are kept, as the person chose; absent: not chosen, and the place is found (`docs/pipelines.md`,
   * "Where pipelines are kept"): the project's `.kodel/pipelines` when it has pipelines and the state base has none,
   * else the state base.
   */
  store?: PipelineStore;
}

/** The bounds of `sync.interval_s`. */
export const SYNC_INTERVAL_MIN_S = 10;
export const SYNC_INTERVAL_MAX_S = 86_400;
export const DEFAULT_SYNC_INTERVAL_S = 60;

/**
 * Whether the node keeps the project's checkout up to date with `origin` (`docs/workspaces.md`, "Keeping the checkout
 * up to date"), and how often it looks. On for a project the node cloned, off for a folder that was there.
 */
export interface SyncSettings {
  enabled: boolean;
  interval_s: number;
}

export interface ProjectSettings {
  version: number;
  /** Who the project is; absent until the machine first needs it (`ensureProjectIdentity` of the adapter). */
  project?: ProjectIdentity;
  tasks: TaskSettings;
  agents: ProjectAgentLimits;
  pipelines: PipelineSettings;
  sync: SyncSettings;
  /**
   * The connectors of the node's catalog this project's agents may call, each with its masks (every approved tool
   * without them): the person's grant (`docs/connectors.md`). Absent: none.
   */
  connectors?: ConnectorGrants;
}

export const defaultProjectSettings = (): ProjectSettings => ({
  version: PROJECT_SETTINGS_VERSION,
  tasks: {
    store: "home",
    sources: [localSource()],
    default_create: LOCAL_SOURCE,
  },
  agents: { ...DEFAULT_AGENT_LIMITS },
  pipelines: {},
  sync: { enabled: false, interval_s: DEFAULT_SYNC_INTERVAL_S },
});

const localSource = (): TaskSourceSettings => ({
  kind: LOCAL_SOURCE,
  name: LOCAL_SOURCE,
  options: {},
  create: "agent",
  transition: "agent",
});

const limit = z.number().int().min(1).max(AGENT_LIMIT_MAX);

const blockSchema = z.record(z.unknown());

const sourceSchema = z
  .object({
    kind: z
      .string()
      .regex(TASK_SOURCE_KIND, "must be the name of an adapter, like local, or plugin:<id>"),
    name: z
      .string()
      .regex(TASK_SOURCE_NAME, "must be a lowercase name, like local or tracker")
      .optional(),
    prefix: z
      .string()
      .regex(
        TASK_SOURCE_PREFIX,
        "must be capital letters, digits or _, starting with a letter (the part of a key before the dash)",
      )
      .optional(),
    options: blockSchema.optional(),
    create: z.enum(TASK_SOURCE_POLICIES).optional(),
    transition: z.enum(TASK_SOURCE_POLICIES).optional(),
    from: z.string().min(1).max(2_000).optional(),
  })
  .strict();

const settingsSchema = z
  .object({
    version: z.literal(PROJECT_SETTINGS_VERSION),
    // read apart, by the codec of the identity, so a refusal names its key the same way everywhere
    project: z.unknown().optional(),
    tasks: z
      .object({
        store: z.enum(TASK_STORES).optional(),
        sources: z.array(sourceSchema).min(1).max(16).optional(),
        default_create: z
          .string()
          .regex(TASK_SOURCE_NAME, "must be the name of a source in tasks.sources")
          .optional(),
      })
      .strict()
      .optional(),
    agents: z
      .object({ max: limit.optional(), max_runs: limit.optional(), max_parallel: limit.optional() })
      .strict()
      .optional(),
    pipelines: z
      .object({ store: z.enum(PIPELINE_STORES).optional() })
      .strict()
      .optional(),
    sync: z
      .object({
        enabled: z.boolean().optional(),
        interval_s: z.number().int().min(SYNC_INTERVAL_MIN_S).max(SYNC_INTERVAL_MAX_S).optional(),
      })
      .strict()
      .optional(),
    connectors: connectorGrantsSchema.nullish(),
  })
  .strict();

const where = (path: (string | number)[]): string =>
  path.reduce<string>(
    (text, key) => (typeof key === "number" ? `${text}[${key}]` : text ? `${text}.${key}` : key),
    "",
  );

const invalid = (message: string) => new KodelError("CONFIG_INVALID", message);

/**
 * The settings from the parsed YAML (`null` for an empty file is the defaults). Throws
 * `CONFIG_INVALID` naming the key; the caller adds the file.
 */
export function parseProjectSettings(raw: unknown): ProjectSettings {
  if (raw === null || raw === undefined) return defaultProjectSettings();
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("not a mapping");
  const version = (raw as { version?: unknown }).version;
  if (version === undefined) {
    throw invalid(`version: missing; add "version: ${PROJECT_SETTINGS_VERSION}"`);
  }
  if (typeof version === "number" && Number.isInteger(version)) {
    if (version > PROJECT_SETTINGS_VERSION) {
      throw invalid(`version ${version}: written by a newer kodel, upgrade kodel`);
    }
    if (version === 2) {
      throw invalid(
        `version 2: this kodel reads version ${PROJECT_SETTINGS_VERSION}, where tasks.adapter and tasks.adapters became tasks.sources (docs/tasks.md); set "version: ${PROJECT_SETTINGS_VERSION}" and write the prefix of tasks.adapters.local as "sources: [{ kind: local, prefix: ... }]", keeping project: as it is`,
      );
    }
    if (version < PROJECT_SETTINGS_VERSION) {
      throw invalid(
        `version ${version}: this kodel reads version ${PROJECT_SETTINGS_VERSION} only; remove the file and set the project up again`,
      );
    }
  }
  const parsed = settingsSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    if (first?.code === "unrecognized_keys") {
      const at = where(first.path);
      const keys = first.keys.map((key) => (at ? `${at}.${key}` : key));
      throw invalid(`${keys.join(", ")}: unknown key${keys.length > 1 ? "s" : ""}`);
    }
    throw invalid(`${where(first?.path ?? []) || "?"}: ${first?.message ?? "invalid"}`);
  }
  const tasks = parsed.data.tasks;
  const agents = parsed.data.agents;
  const defaults = defaultProjectSettings().tasks;
  const sources = taskSources(tasks?.sources);
  const defaultCreate = tasks?.default_create ?? defaults.default_create;
  const target = sources.find((source) => source.name === defaultCreate);
  if (target === undefined) {
    throw invalid(
      `tasks.default_create: "${defaultCreate}" is not a source of tasks.sources (${sources.map((s) => s.name).join(", ")})`,
    );
  }
  if (target.create === "off") {
    throw invalid(
      `tasks.default_create: nobody may create tasks in the source "${defaultCreate}" (its create is off); name another source or let it create`,
    );
  }
  return {
    version: parsed.data.version,
    ...(parsed.data.project === undefined
      ? {}
      : { project: parseProjectIdentity(parsed.data.project) }),
    tasks: {
      store: tasks?.store ?? defaults.store,
      sources,
      default_create: defaultCreate,
    },
    agents: {
      ...(agents?.max === undefined ? {} : { max: agents.max }),
      max_runs: agents?.max_runs ?? DEFAULT_AGENT_LIMITS.max_runs,
      max_parallel: agents?.max_parallel ?? DEFAULT_AGENT_LIMITS.max_parallel,
    },
    pipelines:
      parsed.data.pipelines?.store === undefined ? {} : { store: parsed.data.pipelines.store },
    sync: {
      enabled: parsed.data.sync?.enabled ?? false,
      interval_s: parsed.data.sync?.interval_s ?? DEFAULT_SYNC_INTERVAL_S,
    },
    ...(parsed.data.connectors == null || Object.keys(parsed.data.connectors).length === 0
      ? {}
      : { connectors: parsed.data.connectors }),
  };
}

/**
 * The sources as the codec keeps them: each with its name, the `local` one always there (first when the person did
 * not list it), no name and no prefix twice. Two sources with one prefix could not tell whose a key is.
 */
function taskSources(
  raw:
    | {
        kind: string;
        name?: string;
        prefix?: string;
        options?: Record<string, unknown>;
        create?: TaskSourcePolicy;
        transition?: TaskSourcePolicy;
        from?: string;
      }[]
    | undefined,
): TaskSourceSettings[] {
  const listed: TaskSourceSettings[] = (raw ?? []).map((source) => {
    const plugin = source.kind.startsWith("plugin:");
    if (!plugin && source.from !== undefined) {
      throw invalid(
        `tasks.sources: from is for a plugin's source (kind: plugin:<id>), not ${source.kind}`,
      );
    }
    return {
      kind: source.kind,
      name: source.name ?? sourceNameOfKind(source.kind),
      ...(source.prefix === undefined ? {} : { prefix: source.prefix }),
      options: source.options ?? {},
      create: source.create ?? defaultSourcePolicy(source.kind),
      transition: source.transition ?? defaultSourcePolicy(source.kind),
      ...(source.from === undefined ? {} : { from: source.from }),
    };
  });
  const locals = listed.filter((source) => source.kind === LOCAL_SOURCE);
  if (locals.length > 1) {
    throw invalid("tasks.sources: the local source is listed twice; a project has one");
  }
  const local = locals[0];
  if (local !== undefined && local.name !== LOCAL_SOURCE) {
    throw invalid(`tasks.sources: the local source is named "${local.name}"; it is always "local"`);
  }
  const sources = local === undefined ? [localSource(), ...listed] : listed;
  for (const [n, source] of sources.entries()) {
    const twin = sources.slice(0, n).find((other) => other.name === source.name);
    if (twin !== undefined) {
      throw invalid(`tasks.sources: two sources are named "${source.name}"; give one a name`);
    }
    if (source.kind !== LOCAL_SOURCE && source.prefix === undefined) {
      throw invalid(
        `tasks.sources: the source "${source.name}" has no prefix; give the part of its keys before the dash (prefix: ABC)`,
      );
    }
  }
  for (const [n, source] of sources.entries()) {
    for (const other of sources.slice(n + 1)) {
      if (source.prefix !== undefined && source.prefix === other.prefix) {
        throw invalid(
          `tasks.sources: the sources "${source.name}" and "${other.name}" both have the prefix ${source.prefix}; a key would not say whose it is`,
        );
      }
    }
  }
  return sources;
}

/** The `agents` block as written: only what differs from the defaults. */
function agentsText(agents: ProjectAgentLimits): Partial<ProjectAgentLimits> | undefined {
  const out: Partial<ProjectAgentLimits> = {
    ...(agents.max === undefined ? {} : { max: agents.max }),
    ...(agents.max_runs === DEFAULT_AGENT_LIMITS.max_runs ? {} : { max_runs: agents.max_runs }),
    ...(agents.max_parallel === DEFAULT_AGENT_LIMITS.max_parallel
      ? {}
      : { max_parallel: agents.max_parallel }),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The text of the settings as the machine writes them (checked first). */
export function projectSettingsText(settings: ProjectSettings): string {
  const checked = parseProjectSettings({
    version: settings.version,
    ...(settings.project === undefined ? {} : { project: settings.project }),
    tasks: settings.tasks,
    ...(settings.agents === undefined ? {} : { agents: settings.agents }),
    ...(settings.pipelines?.store === undefined ? {} : { pipelines: settings.pipelines }),
    ...(settings.sync === undefined ? {} : { sync: settings.sync }),
    ...(settings.connectors === undefined ? {} : { connectors: settings.connectors }),
  });
  const agents = agentsText(checked.agents);
  const sync = syncText(checked.sync);
  return stringify({
    version: checked.version,
    ...(checked.project === undefined ? {} : { project: identityText(checked.project) }),
    tasks: {
      store: checked.tasks.store,
      sources: checked.tasks.sources.map((source) => ({
        kind: source.kind,
        ...(source.name === sourceNameOfKind(source.kind) ? {} : { name: source.name }),
        ...(source.prefix === undefined ? {} : { prefix: source.prefix }),
        ...(Object.keys(source.options).length === 0 ? {} : { options: source.options }),
        ...(source.create === defaultSourcePolicy(source.kind) ? {} : { create: source.create }),
        ...(source.transition === defaultSourcePolicy(source.kind)
          ? {}
          : { transition: source.transition }),
        ...(source.from === undefined ? {} : { from: source.from }),
      })),
      default_create: checked.tasks.default_create,
    },
    ...(agents === undefined ? {} : { agents }),
    ...(checked.pipelines.store === undefined
      ? {}
      : { pipelines: { store: checked.pipelines.store } }),
    ...(sync === undefined ? {} : { sync }),
    ...(checked.connectors === undefined ? {} : { connectors: checked.connectors }),
  });
}

/** The `sync` block as written: only what differs from the defaults. */
function syncText(sync: SyncSettings): Partial<SyncSettings> | undefined {
  const out: Partial<SyncSettings> = {
    ...(sync.enabled ? { enabled: true } : {}),
    ...(sync.interval_s === DEFAULT_SYNC_INTERVAL_S ? {} : { interval_s: sync.interval_s }),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The identity in the order it is written: the uuid first, the repositories last. */
const identityText = (identity: ProjectIdentity): Record<string, unknown> => ({
  uuid: identity.uuid,
  epoch: identity.epoch,
  repositories: identity.repositories.map((repo) => ({
    name: repo.name,
    ...(repo.clone_url === undefined ? {} : { clone_url: repo.clone_url }),
    default_branch: repo.default_branch,
    primary: repo.primary,
    ...(repo.lazy === true ? { lazy: true } : {}),
    ...(repo.add === undefined ? {} : { add: repo.add }),
  })),
});
