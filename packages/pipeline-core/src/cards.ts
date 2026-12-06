/**
 * The cards a manager shows the person (`docs/plans/agent_cards.md`): one tool per card (`show_gate`, `show_run`,
 * `show_task`, `show_tasks`, `show_inbox`), each with its own strict input and the MCP Apps resource it points at,
 * and the snapshot the server takes from the node when it resolves a call. The holder keeps both in a `ui.show`
 * event and the window validates them again with these same schemas. Pure: no read, no clock.
 *
 * What the agent passes is ids, enums and names only: no free text, no titles, no labels, no actions. Every string a
 * card shows comes from the snapshot, which the server builds from the node's own reads, redacted.
 */
import { z } from "zod";
import { PROJECT_ID_PATTERN } from "./node/project-id";
import { RUN_ID_PATTERN } from "./run-id";

/** The window checks an id in an agent's text against it before it makes a link of it. */
export { RUN_ID_PATTERN };

/** The cards, by the tool that shows each. */
export const CARD_TOOLS = [
  "show_gate",
  "show_run",
  "show_task",
  "show_tasks",
  "show_inbox",
] as const;
export type CardTool = (typeof CARD_TOOLS)[number];

export const CARD_URIS = {
  show_gate: "ui://kodel/gate",
  show_run: "ui://kodel/run",
  show_task: "ui://kodel/task",
  show_tasks: "ui://kodel/tasks",
  show_inbox: "ui://kodel/inbox",
} as const satisfies Record<CardTool, string>;
export type CardUri = (typeof CARD_URIS)[CardTool];
export const CARD_URI_LIST = Object.values(CARD_URIS) as [CardUri, ...CardUri[]];

export const isCardTool = (name: string): name is CardTool =>
  (CARD_TOOLS as readonly string[]).includes(name);

/** A task key as a tracker names it (`TASK-ABCD`, `GH-12`, `PROJ.7`): the characters `--session-task` takes. */
export const TASK_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

/** The kinds `manager_inbox` lists. */
export const INBOX_KINDS = [
  "gate",
  "paused",
  "pipeline_change",
  "proposal",
  "task_approval",
  "task_open",
  "run_failed",
  "worker_gone",
  "worker_stalled",
  "worker_not_moving",
  "unreadable",
] as const;

export const CARD_LIMITS = {
  /** Keys a `show_tasks` may name. */
  keys: 50,
  /** Values of one filter of `show_tasks`, and projects of a list. */
  values: 20,
  /** Rows a list's snapshot keeps (oldest first); the card shows the first `firstRows`. */
  rows: 50,
  firstRows: 5,
  /** Steps a run's snapshot keeps. */
  steps: 50,
  /** Projects whose failure a list's snapshot names. */
  problems: 20,
  /** A name from the tracker or the pipeline (a status, a slug, a kind). */
  name: 100,
  title: 200,
  /** The gate's own words (its `instructions`). */
  instructions: 2_000,
  /** One reason a project could not be read. */
  reason: 300,
  /** What one snapshot may weigh as JSON: it travels in one frame and in one line of the feed. */
  snapshotBytes: 48 * 1024,
} as const;

// biome-ignore lint/suspicious/noControlCharactersInRegex: a name is one printable line
const NAME = /^[^\u0000-\u001f\u007f]+$/;

const projectId = z.string().regex(PROJECT_ID_PATTERN, "not the id of a project of the node");
const runId = z.string().regex(RUN_ID_PATTERN, "not a run id");
const taskKey = z.string().regex(TASK_KEY_PATTERN, "not a task key");
/** A name of the tracker or of the pipeline: one line, bounded; it says which, never what to do. */
const name = z.string().min(1).max(CARD_LIMITS.name).regex(NAME, "not a name");
const names = z.array(name).min(1).max(CARD_LIMITS.values);

const projectArg = projectId
  .describe("The id of a project of the node; optional when the node serves one.")
  .optional();
const projectsArg = z
  .array(projectId)
  .min(1)
  .max(CARD_LIMITS.values)
  .describe("The projects to cover; without it, every project of the node.")
  .optional();

/** The input of each card's tool. Strict: an unknown key is refused. */
export const CARD_INPUT_SHAPES = {
  show_gate: {
    project: projectArg,
    run: runId.describe("The run that waits at the gate (`r_…`), as manager_inbox names it."),
    node: name.describe("The gate's slug, when the run waits at several (a fork).").optional(),
  },
  show_run: {
    project: projectArg,
    run: runId.describe("The run (`r_…`)."),
  },
  show_task: {
    project: projectArg,
    key: taskKey.describe("The task's key, as the tracker names it."),
  },
  show_tasks: {
    projects: projectsArg,
    status: names
      .describe("Statuses of the tracker (exact names, task_schema lists them).")
      .optional(),
    priority: names.describe("Priorities of the tracker (exact names).").optional(),
    source: names.describe("Task sources of the project (`tasks.sources`).").optional(),
    parent: taskKey.describe("Only the subtasks of this task.").optional(),
    keys: z
      .array(taskKey)
      .min(1)
      .max(CARD_LIMITS.keys)
      .describe(`A list of task keys (at most ${CARD_LIMITS.keys}) instead of a query.`)
      .optional(),
  },
  show_inbox: {
    projects: projectsArg,
    kinds: z
      .array(z.enum(INBOX_KINDS))
      .min(1)
      .max(INBOX_KINDS.length)
      .describe("Only these kinds of waits; without it, every kind.")
      .optional(),
  },
} as const satisfies Record<CardTool, z.ZodRawShape>;

