/**
 * The settings of one project that belong to the person, not to the project's repository: kept by the
 * machine under the state base (`<base>/projects/<project_id>/settings.yaml` or
 * `<base>/checkouts/<key>/settings.yaml`, `docs/tasks.md`), never committed. Today they say where the
 * tasks are kept and which adapter keeps them. A user-written file with a `version`, read strictly;
 * a missing file is the defaults.
 */
import { stringify } from "yaml";
import { z } from "zod";
import { KodelError } from "../errors";

export const PROJECT_SETTINGS_VERSION = 1;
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

export interface ProjectSettings {
  version: number;
  tasks: TaskSettings;
}

export const defaultProjectSettings = (): ProjectSettings => ({
  version: PROJECT_SETTINGS_VERSION,
  tasks: { store: "home", adapter: "local", adapters: {} },
});

const blockSchema = z.record(z.unknown());

const settingsSchema = z
  .object({
    version: z.literal(PROJECT_SETTINGS_VERSION),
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
  if (version === undefined) throw invalid(`version: missing; add "version: 1"`);
  if (
    typeof version === "number" &&
    Number.isInteger(version) &&
    version > PROJECT_SETTINGS_VERSION
  ) {
    throw invalid(`version ${version}: written by a newer kodel, upgrade kodel`);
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
  const defaults = defaultProjectSettings().tasks;
  return {
    version: parsed.data.version,
    tasks: {
      store: tasks?.store ?? defaults.store,
      adapter: tasks?.adapter ?? defaults.adapter,
      adapters: tasks?.adapters ?? {},
    },
  };
}

/** The text of the settings as the machine writes them (checked first). */
export function projectSettingsText(settings: ProjectSettings): string {
  const checked = parseProjectSettings({
    version: settings.version,
    tasks: settings.tasks,
  });
  return stringify({
    version: checked.version,
    tasks: {
      store: checked.tasks.store,
      adapter: checked.tasks.adapter,
      ...(Object.keys(checked.tasks.adapters).length === 0
        ? {}
        : { adapters: checked.tasks.adapters }),
    },
  });
}
