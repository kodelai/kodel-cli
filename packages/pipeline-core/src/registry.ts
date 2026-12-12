/**
 * Node and check kinds are adapters registered by `kind`. The engine never matches on a concrete
 * kind: it asks the registry for the parameter schema and for the outcome labels a node can emit.
 * The built-in kinds below are registered the same way a plugin kind would be.
 */
import { z } from "zod";
import { attachmentNameProblem, attachmentTypeOfName } from "./attachments";
import type { EngineLaunchRequest } from "./engine-launch";
import type { PipelineFeature } from "./formats/types";
import { MODEL_ID } from "./model-id";

/** The part of a parsed check the handlers need to know about. */
export interface CheckInfo {
  kind: string;
  on_fail: string;
}

/** The part of a parsed node the handlers need to know about. */
export interface NodeInfo {
  kind: string;
  on_fail: string;
  checks: CheckInfo[];
  /** The kind-specific parameters, for kinds whose labels depend on them (`outcomes`). */
  params?: Record<string, unknown>;
  /** The node is where the branches of a fork meet. */
  join?: "all";
}

export interface Labels {
  /** Labels that mean "the node succeeded". The first one is the default edge label. */
  success: string[];
  /** Labels that mean "the node did not succeed". */
  failure: string[];
}

/** The reserved outcome of a join: run the branches of its fork that failed again. */
export const RESTART_FAILED = "restart_failed";

/**
 * Every label a node can emit, the reserved outcome of a join included. It is the one source for
 * the validation of edges and `outcomes`, for what the agent is offered, and for the check of a
 * completion: a kind knows its own labels, and a join of a kind that takes `outcomes` gets
 * `restart_failed` on top, so no caller lists the reserved label itself.
 */
export function labelsOf(registry: Registry, node: NodeInfo): Labels | undefined {
  const handler = registry.node(node.kind);
  if (!handler) return undefined;
  const labels = handler.labels(node);
  if (node.join === undefined || !("outcomes" in handler.shape)) return labels;
  return { success: [...labels.success, RESTART_FAILED], failure: labels.failure };
}

/** What a node needs in order to do its work. Strings are already rendered (placeholders filled). */
export type Begin =
  | { needs: "agent"; prompt: string }
  | { needs: "engine"; command: string; expect: { exit: number } }
  /**
   * The work is done by a process the engine starts as a session (an agent node with `engine:`). The
   * core only says so; which program runs, with what, is the host's (`EngineResolver`).
   */
  | { needs: "session"; spec: EngineLaunchRequest }
  | {
      needs: "human";
      prompt: string;
      /** What the person is asked to do or look at; the agent passes it on to them. */
      instructions?: string;
      /** The columns of the comments recorded while the person talks to the agent, when the node takes them. */
      results?: Record<string, unknown>;
    }
  /**
   * The work is an operation on the code host of the run's repository (a pull request, its checks, its
   * merge), done by the host, not by an agent or a shell command. `params` are already rendered.
   */
  | {
      needs: "host";
      op: HostOp;
      params: Record<string, unknown>;
      /**
       * A gate whose latest approved head the engine puts into `params.approved_head` when it issues the
       * work (the commit the person approved), so that the host can refuse to act on anything else.
       */
      approvalOf?: string;
    };

/** The operations on a code host that a node can ask for (`Begin` `needs: "host"`). */
export type HostOp = "pr" | "ci" | "merge";
export const HOST_OPS: readonly HostOp[] = ["pr", "ci", "merge"];

/** A commit as a gate decision records it: 40 lowercase hexadecimal digits. */
/**
 * The commit a person approves at a gate: a commit (40 hex digits), or for a workspace of several repositories the
 * sha256 of the map of each one's head (64 hex digits), which the node keeps (TASK-WS).
 */
export const COMMIT_HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Who reads the instruction of a step: see `NodeHandler.instruction`. */
export type InstructionMode = "single" | "coordinator" | "worker";

export interface InstructionContext {
  mode: InstructionMode;
}

