/**
 * The service behind the task tools and the `kodel task` commands. It stands between a caller (an
 * agent through MCP, a person through the CLI) and the project's task sources, each a `TaskAdapter`
 * (`tasks.sources`: the local tracker always, others beside it), and it is where the rules that do
 * not depend on the tracker live: input limits, `redact` before anything reaches an adapter
 * (principle 3), capability checks, resolving keys and routing each to the source that owns it, the
 * timeout, and turning every failure into `{ ok:false, code, message, details? }`. Transport-free,
 * like the rest of the core.
 *
 * Routing: a key whose part before the dash is the prefix of a source goes to that source alone; any
 * other input (an id, a URL) is asked of every source, and must be known to exactly one. A list with
 * several sources is the sources one after another, in the order of the settings, each in its own
 * order; its cursor names the source it stops in (`<source>:<that source's cursor>`).
 *
 * Who may do what in a source (`create`, `transition`: `off | person | agent`) is checked here too, by who calls:
 * a call marked as the agent's (`created_by`, `by_agent`, set by the tools, never by their input) or the engine's
 * own move of a run's task needs `agent`; a person's command needs anything but `off`. What a source forces
 * (`TaskAdapter.forced`) no agent writes. A source that keeps no provenance gets kodel's own record of what an
 * agent made or changed there (`TaskProvenanceStore`), read back onto its tasks, so an agent's task waits for a
 * person's approval in every source alike.
 */
import { KodelError } from "./errors";
import { redactDeep, redactText } from "./redact";
import { blockedBy, hasLinkPatch } from "./schedule/links";
import { failure, type ToolResult } from "./service";
import { defaultAutostart, type SourceAutostart } from "./task-autostart";
import {
  type CallOptions,
  checkKeyInput,
  checkName,
  checkResolvedKey,
  type FieldValue,
  LINK_LISTS,
  type NewTask,
  needsApproval,
  OPEN_STATES,
  TASK_LIMITS,
  type Task,
  type TaskAdapter,
  type TaskAdapterCapabilities,
  type TaskFilter,
  type TaskLinks,
  type TaskMoveStore,
  type TaskPatch,
  type TaskProblem,
  type TaskProvenanceRecord,
  type TaskProvenanceStore,
  type TaskSchema,
  type TaskSourcePolicy,
  type TaskState,
  type TaskSummary,
  validateFilter,
  validateNewTask,
  validatePatch,
} from "./tasks";

export interface TaskServiceOptions {
  /** How long one call of the adapter may take; the default is 30 seconds. */
  timeoutMs?: number;
  /** A host clock (ms). Without it the schema is not cached: the core has no clock of its own. */
  now?: () => number;
  /** How long a schema is kept; only with `now`. */
  schemaTtlMs?: number;
  /** The source `create` uses when it names none; the first source by default. */
  defaultCreate?: string;
  /** Where kodel keeps the provenance of the tasks of a source that does not keep it itself. */
  provenance?: TaskProvenanceStore;
  /** Where the host notes a task published to another source; without it `publish` is refused. */
  moves?: TaskMoveStore;
}

/** One source of tasks: its name in the settings, the adapter that keeps it and the prefix of its keys. */
export interface TaskSource {
  name: string;
  adapter: TaskAdapter;
  /** The part of its keys before the dash; a key with it is routed here without asking the others. */
  prefix?: string;
  /** Who may create tasks here; `agent` when absent. */
  create?: TaskSourcePolicy;
  /** Who may move the status of its tasks; `agent` when absent. */
  transition?: TaskSourcePolicy;
  /** Which of its tasks the node may start on its own (`task-autostart.ts`); `defaultAutostart` of its kind when absent. */
  autostart?: SourceAutostart;
}

/** Who asks: a person's command or screen, or an agent's tool (and the engine's own move of a run's task). */
export type TaskActor = "person" | "agent";

/** Whether `actor` may do what `policy` guards. */
export const policyAllows = (policy: TaskSourcePolicy | undefined, actor: TaskActor): boolean =>
  (policy ?? "agent") === "agent" || (policy === "person" && actor === "person");

/** What a source says about itself (`task_schema` with several sources, the settings view). */
export interface TaskSourceInfo {
  name: string;
  kind: string;
  prefix?: string;
  capabilities: TaskAdapterCapabilities;
  default_create: boolean;
  create: TaskSourcePolicy;
  transition: TaskSourcePolicy;
  /** Which of its tasks the node may start on its own. */
  autostart: SourceAutostart;
  /** What the source sets itself (`type`, `priority`, `fields.<name>`); absent when nothing. */
  forced?: string[];
}

const RUNS_ORDER = ["none", "attach", "full"] as const;

/** What any source can do: the tools offer a parameter when one source honours it; the service checks the owner. */
export function unionCapabilities(
  list: readonly TaskAdapterCapabilities[],
): TaskAdapterCapabilities {
  const runs = list.reduce<TaskAdapterCapabilities["runs"]>(
    (best, caps) => (RUNS_ORDER.indexOf(caps.runs) > RUNS_ORDER.indexOf(best) ? caps.runs : best),
    "none",
  );
  const any = (pick: (caps: TaskAdapterCapabilities) => boolean | undefined) =>
    list.some((caps) => pick(caps) === true);
  const out: TaskAdapterCapabilities = {
    subtasks: any((c) => c.subtasks),
    runs,
    comment: list.some((c) => c.comment === "append") ? "append" : "none",
    fields: any((c) => c.fields),
    priority: any((c) => c.priority),
    types: any((c) => c.types),
  };
  if (any((c) => c.provenance)) out.provenance = true;
  if (any((c) => c.links)) out.links = true;
  if (any((c) => c.moves)) out.moves = true;
  if (any((c) => c.labels)) out.labels = true;
  return out;
}

const PREFIX_OF = /^([A-Za-z][A-Za-z0-9_]*)-/;
const CURSOR = /^([a-z][a-z0-9_-]{0,31}):(.*)$/s;

export const DEFAULT_TASK_TIMEOUT_MS = 30_000;
export const DEFAULT_SCHEMA_TTL_MS = 5 * 60_000;

const ok = (data: Record<string, unknown>): ToolResult => ({ ok: true, ...data });

/**
 * What an adapter reports as wrong (`problems`) may carry text from files or a tracker: it is cut,
 * counted and redacted before it goes on to the agent or the terminal.
 */
