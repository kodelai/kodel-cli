/**
 * The adapter from a run's detail (the steps of a run as its source stores them) to the model a person follows:
 * the rail (`RunView`), the gate that waits, and the step cards of the feed. A step card is placed:
 *  - for a step of the session being looked at: when it started (its log lives inside the card);
 *  - for a step outside it (the platform, another session): when it started;
 *  - for a decided gate: when it was decided.
 * A `pipeline.step` event of the session and the card of the same attempt are one entry: the card wins.
 */
import { baseEntry, type FeedEntry } from "./feed-entry";
import type {
  RunStatus,
  RunStep,
  RunStepStatus,
  RunView,
  StepArtifact,
  StepCheck,
  StepHolder,
  StepMetrics,
} from "./run-view";

// The input: a run's detail. Snake case, as a wire shape; Kodel Server's `PipelineExecutionDetail` is assignable.

export type RunDetailStatus = "running" | "paused" | "completed" | "failed" | "canceled";
export type RunNodeType = "agent" | "check" | "human" | "control";
export type RunNodeStatus =
  | "pending"
  | "running"
  | "waiting"
  | "rework"
  | "escalated"
  | "passed"
  | "failed"
  | "skipped"
  | "canceled";
export type RunNodeOutcome = "passed" | "failed" | "approved" | "rejected" | null;

export type RunNodeHolder =
  | { kind: "session"; session_id: string; runner_name: string | null }
  | { kind: "platform" }
  | { kind: "human"; roles: string[]; decided_by: string | null }
  | { kind: "delegate"; session_id: string; engine: string };

/** A null field is "not measured", not zero. */
export interface RunNodeMetrics {
  duration_ms: number | null;
  tokens: number | null;
  cost_usd: number | null;
  lines_added: number | null;
  lines_removed: number | null;
  checks: { passed: number; failed: number; skipped: number } | null;
}

export interface RunNodeArtifact {
  file_id: string;
  name: string;
  lines_added?: number | null;
  lines_removed?: number | null;
}

/** One attempt of a node. */
export interface RunNode {
  node_slug: string;
  type: RunNodeType;
  status: RunNodeStatus;
  outcome: RunNodeOutcome;
  attempt: number;
  /** Heterogeneous by node kind: read defensively. */
  output?: unknown;
  artifacts?: RunNodeArtifact[];
  decided_at?: string | null;
  note?: string | null;
  tokens_input?: number | null;
  tokens_output?: number | null;
  cost_usd?: number | null;
  started_at?: string | null;
  ended_at?: string | null;
  reviewer_name?: string | null;
  executor?: { where: string | null } | null;
  /** The session that claimed the node, from a source that does not send `holder`. */
  claimed_by_session_id?: string | null;
  /** `null`: nobody holds it (not started, or waits for a session). */
  holder?: RunNodeHolder | null;
  delegate?: { session_id: string; engine: string; status: string } | null;
  params?: Array<{ key: string; value: string }>;
  metrics?: RunNodeMetrics | null;
}

/** A node as the spec declares it. Free beyond the known keys. */
export interface RunSpecNode {
  slug?: string;
  id?: string;
  name?: string;
  title?: string;
  type?: RunNodeType;
  human?: { roles?: string[]; prompt?: string };
  [k: string]: unknown;
}

/** An edge of the spec: `from` leads to `to` (when its outcome is `when`). */
export interface RunSpecEdge {
  from?: string;
  to?: string;
  when?: string;
  [k: string]: unknown;
}

export interface RunSpecSnapshot {
  nodes?: RunSpecNode[];
  edges?: RunSpecEdge[];
  [k: string]: unknown;
}

export interface RunDetail {
  id: string;
  task_id: string;
  status: RunDetailStatus;
  pipeline_slug: string;
  spec_snapshot: RunSpecSnapshot;
  started_at: string | null;
  ended_at: string | null;
  nodes: RunNode[];
  pipeline_version?: number | null;
  started_by_name?: string | null;
  /** Where the run was started from (`ui`, `mcp`, `automation`, `api`, `cron`). */
  start_source?: string | null;
}

