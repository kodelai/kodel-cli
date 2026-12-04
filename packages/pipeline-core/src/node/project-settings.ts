/**
 * The settings of one project that belong to the person, not to the project's repository: kept by the
 * machine under the state base (`<base>/projects/<project_id>/settings.yaml` or
 * `<base>/checkouts/<key>/settings.yaml`, `docs/tasks.md`), never committed. They say where the
 * tasks are kept and which adapter keeps them, the limits of the project's agents at the host
 * (`docs/serve.md`, "The limits"), and who the project is (`project:`, its uuid, the host's epoch and its
 * repositories, `project.ts`), made once by the machine and never by hand. A user-written file with a `version`,
 * read strictly; a missing file is the defaults, with no identity yet. Version 2 brought `project:`; a file of
 * version 1 is not read.
 */
import { stringify } from "yaml";
import { z } from "zod";
import { KodelError } from "../errors";
import { type ProjectIdentity, parseProjectIdentity } from "../project";

export const PROJECT_SETTINGS_VERSION = 2;
export const PROJECT_SETTINGS_FILE = "settings.yaml";

/** Where the files of the `local` task adapter are kept: under the state base, or in the project's `.kodel`. */
export const TASK_STORES = ["home", "project"] as const;
export type TaskStore = (typeof TASK_STORES)[number];

/** The name of an adapter kind: the shape the registry of adapters takes. */
export const TASK_ADAPTER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

export interface TaskSettings {
  /** Where the tasks are kept; `home` by default. */
  store: TaskStore;
  /** The kind of the adapter that keeps them; `local` by default. */
  adapter: string;
  /**
   * The block of each adapter, one per kind, kept unchecked here: the adapter in use checks its own,
   * and switching `adapter` keeps the others.
   */
  adapters: Record<string, Record<string, unknown>>;
}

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

export interface ProjectSettings {
  version: number;
  /** Who the project is; absent until the machine first needs it (`ensureProjectIdentity` of the adapter). */
  project?: ProjectIdentity;
  tasks: TaskSettings;
  agents: ProjectAgentLimits;
}

export const defaultProjectSettings = (): ProjectSettings => ({
  version: PROJECT_SETTINGS_VERSION,
  tasks: { store: "home", adapter: "local", adapters: {} },
  agents: { ...DEFAULT_AGENT_LIMITS },
});

const limit = z.number().int().min(1).max(AGENT_LIMIT_MAX);

const blockSchema = z.record(z.unknown());

const settingsSchema = z
  .object({
    version: z.literal(PROJECT_SETTINGS_VERSION),
    // read apart, by the codec of the identity, so a refusal names its key the same way everywhere
    project: z.unknown().optional(),
    tasks: z
      .object({
        store: z.enum(TASK_STORES).optional(),
        adapter: z
          .string()
          .regex(TASK_ADAPTER_NAME, "must be a lowercase name of an adapter, like local")
          .optional(),
        adapters: z.record(z.string().regex(TASK_ADAPTER_NAME), blockSchema).optional(),
      })
      .strict()
      .optional(),
    agents: z
      .object({ max: limit.optional(), max_runs: limit.optional(), max_parallel: limit.optional() })
      .strict()
      .optional(),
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
  return {
    version: parsed.data.version,
    ...(parsed.data.project === undefined
      ? {}
      : { project: parseProjectIdentity(parsed.data.project) }),
    tasks: {
      store: tasks?.store ?? defaults.store,
      adapter: tasks?.adapter ?? defaults.adapter,
      adapters: tasks?.adapters ?? {},
    },
    agents: {
      ...(agents?.max === undefined ? {} : { max: agents.max }),
      max_runs: agents?.max_runs ?? DEFAULT_AGENT_LIMITS.max_runs,
      max_parallel: agents?.max_parallel ?? DEFAULT_AGENT_LIMITS.max_parallel,
    },
  };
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
  });
  const agents = agentsText(checked.agents);
  return stringify({
    version: checked.version,
    ...(checked.project === undefined ? {} : { project: identityText(checked.project) }),
    tasks: {
      store: checked.tasks.store,
      adapter: checked.tasks.adapter,
      ...(Object.keys(checked.tasks.adapters).length === 0
        ? {}
        : { adapters: checked.tasks.adapters }),
    },
    ...(agents === undefined ? {} : { agents }),
  });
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
  })),
});