const MAX_PROBLEMS = 50;
function cleanProblems(problems: TaskProblem[]): TaskProblem[] {
  const out = problems.slice(0, MAX_PROBLEMS).map((p) => {
    const message = redactText(p.message);
    const clean: TaskProblem = {
      message: message.length > 300 ? `${message.slice(0, 299)}…` : message,
    };
    if (p.key !== undefined) clean.key = redactText(p.key).slice(0, TASK_LIMITS.key);
    return clean;
  });
  if (problems.length > MAX_PROBLEMS) {
    out.push({ message: `and ${problems.length - MAX_PROBLEMS} more problems` });
  }
  return out;
}

/** The changes that mark a task as changed by an agent (`agent_edited_at`). */
const agentEdits = (patch: TaskPatch): boolean =>
  patch.title !== undefined ||
  patch.body !== undefined ||
  patch.status !== undefined ||
  patch.priority !== undefined ||
  patch.parent !== undefined ||
  // Labels decide what a source's autostart takes: an agent's change of them waits for a person like an edit.
  patch.labels !== undefined ||
  (patch.clear ?? []).some((name) => ["body", "priority", "parent"].includes(name));

/** Field names are names, not values: one that redaction would change is a secret in the wrong place. */
function redactFields(fields: Record<string, FieldValue>): Record<string, FieldValue> {
  for (const name of Object.keys(fields)) {
    if (redactText(name) !== name) {
      throw new KodelError(
        "INVALID_TASK",
        "a field name looks like a secret; put values in values",
      );
    }
  }
  return redactDeep(fields);
}

/** Labels are names: one that redaction would change is a secret in the wrong place. */
function redactLabels(labels: string[]): string[] {
  for (const label of labels) {
    if (redactText(label) !== label) {
      throw new KodelError("INVALID_TASK", "a label looks like a secret; labels are names");
    }
  }
  return labels.map((label) => label.trim());
}

const short = (text: string | undefined): string | undefined =>
  text !== undefined && text.length > TASK_LIMITS.description
    ? `${text.slice(0, TASK_LIMITS.description - 1)}…`
    : text;

/** Bound what `task_schema` answers: a project may have hundreds of values and long texts. */
function limitSchema(schema: TaskSchema): TaskSchema {
  let truncated = schema.truncated === true;
  const cap = <T>(list: T[]): T[] => {
    if (list.length > TASK_LIMITS.schemaValues) truncated = true;
    return list.slice(0, TASK_LIMITS.schemaValues);
  };
  const described = <T extends { description?: string }>(item: T): T => {
    const description = short(item.description);
    return description === item.description || description === undefined
      ? item
      : { ...item, description };
  };
  const out: TaskSchema = {
    statuses: cap(schema.statuses).map(described),
    fields: cap(schema.fields).map((f) => {
      const trimmed = described(f);
      if (trimmed.allowed && trimmed.allowed.length > TASK_LIMITS.schemaValues) {
        truncated = true;
        return { ...trimmed, allowed: trimmed.allowed.slice(0, TASK_LIMITS.schemaValues) };
      }
      return trimmed;
    }),
  };
  if (schema.priorities) out.priorities = cap(schema.priorities).map(described);
  if (schema.types) out.types = cap(schema.types).map(described);
  if (schema.transitions) out.transitions = cap(schema.transitions);
  if (truncated) out.truncated = true;
  return out;
}

export class TaskService {
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, { at: number; schema: TaskSchema }>();
  /** The sources in the order of the settings. */
  readonly sources: readonly TaskSource[];
  /** The source `create` uses when it names none. */
  readonly defaultCreate: string;

  /** One adapter (a source named by its kind), or the project's sources. */
  constructor(
    sources: TaskAdapter | readonly TaskSource[],
    private readonly options: TaskServiceOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
    const list: readonly TaskSource[] = Array.isArray(sources)
      ? sources
      : [{ name: (sources as TaskAdapter).kind, adapter: sources as TaskAdapter }];
    if (list.length === 0) throw new KodelError("CONFIG_INVALID", "there is no task source");
    const names = new Set<string>();
    for (const source of list) {
      if (names.has(source.name)) {
        throw new KodelError("CONFIG_INVALID", `two task sources are named "${source.name}"`);
      }
      names.add(source.name);
    }
    this.sources = list;
    const fallback = list[0] as TaskSource;
    this.defaultCreate = options.defaultCreate ?? fallback.name;
    if (!names.has(this.defaultCreate)) {
      throw new KodelError(
        "CONFIG_INVALID",
        `the default source "${this.defaultCreate}" is not a task source`,
      );
    }
  }

  /** What any source can do (the tools are built from it); each call is checked against its own source. */
  get capabilities(): TaskAdapterCapabilities {
    return unionCapabilities(this.sources.map((source) => this.capsOf(source)));
  }

  /** The sources as a caller is told of them. */
  sourceInfo(): TaskSourceInfo[] {
    return this.sources.map((source) => ({
      name: source.name,
      kind: source.adapter.kind,
      ...(source.prefix === undefined ? {} : { prefix: source.prefix }),
      capabilities: this.capsOf(source),
      default_create: source.name === this.defaultCreate,
      create: source.create ?? "agent",
      transition: source.transition ?? "agent",
      autostart: source.autostart ?? defaultAutostart(source.adapter.kind),
      ...(source.adapter.forced?.length ? { forced: [...source.adapter.forced] } : {}),
    }));
  }

  /** The autostart of one source; `undefined` for a name that is not one. */
  autostartOf(name: string): SourceAutostart | undefined {
    const source = this.sources.find((s) => s.name === name);
    return source === undefined
      ? undefined
      : (source.autostart ?? defaultAutostart(source.adapter.kind));
  }

  /** The capabilities of one source; `undefined` for a name that is not one. */
  capabilitiesOf(name: string): TaskAdapterCapabilities | undefined {
    const source = this.sources.find((s) => s.name === name);
    return source === undefined ? undefined : this.capsOf(source);
  }

  /**
   * What a source can do as the service offers it: a source that keeps no provenance has kodel's record of it when
   * the host gave a store, and then answers `provenance` like one that keeps it.
   */
  private capsOf(source: TaskSource): TaskAdapterCapabilities {
    const own = source.adapter.capabilities;
    return this.kept(source) ? { ...own, provenance: true } : own;
  }