export interface NodeHandler {
  kind: string;
  /** Kind-specific fields (the common fields and `checks` are added by the parser). */
  shape: z.ZodRawShape;
  /** Whether the node may carry a `checks` array. */
  allowsChecks: boolean;
  /** Whether every failure label must have an outgoing edge (nobody else can retry the node). */
  requiresRoutes: boolean;
  /** Whether a failure counts toward `max_consecutive_failures` (a human rejection does not). */
  automaticFailures: boolean;
  labels(node: NodeInfo): Labels;
  /** How the node starts: who does the work and with what instructions. */
  begin(params: Record<string, unknown>, render: (text: string) => string): Begin;
  /**
   * Extra guidance on *how* the agent does this node (not what), shown with the step. `ctx.mode` says who
   * reads it: the agent that works the step itself (`single`, the default), the agent that starts a
   * fork's workers (`coordinator`), or a worker that holds the step (`worker`).
   */
  instruction?(params: Record<string, unknown>, ctx?: InstructionContext): string | undefined;
  /**
   * The model the agent that drives the run is asked to run this step on (a subagent, or a fork's
   * worker), or undefined when the node asks for none. Never set for a step run by an engine: there
   * the model is the program's, and no host agent runs the step.
   */
  requestedModel?(params: Record<string, unknown>): string | undefined;
  /** The columns of the report this node takes through `pipeline_report_result`, when it takes one. */
  resultsSpec?(params: Record<string, unknown>): Record<string, unknown> | undefined;
  /**
   * Rules across the node's own fields and its checks that a field schema cannot say; one message per
   * problem. Run on new text and on kept copies alike, so a rule here may only refuse a field that no
   * kept copy can hold yet.
   */
  validateNode?(node: NodeInfo): string[];
  /**
   * The label whose edges a label with no edge of its own follows (`ci`: `no_ci` goes where `all_passed`
   * goes), or undefined when it has none. Used by the router and by the validation of edges alike.
   */
  fallbackLabel?(node: NodeInfo, label: string): string | undefined;
  /** Other nodes this one names in its fields, and the kind each must be; checked against the pipeline. */
  refersTo?(params: Record<string, unknown>): { field: string; slug: string; kind: string }[];
  /**
   * The pipeline feature a run's stored format must list (`pipelineFeatures`) to hold a pipeline with a
   * node of this kind.
   */
  feature?: PipelineFeature;
}

/**
 * The label a node finishing with `label` is routed by: the label itself when it has an edge, else the
 * kind's fallback when that one has one; `label` when neither has.
 */
export function routeLabel(
  registry: Registry,
  node: NodeInfo,
  label: string,
  hasEdge: (label: string) => boolean,
): string {
  if (hasEdge(label)) return label;
  const fallback = registry.node(node.kind)?.fallbackLabel?.(node, label);
  return fallback !== undefined && fallback !== label && hasEdge(fallback) ? fallback : label;
}

/** Whether a node's work runs as a session the engine starts (`Begin` `needs: "session"`). */
export function beginsAsSession(registry: Registry, node: NodeInfo): boolean {
  const handler = registry.node(node.kind);
  if (!handler) return false;
  try {
    return handler.begin(node.params ?? {}, (text) => text).needs === "session";
  } catch {
    return false;
  }
}

/** The model a node asks the agent that drives the run to run its step on, if any. */
export function requestedModelOf(registry: Registry, node: NodeInfo): string | undefined {
  return registry.node(node.kind)?.requestedModel?.(node.params ?? {});
}

export type Baseline = "run" | "node" | "attempt";