const inputSchemas = {
  show_gate: z.object(CARD_INPUT_SHAPES.show_gate).strict(),
  show_run: z.object(CARD_INPUT_SHAPES.show_run).strict(),
  show_task: z.object(CARD_INPUT_SHAPES.show_task).strict(),
  show_tasks: z.object(CARD_INPUT_SHAPES.show_tasks).strict(),
  show_inbox: z.object(CARD_INPUT_SHAPES.show_inbox).strict(),
} as const;

export type CardArgs<T extends CardTool> = z.infer<(typeof inputSchemas)[T]>;
export type AnyCardArgs = { [T in CardTool]: CardArgs<T> }[CardTool];

/** The input schema of one card's tool (strict). */
export const cardInputSchema = <T extends CardTool>(tool: T): (typeof inputSchemas)[T] =>
  inputSchemas[tool];

// ── snapshots ───────────────────────────────────────────────────────────────

const count = z.number().int().nonnegative();
const title = z.string().max(CARD_LIMITS.title);
/** An ISO 8601 time, as the node wrote it. */
const time = z.string().max(40);
const seconds = z.number().nonnegative();
const problems = z
  .array(z.object({ project: projectId, reason: z.string().max(CARD_LIMITS.reason) }).strict())
  .max(CARD_LIMITS.problems);

const inboxRow = z
  .object({
    kind: name,
    id: name.optional(),
    run_id: runId.optional(),
    task_key: taskKey.optional(),
    title: title.optional(),
    pipeline: name.optional(),
    node_slug: name.optional(),
    attempt: count.optional(),
    quiet_s: seconds.optional(),
    at: time.optional(),
  })
  .strict();

const taskRow = z
  .object({
    key: taskKey,
    title,
    status: name,
    state: name.optional(),
    priority: name.optional(),
    source: name.optional(),
    parent: taskKey.optional(),
    run_count: count.optional(),
    needs_approval: z.literal(true).optional(),
    created_at: time.optional(),
  })
  .strict();

const group = <R extends z.ZodTypeAny>(row: R) =>
  z
    .object({
      project: projectId,
      /** Everything of the project that matched, not only the rows kept. */
      count,
      truncated: z.literal(true).optional(),
      rows: z.array(row).max(CARD_LIMITS.rows),
    })
    .strict();

const SNAPSHOTS = {
  show_gate: z
    .object({
      project: projectId,
      run_id: runId,
      pipeline: name.optional(),
      slug: name.optional(),
      status: name.optional(),
      task_key: taskKey.optional(),
      title: title.optional(),
      node_slug: name,
      attempt: count.optional(),
      since: time.optional(),
      instructions: z.string().max(CARD_LIMITS.instructions).optional(),
      /** The gate's place among the steps the run has visited, and how many those are. */
      step: z.object({ index: z.number().int().positive(), of: count }).strict().optional(),
      changes: z
        .object({
          kind: z.enum(["changes", "unavailable", "no_repo"]),
          files: count,
          lines: count,
        })
        .strict(),
      attachments: count,
    })
    .strict(),
  show_run: z
    .object({
      project: projectId,
      run_id: runId,
      pipeline: name.optional(),
      slug: name.optional(),
      status: name,
      task_key: taskKey.optional(),
      total_s: seconds,
      work_s: seconds,
      waiting_s: seconds,
      steps: z
        .array(z.object({ node: name, gate: z.boolean(), attempts: count, seconds }).strict())
        .max(CARD_LIMITS.steps),
      steps_omitted: count.optional(),
      /** What of it waits for the person now. */
      waiting: z
        .array(
          z.object({ kind: name, node_slug: name.optional(), attempt: count.optional() }).strict(),
        )
        .max(CARD_LIMITS.steps),
    })
    .strict(),
  show_task: z
    .object({
      project: projectId,
      key: taskKey,
      title,
      status: name,
      state: name.optional(),
      priority: name.optional(),
      type: name.optional(),
      source: name.optional(),
      parent: taskKey.optional(),
      url: z.string().max(1_000).optional(),
      runs: count,
      subtasks: z.object({ done: count, total: count }).strict().optional(),
      needs_approval: z.literal(true).optional(),
    })
    .strict(),
  show_tasks: z
    .object({
      /** Tasks that matched in every project (a lower bound when one is `truncated`). */
      total: count,
      /** Rows kept here, oldest first. */
      listed: count,
      groups: z.array(group(taskRow)).max(CARD_LIMITS.rows),
      problems: problems.optional(),
    })
    .strict(),
  show_inbox: z
    .object({
      total: count,
      listed: count,
      groups: z.array(group(inboxRow)).max(CARD_LIMITS.rows),
      problems: problems.optional(),
    })
    .strict(),
} as const satisfies Record<CardTool, z.ZodTypeAny>;

