/**
 * The project config: `config.yaml` in the store root (by default `<root>/.kodel`). It is the
 * person's file, like the pipelines: it is not an MCP tool and the agent has no way to change it,
 * and the node does not write it either. Without the file everything has its default.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AGENT_LOG_KINDS,
  AGENT_LOG_MODES,
  type AgentsConfig,
  COMMAND_NAME_PATTERN,
  DEFAULT_AGENTS,
  DEFAULT_TASK_ON_RUN,
  defaultAgentLog,
  defaultHistory,
  defaultToolCalls,
  defaultUsage,
  ENGINE_PROFILE_NAME,
  type HistoryConfig,
  isValidGlob,
  KodelError,
  MAX_SUPPORTED_MAJOR,
  MAX_TOOL_PREVIEW_CHARS,
  parseVersion,
  pricesOverrideSchema,
  type RoleOverrides,
  roleOverridesProblem,
  TASK_ON_RUN_MODES,
  type TaskOnRunMode,
} from "@kodel-ai/pipeline-core";
import { NO_START_RULE, type ServeConfig } from "@kodel-ai/pipeline-core/serve";
import { parse } from "yaml";
import { z } from "zod";
import { canBeWorkerEngine, type EngineProfile, enginesSchema } from "./engines";
import { MAX_PATCH_KB } from "./patch-text";
import { CONFIG_FILE } from "./project-locate";
import {
  parseStorageLines,
  projectIdProblem,
  STORAGE_MODES,
  type StorageMode,
  StoragePathsError,
} from "./storage-paths";

export const DEFAULT_WORKTREE_DIR = ".kodel/worktrees";

export interface WorktreeConfig {
  /** `auto`: each run gets its own git worktree. `off`: runs work in the repository root. */
  mode: "auto" | "off";
  /**
   * Where the worktrees are made: relative to the repository root, or absolute. Absent: in the node's folder of
   * workspaces, outside the checkout (`worktreesDirOf`).
   */
  dir?: string;
}

export interface PipelineConfig {
  /**
   * What a run uses when its pipeline file has changes that are not committed (it works in a worktree
   * made from the last commit, which does not have them). `ask`: the agent asks the person each time.
   * For people who work on the pipeline itself and always mean the file as it is.
   */
  uncommitted: "ask" | "working" | "committed";
}

export interface AgentHintsConfig {
  /**
   * Whether the answers that wait for a person offer the agent `kodel wait` (and the server's
   * instructions say so). Off for a project whose agent should only end its turn and be told.
   */
  wait: boolean;
  /**
   * Whether the server of a session a person works in by hand (the Worker mode, an interactive agent) tells
   * the agent to offer once to create or link a task when it is asked for a change of the code with no task.
   * Off for a project whose sessions should never be asked. It never blocks work without a task.
   */
  suggest_task: boolean;
}

export interface DecisionsConfig {
  /**
   * Whether a client that can show a form is asked there at a gate, a pause, a change of a run's
   * pipeline and a state changed outside kodel. Off: the agent's answer is `waiting` and the person
   * decides with a command, so they can talk to the agent first.
   */
  dialog: boolean;
  /**
   * What the agent may decide itself, on the person's instruction in the chat. There is no key for
   * `ack`: that stays with a person.
   */
  agent: {
    gate: boolean;
    pipeline_change: boolean;
    /** A manager's server may cancel a run (`manager_cancel_run`, NE3N); never a worker or a server with no role. */
    cancel_run: boolean;
    /** `manager_start_task`: start a task's run and its agent, without `task approve`. */
    start_task: boolean;
    /** `manager_stop_agent`: stop the agent of a run. */
    stop_agent: boolean;
    /**
     * `manager_exec`: run any command line in a working copy of the project (TASK-WSPC). Read only as committed,
     * at every call.
     */
    exec: boolean;
    /** `pipeline_answer_question`: answer the question of a step for the person (TASK-F8Y4); never `accept` of the engine's. */
    answer_question: boolean;
  };
}