/** Who looks, and what the caller knows of the run beyond its detail. */
export interface RunContext {
  /** The session the run is looked at from: its steps are `this_session`. */
  sessionId: string | null;
  pipelineName?: string;
  taskRef?: string;
  taskKey?: string;
  projectKey?: string;
  /** What the person asked the run to do (the run's task text: a task's title, a blank line and its body). */
  task?: string;
}

/** The status of an attempt on the rail: for a gate the outcome matters more than the status. */
export function nodeStatus(n: Pick<RunNode, "status" | "outcome">): RunStepStatus {
  if (n.outcome === "approved") return "approved";
  if (n.outcome === "rejected") return "rejected";
  switch (n.status) {
    case "running":
      return "running";
    case "waiting":
    case "escalated":
      return "waiting";
    case "rework":
      return "rejected";
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "skipped":
    case "canceled":
      return "skipped";
    default:
      return "pending";
  }
}

function runStatus(s: string): RunStatus {
  if (s === "completed" || s === "failed" || s === "canceled") return s;
  return "running";
}

function specNodeSlug(n: RunSpecNode): string {
  return n.slug ?? n.id ?? "";
}

function specName(n: RunSpecNode | undefined, slug: string): string {
  return (n?.name ?? n?.title ?? "").trim() || slug;
}

function humanRoles(spec: RunSpecNode | undefined): string[] {
  return spec?.human?.roles ?? [];
}

function toHolder(
  row: RunNode | undefined,
  spec: RunSpecNode | undefined,
  sessionId: string | null,
): StepHolder | null {
  const h = row?.holder;
  if (h) {
    if (h.kind === "session") {
      return h.session_id === sessionId
        ? { kind: "this_session" }
        : { kind: "other_session", sessionId: h.session_id, runner: h.runner_name ?? "—" };
    }
    if (h.kind === "human") {
      return {
        kind: "human",
        roles: h.roles,
        ...(h.decided_by ? { decidedBy: h.decided_by } : {}),
      };
    }
    if (h.kind === "delegate") {
      return { kind: "delegate", sessionId: h.session_id, engine: h.engine };
    }
    return { kind: "platform" };
  }
  const isHuman = spec?.type === "human" || row?.type === "human";
  // The source said nobody holds it: do not guess.
  if (row && row.holder === null && !row.claimed_by_session_id) {
    return isHuman ? { kind: "human", roles: humanRoles(spec) } : null;
  }
  // A source without `holder`: infer it from what is known.
  if (row?.claimed_by_session_id) {
    return row.claimed_by_session_id === sessionId
      ? { kind: "this_session" }
      : { kind: "other_session", sessionId: row.claimed_by_session_id, runner: "—" };
  }
  if (isHuman) {
    return {
      kind: "human",
      roles: humanRoles(spec),
      ...(row?.reviewer_name ? { decidedBy: row.reviewer_name } : {}),
    };
  }
  return row && row.status !== "pending" ? { kind: "platform" } : null;
}

/**
 * A time of the source (ISO, or Postgres' `2026-09-27 17:58:22.918886+00`) in milliseconds. `Date.parse` need not
 * read the Postgres form, so it is brought to ISO first.
 */
export function parseTs(at: string | null | undefined): number {
  if (!at) return Number.NaN;
  const direct = Date.parse(at);
  if (Number.isFinite(direct)) return direct;
  const iso = at.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
  return Date.parse(iso);
}

function durationOf(row: RunNode): number | undefined {
  const a = parseTs(row.started_at);
  const b = parseTs(row.ended_at);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : undefined;
}