export type CardSnapshot<T extends CardTool> = z.infer<(typeof SNAPSHOTS)[T]>;
export type InboxCardRow = z.infer<typeof inboxRow>;
export type TaskCardRow = z.infer<typeof taskRow>;

/** The snapshot schema of one card (strict). */
export const cardSnapshotSchema = <T extends CardTool>(tool: T): (typeof SNAPSHOTS)[T] =>
  SNAPSHOTS[tool];

// ── checks ──────────────────────────────────────────────────────────────────

export type CardCheck<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; issues: { path: (string | number)[]; message: string }[] };

const problemOf = (what: string, error: z.ZodError): CardCheck<never> => {
  const first = error.issues[0];
  const where = first?.path.join(".");
  return {
    ok: false,
    message:
      first?.code === "unrecognized_keys"
        ? `${what} does not take ${first.keys.join(", ")}`
        : `bad ${what}${where ? ` at "${where}"` : ""}: ${first?.message ?? "invalid"}`,
    issues: error.issues.map((i) => ({ path: i.path, message: i.message })),
  };
};

/**
 * The arguments of a card's tool, strictly: the schema, then what one schema cannot say (`show_tasks` takes a query
 * or a list of keys, not both).
 */
export function checkCardArgs<T extends CardTool>(tool: T, raw: unknown): CardCheck<CardArgs<T>> {
  const parsed = inputSchemas[tool].safeParse(raw ?? {});
  if (!parsed.success) return problemOf(tool, parsed.error);
  if (tool === "show_tasks") {
    const args = parsed.data as CardArgs<"show_tasks">;
    const query = (["status", "priority", "source", "parent"] as const).filter(
      (k) => args[k] !== undefined,
    );
    if (args.keys !== undefined && query.length > 0) {
      return {
        ok: false,
        message: `show_tasks takes a query or keys, not both: drop keys or ${query.join(", ")}`,
        issues: [{ path: ["keys"], message: "a query or keys, not both" }],
      };
    }
  }
  return { ok: true, value: parsed.data as CardArgs<T> };
}

export function checkCardSnapshot<T extends CardTool>(
  tool: T,
  raw: unknown,
): CardCheck<CardSnapshot<T>> {
  const parsed = SNAPSHOTS[tool].safeParse(raw);
  if (!parsed.success) return problemOf(`snapshot of ${tool}`, parsed.error);
  const size = new TextEncoder().encode(JSON.stringify(parsed.data)).length;
  if (size > CARD_LIMITS.snapshotBytes) {
    return {
      ok: false,
      message: `the snapshot of ${tool} weighs ${size} bytes, more than ${CARD_LIMITS.snapshotBytes}`,
      issues: [{ path: [], message: "too large" }],
    };
  }
  return { ok: true, value: parsed.data as CardSnapshot<T> };
}

/** What a server hands its holder, and what the holder keeps as a `ui.show` (with its own head and turn). */
export interface CardShow {
  tool: CardTool;
  uri: CardUri;
  args: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  /** When the server took the snapshot (milliseconds). */
  at: number;
}

/**
 * A whole show, as a holder receives it: the tool and its resource agree, and the arguments and the snapshot hold
 * to that tool's schemas. Closed: anything else is refused.
 */
export function checkCardShow(raw: unknown): CardCheck<CardShow> {
  const fail = (message: string): CardCheck<never> => ({
    ok: false,
    message,
    issues: [{ path: [], message }],
  });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("not an object");
  const { tool, uri, args, snapshot, at, ...rest } = raw as Record<string, unknown>;
  const stray = Object.keys(rest);
  if (stray.length > 0) return fail(`a card does not take ${stray.join(", ")}`);
  if (typeof tool !== "string" || !isCardTool(tool)) return fail("not a card's tool");
  if (uri !== CARD_URIS[tool]) return fail(`${tool} shows ${CARD_URIS[tool]}, not ${String(uri)}`);
  if (typeof at !== "number" || !Number.isInteger(at) || at < 0) return fail("no time");
  const checkedArgs = checkCardArgs(tool, args);
  if (!checkedArgs.ok) return checkedArgs;
  const checkedSnapshot = checkCardSnapshot(tool, snapshot);
  if (!checkedSnapshot.ok) return checkedSnapshot;
  return {
    ok: true,
    value: {
      tool,
      uri: CARD_URIS[tool],
      args: checkedArgs.value as Record<string, unknown>,
      snapshot: checkedSnapshot.value as Record<string, unknown>,
      at,
    },
  };
}