/**
 * What the project's config says of its tasks. Tasks are always on; where they are kept and which
 * adapter keeps them are the person's settings of the project on this machine (`readProjectSettings`).
 */
export interface TasksConfig {
  /** How long one call of the adapter may take, in seconds. */
  timeout_s: number;
  /** What the engine does to a task that a run was started for: see `TASK_ON_RUN_MODES`. */
  on_run: { mode: TaskOnRunMode };
}

export interface ProjectConfig {
  version: string;
  worktree: WorktreeConfig;
  pipeline: PipelineConfig;
  agent_hints: AgentHintsConfig;
  decisions: DecisionsConfig;
  tasks: TasksConfig;
  history: HistoryConfig;
  /** How the open steps of a fork are worked, and how long a worker's hold on one lasts. */
  agents: AgentsConfig;
  /**
   * Where runs, the proposals made outside a run, `start.lock` and the session index are kept:
   * `project` (under `.kodel`, the default) or `home` (`~/.kodel/projects/<project_id>/`).
   */
  storage: StorageMode;
  /** The stable name of the project's folder in `home` mode; it is committed, so a move keeps the history. */
  project_id?: string;
  /**
   * The programs that run steps with `engine:` (T-42), by profile name. The person's block: the agent
   * never edits it. Empty when the config has none.
   */
  engines: Record<string, EngineProfile>;
  /**
   * By which rules the node starts the project's tasks (TASK-G8KM, T-44): the person's block. Without `start` the
   * node makes the rule from the pipelines (one pipeline: its ready tasks); `start: []` starts nothing on its own.
   */
  serve: ServeConfig;
  /**
   * Which tools each role of `kodel mcp` serves, over the built-in lists (5M9D). The person's block:
   * the agent never edits it. A block that cannot be used stops `kodel mcp`.
   */
  mcp: { roles: RoleOverrides };
  /**
   * The project's named commands (TASK-WSPC), by name: what `manager_run_command` runs in a working copy. Committed
   * with the project; a manager reads them only as committed, so a working copy cannot add one.
   */
  commands: Record<string, string>;
  /**
   * Keys of the config that moved to the host and are no longer read (`MOVED_TO_HOST`): passed over, so a config
   * written before the move still opens; the node says once where each one went.
   */
  moved?: string[];
}

/**
 * Limits that are the host's now, not the repository's (`docs/serve.md`, "The limits"), each with where it went. A
 * config that still has one opens; the key is not read.
 */
export const MOVED_TO_HOST: Readonly<Record<string, string>> = {
  "serve.enabled":
    "the node starts tasks by its own autostart setting (projects.yaml), and a person pauses its queue from the board",
  "serve.max_workers":
    "the limit is executor.max_agents in the node's projects.yaml, and agents.max in the project's settings at the host",
  "serve.max_runs": "the limit is agents.max_runs in the project's settings at the host",
  "agents.max_parallel": "the limit is agents.max_parallel in the project's settings at the host",
};

/** The words for keys that moved to the host. */
export const movedWords = (keys: readonly string[]): string =>
  keys
    .map(
      (key) =>
        `${key} in .kodel/config.yaml is no longer read: ${MOVED_TO_HOST[key] ?? "the host decides it"}`,
    )
    .join("; ");

export { DEFAULT_AGENTS };

/** A config that writes no `serve.start`: the node makes the rule from the pipelines (`withDefaultRules`). */
export const DEFAULT_SERVE: ServeConfig = {
  stalled_after_s: 1800,
  start: [],
  no_rule: NO_START_RULE,
};