/** The numbers of an attempt: `metrics` when sent, else the older columns of the node. */
export function toMetrics(row: RunNode): StepMetrics | undefined {
  const m = row.metrics;
  const out: StepMetrics = {};
  const tokensFallback = (row.tokens_input ?? 0) + (row.tokens_output ?? 0);
  const durationMs = m?.duration_ms ?? durationOf(row);
  if (durationMs != null) out.durationMs = durationMs;
  const tokens = m?.tokens ?? (tokensFallback > 0 ? tokensFallback : undefined);
  if (tokens != null) out.tokens = tokens;
  const costUsd = m?.cost_usd ?? row.cost_usd;
  if (costUsd != null) out.costUsd = costUsd;
  if (m?.lines_added != null) out.linesAdded = m.lines_added;
  if (m?.lines_removed != null) out.linesRemoved = m.lines_removed;
  if (m?.checks) out.checks = m.checks;
  return Object.keys(out).length ? out : undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;

/**
 * The step's result in the words of whoever did it. `output` is a string or an object; a step closed by
 * `pipeline_complete_step` keeps its summary in `output.feedback`.
 */
export function summaryOf(row: RunNode): string | undefined {
  const o = row.output;
  if (typeof o === "string") return str(o);
  const r = record(o);
  if (r) {
    return (
      str(r.summary) ??
      str(r.text) ??
      str(r.message) ??
      str(r.output) ??
      str(r.feedback) ??
      str(row.note)
    );
  }
  return str(row.note);
}

/** The comments a person sent a gate back with (`output.comments`), well formed only. */
export function commentsOf(row: RunNode): RunStep["comments"] | undefined {
  if (row.type !== "human") return undefined;
  const list = record(row.output)?.comments;
  if (!Array.isArray(list)) return undefined;
  const out = list.flatMap((c) => {
    const r = record(c);
    const description = str(r?.description);
    return description === undefined
      ? []
      : [{ location: typeof r?.location === "string" ? r.location : "", description }];
  });
  return out.length ? out : undefined;
}

/** The output of a platform check. */
export function outputOf(row: RunNode): string | undefined {
  const r = record(row.output);
  return r ? (str(r.output) ?? str(r.stdout) ?? str(r.log)) : undefined;
}

function toArtifacts(row: RunNode): StepArtifact[] | undefined {
  if (!row.artifacts?.length) return undefined;
  return row.artifacts.map((a) => {
    const out: StepArtifact = { name: a.name, kind: "file", fileId: a.file_id };
    if (a.lines_added != null || a.lines_removed != null) {
      out.note = `+${a.lines_added ?? 0} −${a.lines_removed ?? 0}`;
    }
    return out;
  });
}

/** Why a step failed: a reason code and a message, from the node's output. */
export function errorOf(row: RunNode): RunStep["error"] | undefined {
  if (row.status !== "failed") return undefined;
  const o = row.output;
  if (typeof o === "string") return str(o) ? { message: o } : undefined;
  const r = record(o);
  if (!r) return undefined;
  const code = str(r.reason) ?? str(r.code);
  const parts = [
    str(r.message),
    str(r.detail),
    r.expected != null && r.actual != null
      ? `expected ${String(r.expected)}, actual ${String(r.actual)}`
      : undefined,
    str(r.feedback),
  ].filter((x): x is string => x !== undefined);
  const message = parts.length ? parts.join("\n") : undefined;
  return code || message
    ? { ...(code ? { code } : {}), ...(message ? { message } : {}) }
    : undefined;
}

const finiteNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/**
 * A check by command: what ran and how it ended, from the node's output (`command`, `exit_code`, `output`,
 * `duration_ms`); while it runs, the command comes from `params`. Not a check node, or no command: undefined.
 */
export function checkOf(row: RunNode): StepCheck | undefined {
  if (row.type !== "check") return undefined;
  const o = record(row.output);
  const command = str(o?.command) ?? str(row.params?.find((p) => p.key === "command")?.value);
  if (!command) return undefined;
  const check: StepCheck = { command };
  const exitCode = finiteNum(o?.exit_code);
  if (exitCode !== undefined) check.exitCode = exitCode;
  const output = str(o?.output);
  if (output) check.output = output;
  const durationMs = finiteNum(o?.duration_ms);
  if (durationMs !== undefined) check.durationMs = durationMs;
  const where = str(row.executor?.where);
  if (where) check.where = where;
  return check;
}

/** The exit code of a check as a reason code, by the shell's conventions (127, 126, 124, 130). */
export function checkFailureCode(exit: number | undefined): string {
  switch (exit) {
    case 127:
      return "check_not_found";
    case 126:
      return "check_denied";
    case 124:
      return "check_timeout";
    case 130:
      return "check_canceled";
    default:
      return "check_exit";
  }
}

/** A `control` node that changed the task's status, by the names the source gave. */
export function statusChangeOf(row: RunNode): RunStep["statusChange"] | undefined {
  if (row.type !== "control") return undefined;
  const r = record(row.output);
  if (!r) return undefined;
  const to = str(r.to_name);
  if (!to) return undefined;
  const from = str(r.from_name);
  return { to, ...(from ? { from } : {}), ...(r.noop ? { noop: true } : {}) };
}

/** A node in these states stopped for a person; only the last attempt of a node can be in one. */
const AWAITING_STATUSES = new Set(["escalated", "waiting"]);

function rowToStep(
  slug: string,
  spec: RunSpecNode | undefined,
  row: RunNode | undefined,
  sessionId: string | null,
  /** A later attempt of the node exists: this one was closed by a retry or an answer. */
  superseded = false,
): RunStep {
  const holder = toHolder(row, spec, sessionId);
  const out = record(row?.output);
  // Only the last attempt waits. Older data keeps an earlier attempt `escalated` while a new one runs, so it is
  // read as closed from the fact of a later attempt; newer data says `failed` with `output.retried`.
  const closedByRetry =
    !!row &&
    row.outcome !== "approved" &&
    row.outcome !== "rejected" &&
    ((superseded && AWAITING_STATUSES.has(row.status)) ||
      (row.status === "failed" && out?.retried === true));
  const step: RunStep = {
    slug,
    name: specName(spec, slug),
    status: row ? (closedByRetry ? "failed" : nodeStatus(row)) : "pending",
    attempt: row?.attempt ?? 1,
    holder,
  };
  if (closedByRetry) step.retried = true;
  if (!row) {
    if (spec?.human?.prompt) step.prompt = spec.human.prompt;
    return step;
  }
  if (row.delegate) {
    step.delegate = {
      sessionId: row.delegate.session_id,
      engine: row.delegate.engine,
      status: row.delegate.status,
    };
  }
  if (row.started_at) step.startedAt = row.started_at;
  const ended = row.ended_at ?? row.decided_at;
  if (ended) step.endedAt = ended;
  const summary = summaryOf(row);
  if (summary) step.summary = summary;
  const metrics = toMetrics(row);
  if (metrics) step.metrics = metrics;
  const artifacts = toArtifacts(row);
  if (artifacts) step.artifacts = artifacts;
  if (row.params?.length) step.params = row.params;
  const sent = commentsOf(row);
  if (sent) step.comments = sent;
  // A failed check gives only a code: its output is shown with the command, not repeated in the error.
  const check = checkOf(row);
  if (check) step.check = check;
  const error: RunStep["error"] | undefined =
    check && row.status === "failed" && check.exitCode !== undefined
      ? { code: checkFailureCode(check.exitCode), exit: check.exitCode }
      : errorOf(row);
  if (error) {
    // The limit from the spec: "did not finish in 15 min" says more than a bare "timeout".
    const limit =
      error.code === "check_timeout"
        ? record(spec?.check)?.timeout
        : record(spec?.timeout)?.seconds;
    if (
      (error.code === "timeout" || error.code === "check_timeout") &&
      typeof limit === "number" &&
      limit > 0
    ) {
      error.limitMs = limit * 1000;
    }
    step.error = error;
  }
  if (row.status === "escalated" && !closedByRetry && out) {
    if (out.stopped === true) step.stopped = true;
    if (
      out.step_result === "done" ||
      out.step_result === "partial" ||
      out.step_result === "blocked"
    ) {
      step.stepResult = out.step_result;
      if (typeof out.step_result_reason === "string" && out.step_result_reason.trim()) {
        step.stepResultReason = out.step_result_reason;
      }
    }
    // A person cannot supply a result file or telemetry, so the source refuses on the same condition.
    const acc = record(spec?.accept);
    if (
      out.step_result === "partial" &&
      acc?.allow_partial === true &&
      !acc.requires_artifact &&
      acc.requires_telemetry === undefined
    ) {
      step.acceptPartial = true;
    }
  }
  const change = statusChangeOf(row);
  if (change) step.statusChange = change;
  const output = outputOf(row);
  if (output) step.output = output;
  if (spec?.human?.prompt) step.prompt = spec.human.prompt;
  return step;
}

/** The author's order of the spec; nodes outside the snapshot last, by first appearance. */
function orderedSlugs(detail: RunDetail): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const n of detail.spec_snapshot?.nodes ?? []) {
    const s = specNodeSlug(n);
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  for (const n of detail.nodes) {
    if (!seen.has(n.node_slug)) {
      seen.add(n.node_slug);
      out.push(n.node_slug);
    }
  }
  return out;
}