export interface CheckHandler {
  kind: string;
  /** Kind-specific fields (`kind` and `on_fail` are added by the parser). */
  shape: z.ZodRawShape;
  /** Cross-field validation; return one message per problem. */
  validate?(params: Record<string, unknown>): string[];
  /** The snapshot this check compares against, if it needs one. */
  baseline?(params: Record<string, unknown>): Baseline | undefined;
  /** Text appended to the agent's prompt, for checks the agent has to feed (a result report). */
  instruction?(params: Record<string, unknown>): string | undefined;
  /** Whether the check's parameters are shown to the agent as the `result_spec`. */
  exposeSpec?: boolean;
  /**
   * Only an agent that works the step through the tools can feed the check: the parser refuses it on
   * a node the engine runs itself (a command, a step with `engine:`), where it could never pass.
   */
  agentFed?: boolean;
  /**
   * The pipeline feature a run's stored format must list (`pipelineFeatures`) to hold a pipeline
   * with this check: what the check reads is something an older format has no place for.
   */
  feature?: PipelineFeature;
  /**
   * The check is judged in rounds (`min_rounds`, `max_rounds`): a failed round goes back to the same
   * step without counting against `max_consecutive_failures`, the author may stop the rounds after
   * `min_rounds` (`recheck: false`), and the last round asks the person instead of failing the step.
   */
  rounds?: boolean;
  /**
   * The check runs long enough (a reviewer process) that it is never run again behind a live
   * heartbeat; the host keeps the heartbeat going while it runs.
   */
  long?: boolean;
}

/** The rounds of a check judged in rounds (`CheckHandler.rounds`), with their defaults. */
export interface CheckRounds {
  min: number;
  max: number;
  authorCanStop: boolean;
  carryFindings: boolean;
}

export const DEFAULT_MIN_ROUNDS = 1;
export const DEFAULT_MAX_ROUNDS = 3;

/** The rounds of a check, or `undefined` for a check that is not judged in rounds. */
export function roundsOf(
  registry: Registry,
  check: { kind: string; params: Record<string, unknown> },
): CheckRounds | undefined {
  if (registry.check(check.kind)?.rounds !== true) return undefined;
  const min =
    typeof check.params.min_rounds === "number" ? check.params.min_rounds : DEFAULT_MIN_ROUNDS;
  const max =
    typeof check.params.max_rounds === "number"
      ? check.params.max_rounds
      : Math.max(min, DEFAULT_MAX_ROUNDS);
  return {
    min,
    max,
    authorCanStop: check.params.author_can_stop !== false,
    carryFindings: check.params.carry_findings === true,
  };
}

export class Registry {
  private readonly nodes = new Map<string, NodeHandler>();
  private readonly checks = new Map<string, CheckHandler>();

  registerNode(handler: NodeHandler): this {
    this.nodes.set(handler.kind, handler);
    return this;
  }

  registerCheck(handler: CheckHandler): this {
    this.checks.set(handler.kind, handler);
    return this;
  }

  node(kind: string): NodeHandler | undefined {
    return this.nodes.get(kind);
  }

  check(kind: string): CheckHandler | undefined {
    return this.checks.get(kind);
  }

  nodeKinds(): string[] {
    return [...this.nodes.keys()].sort();
  }

  checkKinds(): string[] {
    return [...this.checks.keys()].sort();
  }
}

const nonEmpty = z.string().min(1);
/** The name of an engine profile (`engines:` of the project config, `engine:` of a node). */
export const ENGINE_PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const positiveInt = z.number().int().positive();
const expect = z.object({ exit: z.number().int() }).strict();

/**
 * Said to the agent when a node must be done by someone who has not seen the work so far. The
 * engine cannot make an agent forget, so this is guidance, and the node's checks still decide.
 */
export const FRESH_CONTEXT_INSTRUCTION =
  "Do this step in a fresh context: give it to a subagent (or a new session) that sees only this " +
  "step's prompt and the repository, not your earlier reasoning, so it is an independent look. " +
  "Take what it finds as it is and send that; do not change it to agree with your own work.";

/**
 * What a model asked of a step without an engine must look like: a model id (the pattern of the usage
 * records, so the report can compare it) with at least one letter.
 */
export const isModelName = (value: string): boolean =>
  MODEL_ID.test(value) && /[A-Za-z]/.test(value);

const MODEL_SINGLE_INSTRUCTION = (model: string) =>
  `Do this step on the model \`${model}\`: give it to a subagent started on that model (in Claude ` +
  "Code the Agent tool's `model`; use the family name, such as `sonnet`), and send what it found " +
  "as it is. If you cannot choose the model of a subagent, say so in your summary.";

