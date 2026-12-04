/**
 * The tasks of a project on this machine: the `local` adapter, the registry the host fills, and
 * `openTaskService`, which reads the person's settings of the project (where the tasks are kept,
 * which adapter) and the project's config (the timeout, what a run does to its task) and gives the
 * service the tools and the CLI use. Tasks are always on.
 */
import { dirname, join } from "node:path";
import {
  createRunTaskLink,
  type RunTaskLink,
  TaskAdapterRegistry,
  TaskService,
} from "@kodel-ai/pipeline-core";
import type { TaskSettings } from "@kodel-ai/pipeline-core/node";
import { loadConfig, type TasksConfig } from "../config";
import {
  type ProjectHome,
  projectHome,
  readProjectSettings,
  taskStoreRoot,
} from "../project-settings";
import { localTaskAdapter } from "./local-adapter";

export * from "./local-adapter";

/** The adapters this host knows. A later one (a tracker) is registered here too. */
export function createTaskRegistry(storeRoot: string): TaskAdapterRegistry {
  const registry = new TaskAdapterRegistry();
  registry.register("local", localTaskAdapter(storeRoot));
  return registry;
}

export interface OpenTasksOptions {
  /** The project's `.kodel` folder (`<root>/.kodel`): its config is read there. */
  storeRoot: string;
  /** The environment the state base is read from (`KODEL_STATE_DIR`); this process's by default. */
  env?: Record<string, string | undefined>;
  clock?: () => number;
  random?: () => number;
  /** Replaces the adapters this host knows (tests); it gets the folder the settings chose. */
  registry?: (storeRoot: string) => TaskAdapterRegistry;
}

export interface OpenedTasks {
  service: TaskService;
  config: TasksConfig;
  /** The person's settings of the tasks of this project, as read. */
  settings: TaskSettings;
  /** Where the settings live. */
  home: ProjectHome;
  /** The folder of the task files of the `local` adapter (`tasksFolder`). */
  folder: string;
  /**
   * The tie between a run and a task. Absent when the mode is `disabled` or the adapter cannot
   * attach runs: nothing then offers `task_key`.
   */
  runLink?: RunTaskLink;
}

/**
 * Read the settings and the config and build the service for the adapter they name. Throws
 * `CONFIG_INVALID` for settings or a config that cannot be used (an unknown adapter, a bad block).
 */
export async function openTaskService(options: OpenTasksOptions): Promise<OpenedTasks> {
  const { tasks } = await loadConfig(options.storeRoot);
  const home = await projectHome(dirname(options.storeRoot), options.env);
  const settings = (await readProjectSettings(home)).tasks;
  const root = taskStoreRoot(home, { version: 1, tasks: settings });
  const clock = options.clock ?? Date.now;
  const registry = (options.registry ?? createTaskRegistry)(root);
  const adapter = await registry.create(settings.adapter, {
    options: settings.adapters[settings.adapter] ?? {},
    clock,
    random: options.random ?? Math.random,
  });
  const service = new TaskService(adapter, { timeoutMs: tasks.timeout_s * 1000, now: clock });
  const linkable = tasks.on_run.mode !== "disabled" && service.capabilities.runs !== "none";
  return {
    service,
    config: tasks,
    settings,
    home,
    folder: tasksFolder(root),
    ...(linkable ? { runLink: createRunTaskLink(service, tasks.on_run.mode) } : {}),
  };
}

/** Where the task files of the `local` adapter are, under the folder it keeps them in. */
export const tasksFolder = (storeRoot: string): string => join(storeRoot, "tasks");