/** The incoming edges of every node of the spec, by slug; nothing when the snapshot has no edges. */
function inputsBySlug(detail: RunDetail): Map<string, string[]> | undefined {
  const edges = detail.spec_snapshot?.edges;
  if (!Array.isArray(edges)) return undefined;
  const out = new Map<string, string[]>();
  for (const e of edges) {
    if (typeof e?.from !== "string" || typeof e.to !== "string") continue;
    const into = out.get(e.to) ?? [];
    if (!into.includes(e.from)) into.push(e.from);
    out.set(e.to, into);
  }
  return out;
}

function specBySlug(detail: RunDetail): Map<string, RunSpecNode> {
  return new Map((detail.spec_snapshot?.nodes ?? []).map((n) => [specNodeSlug(n), n]));
}

function attemptsOf(detail: RunDetail, slug: string): RunNode[] {
  return detail.nodes.filter((n) => n.node_slug === slug).sort((a, b) => a.attempt - b.attempt);
}

/** An attempt in these states was carried out and closed: it has its place in time even with no start. */
const FINISHED_ROW_STATUSES = new Set(["failed", "escalated", "passed"]);

function pipelineNameOf(detail: RunDetail, ctx: RunContext): string {
  const name = detail.spec_snapshot?.name;
  return ctx.pipelineName || (typeof name === "string" && name) || detail.pipeline_slug;
}