const MODEL_COORDINATOR_INSTRUCTION = (model: string) =>
  `Start the worker for this step on the model \`${model}\`. The worker itself runs on that model; ` +
  "it does not start a subagent.";

const MODEL_WORKER_INSTRUCTION = (model: string) =>
  `You run on the model \`${model}\` for this step. If you are not on \`${model}\`, say so in your ` +
  "summary. Do not start a subagent for this step.";

/** The model a step asks for when no engine runs it. */
const modelWithoutEngine = (params: Record<string, unknown>): string | undefined =>
  typeof params.model === "string" && params.engine === undefined ? params.model : undefined;

/** A label an agent may finish a step with, besides `passed`. */
const outcomeLabel = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, "an outcome is lowercase letters, digits, - and _")
  .refine((label) => label !== "passed", "passed is always there; do not list it");

/** The extra outcomes an agent node lists (`outcomes:`), in the order they were written. */
export const agentOutcomes = (params: Record<string, unknown> | undefined): string[] => {
  const listed = params?.outcomes;
  return Array.isArray(listed) ? listed.filter((l): l is string => typeof l === "string") : [];
};

const agentNode: NodeHandler = {
  kind: "agent",
  shape: {
    prompt: nonEmpty.describe(
      "What to do; {{task}}, {{task.slug}}, {{task.key}} (the key of the run's task) and {{run.base_branch}} (the branch the run's work is based on and goes back into) are filled in.",
    ),
    fresh_context: z
      .boolean()
      .optional()
      .describe("Do the step in a subagent that has not seen the work so far."),
    // Other ways the step may end well, such as "nothing needs changing". The agent says which one
    // when it completes the step; the node's checks still decide, and each needs an edge.
    outcomes: z
      .array(outcomeLabel)
      .refine((all) => new Set(all).size === all.length, "an outcome is listed twice")
      .optional()
      .describe("Other labels the step may finish with; each needs an edge `when` it."),
    engine: z
      .string()
      .regex(ENGINE_PROFILE_NAME, "an engine is a profile name: lowercase letters, digits, - and _")
      .optional()
      .describe(
        "A profile of `engines:` in the project config: the engine runs the step itself as a process of that program, not the agent.",
      ),
    model: nonEmpty
      .optional()
      .describe(
        "With `engine`: the model the engine's program is asked to use. Without it: the model the agent that drives the run is asked to run this step on, in a subagent (or, in a fork worked in parallel, in a worker started on it); a model id such as `sonnet` or `claude-sonnet-5-5`.",
      ),
  },
  allowsChecks: true,
  requiresRoutes: false,
  automaticFailures: true,
  labels: (node) => ({
    success: ["passed", ...agentOutcomes(node.params)],
    failure: node.checks.map((c) => c.on_fail),
  }),
  begin: (params, render) =>
    typeof params.engine === "string"
      ? {
          needs: "session",
          spec: {
            profile: params.engine,
            prompt: render(String(params.prompt)),
            ...(typeof params.model === "string" ? { model: params.model } : {}),
          },
        }
      : { needs: "agent", prompt: render(String(params.prompt)) },
  requestedModel: modelWithoutEngine,
  instruction: (params, ctx) => {
    const fresh = params.fresh_context === true ? FRESH_CONTEXT_INSTRUCTION : undefined;
    const model = modelWithoutEngine(params);
    if (model === undefined) return fresh;
    // A worker is a fresh subagent already, and the coordinator starts it: the fresh-context sentence
    // is left out of both.
    if (ctx?.mode === "worker") return MODEL_WORKER_INSTRUCTION(model);
    if (ctx?.mode === "coordinator") return MODEL_COORDINATOR_INSTRUCTION(model);
    return fresh === undefined
      ? MODEL_SINGLE_INSTRUCTION(model)
      : `${fresh}\n\n${MODEL_SINGLE_INSTRUCTION(model)}`;
  },
  validateNode: (node) => {
    const params = node.params ?? {};
    const problems: string[] = [];
    const asked = modelWithoutEngine(params);
    if (asked !== undefined && !isModelName(asked)) {
      problems.push(
        "model must look like a model id: letters, digits, . _ : [ ] and -, at least one letter, at most 128 characters",
      );
    }
    if (params.engine === undefined) return problems;
    // An engine step gets a fresh process by itself; what follows needs a host agent, or is not built
    // for engine steps yet.
    if (params.fresh_context !== undefined) {
      problems.push("fresh_context is not for a step with engine: its process starts fresh anyway");
    }
    if (params.outcomes !== undefined) {
      problems.push("outcomes are not supported on a step with engine yet");
    }
    if (node.join !== undefined) problems.push("a join cannot be a step with engine yet");
    if (node.checks.some((c) => c.kind === "result")) {
      problems.push("a result check is not supported on a step with engine yet");
    }
    return problems;
  },
};