export const DEFAULT_WORKTREE: WorktreeConfig = { mode: "auto" };
export const DEFAULT_PIPELINE: PipelineConfig = { uncommitted: "ask" };
export const DEFAULT_AGENT_HINTS: AgentHintsConfig = { wait: true, suggest_task: true };
export const DEFAULT_DECISIONS: DecisionsConfig = {
  dialog: false,
  agent: {
    gate: false,
    pipeline_change: false,
    cancel_run: false,
    start_task: false,
    stop_agent: false,
    exec: false,
    answer_question: false,
  },
};
export const DEFAULT_TASKS: TasksConfig = {
  timeout_s: 30,
  on_run: { mode: DEFAULT_TASK_ON_RUN },
};

/**
 * The keys of the `tasks` block that moved to the settings of the project on this machine. `enabled` is not among
 * them: tasks are always on, so a leftover `enabled` asks for what is already so and is passed over.
 */
const MOVED_TASK_KEYS = ["adapter", "adapters"];

export { CONFIG_FILE };

const MAX_EXCLUDE_GLOBS = 256;

// Whole kilobytes, at least one: 0 would mean "keep nothing", which is what `enabled: false` says.
const maxKb = z.number().int().min(1);

// A cap of characters is a whole number from 0 (the kind is left out) to a bound far above any real text.
const previewChars = z.number().int().min(0).max(1_000_000);

// One number for every kind, or a number per kind; a kind that is not named keeps its default.
const agentLogSchema = z
  .object({
    enabled: z.boolean().optional(),
    mode: z.enum(AGENT_LOG_MODES).optional(),
    preview_chars: z
      .union([
        previewChars,
        z
          .object(
            Object.fromEntries(AGENT_LOG_KINDS.map((kind) => [kind, previewChars.optional()])),
          )
          .strict(),
      ])
      .optional(),
    max_kb: maxKb.optional(),
    // Seconds between copies while the run goes; 0 copies only at the end of a step.
    interval_s: z.number().int().min(0).max(3_600).optional(),
  })
  .strict();

// `prices` is the shipped table's override: per model, all four prices, a safe id and a bound on how many, so what is
// frozen into the run's state is never free text.
const usageSchema = z
  .object({
    enabled: z.boolean().optional(),
    prices: pricesOverrideSchema.optional(),
  })
  .strict();

// `preview_chars` is the cut of the preview of a call's input; a preview exists only when the agent's own log is kept as
// `full` text, and `0` stores none. The bound keeps what the journal holds small.
const toolCallsSchema = z
  .object({
    enabled: z.boolean().optional(),
    preview_chars: z.number().int().min(0).max(MAX_TOOL_PREVIEW_CHARS).optional(),
  })
  .strict();

