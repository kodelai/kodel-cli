/**
 * The tasks of a project on this machine: the `local` adapter, the registry the host fills, and
 * `openTaskService`, which reads the person's settings of the project (where the tasks are kept,
 * which sources, `tasks.sources`) and the project's config (the timeout, what a run does to its task)
 * and gives the service the tools and the CLI use, one adapter per source, with who may create and move tasks in
 * each and kodel's record of provenance for a source that keeps none. Tasks are always on.
 */
import { dirname, join, relative, sep } from "node:path";
import {
  createRunTaskLink,
  defaultAutostart,
  KodelError,
  type RunTaskLink,
  TaskAdapterRegistry,
  TaskService,
  type TaskSource,
} from "@kodel-ai/pipeline-core";
import { LOCAL_SOURCE, type TaskSettings } from "@kodel-ai/pipeline-core/node";
import { type EffectivePolicies, effectivePolicies } from "@kodel-ai/pipeline-core/plugins";
import { loadConfig, type TasksConfig } from "../config";
import { nodeProjectOfFolder } from "../node-roots";
import { defaultPluginHost } from "../plugins/host-script";
import { readSourcePolicies } from "../plugins/policies";
import { PluginStore } from "../plugins/store";
import { pluginTracker } from "../plugins/tracker";
import { ProjectSecrets } from "../project-secrets";
import {
  nodeHome,
  type ProjectHome,
  projectHome,
  readProjectSettings,
  taskStoreRoot,
} from "../project-settings";
import { resolveBase } from "../storage-paths";
import { DEFAULT_PREFIX, localTaskAdapter } from "./local-adapter";
import { fileTaskMoveStore, movesFolder } from "./move-store";
import { fileTaskProvenanceStore, provenanceFolder } from "./provenance-store";

export * from "./local-adapter";
export * from "./move-store";
export * from "./provenance-store";

/** The adapters this host knows. A later one (a tracker) is registered here too. */
export function createTaskRegistry(storeRoot: string): TaskAdapterRegistry {
  const registry = new TaskAdapterRegistry();
  registry.register("local", localTaskAdapter(storeRoot));
  return registry;
}

export interface OpenTasksOptions {
  /** The project's data folder (`ProjectRoot.dataDir`): its config is read there. */
  storeRoot: string;
  /** The project's root; by default the folder above `storeRoot` (`<root>/.kodel`). */
  root?: string;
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
 * Read the settings and the config and build the service over the sources they name, one adapter each. Throws
 * `CONFIG_INVALID` for settings or a config that cannot be used (an unknown kind, a bad block), naming the source.
 */
export async function openTaskService(options: OpenTasksOptions): Promise<OpenedTasks> {
  const { tasks } = await loadConfig(options.storeRoot);
  // The folder of a project of the node names the project, whatever the environment's state base.
  const node = await nodeProjectOfFolder(options.storeRoot);
  const home =
    node !== undefined
      ? nodeHome(node)
      : await projectHome(options.root ?? dirname(options.storeRoot), options.env);
  const settings = (await readProjectSettings(home)).tasks;
  const root = taskStoreRoot(home, { tasks: settings });
  const clock = options.clock ?? Date.now;
  const registry = (options.registry ?? createTaskRegistry)(root);
  // The policies are the node's (`plugins/policies.ts`); the settings' values are only their first value.
  const base = resolveBase(options.env);
  const project = relative(base, home.folder).split(sep).join("/");
  const kept = await readSourcePolicies(base, project);
  const sources: TaskSource[] = [];
  for (const source of settings.sources) {
    const policies = effectivePolicies(
      kept.sources[source.kind],
      source,
      defaultAutostart(source.kind),
    );
    let adapter: Awaited<ReturnType<TaskAdapterRegistry["create"]>>;
    try {
      adapter =
        source.kind.startsWith("plugin:") && source.from !== undefined
          ? await openPluginSource(source, home, options.env, policies)
          : await registry.create(source.kind, {
              options: source.options,
              ...(source.prefix === undefined ? {} : { prefix: source.prefix }),
              clock,
              random: options.random ?? Math.random,
            });
    } catch (error) {
      if (error instanceof KodelError && settings.sources.length > 1) {
        throw new KodelError(error.code, `the task source "${source.name}": ${error.message}`);
      }
      throw error;
    }
    // The local source routes the keys it makes even when the person kept its default prefix.
    const prefix = source.prefix ?? (source.kind === LOCAL_SOURCE ? DEFAULT_PREFIX : undefined);
    sources.push({
      name: source.name,
      adapter,
      ...(prefix === undefined ? {} : { prefix }),
      create: policies.create,
      transition: policies.transition,
      autostart: policies.autostart,
    });
  }
  const service = new TaskService(sources, {
    timeoutMs: tasks.timeout_s * 1000,
    now: clock,
    defaultCreate: settings.default_create,
    // Under the state base whatever tasks.store says: the record decides whether a task waits for an approval.
    provenance: fileTaskProvenanceStore(provenanceFolder(home.folder), clock),
    // Beside it, for the same reason: the history reads a run's task key through these records.
    moves: fileTaskMoveStore(movesFolder(home.folder), clock),
  });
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

/**
 * The adapter of a `plugin:<id>` source (TASK-PC62): the trusted plugin's process behind a proxy, or a
 * stand-in that says why it cannot be used, so the other sources keep working.
 */
async function openPluginSource(
  source: TaskSettings["sources"][number],
  home: ProjectHome,
  env: Record<string, string | undefined> | undefined,
  policies: EffectivePolicies,
) {
  const base = resolveBase(env);
  const project = relative(base, home.folder).split(sep).join("/");
  const id = source.kind.slice("plugin:".length);
  return pluginTracker({
    id,
    project,
    entry: { ...source, from: source.from ?? "" },
    policies,
    store: new PluginStore(base),
    secrets: new ProjectSecrets(base, project),
    hostScript: defaultPluginHost(env),
    projectRoot: home.root,
    ...(env === undefined ? {} : { env: env as NodeJS.ProcessEnv }),
  });
}

/** Where the task files of the `local` adapter are, under the folder it keeps them in. */

export const tasksFolder = (storeRoot: string): string => join(storeRoot, "tasks");