  /** Whether kodel keeps the provenance of this source's tasks, the tracker not keeping it. */
  private kept(source: TaskSource): boolean {
    return source.adapter.capabilities.provenance !== true && this.options.provenance !== undefined;
  }

  /** Whether the engine may move the status of this task by itself (`tasks.on_run`): its source's `transition`. */
  async engineMoves(task: Task): Promise<boolean> {
    return policyAllows((await this.ownerOf(task)).transition, "agent");
  }

  private get several(): boolean {
    return this.sources.length > 1;
  }

  /** How a message names a source: the adapter alone when it is the only one, as before. */
  private label(source: TaskSource): string {
    return this.several
      ? `the task source "${source.name}"`
      : `the task adapter "${source.adapter.kind}"`;
  }

  private named(what: string, name: unknown): TaskSource {
    const typed = checkName(what, name, 32);
    const found = this.sources.find((source) => source.name === typed);
    if (found === undefined) {
      throw new KodelError(
        "INVALID_TASK",
        `${what} "${typed}" is not a task source; the sources are ${this.sources.map((s) => s.name).join(", ")}`,
      );
    }
    return found;
  }

  private stamp<T extends { source?: string }>(source: TaskSource, item: T): T {
    return { ...item, source: source.name };
  }

  // ── plumbing ──────────────────────────────────────────────────────────────