const commandNode: NodeHandler = {
  kind: "command",
  shape: {
    command: nonEmpty.describe(
      "A shell command the engine runs; {{task}} is not allowed, {{task.slug}}, {{task.key}} and {{run.base_branch}} are.",
    ),
    expect: expect.optional().describe("The exit code that counts as success; 0 if absent."),
    on_fail: nonEmpty
      .optional()
      .describe("The edge label when the command fails; failed if absent."),
  },
  allowsChecks: true,
  requiresRoutes: true,
  automaticFailures: true,
  labels: (node) => ({
    success: ["passed"],
    failure: [node.on_fail, ...node.checks.map((c) => c.on_fail)],
  }),
  begin: (params, render) => ({
    needs: "engine",
    command: render(String(params.command)),
    expect: (params.expect as { exit: number } | undefined) ?? { exit: 0 },
  }),
};

/** The failure of a node of the code host whose cause has no label of its own. */
const HOST_FAILED = "failed";

const hostLabels = (success: string[], failure: string[]) => (node: NodeInfo) => ({
  success,
  failure: [...failure, ...node.checks.map((c) => c.on_fail)],
});

const prNode: NodeHandler = {
  kind: "pr",
  feature: "code",
  shape: {
    draft: z.boolean().optional().describe("Open the pull request as a draft; true if absent."),
    title: nonEmpty
      .optional()
      .describe(
        "The title of a new pull request; {{task}} and the other placeholders are filled in.",
      ),
    body: nonEmpty
      .optional()
      .describe("The description of a new pull request; placeholders are filled in."),
    base: nonEmpty
      .optional()
      .describe(
        "The branch the pull request goes into; the repository's default branch if absent.",
      ),
  },
  allowsChecks: true,
  requiresRoutes: true,
  automaticFailures: true,
  labels: hostLabels(["passed"], ["conflicts", HOST_FAILED]),
  begin: (params, render) => ({
    needs: "host",
    op: "pr",
    params: {
      draft: params.draft !== false,
      ...(typeof params.title === "string" ? { title: render(params.title) } : {}),
      ...(typeof params.body === "string" ? { body: render(params.body) } : {}),
      ...(typeof params.base === "string" ? { base: params.base } : {}),
    },
  }),
};

const ciNode: NodeHandler = {
  kind: "ci",
  feature: "code",
  shape: {
    retry: z
      .number()
      .int()
      .min(0)
      .max(5)
      .optional()
      .describe(
        "How many times the failed jobs are run again for one head commit before the step answers red; 0 (go to the fix at once) if absent.",
      ),
  },
  allowsChecks: true,
  requiresRoutes: true,
  automaticFailures: true,
  labels: hostLabels(["all_passed", "required_passed", "no_ci"], ["required_failed", HOST_FAILED]),
  begin: (params) => ({
    needs: "host",
    op: "ci",
    params: { retry: typeof params.retry === "number" ? params.retry : 0 },
  }),
  // A pipeline that tells green from "required green" or "no checks at all" says so with an edge;
  // one that does not sends them where all_passed goes, and a red required check where a failure goes.
  fallbackLabel: (node, label) =>
    label === "required_passed" || label === "no_ci"
      ? "all_passed"
      : label === "required_failed"
        ? node.on_fail
        : undefined,
};