/**
 * A run's detail as the rail: one element per attempt, in the order they started (simultaneous ones in the order
 * of the spec, then by attempt). Steps not started come last, in the order of the spec.
 */
export function detailToRunView(detail: RunDetail, ctx: RunContext): RunView {
  const specs = specBySlug(detail);
  const order = orderedSlugs(detail);
  const rank = new Map(order.map((slug, i) => [slug, i]));
  const started: Array<{ step: RunStep; at: number; rank: number }> = [];
  const notStarted: Array<{ step: RunStep; rank: number }> = [];
  for (const slug of order) {
    const rows = attemptsOf(detail, slug);
    const r = rank.get(slug) ?? 0;
    if (rows.length === 0) {
      notStarted.push({
        step: rowToStep(slug, specs.get(slug), undefined, ctx.sessionId),
        rank: r,
      });
      continue;
    }
    for (const row of rows) {
      const superseded = rows.some((x) => x.attempt > row.attempt);
      const step = rowToStep(slug, specs.get(slug), row, ctx.sessionId, superseded);
      step.attempts = rows.length;
      // An attempt closed without a start (a retry queued as `rework` until a reaper or a timeout closed it) was
      // still carried out in its time: place it by its close, or it would fall to the tail after later attempts.
      // Skipped and waiting nodes with no start stay in the tail.
      const startedMs = parseTs(row.started_at);
      const at =
        Number.isFinite(startedMs) || !FINISHED_ROW_STATUSES.has(row.status)
          ? startedMs
          : parseTs(row.ended_at ?? row.decided_at);
      if (Number.isFinite(at)) started.push({ step, at, rank: r });
      else notStarted.push({ step, rank: r });
    }
  }
  const inputs = inputsBySlug(detail);
  if (inputs) {
    for (const x of [...started, ...notStarted]) x.step.inputs = inputs.get(x.step.slug) ?? [];
  }
  started.sort((a, b) => a.at - b.at || a.rank - b.rank || a.step.attempt - b.step.attempt);
  notStarted.sort((a, b) => a.rank - b.rank || a.step.attempt - b.step.attempt);
  const view: RunView = {
    runId: detail.id,
    pipelineName: pipelineNameOf(detail, ctx),
    taskRef: ctx.taskRef ?? detail.task_id,
    status: runStatus(detail.status),
    steps: [...started, ...notStarted].map((x) => x.step),
  };
  if (ctx.taskKey) view.taskKey = ctx.taskKey;
  if (ctx.projectKey) view.projectKey = ctx.projectKey;
  if (detail.started_at) view.startedAt = detail.started_at;
  if (detail.ended_at && view.status !== "running") view.endedAt = detail.ended_at;
  return view;
}