// Strict at every level like the rest: a misspelled category must not leave a switch on without the
// person noticing, and a switch is the point of this section.
const historySchema = z
  .object({
    changes: z
      .object({
        enabled: z.boolean().optional(),
        exclude: z
          .array(z.string().refine(isValidGlob, { message: "not a valid glob" }))
          .max(MAX_EXCLUDE_GLOBS)
          .optional(),
        // A patch is read whole to be redacted, and the report reads it back: it has an upper bound.
        max_kb: maxKb.max(MAX_PATCH_KB).optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({ enabled: z.boolean().optional(), max_kb: maxKb.optional() })
      .strict()
      .optional(),
    prompts: z.object({ enabled: z.boolean().optional() }).strict().optional(),
    executor: z.object({ enabled: z.boolean().optional() }).strict().optional(),
    tool_log: z.object({ enabled: z.boolean().optional() }).strict().optional(),
    agent_log: agentLogSchema.optional(),
    usage: usageSchema.optional(),
    tool_calls: toolCallsSchema.optional(),
  })
  .strict();

/** The keys of the `history` section; a test compares them with the categories the engine can write. */
export const HISTORY_SECTION_KEYS = Object.keys(historySchema.shape);

// Unknown keys are refused, not ignored: a misspelled `mode` must not leave the default in force
// without the person noticing.
const agentHintsSchema = z
  .object({
    wait: z.boolean().optional(),
    suggest_task: z.boolean().optional(),
  })
  .strict();

const names = z.array(z.string().min(1).max(64)).max(64);

// Strict at every level: a misspelled key of a rule must not widen what the daemon starts.
export const serveSchema = z
  .object({
    // Moved to the node and the host (`MOVED_TO_HOST`): accepted and not read.
    enabled: z.unknown().optional(),
    max_workers: z.unknown().optional(),
    max_runs: z.unknown().optional(),
    stalled_after_s: z.number().int().min(0).max(86_400).optional(),
    start: z
      .array(
        z
          .object({
            pipeline: z.string().min(1),
            /** The engine of the agents this rule starts; claude without it. */
            engine: z
              .string()
              .regex(ENGINE_PROFILE_NAME, "an engine name is lowercase letters, digits, - and _")
              .optional(),
            match: z
              .object({
                source: z
                  .array(
                    z
                      .string()
                      .regex(
                        /^[a-z][a-z0-9_-]{0,31}$/,
                        "a source is the name of one in tasks.sources",
                      ),
                  )
                  .min(1)
                  .max(16)
                  .optional(),
                status: names.optional(),
                priority: names.optional(),
                parent: z.string().min(1).max(64).optional(),
                approval: z.enum(["required", "any"]).optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(64)
      .optional(),
  })
  .strict();

/** The `serve` block with its defaults; a block with no `start` gets its rules from the pipelines (`defaultStartRules`). */
export function serveRulesOf(given: z.infer<typeof serveSchema> | undefined): ServeConfig {
  return {
    stalled_after_s: given?.stalled_after_s ?? DEFAULT_SERVE.stalled_after_s,
    ...(given?.start === undefined ? { no_rule: NO_START_RULE } : {}),
    start: (given?.start ?? []).map((rule) => ({
      pipeline: rule.pipeline,
      ...(rule.engine === undefined ? {} : { engine: rule.engine }),
      match: {
        ...(rule.match?.source === undefined ? {} : { source: rule.match.source }),
        ...(rule.match?.status === undefined ? {} : { status: rule.match.status }),
        ...(rule.match?.priority === undefined ? {} : { priority: rule.match.priority }),
        ...(rule.match?.parent === undefined ? {} : { parent: rule.match.parent }),
        // Required unless the person says otherwise: an agent's task waits for `kodel task approve`.
        approval: rule.match?.approval ?? "required",
      },
    })),
  };
}

/** Why a `serve.start` rule names an engine that cannot be the agent of a run under this `engines` block, or nothing. */
export function serveEngineProblem(
  start: readonly { engine?: string | undefined }[],
  engines: Readonly<Record<string, EngineProfile>>,
): string | undefined {
  for (const [n, rule] of start.entries()) {
    if (rule.engine !== undefined && !canBeWorkerEngine(rule.engine, engines)) {
      return `serve.start[${n}].engine: "${rule.engine}" has no profile in engines that can be a worker`;
    }
  }
  return undefined;
}

const toolNames = z.array(z.string().min(1).max(64)).max(64);
const roleOverrideSchema = z
  .object({ add: toolNames.optional(), remove: toolNames.optional() })
  .strict();

/** The most named commands a project keeps, and the longest command line. */
export const MAX_COMMANDS = 50;
export const MAX_COMMAND_CHARS = 2_000;

/** `commands`: a name (`build`, `test:unit`) to the command line a shell runs. */
export const commandsSchema = z
  .record(
    z
      .string()
      .regex(
        COMMAND_NAME_PATTERN,
        "a command's name is lower-case letters, digits, `_`, `.`, `:` and `-`",
      ),
    z.string().trim().min(1).max(MAX_COMMAND_CHARS),
  )
  .refine((commands) => Object.keys(commands).length <= MAX_COMMANDS, {
    message: `at most ${MAX_COMMANDS} commands`,
  });

// Strict at every level: a misspelled role or key must not leave a tool served that the person removed.
const mcpSchema = z
  .object({
    roles: z
      .object({ worker: roleOverrideSchema.optional(), manager: roleOverrideSchema.optional() })
      .strict()
      .optional(),
  })
  .strict();

function mcpRolesOf(given: z.infer<typeof mcpSchema> | undefined): RoleOverrides {
  const roles: RoleOverrides = {};
  for (const role of ["worker", "manager"] as const) {
    const override = given?.roles?.[role];
    if (override === undefined) continue;
    roles[role] = {
      ...(override.add === undefined ? {} : { add: override.add }),
      ...(override.remove === undefined ? {} : { remove: override.remove }),
    };
  }
  return roles;
}

const configSchema = z
  .object({
    version: z.union([z.number(), z.string()]).optional(),
    worktree: z
      .object({
        mode: z.enum(["auto", "off"]).optional(),
        dir: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    pipeline: z
      .object({
        uncommitted: z.enum(["ask", "working", "committed"]).optional(),
      })
      .strict()
      .optional(),
    agent_hints: agentHintsSchema.optional(),
    decisions: z
      .object({
        dialog: z.boolean().optional(),
        agent: z
          .object({
            gate: z.boolean().optional(),
            pipeline_change: z.boolean().optional(),
            cancel_run: z.boolean().optional(),
            start_task: z.boolean().optional(),
            stop_agent: z.boolean().optional(),
            exec: z.boolean().optional(),
            answer_question: z.boolean().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    tasks: z
      .object({
        // Tasks are always on: a config written when they could be off still opens.
        enabled: z.unknown().optional(),
        timeout_s: z.number().int().min(1).max(300).optional(),
        on_run: z
          .object({ mode: z.enum(TASK_ON_RUN_MODES).optional() })
          .strict()
          .optional(),
      })
      .strict()
      .transform(({ enabled: _enabled, ...tasks }) => tasks)
      .optional(),
    history: historySchema.optional(),
    agents: z
      .object({
        subagents: z.enum(["auto", "yes", "no"]).optional(),
        // Moved to the host (`MOVED_TO_HOST`): accepted and not read.
        max_parallel: z.unknown().optional(),
        claim_ttl_s: z.number().int().min(1).max(86_400).optional(),
      })
      .strict()
      .optional(),
    storage: z.enum(STORAGE_MODES as [StorageMode, ...StorageMode[]]).optional(),
    project_id: z.string().optional(),
    engines: enginesSchema.optional(),
    serve: serveSchema.optional(),
    mcp: mcpSchema.optional(),
    commands: commandsSchema.optional(),
  })
  .strict();

const invalid = (file: string, message: string) =>
  new KodelError("CONFIG_INVALID", `${file}: ${message}`);

/**
 * Only the `agent_hints` block of the config in `storeRoot`, for a reader that keeps going on a config
 * that does not load: a bad value elsewhere must not undo a valid `wait: false`. The defaults when the
 * block itself cannot be read.
 */
export async function loadAgentHints(storeRoot: string): Promise<AgentHintsConfig> {
  try {
    const raw: unknown = parse(await readFile(join(storeRoot, CONFIG_FILE), "utf8"));
    const block =
      raw !== null && typeof raw === "object" ? Reflect.get(raw, "agent_hints") : undefined;
    const parsed = agentHintsSchema.safeParse(block ?? {});
    return {
      wait: (parsed.success ? parsed.data.wait : undefined) ?? DEFAULT_AGENT_HINTS.wait,
      suggest_task:
        (parsed.success ? parsed.data.suggest_task : undefined) ?? DEFAULT_AGENT_HINTS.suggest_task,
    };
  } catch {
    return { ...DEFAULT_AGENT_HINTS };
  }
}

/**
 * Only the `mcp` block of the config in `storeRoot`: the overrides of the roles, none when there is no
 * block. Unlike the other single-block readers it throws (`CONFIG_INVALID`) when the block cannot be
 * used: a server must not serve more than the person wrote because of a typo. A problem in another
 * block is not this reader's. A file that is not YAML at all stops only when it has a top-level `mcp:`
 * line: the person narrowed the set and it cannot be read.
 */
export async function loadMcpRoles(storeRoot: string): Promise<RoleOverrides> {
  const file = join(storeRoot, CONFIG_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw invalid(
      file,
      `cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    if (!/^mcp[ \t]*:/m.test(text)) return {};
    throw invalid(
      file,
      `not valid YAML, so its mcp block cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (raw === null || typeof raw !== "object" || !Reflect.has(raw, "mcp")) return {};
  const parsed = mcpSchema.safeParse(Reflect.get(raw, "mcp"));
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = ["mcp", ...(first?.path ?? [])].join(".");
    const keys = first && "keys" in first ? `: ${(first.keys as string[]).join(", ")}` : "";
    throw invalid(file, `${first?.message ?? "invalid"}${keys} (at "${where}")`);
  }
  const roles = mcpRolesOf(parsed.data);
  const problem = roleOverridesProblem(roles);
  if (problem !== undefined) throw invalid(file, problem);
  return roles;
}

/** Read the config in `storeRoot`; the defaults when there is no file. */
export async function loadConfig(storeRoot: string): Promise<ProjectConfig> {
  const file = join(storeRoot, CONFIG_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        version: parseVersion(1).version,
        worktree: { ...DEFAULT_WORKTREE },
        pipeline: { ...DEFAULT_PIPELINE },
        agent_hints: { ...DEFAULT_AGENT_HINTS },
        decisions: { dialog: false, agent: { ...DEFAULT_DECISIONS.agent } },
        tasks: { ...DEFAULT_TASKS, on_run: { ...DEFAULT_TASKS.on_run } },
        history: {
          ...defaultHistory(),
          agent_log: defaultAgentLog(),
          usage: defaultUsage(),
          tool_calls: defaultToolCalls(),
        },
        agents: { ...DEFAULT_AGENTS },
        storage: "project",
        engines: {},
        serve: serveRulesOf(undefined),
        mcp: { roles: {} },
        commands: {},
      };
    }
    throw error;
  }
  return parseConfigText(text, file);
}

/**
 * The config as `loadConfig` reads it, from the text of the file: the one parser of both. `file`, when
 * given, starts every message, as `loadConfig` names the file it read.
 */
export function parseConfigText(text: string, file?: string): ProjectConfig {
  const refused = (message: string) =>
    new KodelError("CONFIG_INVALID", file === undefined ? message : `${file}: ${message}`);
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw refused(`not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = configSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.join(".");
    // zod names the unknown keys of a strict object in `keys`; say them, so the person sees which.
    const keys = first && "keys" in first ? `: ${(first.keys as string[]).join(", ")}` : "";
    const moved =
      first && "keys" in first && first.path.join(".") === "tasks"
        ? (first.keys as string[]).filter((key) => MOVED_TASK_KEYS.includes(key))
        : [];
    if (moved.length > 0) {
      throw refused(
        `${moved.map((key) => `tasks.${key}`).join(", ")} is no longer read from the project's config: tasks are always on, and where they are kept and which adapter keeps them are settings of the project on this machine (docs/tasks.md); remove the key`,
      );
    }
    // A key of the top level that this engine does not know may belong to a newer one: say that
    // too, so a person with an older build knows what to do (upgrade, or remove the key).
    if (first && "keys" in first && first.path.length === 0) {
      throw refused(
        `unknown key${(first.keys as string[]).length > 1 ? "s" : ""}${keys}; is the file written for a newer kodel? upgrade kodel or remove the key`,
      );
    }
    throw refused(`${first?.message ?? "invalid"}${keys}${where ? ` (at "${where}")` : ""}`);
  }
  // The hook reads these two keys with a line matcher (it cannot load this file within its budget),
  // so a spelling the matcher cannot read is refused here: the hook and the server then cannot
  // disagree about where the history goes.
  try {
    const lines = parseStorageLines(text);
    // Both ways: what the parser read is what the matcher reads, and a line the matcher reads is
    // the key the parser read (a line of the matcher's that is not the parser's key would be a
    // setting for the hook and none for the server).
    if (lines.storage !== parsed.data.storage) {
      throw new StoragePathsError(
        parsed.data.storage === undefined
          ? `storage is a line the config does not read as that key; write it as "storage: home" or "storage: project" at the top level`
          : `storage must be written as "storage: ${parsed.data.storage}" on a line of its own, not as a flow mapping, an anchor or a block`,
      );
    }
    if (parsed.data.project_id !== undefined) {
      const problem = projectIdProblem(parsed.data.project_id);
      if (problem !== undefined) throw new StoragePathsError(`project_id ${problem}`);
    }
    if (lines.project_id !== parsed.data.project_id) {
      throw new StoragePathsError(
        parsed.data.project_id === undefined
          ? `project_id is a line the config does not read as that key; write it as "project_id: my-app-k3f9a2x1" at the top level`
          : `project_id must be written as "project_id: ${parsed.data.project_id}" on a line of its own`,
      );
    }
  } catch (error) {
    if (error instanceof StoragePathsError) throw refused(error.message);
    throw error;
  }
  const mcpRoles = mcpRolesOf(parsed.data.mcp);
  const mcpProblem = roleOverridesProblem(mcpRoles);
  if (mcpProblem !== undefined) throw refused(mcpProblem);
  const engineProblem = serveEngineProblem(
    parsed.data.serve?.start ?? [],
    parsed.data.engines ?? {},
  );
  if (engineProblem !== undefined) throw refused(engineProblem);
  const moved = [
    ...(parsed.data.serve?.enabled === undefined ? [] : ["serve.enabled"]),
    ...(parsed.data.serve?.max_workers === undefined ? [] : ["serve.max_workers"]),
    ...(parsed.data.serve?.max_runs === undefined ? [] : ["serve.max_runs"]),
    ...(parsed.data.agents?.max_parallel === undefined ? [] : ["agents.max_parallel"]),
  ];
  let version: { version: string; major: number };
  try {
    version = parseVersion(parsed.data.version ?? 1);
  } catch (error) {
    throw refused(error instanceof Error ? error.message : String(error));
  }
  if (version.major > MAX_SUPPORTED_MAJOR) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `${file === undefined ? "" : `${file}: `}version ${version.version} is newer than this engine supports (max major ${MAX_SUPPORTED_MAJOR}); upgrade kodel`,
    );
  }
  return {
    version: version.version,
    worktree: {
      mode: parsed.data.worktree?.mode ?? DEFAULT_WORKTREE.mode,
      ...(parsed.data.worktree?.dir === undefined ? {} : { dir: parsed.data.worktree.dir }),
    },
    pipeline: { uncommitted: parsed.data.pipeline?.uncommitted ?? DEFAULT_PIPELINE.uncommitted },
    agent_hints: {
      wait: parsed.data.agent_hints?.wait ?? DEFAULT_AGENT_HINTS.wait,
      suggest_task: parsed.data.agent_hints?.suggest_task ?? DEFAULT_AGENT_HINTS.suggest_task,
    },
    decisions: {
      dialog: parsed.data.decisions?.dialog ?? DEFAULT_DECISIONS.dialog,
      agent: {
        gate: parsed.data.decisions?.agent?.gate ?? DEFAULT_DECISIONS.agent.gate,
        pipeline_change:
          parsed.data.decisions?.agent?.pipeline_change ?? DEFAULT_DECISIONS.agent.pipeline_change,
        cancel_run: parsed.data.decisions?.agent?.cancel_run ?? DEFAULT_DECISIONS.agent.cancel_run,
        start_task: parsed.data.decisions?.agent?.start_task ?? DEFAULT_DECISIONS.agent.start_task,
        stop_agent: parsed.data.decisions?.agent?.stop_agent ?? DEFAULT_DECISIONS.agent.stop_agent,
        exec: parsed.data.decisions?.agent?.exec ?? DEFAULT_DECISIONS.agent.exec,
        answer_question:
          parsed.data.decisions?.agent?.answer_question ?? DEFAULT_DECISIONS.agent.answer_question,
      },
    },
    tasks: {
      timeout_s: parsed.data.tasks?.timeout_s ?? DEFAULT_TASKS.timeout_s,
      on_run: { mode: parsed.data.tasks?.on_run?.mode ?? DEFAULT_TASKS.on_run.mode },
    },
    history: mergeHistory(parsed.data.history),
    agents: {
      subagents: parsed.data.agents?.subagents ?? DEFAULT_AGENTS.subagents,
      // The steps of a fork held at once are the person's setting at the host (`agents.max_parallel` of the
      // project's settings, `docs/serve.md`); the host puts it in when it answers.
      max_parallel: DEFAULT_AGENTS.max_parallel,
      claim_ttl_s: parsed.data.agents?.claim_ttl_s ?? DEFAULT_AGENTS.claim_ttl_s,
    },
    storage: parsed.data.storage ?? "project",
    ...(parsed.data.project_id === undefined ? {} : { project_id: parsed.data.project_id }),
    engines: parsed.data.engines ?? {},
    serve: serveRulesOf(parsed.data.serve),
    mcp: { roles: mcpRoles },
    commands: parsed.data.commands ?? {},
    ...(moved.length === 0 ? {} : { moved }),
  };
}

function mergeHistory(given: z.infer<typeof historySchema> | undefined): HistoryConfig {
  const d = defaultHistory();
  return {
    changes: {
      enabled: given?.changes?.enabled ?? d.changes.enabled,
      exclude: given?.changes?.exclude ?? d.changes.exclude,
      max_kb: given?.changes?.max_kb ?? d.changes.max_kb,
    },
    output: {
      enabled: given?.output?.enabled ?? d.output.enabled,
      max_kb: given?.output?.max_kb ?? d.output.max_kb,
    },
    prompts: { enabled: given?.prompts?.enabled ?? d.prompts.enabled },
    executor: { enabled: given?.executor?.enabled ?? d.executor.enabled },
    tool_log: { enabled: given?.tool_log?.enabled ?? d.tool_log.enabled },
    agent_log: mergeAgentLog(given?.agent_log),
    usage: {
      enabled: given?.usage?.enabled ?? defaultUsage().enabled,
      prices: given?.usage?.prices ?? {},
    },
    tool_calls: {
      enabled: given?.tool_calls?.enabled ?? defaultToolCalls().enabled,
      preview_chars: given?.tool_calls?.preview_chars ?? defaultToolCalls().preview_chars,
    },
  };
}

function mergeAgentLog(given: z.infer<typeof agentLogSchema> | undefined) {
  const d = defaultAgentLog();
  const chars = given?.preview_chars;
  return {
    enabled: given?.enabled ?? d.enabled,
    mode: given?.mode ?? d.mode,
    preview_chars:
      typeof chars === "number"
        ? { user: chars, agent: chars, tool_input: chars, tool_result: chars }
        : {
            user: chars?.user ?? d.preview_chars.user,
            agent: chars?.agent ?? d.preview_chars.agent,
            tool_input: chars?.tool_input ?? d.preview_chars.tool_input,
            tool_result: chars?.tool_result ?? d.preview_chars.tool_result,
          },
    max_kb: given?.max_kb ?? d.max_kb,
    interval_s: given?.interval_s ?? d.interval_s,
  };
}