const mergeNode: NodeHandler = {
  kind: "merge",
  feature: "code",
  shape: {
    approval: nonEmpty.describe(
      "The slug of the human step whose approval the merge stands on: only the commit approved there is merged.",
    ),
    method: z
      .enum(["merge", "squash", "rebase"])
      .optional()
      .describe("How the pull request is merged; squash if absent."),
    ready: z
      .boolean()
      .optional()
      .describe("Mark a draft pull request ready for review before merging; true if absent."),
  },
  allowsChecks: true,
  requiresRoutes: true,
  automaticFailures: true,
  labels: hostLabels(["passed"], ["changed_after_approval", "conflicts", HOST_FAILED]),
  begin: (params) => ({
    needs: "host",
    op: "merge",
    params: {
      method: typeof params.method === "string" ? params.method : "squash",
      ready: params.ready !== false,
    },
    approvalOf: String(params.approval),
  }),
  refersTo: (params) =>
    typeof params.approval === "string"
      ? [{ field: "approval", slug: params.approval, kind: "human" }]
      : [],
};

export const COLUMN_SCALARS = [
  "text",
  "longtext",
  "number",
  "date",
  "location",
  "link",
  "boolean",
] as const;

const columnType = z.union(
  [z.enum(COLUMN_SCALARS), z.object({ enum: z.array(nonEmpty).min(1) }).strict()],
  {
    errorMap: () => ({
      message: `column type must be one of ${COLUMN_SCALARS.join(", ")} or {enum: [values]}`,
    }),
  },
);

const columnsSchema = z.record(nonEmpty, columnType).refine((c) => Object.keys(c).length > 0, {
  message: "at least one column is required",
});

/**
 * The comments of a human step whose pipeline declares no `results`: the person comments on any gate from the window,
 * so every gate takes them, in the columns the window writes.
 */
export const DEFAULT_GATE_COMMENT_COLUMNS = { location: "location", description: "text" } as const;

const gateResults = (params: Record<string, unknown>): Record<string, unknown> =>
  (params.results as Record<string, unknown> | undefined) ?? {
    columns: { ...DEFAULT_GATE_COMMENT_COLUMNS },
  };

const humanNode: NodeHandler = {
  kind: "human",
  shape: {
    prompt: nonEmpty.describe("What the person is asked to decide."),
    instructions: nonEmpty
      .optional()
      .describe(
        "What the person should do or look at; the agent passes it on in its own words. It may also say what the agent's message to them holds and in which order.",
      ),
    // Where the person's comments are recorded while they talk to the agent; sent back on a rejection.
    results: z
      .object({ columns: columnsSchema })
      .strict()
      .optional()
      .describe("Columns for the comments the person makes to the agent."),
  },
  allowsChecks: false,
  requiresRoutes: true,
  automaticFailures: false,
  labels: () => ({ success: ["approved"], failure: ["rejected"] }),
  begin: (params, render) => ({
    needs: "human",
    prompt: render(String(params.prompt)),
    ...(params.instructions === undefined
      ? {}
      : { instructions: render(String(params.instructions)) }),
    results: gateResults(params),
  }),
  resultsSpec: gateResults,
};

const diffCheck: CheckHandler = {
  kind: "diff",
  shape: {
    paths: z.array(nonEmpty).min(1).describe("Glob patterns of the files the check looks at."),
    mode: z
      .enum(["changed", "changed_only", "only", "unchanged"])
      .optional()
      .describe(
        "changed: something in paths changed. changed_only: and nothing else did. only: only paths changed. unchanged: nothing in paths changed.",
      ),
    since: z
      .enum(["run", "node", "attempt"])
      .optional()
      .describe("What to compare with; node if absent."),
    min_lines: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Fewest lines that must change in paths."),
    max_lines: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Most lines that may change in paths; tests count too."),
  },
  validate: (p) => {
    const min = p.min_lines;
    const max = p.max_lines;
    return typeof min === "number" && typeof max === "number" && min > max
      ? [`min_lines (${min}) must not exceed max_lines (${max})`]
      : [];
  },
  baseline: (p) => (p.since as Baseline | undefined) ?? "node",
};