/** What the "pipeline started" block shows, at the moment the run started. */
export interface RunStartInfo {
  runId: string;
  pipelineName: string;
  description?: string;
  version: number | null;
  /** Where it was started from; null when unknown. */
  source: string | null;
  startedBy: string | null;
  startedAt: string;
  taskKey?: string;
  /** What the person asked: the run's task text, the first message of its feed. */
  task?: string;
  stepCount: number;
  status: RunStatus;
}

/** The "pipeline started" block of the feed: one per run, at its start. */
export interface RunStartCard {
  entry: FeedEntry;
  runId: string;
  info: RunStartInfo;
}

function cardEntry(id: string, at: string, slug: string): FeedEntry {
  const entry = baseEntry(id, "pipeline_step", at);
  entry.title = slug;
  entry.between_turns = true;
  return entry;
}

export function runStartCard(detail: RunDetail, ctx: RunContext): RunStartCard | null {
  if (!detail.started_at) return null;
  const description = detail.spec_snapshot?.description;
  const info: RunStartInfo = {
    runId: detail.id,
    pipelineName: pipelineNameOf(detail, ctx),
    version: detail.pipeline_version ?? null,
    source: detail.start_source ?? null,
    startedBy: detail.started_by_name ?? null,
    startedAt: detail.started_at,
    stepCount: detail.spec_snapshot?.nodes?.length ?? 0,
    status: runStatus(detail.status),
  };
  if (typeof description === "string" && description.trim()) info.description = description.trim();
  if (ctx.taskKey) info.taskKey = ctx.taskKey;
  if (ctx.task?.trim()) info.task = ctx.task.trim();
  return {
    entry: cardEntry(`runstart:${detail.id}`, detail.started_at, detail.pipeline_slug),
    runId: detail.id,
    info,
  };
}

/** A card of the feed about one attempt of a step. */
export interface RunCard {
  entry: FeedEntry;
  runId: string;
  step: RunStep;
}

/** `<run>:<slug>:<attempt>`; with no attempt, `*` (any attempt of the step). */
export function stepKey(runId: string, slug: string, attempt: number | null): string {
  return `${runId}:${slug}:${attempt ?? "*"}`;
}

/**
 * The cards of a run for the feed, one per attempt, so a failed first attempt and a passing second both show
 * where they happened. Steps not run (pending, skipped) have no card: they are on the rail.
 */
export function runCards(detail: RunDetail, ctx: RunContext): RunCard[] {
  const specs = specBySlug(detail);
  const cards: RunCard[] = [];
  for (const slug of orderedSlugs(detail)) {
    const rows = attemptsOf(detail, slug);
    for (const row of rows) {
      const step = rowToStep(slug, specs.get(slug), row, ctx.sessionId);
      step.attempts = rows.length;
      if (step.status === "pending" || step.status === "skipped") continue;
      const kind = step.holder?.kind;
      const active = step.status === "running" || step.status === "waiting";
      let at: string | undefined;
      // A step of this session is a block from its start: running and closed look the same.
      if (kind === "this_session") at = step.startedAt ?? step.endedAt;
      else if (kind === "human") at = active ? undefined : step.endedAt;
      else at = step.startedAt ?? step.endedAt;
      if (!at) continue;
      const id = `run:${detail.id}:${slug}:${row.attempt}`;
      cards.push({ entry: cardEntry(id, at, slug), runId: detail.id, step });
    }
  }
  return cards;
}