  /** One call of an adapter, bounded in time. An adapter that ignores the signal is not waited for. */
  private async call<T>(source: TaskSource, work: (o: CallOptions) => Promise<T>): Promise<T> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const timedOut = new Promise<never>((_, reject) => {
      signal.addEventListener(
        "abort",
        () =>
          reject(
            new KodelError(
              "TASK_ADAPTER_FAILED",
              `${this.label(source)} did not answer within ${Math.round(this.timeoutMs / 1000)} s`,
            ),
          ),
        { once: true },
      );
    });
    // The race may be won by the work; the timer then still fires and must not become an
    // unhandled rejection.
    timedOut.catch(() => undefined);
    return Promise.race([work({ signal }), timedOut]);
  }

  /** Turn anything an adapter threw into the failure shape; the text is redacted either way. */
  private async guarded(work: () => Promise<ToolResult>): Promise<ToolResult> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof KodelError) {
        return failure(
          error.code,
          redactText(error.message),
          error.issues === undefined ? undefined : redactDeep(error.issues),
          error.details === undefined ? undefined : redactDeep(error.details),
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      return failure("TASK_ADAPTER_FAILED", redactText(message));
    }
  }

  /** What an adapter said about the allowed values may have changed; ask it again next time. */
  private dropSchema(error: unknown): void {
    if (error instanceof KodelError && error.code === "INVALID_TASK") this.cache.clear();
  }

  private unsupported(source: TaskSource, what: string): KodelError {
    return new KodelError("TASK_UNSUPPORTED", `${this.label(source)} does not support ${what}`);
  }

  private who(policy: TaskSourcePolicy | undefined): string {
    return policy === "off" ? "nobody through kodel" : "only the person";
  }

  /** `create` of the source lets this caller make a task there. */
  private requireCreate(source: TaskSource, actor: TaskActor): void {
    if (policyAllows(source.create, actor)) return;
    const others = this.sources.filter((s) => policyAllows(s.create, actor)).map((s) => s.name);
    throw new KodelError(
      "TASK_UNSUPPORTED",
      `${this.who(source.create)} may create tasks in the task source "${source.name}" (its create is ${source.create})${
        actor === "agent"
          ? others.length > 0
            ? `; you may create in ${others.join(", ")} (pass source), or ask the person to create it there`
            : "; ask the person to create the task"
          : ""
      }`,
    );
  }

  /** `transition` of the source lets this caller move the status of its tasks. */
  private requireTransition(source: TaskSource, actor: TaskActor, key: string): void {
    if (policyAllows(source.transition, actor)) return;
    throw new KodelError(
      "TASK_TRANSITION_REFUSED",
      `${this.who(source.transition)} may move the status of ${redactText(key)} (the task source "${source.name}" has transition ${source.transition})${
        actor === "agent" ? "; tell the person which status it should have" : ""
      }`,
    );
  }

  /** An agent does not write what the source sets itself. */
  private requireNotForced(
    source: TaskSource,
    input: {
      type?: string;
      priority?: string;
      fields?: Record<string, unknown>;
      clear?: string[];
    },
  ): void {
    const forced = source.adapter.forced ?? [];
    if (forced.length === 0) return;
    const touched = [
      ...(input.type === undefined ? [] : ["type"]),
      ...(input.priority === undefined ? [] : ["priority"]),
      ...Object.keys(input.fields ?? {}).map((name) => `fields.${name}`),
      ...(input.clear ?? []),
    ];
    const hit = touched.find((name) => forced.includes(name));
    if (hit !== undefined) {
      throw new KodelError(
        "INVALID_TASK",
        `${hit} is set by the task source "${source.name}" itself (its options); leave it out`,
      );
    }
  }

  // ── kodel's record of provenance ──────────────────────────────────────────

  private async record(source: TaskSource, key: string): Promise<TaskProvenanceRecord | undefined> {
    const store = this.options.provenance;
    if (store === undefined || !this.kept(source)) return undefined;
    return store.read(source.name, key);
  }

  /** A task of a source without provenance, with kodel's marks of it. */
  private async withRecord(source: TaskSource, task: Task): Promise<Task> {
    const record = await this.record(source, task.key);
    if (record === undefined) return task;
    const out: Task = { ...task };
    if (record.created_by === "agent") out.created_by = "agent";
    if (record.created_in_run !== undefined) out.created_in_run = record.created_in_run;
    if (record.agent_edited_at !== undefined) out.agent_edited_at = record.agent_edited_at;
    if (record.approved_at !== undefined) out.approved_at = record.approved_at;
    return out;
  }

  private async summaryWithRecord(source: TaskSource, task: TaskSummary): Promise<TaskSummary> {
    const record = await this.record(source, task.key);
    if (record === undefined) return task;
    const out: TaskSummary = { ...task };
    if (record.created_in_run !== undefined) out.created_in_run = record.created_in_run;
    const marks = {
      created_at: task.created_at ?? record.created_at ?? "",
      ...(record.created_by === undefined ? {} : { created_by: record.created_by }),
      ...(record.agent_edited_at === undefined ? {} : { agent_edited_at: record.agent_edited_at }),
      ...(record.approved_at === undefined ? {} : { approved_at: record.approved_at }),
    };
    if (needsApproval(marks)) out.needs_approval = true;
    else delete out.needs_approval;
    return out;
  }

  /**
   * Note what an agent did in a source kodel keeps the provenance of. A note that cannot be written fails the call:
   * the change is made, but without its mark the task would not wait for an approval, and the agent must say so.
   */
  private async mark(
    source: TaskSource,
    key: string,
    write: (store: TaskProvenanceStore) => Promise<void>,
  ): Promise<void> {
    const store = this.options.provenance;
    if (store === undefined || !this.kept(source)) return;
    try {
      await write(store);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new KodelError(
        "TASK_ADAPTER_FAILED",
        `${redactText(key)} was written to the task source "${source.name}", but kodel could not note that an agent did it (${message}); tell the person it does not wait for their approval`,
      );
    }
  }

  /**
   * The source that owns a key and the key as it names it. A key with the prefix of a source is asked of that
   * source alone; anything else of every source, and two that know it are an error, not a guess.
   */
  private async locate(typed: string): Promise<{ source: TaskSource; key: string } | undefined> {
    const prefix = PREFIX_OF.exec(typed)?.[1]?.toUpperCase();
    const owner =
      prefix === undefined
        ? undefined
        : this.sources.find((source) => source.prefix?.toUpperCase() === prefix);
    const asked = owner === undefined ? this.sources : [owner];
    const found: { source: TaskSource; key: string }[] = [];
    for (const source of asked) {
      const key = await this.call(source, (o) => source.adapter.resolveKey(typed, o));
      if (key !== undefined) found.push({ source, key: checkResolvedKey(key) });
    }
    if (found.length > 1) {
      throw new KodelError(
        "INVALID_TASK",
        `"${redactText(typed)}" names a task in ${found.map((f) => `${f.source.name} (${redactText(f.key)})`).join(" and in ")}; give the whole key`,
      );
    }
    return found[0];
  }

  private async resolve(
    what: string,
    input: unknown,
  ): Promise<{ source: TaskSource; key: string }> {
    const typed = checkKeyInput(what, input);
    const found = await this.locate(typed);
    if (found === undefined) {
      throw new KodelError("TASK_NOT_FOUND", `there is no task "${redactText(typed)}"`);
    }
    return found;
  }

  /** A key that must be in `source`: a parent, a link. Tasks of two sources are not tied to each other. */
  private async resolveIn(source: TaskSource, what: string, input: unknown): Promise<string> {
    const found = await this.resolve(what, input);
    if (found.source !== source) throw this.crossSource(source, what, found);
    return found.key;
  }

  private crossSource(
    source: TaskSource,
    what: string,
    found: { source: TaskSource; key: string },
  ): KodelError {
    return new KodelError(
      "INVALID_TASK",
      `${what}: ${redactText(found.key)} is a task of the source "${found.source.name}", and a task of "${source.name}" can only name tasks of its own source`,
    );
  }

  /**
   * The keys of a link list as the tracker names them. A key that is added must resolve, in the source of the
   * task; one that is removed may name a task that is gone (a link left by a merge), so it is taken as typed then.
   */
  private async resolveLinks(
    source: TaskSource,
    what: string,
    keys: string[],
    removing: boolean,
  ): Promise<string[]> {
    const out: string[] = [];
    for (const typed of keys) {
      const input = checkKeyInput(`a key of ${what}`, typed);
      // A key is a name: one that redaction would change is a secret in the wrong place.
      if (redactText(input) !== input) {
        throw new KodelError("INVALID_TASK", `a key of ${what} looks like a secret`);
      }
      const found = await this.locate(input);
      if (found === undefined && !removing) {
        throw new KodelError("TASK_NOT_FOUND", `there is no task "${input}" (${what})`);
      }
      if (found !== undefined && found.source !== source && !removing) {
        throw this.crossSource(source, what, found);
      }
      const key = found === undefined || found.source !== source ? input : found.key;
      if (!out.includes(key)) out.push(key);
    }
    return out;
  }

  private async resolveLinkPatch<T extends NewTask | TaskPatch>(
    source: TaskSource,
    input: T,
    next: T,
  ): Promise<void> {
    const patch = input as TaskPatch;
    const target = next as TaskPatch;
    for (const list of LINK_LISTS) {
      const set = patch[list];
      const add = patch[`add_${list}`];
      const remove = patch[`remove_${list}`];
      if (set !== undefined) target[list] = await this.resolveLinks(source, list, set, false);
      if (add !== undefined) {
        target[`add_${list}`] = await this.resolveLinks(source, `add_${list}`, add, false);
      }
      if (remove !== undefined) {
        target[`remove_${list}`] = await this.resolveLinks(source, `remove_${list}`, remove, true);
      }
      const both = target[`add_${list}`]?.find((key) => target[`remove_${list}`]?.includes(key));
      if (both !== undefined) {
        throw new KodelError("INVALID_TASK", `"${both}" is both added to and removed from ${list}`);
      }
    }
  }

  /**
   * `blocked_by` is the core's reading of what the tracker said about each dependency, so an adapter
   * that declares links and does not fill `dependencies` blocks the task (fail closed).
   */
  private withBlocked<T extends TaskLinks & { state?: string; source?: string }>(
    source: TaskSource,
    task: T,
  ): T {
    const stamped = this.stamp(source, task);
    if (source.adapter.capabilities.links !== true) return stamped;
    // A finished task is held back by nothing, whatever its dependencies say.
    const by = stamped.state === "done" ? [] : blockedBy(stamped);
    const { blocked_by: _dropped, ...rest } = stamped;
    return (by.length > 0 ? { ...rest, blocked_by: by } : rest) as T;
  }

  /** The adapter is not asked for what it has said it cannot do. */
  private requireCapabilities(
    source: TaskSource,
    input: {
      parent?: string;
      run?: string;
      add_run?: string;
      comment?: string;
      fields?: Record<string, unknown>;
      clear?: string[];
      priority?: string;
      type?: string;
      labels?: string[];
    },
  ): void {
    const caps = source.adapter.capabilities;
    if (input.labels !== undefined && caps.labels !== true)
      throw this.unsupported(source, "labels");
    if (caps.links !== true && hasLinkPatch(input as TaskPatch)) {
      throw this.unsupported(source, "task links (depends_on, conflicts_with)");
    }
    if (input.priority !== undefined && !caps.priority)
      throw this.unsupported(source, "priorities");
    if (input.type !== undefined && !caps.types) throw this.unsupported(source, "task types");
    if (input.parent !== undefined && !caps.subtasks) {
      throw this.unsupported(source, "subtasks (parent)");
    }
    if ((input.run !== undefined || input.add_run !== undefined) && caps.runs === "none") {
      throw this.unsupported(source, "attaching runs");
    }
    if (input.comment !== undefined && caps.comment === "none") {
      throw this.unsupported(source, "comments");
    }
    if (input.fields !== undefined && !caps.fields) throw this.unsupported(source, "fields");
    for (const name of input.clear ?? []) {
      if (name === "parent" && !caps.subtasks) throw this.unsupported(source, "subtasks (parent)");
      if (name === "priority" && !caps.priority) throw this.unsupported(source, "priorities");
      if (name === "type" && !caps.types) throw this.unsupported(source, "task types");
      if (name.startsWith("fields.") && !caps.fields) throw this.unsupported(source, "fields");
    }
  }

  // ── the tools ─────────────────────────────────────────────────────────────

  /** What a source offers: the one that owns `key`, else `source`, else the one `create` uses. */
  schema(input: { key?: string; type?: string; source?: string } = {}): Promise<ToolResult> {
    return this.guarded(async () => {
      const type = input.type === undefined ? undefined : checkName("type", input.type);
      const located = input.key === undefined ? undefined : await this.resolve("key", input.key);
      const named = input.source === undefined ? undefined : this.named("source", input.source);
      if (located !== undefined && named !== undefined && located.source !== named) {
        throw this.crossSource(named, "key", located);
      }
      const source = located?.source ?? named ?? this.named("source", this.defaultCreate);
      if (type !== undefined && !source.adapter.capabilities.types) {
        throw this.unsupported(source, "task types");
      }
      const schema = limitSchema(await this.loadSchema(source, located?.key, type));
      const forced = source.adapter.forced ?? [];
      if (forced.length > 0) {
        schema.fields = schema.fields.map((field) =>
          forced.includes(`fields.${field.name}`)
            ? { ...field, readonly: true, forced: true }
            : field,
        );
      }
      return ok({
        adapter: source.adapter.kind,
        ...(this.several ? { source: source.name } : {}),
        capabilities: this.capsOf(source),
        ...schema,
        ...(this.several ? { sources: this.sourceInfo() } : {}),
      });
    });
  }

  private async loadSchema(
    source: TaskSource,
    key: string | undefined,
    type: string | undefined,
  ): Promise<TaskSchema> {
    const now = this.options.now;
    // A schema for a task depends on the task's status: not cached.
    const cacheable = now !== undefined && key === undefined;
    const slot = `${source.name}:${type ?? ""}`;
    if (cacheable) {
      const hit = this.cache.get(slot);
      const ttl = this.options.schemaTtlMs ?? DEFAULT_SCHEMA_TTL_MS;
      if (hit && now() - hit.at < ttl) return hit.schema;
    }
    const query: { key?: string; type?: string } = {};
    if (key !== undefined) query.key = key;
    if (type !== undefined) query.type = type;
    const schema = await this.call(source, (o) => source.adapter.schema(query, o));
    if (cacheable) this.cache.set(slot, { at: now(), schema });
    return schema;
  }

  /** A new task in `source`, or in the default source (`tasks.default_create`) when it names none. */
  create(input: NewTask & { source?: string }): Promise<ToolResult> {
    return this.guarded(async () => {
      const { source: named, ...task } = input;
      validateNewTask(task);
      const source = this.named("source", named ?? this.defaultCreate);
      const actor: TaskActor = task.created_by === "agent" ? "agent" : "person";
      this.requireCreate(source, actor);
      if (actor === "agent") this.requireNotForced(source, task);
      this.requireCapabilities(source, task);
      const next: NewTask = { ...task, title: redactText(task.title) };
      if (task.body !== undefined) next.body = redactText(task.body);
      if (task.comment !== undefined) next.comment = redactText(task.comment);
      if (task.fields !== undefined) next.fields = redactFields(task.fields);
      if (task.labels !== undefined) next.labels = redactLabels(task.labels);
      if (task.parent !== undefined)
        next.parent = await this.resolveIn(source, "parent", task.parent);
      await this.resolveLinkPatch(source, task, next);
      try {
        const made = await this.call(source, (o) => source.adapter.create(next, o));
        if (actor === "agent") {
          await this.mark(source, made.key, (store) =>
            store.created(source.name, made.key, next.run),
          );
        }
        return ok({ task: this.withBlocked(source, await this.withRecord(source, made)) });
      } catch (error) {
        this.dropSchema(error);
        throw error;
      }
    });
  }

  list(input: Partial<TaskFilter> & { source?: string } = {}): Promise<ToolResult> {
    return this.guarded(async () => {
      const filter: TaskFilter = {
        state: [...new Set(input.state ?? OPEN_STATES)] as TaskState[],
        limit: input.limit ?? TASK_LIMITS.listDefault,
      };
      if (input.status !== undefined) filter.status = input.status;
      if (input.label !== undefined) filter.label = input.label;
      if (input.priority !== undefined) filter.priority = input.priority;
      if (input.run !== undefined) filter.run = input.run;
      if (input.parent !== undefined) filter.parent = input.parent;
      if (input.top_level !== undefined) filter.top_level = input.top_level;
      if (input.cursor !== undefined) filter.cursor = input.cursor;
      validateFilter(filter);
      let sources: readonly TaskSource[] =
        input.source === undefined ? this.sources : [this.named("source", input.source)];
      // The filter is checked against what the sources asked can do together; each source is then left out where
      // it cannot honour it (no priorities: no task of it has one).
      const caps = unionCapabilities(sources.map((source) => source.adapter.capabilities));
      const anyOf = (source: TaskSource) => this.label(source);
      const one = sources[0] as TaskSource;
      if (filter.priority !== undefined && !caps.priority) {
        throw this.unsupported(one, "priorities");
      }
      if (filter.label !== undefined && caps.labels !== true) {
        throw this.unsupported(one, "labels");
      }
      if (filter.run !== undefined && caps.runs !== "full") {
        throw this.unsupported(one, "filtering by run");
      }
      if ((filter.parent !== undefined || filter.top_level !== undefined) && !caps.subtasks) {
        throw this.unsupported(one, "subtasks (parent)");
      }
      const skipped: TaskProblem[] = [];
      if (filter.parent !== undefined) {
        const parent = await this.resolve("parent", filter.parent);
        if (!sources.includes(parent.source)) {
          throw this.crossSource(one, "parent", parent);
        }
        filter.parent = parent.key;
        sources = [parent.source];
      }
      sources = sources.filter((source) => {
        const own = source.adapter.capabilities;
        if (filter.priority !== undefined && !own.priority) return false;
        if (filter.label !== undefined && own.labels !== true) return false;
        if (filter.run !== undefined && own.runs !== "full") {
          skipped.push({
            message: `${anyOf(source)} cannot filter by run; its tasks are not in this list`,
          });
          return false;
        }
        return true;
      });
      const answer =
        sources.length === 1 && !this.several
          ? await this.listOne(sources[0] as TaskSource, filter)
          : await this.listMany(sources, filter);
      answer.problems.unshift(...skipped);
      const out: Record<string, unknown> = {
        tasks: answer.tasks,
        truncated: answer.truncated,
        problems: cleanProblems(answer.problems),
      };
      if (answer.next !== undefined) out.next = answer.next;
      return ok(out);
    });
  }

  private async listOne(
    source: TaskSource,
    filter: TaskFilter,
  ): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] }> {
    const own: TaskFilter = { ...filter };
    if (own.top_level !== undefined && !source.adapter.capabilities.subtasks) delete own.top_level;
    const answer = await this.call(source, (o) => source.adapter.list(own, o));
    // An adapter that hands back more than it was asked for is bounded, not trusted.
    const over = answer.tasks.length > filter.limit;
    const kept = over ? answer.tasks.slice(0, filter.limit) : answer.tasks;
    const marked = this.kept(source)
      ? await Promise.all(kept.map((task) => this.summaryWithRecord(source, task)))
      : kept;
    return {
      tasks: marked.map((task) => this.withBlocked(source, task)),
      truncated: answer.truncated || over,
      problems: [...answer.problems],
      ...(answer.next !== undefined && !over ? { next: answer.next } : {}),
    };
  }

  /**
   * The sources one after another, in the order of the settings. The cursor is the source to go on in and its own
   * cursor there (empty: from its start). A source that fails is a problem of the answer, not the end of it.
   */
  private async listMany(
    sources: readonly TaskSource[],
    filter: TaskFilter,
  ): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] }> {
    let from = 0;
    let inner: string | undefined;
    if (filter.cursor !== undefined) {
      const parsed = CURSOR.exec(filter.cursor);
      const at = parsed === null ? -1 : sources.findIndex((s) => s.name === parsed[1]);
      if (parsed === null || at < 0) {
        throw new KodelError("INVALID_TASK", "cursor must be the `next` of a previous answer");
      }
      from = at;
      inner = parsed[2] === "" ? undefined : parsed[2];
    }
    const tasks: TaskSummary[] = [];
    const problems: TaskProblem[] = [];
    let truncated = false;
    for (let at = from; at < sources.length; at += 1) {
      const source = sources[at] as TaskSource;
      const left = filter.limit - tasks.length;
      if (left <= 0) return { tasks, truncated, problems, next: `${source.name}:` };
      const own: TaskFilter = { ...filter, limit: left };
      delete own.cursor;
      if (at === from && inner !== undefined) own.cursor = inner;
      let page: Awaited<ReturnType<TaskService["listOne"]>>;
      try {
        page = await this.listOne(source, own);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        problems.push({ message: `source ${source.name}: ${message}` });
        continue;
      }
      tasks.push(...page.tasks);
      truncated ||= page.truncated;
      problems.push(
        ...page.problems.map((p) => ({ ...p, message: `source ${source.name}: ${p.message}` })),
      );
      if (page.next !== undefined) {
        return { tasks, truncated, problems, next: `${source.name}:${page.next}` };
      }
    }
    return { tasks, truncated, problems };
  }

  get(input: { key: string }): Promise<ToolResult> {
    return this.guarded(async () => {
      const { source, key } = await this.resolve("key", input.key);
      const found = await this.call(source, (o) => source.adapter.get(key, o));
      if (!found) throw new KodelError("TASK_NOT_FOUND", `there is no task "${redactText(key)}"`);
      const task = this.withBlocked(source, await this.withRecord(source, { ...found.task }));
      if (task.comments && task.comments.length > TASK_LIMITS.comments) {
        task.comments = task.comments.slice(-TASK_LIMITS.comments);
        task.comments_truncated = true;
      }
      const tooMany = found.subtasks.length > TASK_LIMITS.subtasks;
      const out: Record<string, unknown> = {
        task,
        subtasks: tooMany ? found.subtasks.slice(0, TASK_LIMITS.subtasks) : found.subtasks,
      };
      if (tooMany || found.subtasks_truncated) out.subtasks_truncated = true;
      return ok(out);
    });
  }

  update(input: { key: string } & TaskPatch): Promise<ToolResult> {
    return this.guarded(async () => {
      const { key: typed, ...patch } = input;
      if (patch.moved_to !== undefined) {
        throw new KodelError(
          "INVALID_TASK",
          "moved_to is set by publishing a task, not by a change",
        );
      }
      validatePatch(patch);
      const { source, key } = await this.resolve("key", typed);
      const actor: TaskActor = patch.by_agent === true ? "agent" : "person";
      if (patch.status !== undefined) this.requireTransition(source, actor, key);
      if (actor === "agent") this.requireNotForced(source, patch);
      this.requireCapabilities(source, patch);
      const next: TaskPatch = { ...patch };
      if (patch.title !== undefined) next.title = redactText(patch.title);
      if (patch.body !== undefined) next.body = redactText(patch.body);
      if (patch.comment !== undefined) next.comment = redactText(patch.comment);
      if (patch.fields !== undefined) next.fields = redactFields(patch.fields);
      if (patch.labels !== undefined) next.labels = redactLabels(patch.labels);
      if (patch.parent !== undefined) {
        next.parent = await this.resolveIn(source, "parent", patch.parent);
      }
      await this.resolveLinkPatch(source, patch, next);
      try {
        const done = await this.call(source, (o) => source.adapter.update(key, next, o));
        if (!done) throw new KodelError("TASK_NOT_FOUND", `there is no task "${redactText(key)}"`);
        if (actor === "agent" && agentEdits(patch)) {
          await this.mark(source, done.task.key, (store) =>
            store.edited(source.name, done.task.key),
          );
        }
        const out: Record<string, unknown> = {
          task: this.withBlocked(source, await this.withRecord(source, done.task)),
        };
        if (done.open_subtasks !== undefined && done.open_subtasks > 0) {
          out.open_subtasks = done.open_subtasks;
        }
        return ok(out);
      } catch (error) {
        this.dropSchema(error);
        throw error;
      }
    });
  }

  // ── publishing a task to another source ───────────────────────────────────

  /**
   * Publish a task to another source (`kodel task publish`, the `task_publish` tool): a task is made there from
   * this one (title, body, and the priority and type where the target has the same names), the runs of this one
   * are attached to it, the move is noted where the host keeps them (the history then reads the old key as the new
   * one), and this task gets `moved_to` and a note and is closed. The target's `create` decides who may do it
   * (an agent: `agent`; a person: anything but `off`), and the source's `transition` who may close the old task.
   * What cannot be carried (a parent, links, fields, a value the target does not have) is listed in `left`;
   * a step that fails once the new task exists is listed in `problems`, never undone.
   */
  publish(input: { key: string; to: string; by_agent?: boolean }): Promise<ToolResult> {
    return this.guarded(async () => {
      const moves = this.options.moves;
      if (moves === undefined) {
        throw new KodelError("TASK_UNSUPPORTED", "this kodel keeps no record of published tasks");
      }
      const actor: TaskActor = input.by_agent === true ? "agent" : "person";
      const { source, key } = await this.resolve("key", input.key);
      const target = this.named("to", input.to);
      if (target === source) {
        throw new KodelError(
          "INVALID_TASK",
          `${redactText(key)} is already in the task source "${source.name}"`,
        );
      }
      this.requireCreate(target, actor);
      this.requireTransition(source, actor, key);
      if (source.adapter.capabilities.moves !== true) {
        throw this.unsupported(source, "publishing its tasks to another source (moved_to)");
      }
      const found = await this.call(source, (o) => source.adapter.get(key, o));
      if (!found) throw new KodelError("TASK_NOT_FOUND", `there is no task "${redactText(key)}"`);
      const old = found.task;
      if (old.moved_to !== undefined) {
        throw new KodelError(
          "INVALID_TASK",
          `${redactText(old.key)} was already published to ${redactText(old.moved_to)}`,
        );
      }
      if (old.state === "done") {
        throw new KodelError(
          "INVALID_TASK",
          `${redactText(old.key)} is closed; only an open task is published`,
        );
      }
      const caps = target.adapter.capabilities;
      const left: string[] = [];
      const made: NewTask = { title: old.title };
      if (old.body !== undefined && old.body !== "") made.body = old.body;
      const schema =
        (old.priority !== undefined && caps.priority) || (old.type !== undefined && caps.types)
          ? await this.loadSchema(target, undefined, undefined)
          : undefined;
      const same = (names: { name: string }[] | undefined, name: string) =>
        names?.find((n) => n.name.toLowerCase() === name.toLowerCase())?.name;
      const forced = target.adapter.forced ?? [];
      if (old.priority !== undefined) {
        const name =
          caps.priority && !forced.includes("priority")
            ? same(schema?.priorities, old.priority)
            : undefined;
        if (name !== undefined) made.priority = name;
        else left.push(`priority ${old.priority}`);
      }
      if (old.type !== undefined) {
        const name =
          caps.types && !forced.includes("type") ? same(schema?.types, old.type) : undefined;
        if (name !== undefined) made.type = name;
        else left.push(`type ${old.type}`);
      }
      if (old.parent !== undefined) left.push(`parent ${old.parent}`);
      for (const list of LINK_LISTS) {
        if ((old[list] ?? []).length > 0) left.push(`${list} ${(old[list] ?? []).join(", ")}`);
      }
      if (old.fields !== undefined && Object.keys(old.fields).length > 0) {
        left.push(`fields ${Object.keys(old.fields).join(", ")}`);
      }
      if (caps.comment !== "none")
        made.comment = `Published from ${old.key} (task source "${source.name}").`;
      if (actor === "agent") made.created_by = "agent";
      const created = await this.create({ ...made, source: target.name });
      if (!created.ok) {
        throw new KodelError(created.code as never, String(created.message));
      }
      const task = created.task as Task;
      const problems: string[] = [];
      try {
        await moves.moved({
          from: { source: source.name, key: old.key },
          to: { source: target.name, key: task.key },
          by: actor,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        problems.push(
          `the move could not be noted, so the history still shows ${old.key} (${message})`,
        );
      }
      const runs: string[] = [];
      if (old.runs.length > 0 && caps.runs === "none") {
        left.push(`runs ${old.runs.join(", ")} (the task source "${target.name}" keeps no runs)`);
      } else {
        for (const run of old.runs) {
          try {
            const done = await this.call(target, (o) =>
              target.adapter.update(task.key, { add_run: run }, o),
            );
            if (done === undefined) throw new Error(`${task.key} is gone`);
            runs.push(run);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            problems.push(`run ${run} was not attached to ${task.key}: ${message}`);
          }
        }
      }
      try {
        await this.closeMoved(source, old, task.key, actor);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        problems.push(`${old.key} was not closed: ${message}`);
      }
      const final = await this.call(target, (o) => target.adapter.get(task.key, o)).catch(
        () => undefined,
      );
      return ok({
        task: this.withBlocked(target, await this.withRecord(target, final?.task ?? task)),
        from: { source: source.name, key: old.key },
        runs,
        ...(left.length > 0 ? { left: left.map((l) => redactText(l)) } : {}),
        ...(problems.length > 0 ? { problems: problems.map((p) => redactText(p)) } : {}),
      });
    });
  }

  /** The old task of a publish: `moved_to`, a note, and a status in the state `done`. */
  private async closeMoved(
    source: TaskSource,
    old: Task,
    to: string,
    actor: TaskActor,
  ): Promise<void> {
    const caps = source.adapter.capabilities;
    const patch: TaskPatch = { moved_to: to };
    if (caps.comment !== "none") patch.comment = `Published to ${to}; it goes on there.`;
    const schema = await this.loadSchema(source, old.key, undefined);
    const allowed = schema.transitions?.map((t) => t.to);
    const candidates = schema.statuses.filter(
      (s) => s.state === "done" && (allowed === undefined || allowed.includes(s.name)),
    );
    const chosen = candidates.find((s) => s.name.toLowerCase() === "done") ?? candidates[0];
    if (chosen === undefined) {
      throw new KodelError(
        "TASK_TRANSITION_REFUSED",
        `the tracker offers no status in state "done" for ${old.key}`,
      );
    }
    patch.status = chosen.name;
    if (actor === "agent") patch.by_agent = true;
    const done = await this.call(source, (o) => source.adapter.update(old.key, patch, o));
    if (done === undefined) throw new KodelError("TASK_NOT_FOUND", `there is no task "${old.key}"`);
    if (actor === "agent") {
      await this.mark(source, old.key, (store) => store.edited(source.name, old.key));
    }
  }

  // ── for the tie between a run and a task (see run-task.ts) ────────────────
  // These throw `KodelError` instead of answering with the failure shape: the caller decides which
  // failures stop a start and which only become a warning.

  /** The task a person named, as the tracker has it, with its source. */
  async taskForRun(typed: string): Promise<Task> {
    const { source, key } = await this.resolve("task_key", typed);
    const found = await this.call(source, (o) => source.adapter.get(key, o));
    if (!found) throw new KodelError("TASK_NOT_FOUND", `there is no task "${redactText(key)}"`);
    return this.stamp(source, await this.withRecord(source, found.task));
  }

  /** The source of a task read through this service, or the one its key routes to. */
  private async ownerOf(task: Task): Promise<TaskSource> {
    const named = this.sources.find((source) => source.name === task.source);
    if (named !== undefined) return named;
    return (await this.resolve("task_key", task.key)).source;
  }

  /**
   * Move a task to a state and note the run on it. The status is picked by `state` from the schema,
   * never by its name: a tracker names its statuses as it likes. A status the task already has is
   * not sent again; without `state` only the note is added. With a schema that lists the moves allowed, one of those is taken.
   * A source whose `transition` is not `agent` gets only the note: the engine moves no status there.
   */
  async advanceForRun(
    task: Task,
    state: "progress" | "done" | undefined,
    note: { comment: string; add_run?: string },
  ): Promise<Task> {
    const source = await this.ownerOf(task);
    const caps = source.adapter.capabilities;
    const patch: TaskPatch = {};
    if (caps.comment !== "none") patch.comment = redactText(note.comment);
    if (note.add_run !== undefined && caps.runs !== "none") patch.add_run = note.add_run;
    if (state !== undefined && task.state !== state && policyAllows(source.transition, "agent")) {
      const schema = await this.loadSchema(source, task.key, undefined);
      const allowed = schema.transitions?.map((t) => t.to);
      const candidates = schema.statuses.filter(
        (s) => s.state === state && (allowed === undefined || allowed.includes(s.name)),
      );
      const chosen = candidates.find((s) => s.name.toLowerCase() === state) ?? candidates[0];
      if (!chosen) {
        throw new KodelError(
          "TASK_TRANSITION_REFUSED",
          `the tracker offers no status in state "${state}" for task ${redactText(task.key)}`,
        );
      }
      patch.status = chosen.name;
    }
    if (patch.status === undefined && patch.comment === undefined && patch.add_run === undefined) {
      return task;
    }
    const done = await this.call(source, (o) => source.adapter.update(task.key, patch, o));
    if (!done) throw new KodelError("TASK_NOT_FOUND", `there is no task "${redactText(task.key)}"`);
    return this.stamp(source, await this.withRecord(source, done.task));
  }

  /**
   * A person's approval of a task an agent made or changed (`kodel task approve`); no tool calls
   * it. `seen` is the `updated_at` the person was shown: a task changed since is refused.
   */
  approve(input: { key: string; seen: string }): Promise<ToolResult> {
    return this.guarded(async () => {
      if (typeof input.seen !== "string" || input.seen.length === 0 || input.seen.length > 40) {
        throw new KodelError("INVALID_TASK", "seen must be the updated_at the task was shown with");
      }
      const { source, key } = await this.resolve("key", input.key);
      const adapter = source.adapter;
      const store = this.options.provenance;
      if (store !== undefined && this.kept(source)) {
        const found = await this.call(source, (o) => adapter.get(key, o));
        if (!found) throw new KodelError("TASK_NOT_FOUND", `there is no task "${redactText(key)}"`);
        if (found.task.updated_at !== input.seen) {
          throw new KodelError(
            "TASK_TRANSITION_REFUSED",
            `${redactText(key)} changed while you were reading; look again`,
          );
        }
        await store.approve(source.name, found.task.key, Date.parse(found.task.created_at) || 0);
        return ok({ task: this.stamp(source, await this.withRecord(source, found.task)) });
      }
      const approve = adapter.approve;
      if (adapter.capabilities.provenance !== true || approve === undefined) {
        throw this.unsupported(source, "approving tasks");
      }
      const task = await this.call(source, (o) => approve.call(adapter, key, input.seen, o));
      if (!task) throw new KodelError("TASK_NOT_FOUND", `there is no task "${redactText(key)}"`);
      return ok({ task: this.stamp(source, task) });
    });
  }

  /** For `kodel task doctor`: what each source finds wrong with its setup. */
  verify(): Promise<ToolResult> {
    return this.guarded(async () => {
      const problems: TaskProblem[] = [];
      for (const source of this.sources) {
        const verify = source.adapter.verify;
        try {
          const own = verify ? await this.call(source, (o) => verify.call(source.adapter, o)) : [];
          problems.push(
            ...own.map((p) =>
              this.several ? { ...p, message: `source ${source.name}: ${p.message}` } : p,
            ),
          );
        } catch (error) {
          if (!this.several) throw error;
          const message = error instanceof Error ? error.message : String(error);
          problems.push({ message: `source ${source.name}: ${message}` });
        }
      }
      return ok({
        adapter: this.sources.map((source) => source.adapter.kind).join(", "),
        ...(this.several ? { sources: this.sourceInfo() } : {}),
        problems: cleanProblems(problems),
      });
    });
  }
}