const commandCheck: CheckHandler = {
  kind: "command",
  shape: {
    command: nonEmpty.describe("A shell command the engine runs; it must exit as expected."),
    timeout: positiveInt.optional().describe("Seconds the command may take."),
    expect: expect.optional().describe("The exit code that counts as success; 0 if absent."),
  },
};

function resultInstruction(p: Record<string, unknown>): string {
  const columns = Object.entries((p.columns ?? {}) as Record<string, unknown>)
    .map(([name, type]) =>
      typeof type === "string"
        ? `${name} (${type})`
        : `${name} (one of ${(type as { enum: string[] }).enum.join(", ")})`,
    )
    .join(", ");
  return (
    "When you are done, send your findings with pipeline_report_result as a complete list for " +
    `this attempt: one row per finding with the columns ${columns}. If you found nothing, send an empty list.`
  );
}

const resultCheck: CheckHandler = {
  kind: "result",
  instruction: resultInstruction,
  exposeSpec: true,
  shape: {
    columns: columnsSchema.describe(
      "The columns of each reported row: text, longtext, number, date, location, link, boolean or { enum: [...] }.",
    ),
    metrics: z
      .record(nonEmpty, z.literal("number"))
      .optional()
      .describe("Named counts the agent also reports."),
    fail_when: z
      .record(nonEmpty, z.array(z.union([z.string(), z.boolean()])).min(1))
      .optional()
      .describe("A row with one of these values in an enum or boolean column fails the check."),
  },
  validate: (p) => {
    const columns = (p.columns ?? {}) as Record<string, unknown>;
    const failWhen = (p.fail_when ?? {}) as Record<string, unknown[]>;
    const problems: string[] = [];
    for (const [column, values] of Object.entries(failWhen)) {
      const type = columns[column];
      if (type === undefined) {
        problems.push(`fail_when refers to unknown column "${column}"`);
      } else if (type === "boolean") {
        if (values.some((v) => typeof v !== "boolean")) {
          problems.push(`fail_when values for boolean column "${column}" must be true or false`);
        }
      } else if (typeof type === "object" && type !== null && "enum" in type) {
        const allowed = (type as { enum: string[] }).enum;
        for (const v of values) {
          if (typeof v !== "string" || !allowed.includes(v)) {
            problems.push(
              `fail_when value ${JSON.stringify(v)} is not in the enum of column "${column}"`,
            );
          }
        }
      } else {
        problems.push(`fail_when can only test enum or boolean columns ("${column}" is not)`);
      }
    }
    return problems;
  },
};

/**
 * A reviewer the host runs itself, in a copy of the tree the step handed in, with the check's own
 * prompt; its rows are judged like a `result` report. Judged in rounds: a failure goes back to the
 * author's session with every failing row, and the last round asks the person (`CheckHandler.rounds`).
 */
