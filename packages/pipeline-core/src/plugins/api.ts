/**
 * The types a plugin's author writes against (TASK-PC62). Types only: a plugin imports nothing from
 * Kodel at run time and writes `satisfies KodelPlugin`. Published later as `@kodel-ai/plugin-api`.
 */
import type {
  CallOptions,
  NewTask,
  SubtaskRef,
  Task,
  TaskFilter,
  TaskPatch,
  TaskProblem,
  TaskSchema,
  TaskSummary,
} from "../tasks";

/** A tracker: the task adapter contract without what Kodel adds (kind, capabilities, contract). */
export interface PluginTracker {
  resolveKey(input: string, o: CallOptions): Promise<string | undefined>;
  schema(query: { key?: string; type?: string }, o: CallOptions): Promise<TaskSchema>;
  create(input: NewTask, o: CallOptions): Promise<Task>;
  get(
    key: string,
    o: CallOptions,
  ): Promise<{ task: Task; subtasks: SubtaskRef[]; subtasks_truncated?: boolean } | undefined>;
  list(
    filter: TaskFilter,
    o: CallOptions,
  ): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] }>;
  update(
    key: string,
    patch: TaskPatch,
    o: CallOptions,
  ): Promise<{ task: Task; open_subtasks?: number } | undefined>;
  verify?(o: CallOptions): Promise<TaskProblem[]>;
  approve?(key: string, seen: string, o: CallOptions): Promise<Task | undefined>;
}

export interface PluginHost {
  /** The options the person set, already checked against the manifest's schema. */
  readonly options: Readonly<Record<string, unknown>>;
  /** The prefix of the task source this plugin serves (`ABC` of `ABC-12`): the keys it makes carry it. */
  readonly prefix?: string;
  /** A variable the manifest declares in `env`; undefined for any other name. */
  env(name: string): string | undefined;
  fetch: typeof fetch;
  /**
   * The node's sign-ins the manifest declares in `credentials`. `get` asks the node at each call and answers its
   * current token, or undefined when the node is not signed in; ask again for every request rather than keeping it,
   * so a person who signs in again is seen at once. A name the manifest does not declare is refused.
   */
  credentials: { get(name: "github"): Promise<string | undefined> };
  /** To the plugin's log (redacted by Kodel). Never print to stdout: it is the protocol. */
  log(...args: unknown[]): void;
  /** The plugin's own writable folder on this machine. */
  readonly storageDir: string;
  tasks: { provide(tracker: PluginTracker): void };
}

export interface KodelPlugin {
  setup(host: PluginHost): void | Promise<void>;
}

/** What a tracker throws to give Kodel a task code: `TASK_AUTH_FAILED`, `TASK_RATE_LIMITED`, `INVALID_TASK`, … */
export interface PluginErrorShape {
  code?: string;
  message: string;
  details?: Record<string, unknown>;
}