const time = (at: string): number => {
  const v = parseTs(at);
  return Number.isFinite(v) ? v : Number.POSITIVE_INFINITY;
};

/** Which step a `pipeline.step` entry of the feed is about (`FeedView.steps`). */
export interface StepEventRef {
  runId: string | null;
  node: string;
  attempt: number | null;
}

/**
 * Inserts the cards of a run into the feed by time and drops the `pipeline.step` entries of the same attempts (an
 * entry with no attempt matches every attempt of the step in that run).
 */
export function mergeRunCards(
  entries: FeedEntry[],
  cards: Array<{ entry: FeedEntry; runId: string; step?: RunStep }>,
  stepEvents: Record<string, StepEventRef>,
): FeedEntry[] {
  if (cards.length === 0) return entries;
  const exact = new Set<string>();
  const anyAttempt = new Set<string>();
  for (const c of cards) {
    if (!c.step) continue;
    exact.add(stepKey(c.runId, c.step.slug, c.step.attempt));
    anyAttempt.add(stepKey(c.runId, c.step.slug, null));
  }
  const kept = entries.filter((e) => {
    const s = stepEvents[e.id];
    if (!s?.runId) return true;
    return s.attempt == null
      ? !anyAttempt.has(stepKey(s.runId, s.node, null))
      : !exact.has(stepKey(s.runId, s.node, s.attempt));
  });
  const sorted = cards.map((c) => c.entry).sort((a, b) => time(a.at) - time(b.at));
  const out: FeedEntry[] = [];
  let i = 0;
  for (const e of kept) {
    // A line still being written stays at the bottom: cards go before it.
    const at = e.streaming ? Number.POSITIVE_INFINITY : time(e.at);
    for (let next = sorted[i]; next && time(next.at) < at; next = sorted[++i]) out.push(next);
    out.push(e);
  }
  out.push(...sorted.slice(i));
  return out;
}

/** What `pairStepSubagents` reads of a subagent (`FeedView.subagents`). */
export interface SubagentRef {
  origin: string;
  status: string;
  runId?: string | null;
  node?: string | null;
}

/**
 * Subagents that did steps of the run (`context: subagent`), paired with the card of their attempt: card id to the
 * subagent's entry id. One execution is one entry: the card shows the subagent's log. The attempts of a step and its
 * subagents are matched in order from the end, since early attempts may have run without one.
 */
export function pairStepSubagents(
  cards: RunCard[],
  entries: FeedEntry[],
  subagents: Record<string, SubagentRef>,
): Map<string, string> {
  const subsByStep = new Map<string, string[]>();
  for (const e of entries) {
    const sub = subagents[e.id];
    if (sub?.origin !== "step" || !sub.runId || !sub.node) continue;
    const k = stepKey(sub.runId, sub.node, null);
    subsByStep.set(k, [...(subsByStep.get(k) ?? []), e.id]);
  }
  const cardsByStep = new Map<string, RunCard[]>();
  for (const c of cards) {
    if (c.step.holder?.kind !== "this_session") continue;
    const k = stepKey(c.runId, c.step.slug, null);
    cardsByStep.set(k, [...(cardsByStep.get(k) ?? []), c]);
  }
  const out = new Map<string, string>();
  for (const [k, list] of cardsByStep) {
    const subs = subsByStep.get(k) ?? [];
    const sorted = [...list].sort((a, b) => a.step.attempt - b.step.attempt);
    for (let i = 1; i <= Math.min(sorted.length, subs.length); i++) {
      const card = sorted[sorted.length - i];
      const sub = subs[subs.length - i];
      if (card && sub) out.set(card.entry.id, sub);
    }
  }
  return out;
}