export const agentCheck: CheckHandler = {
  kind: "agent",
  agentFed: true,
  feature: "agent_check",
  rounds: true,
  long: true,
  // The reviewer reads what the step changed since the run started: the run's first tree is kept for it.
  baseline: () => "run",
  shape: {
    prompt: nonEmpty.describe(
      "What the reviewer checks; {{task}} and {{task.slug}} are filled in.",
    ),
    engine: z
      .string()
      .regex(ENGINE_PROFILE_NAME, "an engine is a profile name: lowercase letters, digits, - and _")
      .optional()
      .describe(
        "The engine that reviews (claude, codex, opencode, or a profile of `engines:`); the engine that drives the run if absent.",
      ),
    model: nonEmpty.optional().describe("The model the reviewer is asked to use."),
    min_rounds: positiveInt
      .optional()
      .describe(`Rounds the reviewer always runs; ${DEFAULT_MIN_ROUNDS} if absent.`),
    max_rounds: positiveInt
      .optional()
      .describe(
        `Rounds at most; after the last failed one the person is asked. ${DEFAULT_MAX_ROUNDS} (or min_rounds, if more) if absent.`,
      ),
    author_can_stop: z
      .boolean()
      .optional()
      .describe(
        "Whether the author may stop the rounds after min_rounds (recheck: false, a reply to every finding); true if absent.",
      ),
    carry_findings: z
      .boolean()
      .optional()
      .describe(
        "Give a round after the first the last round's findings, the author's replies and only what changed since; false if absent.",
      ),
    timeout: positiveInt.optional().describe("Seconds one round may take; 1800 if absent."),
    columns: columnsSchema.describe(
      "The columns of each row the reviewer reports, as for a result check.",
    ),
    fail_when: z
      .record(nonEmpty, z.array(z.union([z.string(), z.boolean()])).min(1))
      .optional()
      .describe("A row with one of these values in an enum or boolean column fails the check."),
  },
  validate: (p) => {
    const problems = resultCheck.validate?.(p) ?? [];
    const min = typeof p.min_rounds === "number" ? p.min_rounds : DEFAULT_MIN_ROUNDS;
    if (typeof p.max_rounds === "number" && p.max_rounds < min) {
      problems.push(`max_rounds (${p.max_rounds}) must not be less than min_rounds (${min})`);
    }
    if (Object.keys((p.columns ?? {}) as Record<string, unknown>).includes("id")) {
      problems.push('the column "id" is taken: every finding gets its own id');
    }
    return problems;
  },
};

/**
 * Passes only when the step itself kept a version of the named attachment in its current visit
 * (T-45). Not one of the built-in kinds: a host that keeps attachments registers it, with a runner,
 * and on any other host a pipeline that names it is an unknown kind, refused where it is read.
 */
export const attachmentCheck: CheckHandler = {
  kind: "attachment",
  agentFed: true,
  feature: "attachment",
  shape: {
    name: nonEmpty.describe(
      "The attachment the step must keep with the run (pipeline_attachment_write), such as plan.md.",
    ),
    min_lines: positiveInt
      .optional()
      .describe("Fewest lines the stored text must have; only for a text attachment."),
  },
  validate: (p) => {
    const problem = attachmentNameProblem(p.name);
    if (problem !== undefined) return [`name: ${problem}`];
    return p.min_lines !== undefined && attachmentTypeOfName(String(p.name)) !== "text"
      ? ["min_lines is only for a text attachment"]
      : [];
  },
  instruction: (p) =>
    `Before you complete this step, keep "${String(p.name)}" with the run: call ` +
    `pipeline_attachment_write with this step's node_slug and attempt and the name "${String(p.name)}"` +
    (typeof p.min_lines === "number" ? ` (at least ${p.min_lines} lines)` : "") +
    ". It is kept with the run, not in the project's files. A version written in an earlier visit of " +
    "the step, or by another step, does not count; if you took the step with pipeline_take_step, pass " +
    "your claim_token.",
};

/** The same registry with the kinds of a host that keeps attachments. */
export function withAttachmentKinds(registry: Registry): Registry {
  return registry.registerCheck(attachmentCheck);
}

/** The pipeline features the kinds and checks of a set of nodes need of a run's stored format. */
export function checkFeaturesOf(
  registry: Registry,
  nodes: readonly { kind?: string; checks: readonly CheckInfo[] }[],
): PipelineFeature[] {
  const found = new Set<PipelineFeature>();
  for (const node of nodes) {
    const own = node.kind === undefined ? undefined : registry.node(node.kind)?.feature;
    if (own !== undefined) found.add(own);
    for (const check of node.checks) {
      const feature = registry.check(check.kind)?.feature;
      if (feature !== undefined) found.add(feature);
    }
  }
  return [...found];
}

/** A registry with the built-in kinds. Hosts may register more on top of it. */
export function defaultRegistry(): Registry {
  return new Registry()
    .registerNode(agentNode)
    .registerNode(commandNode)
    .registerNode(humanNode)
    .registerNode(prNode)
    .registerNode(ciNode)
    .registerNode(mergeNode)
    .registerCheck(diffCheck)
    .registerCheck(commandCheck)
    .registerCheck(resultCheck)
    .registerCheck(agentCheck);
}
