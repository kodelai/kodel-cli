/**
 * One run's feed as the node serves it (`@kodel-ai/run-feed`, `contract.ts`): the rail of the run (one element per
 * attempt) and the feed of every agent session that worked it, merged in time order.
 *
 * Nothing here is a second record of a run. The rail is read from the run's own journal and state (the steps, their
 * attempts, the gates and their decisions), its report (the time and the usage of each attempt), its attachments and
 * the output its commands kept; the feed from the session records of the run (`kw-<run>`, `kw-<run>-d<seq>`, a
 * restart under the same name) and the events their holders kept. Both are built again at each read: the node keeps no
 * state of a feed, so the answer and the stream agree by construction.
 *
 * `seq` is the node's: a session's own `seq` is unique only within the session. It is made from the event alone
 * (its time, which source it came from, and its place there), so the answer and the stream give one event the same
 * `seq` whatever else they read, and the order of `seq` is the order of time. The cursor is where each source was
 * read to (the journal's record, each session's event): a stream resumes from it exactly, a late event included.
 */

import type { RunChangeWindows } from "@kodel-ai/local";
import type {
  AttachmentInfo,
  JournalRecord,
  NextStep,
  PipelineSpec,
  RunReport,
  RunState,
  SessionAdapter,
  SessionEvent,
} from "@kodel-ai/pipeline-core";
import { agentStoppedAt, idleSinceOf, stepEnteredAt } from "@kodel-ai/pipeline-core/serve";
import {
  detailToRunView,
  type FeedChangeWindow,
  type FeedEvent,
  type FeedTurn,
  type RunDetail,
  type RunFeedAnswer,
  type RunFeedChanges,
  type RunFeedStreamEvent,
  type RunNode,
  type RunNodeHolder,
  type RunSpecNode,
  type RunView,
  runStartCard,
} from "@kodel-ai/run-feed";
import { attachmentKey } from "../tui/attachments";
import { workerRunOf } from "../worker-launcher";
import { startedOf } from "../worker-launcher-session";

// ── what is read ────────────────────────────────────────────────────────────

/** What of a run the feed reads; `LocalRun` fits it. */
export interface FeedRun {
  state(): Promise<RunState>;
  journal(): Promise<JournalRecord[]>;
  currentSpec(state?: RunState): Promise<PipelineSpec>;
  inspect(): Promise<NextStep>;
  report?(): Promise<Pick<RunReport, "nodes">>;
  listAttachments?(input?: { name?: string }): Promise<AttachmentInfo[]>;
  /** What a command kept of its output, by the `output.ref` of its record. */
  keptOutput?(ref: string): Promise<string | undefined>;
  /** The files each gate and each agent hand-in changed, from the trees the run kept. */
  changeWindows?(): Promise<RunChangeWindows>;
  /** What was recorded against one attempt of a step: at a gate, the person's comments. */
  resultsOf?(
    node: string,
    attempt: number,
  ): Promise<{ rows: Record<string, unknown>[] } | undefined>;
}

/** A comment a person sent a gate back with: its place (`path:from-to`) and what it says. */
export interface SentComment {
  location: string;
  description: string;
}

/** One session record of a run's agent (`worker: sdk`): its feed is read by `id`. */
export interface FeedRecord {
  id: string;
  /** `kw-<run>` or `kw-<run>-d<seq>`. */
  name: string;
  /** When the session started (milliseconds). */
  started: number;
  /** The session runs (starting or running): its live text can be followed. */
  live: boolean;
}

/** The session records of a run and their feeds, through the session adapter. */
export interface FeedSessions {
  /** Every sdk record of the run, a restart under the same name included. */
  records(runId: string): Promise<FeedRecord[]>;
  feed(id: string): Promise<SessionEvent[]>;
  /** The live events of a running session after `from`; only its deltas are taken from here. */
  subscribe?(
    id: string,
    from: number,
  ): Promise<{
    onEvent(listener: (event: SessionEvent) => void): void;
    onEnd(listener: () => void): void;
    close(): void;
  }>;
}

/**
 * The sessions of a run through the session adapter, as `kodel agent ls` and `kodel agent logs` read them: every sdk
 * record whose name is the run's (`kw-<run>`, `kw-<run>-d<seq>`), a restart under the same name included. A record
 * that cannot be read is left out.
 */
export function adapterSessions(
  adapter: Pick<SessionAdapter, "list" | "feed" | "subscribe">,
): FeedSessions {
  const subscribe = adapter.subscribe?.bind(adapter);
  return {
    async records(runId) {
      return (await adapter.list())
        .filter(
          (e) =>
            e.mode === "sdk" &&
            e.problem === undefined &&
            e.name !== undefined &&
            workerRunOf(e.name)?.runId === runId,
        )
        .map((e) => ({
          id: e.id,
          name: e.name ?? "",
          started: startedOf(e.id),
          live: e.status.state === "starting" || e.status.state === "running",
        }));
    },
    feed: async (id) => (adapter.feed ? adapter.feed(id, 0) : []),
    ...(subscribe === undefined
      ? {}
      : {
          subscribe: async (id: string, from: number) => {
            const sub = await subscribe(id, { from });
            return {
              onEvent: (listener: (event: SessionEvent) => void) => sub.onEvent(listener),
              onEnd: (listener: () => void) => sub.onEnd(() => listener()),
              close: () => sub.close(),
            };
          },
        }),
  };
}

export interface RunFeedDeps {
  open(runId: string): Promise<FeedRun | undefined>;
  sessions?: FeedSessions;
  /** The project's id on this node: `projectKey` of the view. */
  project: string;
}

/** Everything a feed is built from, read at one moment. */
export interface RunFeedInput {
  runId: string;
  project: string;
  state: RunState;
  journal: readonly JournalRecord[];
  spec: PipelineSpec;
  next?: NextStep;
  report?: Pick<RunReport, "nodes">;
  attachments?: readonly AttachmentInfo[];
  /** Kept outputs of commands, by their `ref`. */
  outputs?: ReadonlyMap<string, string>;
  records: readonly { record: FeedRecord; events: readonly SessionEvent[] }[];
  /** What each gate and each hand-in changed; absent where the run kept no trees. */
  changes?: RunChangeWindows;
  /** The moment the feed is read at: whether a stopped agent waited long enough to be said so. */
  now?: number;
  /** The comments each gate was sent back with, by `<node>:<attempt>`. */
  sentBack?: ReadonlyMap<string, readonly SentComment[]>;
}

/**
 * The open step of a run whose agent stopped (`agentStoppedAt`): its latest session is live and ended its turn after
 * the step was entered, `AGENT_STOPPED_MS` ago or more. The view is given back with that step marked.
 */
function markAgentStopped(
  view: RunView,
  input: RunFeedInput,
  latest: RecordRead | undefined,
): RunView {
  if (input.next === undefined || !("node" in input.next) || latest === undefined) return view;
  const at = agentStoppedAt({
    live: latest.record.live,
    idleSince: idleSinceOf(latest.events),
    enteredAt: stepEnteredAt(input.journal),
    now: input.now ?? Date.now(),
  });
  if (at === undefined) return view;
  const open = view.steps.findIndex(
    (s) => s.status === "running" && s.holder !== null && s.holder.kind !== "human",
  );
  if (open < 0) return view;
  const steps = view.steps.map((s, i) => (i === open ? { ...s, agentStopped: iso(at) } : s));
  return { ...view, steps };
}

type RecordRead = RunFeedInput["records"][number];

/** An event of the feed with the place of the record it came from: what a cursor counts. */
export interface SourcedEvent {
  event: FeedEvent;
  /** `j` (the journal) or a session's id. */
  source: string;
  /** The journal record's `seq`, or the session event's `seq`. */
  pos: number;
}

export interface RunFeedSnapshot {
  answer: RunFeedAnswer;
  events: SourcedEvent[];
  positions: Map<string, number>;
  /** The message id a delta of each live session goes under now. */
  liveMessage: Map<string, string>;
  /** The ids of the sessions that run. */
  live: string[];
  /** The run is over and no session of it runs: nothing more will come. */
  ended: boolean;
}

// ── seq and cursor ──────────────────────────────────────────────────────────

/** The time a `seq` counts from (2026-01-01 UTC): an earlier event is put at it. */
const SEQ_EPOCH = Date.UTC(2026, 0, 1);
/** Slots of one millisecond: 16 sources of 64 places each. */
const SEQ_SLOTS = 1024;

/**
 * The node's `seq` of an event: its time, then its source (`index` 0 is the journal), then its place there
 * (`local`: the source's own seq and the part of it). Two events share it only if one source wrote events 16
 * apart of its own seq within one millisecond.
 */
export function feedSeq(ts: number, index: number, local: number): number {
  const ms = Math.max(0, Math.floor(ts) - SEQ_EPOCH);
  return ms * SEQ_SLOTS + (index % 16) * 64 + (local % 64);
}

const SOURCE_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** `j:<seq>;<session>:<seq>;…`: where each source was read to. Opaque to a client. */
export function formatFeedCursor(positions: ReadonlyMap<string, number>): string {
  const journal = positions.get("j") ?? 0;
  const rest = [...positions]
    .filter(([source]) => source !== "j")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([source, pos]) => `${source}:${pos}`);
  return [`j:${journal}`, ...rest].join(";");
}

/** A cursor as positions; undefined for anything that is not one. */
export function parseFeedCursor(text: string | null | undefined): Map<string, number> | undefined {
  if (!text || text.length > 4000) return undefined;
  const out = new Map<string, number>();
  for (const part of text.split(";")) {
    const at = part.lastIndexOf(":");
    if (at <= 0) return undefined;
    const source = part.slice(0, at);
    const pos = Number(part.slice(at + 1));
    if (!SOURCE_ID.test(source) || !Number.isSafeInteger(pos) || pos < 0) return undefined;
    out.set(source, pos);
  }
  return out.has("j") ? out : undefined;
}

// ── the journal: the attempts ────────────────────────────────────────────────

interface CheckFact {
  kind: string;
  passed: boolean;
  exit?: number;
  ms?: number;
  command?: string;
  outputRef?: string;
}

interface AttemptFact {
  node: string;
  attempt: number;
  enteredAt?: number;
  finishedAt?: number;
  status?: "passed" | "failed";
  outcome?: string;
  source?: string;
  reason?: string;
  summary?: string;
  command?: { passed: boolean; exit?: number; ms?: number; outputRef?: string };
  checks: CheckFact[];
  gateAt?: number;
  decision?: { at: number; decision: string; reason?: string; byAgent: boolean };
  firstSeq: number;
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const text = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;
const refOf = (v: unknown): string | undefined =>
  typeof v === "object" && v !== null ? text((v as Record<string, unknown>).ref) : undefined;

/** Every attempt of every step, in the order they were entered, as the journal tells it. */
function attemptsOf(journal: readonly JournalRecord[]): AttemptFact[] {
  const byKey = new Map<string, AttemptFact>();
  const order: AttemptFact[] = [];
  // The attempt a step is on now, for a record without one (`gate_decided`).
  const current = new Map<string, number>();
  for (const r of journal) {
    if (typeof r.node !== "string") continue;
    const n = num(r.attempt) ?? current.get(r.node);
    if (n === undefined) continue;
    const key = `${r.node}:${n}`;
    let a = byKey.get(key);
    if (!a) {
      a = { node: r.node, attempt: n, checks: [], firstSeq: r.seq };
      byKey.set(key, a);
      order.push(a);
    }
    switch (r.event) {
      case "node_entered":
        current.set(r.node, n);
        a.enteredAt ??= r.ts;
        break;
      case "agent_completed": {
        const said = text(r.summary);
        if (said) a.summary = said;
        break;
      }
      case "command_finished":
        a.command = {
          passed: r.passed === true,
          ...(num(r.exit) === undefined ? {} : { exit: num(r.exit) }),
          ...(num(r.duration_ms) === undefined ? {} : { ms: num(r.duration_ms) }),
          ...(refOf(r.output) === undefined ? {} : { outputRef: refOf(r.output) }),
        };
        break;
      case "check_finished":
        a.checks.push({
          kind: String(r.kind ?? "check"),
          passed: r.passed === true,
          ...(num(r.exit) === undefined ? {} : { exit: num(r.exit) }),
          ...(num(r.duration_ms) === undefined ? {} : { ms: num(r.duration_ms) }),
          ...(text(r.command) === undefined ? {} : { command: text(r.command) }),
          ...(refOf(r.output) === undefined ? {} : { outputRef: refOf(r.output) }),
        });
        break;
      case "gate_waiting":
        a.gateAt = r.ts;
        break;
      case "gate_decided":
        a.decision = {
          at: r.ts,
          decision: String(r.decision ?? ""),
          ...(text(r.reason) === undefined ? {} : { reason: text(r.reason) }),
          byAgent: r.decided_by === "agent",
        };
        break;
      case "node_finished":
        a.finishedAt = r.ts;
        a.status = r.status === "passed" ? "passed" : "failed";
        if (text(r.outcome)) a.outcome = text(r.outcome);
        if (text(r.source)) a.source = text(r.source);
        if (text(r.reason)) a.reason = text(r.reason);
        break;
    }
  }
  return order.filter((a) => a.enteredAt !== undefined);
}

/** The agent steps' windows: from entering an attempt to its end (or to now). */
interface Window {
  node: string;
  attempt: number;
  from: number;
  to: number;
}

function windowsOf(attempts: readonly AttemptFact[], kindOf: (slug: string) => string): Window[] {
  return attempts
    .filter((a) => kindOf(a.node) === "agent" && a.enteredAt !== undefined)
    .map((a) => ({
      node: a.node,
      attempt: a.attempt,
      from: a.enteredAt ?? 0,
      to: a.finishedAt ?? Number.POSITIVE_INFINITY,
    }));
}

/** The one agent step open at a moment; none when no step is, or several are (a fork: which one is not known). */
function stepAt(windows: readonly Window[], ts: number): Window | undefined {
  const open = windows.filter((w) => w.from <= ts && ts <= w.to);
  return open.length === 1 ? open[0] : undefined;
}

// ── the sessions: the feed ───────────────────────────────────────────────────

interface Translated {
  events: SourcedEvent[];
  turns: FeedTurn[];
  truncated: boolean;
  /** The message id a delta of this session goes under now (its open turn's, or the step's part of it). */
  liveMessage?: string;
  /** Which attempts this session's events were stamped with: `<node>:<attempt>`. */
  worked: Set<string>;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const TURN_STATUS = { ok: "completed", error: "failed", interrupted: "canceled" } as const;
const TURN_END = { ok: "completed", error: "failed", interrupted: "aborted" } as const;

/**
 * One session's events as feed events (the README's mapping). A step's turn is stamped with the step's run and
 * slug; when a turn goes on into another step (an agent that drives its run itself works several steps in one
 * turn), the step's part of it starts with a `turn.start` of its own, so the feed shows each step's block apart.
 */
function translateSession(
  runId: string,
  taskId: string | null,
  record: FeedRecord,
  index: number,
  events: readonly SessionEvent[],
  windows: readonly Window[],
): Translated {
  const out: SourcedEvent[] = [];
  const turns = new Map<number, FeedTurn & { parts: FeedTurn[] }>();
  const worked = new Set<string>();
  let truncated = false;
  let open:
    | { turn: number; base: string; msg: string; step?: Window; person: boolean; error?: string }
    | undefined;

  const emit = (
    e: SessionEvent,
    part: number,
    type: string,
    payload: Record<string, unknown>,
    step: Window | undefined,
  ) => {
    if (step) worked.add(`${step.node}:${step.attempt}`);
    out.push({
      source: record.id,
      pos: e.seq,
      event: {
        seq: feedSeq(e.ts, index, e.seq * 4 + part),
        ts: iso(e.ts),
        type,
        task_id: taskId,
        run_id: step ? runId : null,
        node_slug: step ? step.node : null,
        payload,
      },
    });
  };

  /** The step an event of the open turn belongs to; a new step's part of the turn starts here. */
  const stepFor = (e: SessionEvent): Window | undefined => {
    const now = stepAt(windows, e.ts);
    if (!open) return now;
    if (open.person) return now;
    if (now && (now.node !== open.step?.node || now.attempt !== open.step?.attempt)) {
      const msg = `${open.base}~${now.node}:${now.attempt}`;
      emit(e, 0, "turn.start", { turn_id: msg, message_id: msg, attempt: now.attempt }, now);
      const row = turns.get(open.turn);
      row?.parts.push({ id: msg, turn_index: 0, prompt: null, status: "running" });
      open.msg = msg;
      open.step = now;
    }
    // The agent's last words after it handed the step in are still of the step it worked in this turn.
    return now ?? open.step;
  };

  for (const e of events) {
    switch (e.type) {
      case "turn.started": {
        const base = `${record.id}:${e.turn}`;
        const person = e.origin === "person";
        const step = person ? undefined : stepAt(windows, e.ts);
        open = { turn: e.turn, base, msg: base, person, ...(step ? { step } : {}) };
        turns.set(e.turn, {
          id: base,
          turn_index: 0,
          prompt: null,
          status: "running",
          started_at: iso(e.ts),
          parts: [],
        });
        emit(
          e,
          1,
          "turn.start",
          { turn_id: base, message_id: base, ...(step ? { attempt: step.attempt } : {}) },
          step,
        );
        break;
      }
      case "message.person": {
        const row = turns.get(e.turn);
        if (row) row.prompt = e.text;
        break;
      }
      case "message.completed": {
        const step = stepFor(e);
        emit(e, 1, "message", { text: e.text, turn_id: open?.msg ?? "" }, step);
        break;
      }
      case "tool.started": {
        const step = stepFor(e);
        emit(
          e,
          1,
          "tool.call",
          { call_id: `${record.id}:${e.tool}`, tool: e.name, object: e.summary ?? "", input: "" },
          step,
        );
        break;
      }
      case "tool.completed": {
        const step = stepFor(e);
        emit(
          e,
          1,
          "tool.result",
          { call_id: `${record.id}:${e.tool}`, ok: e.ok, output: e.summary ?? "" },
          step,
        );
        break;
      }
      case "error":
        if (open) open.error = e.message;
        break;
      case "turn.completed": {
        const step = open && !open.person ? open.step : stepAt(windows, e.ts);
        const error = open?.error;
        emit(
          e,
          1,
          "turn.end",
          {
            turn_id: open?.base ?? `${record.id}:${e.turn}`,
            status: TURN_END[e.status],
            ...(e.status === "error" && error ? { error } : {}),
          },
          step,
        );
        if (e.tokens) {
          emit(
            e,
            2,
            "usage",
            {
              tokens_in: e.tokens.input + (e.tokens.cache_read ?? 0) + (e.tokens.cache_write ?? 0),
              tokens_out: e.tokens.output,
            },
            step,
          );
        }
        const row = turns.get(e.turn);
        if (row) {
          row.status = TURN_STATUS[e.status];
          if (e.status === "error" && error) row.error_message = error;
        }
        open = undefined;
        break;
      }
      case "log.truncated":
        truncated = true;
        break;
      default:
        // `message.delta`, `tool.output.delta` (live only), `permission.denied`, `usage.limits`, `session.*` and
        // `native` have no counterpart in the feed yet.
        break;
    }
  }

  const flat: FeedTurn[] = [];
  for (const { parts, ...row } of turns.values()) {
    // A turn left open by a session that is over will not be closed: it no longer runs.
    if (row.status === "running" && !record.live) row.status = "canceled";
    flat.push(row);
    for (const p of parts)
      flat.push({ ...p, status: row.status === "running" ? "running" : "completed" });
  }
  return {
    events: out,
    turns: flat,
    truncated,
    ...(open && record.live ? { liveMessage: open.msg } : {}),
    worked,
  };
}

/** The journal's account of the steps as `pipeline.step` events: a step entered, waiting, decided, closed. */
function journalEvents(
  runId: string,
  taskId: string | null,
  journal: readonly JournalRecord[],
): SourcedEvent[] {
  const out: SourcedEvent[] = [];
  const current = new Map<string, number>();
  for (const r of journal) {
    if (typeof r.node !== "string") continue;
    const attempt = num(r.attempt) ?? current.get(r.node);
    if (r.event === "node_entered" && attempt !== undefined) current.set(r.node, attempt);
    let status: string | undefined;
    if (r.event === "node_entered") status = "running";
    else if (r.event === "gate_waiting") status = "waiting";
    else if (r.event === "gate_decided")
      status = r.decision === "approved" ? "approved" : "rejected";
    else if (r.event === "node_finished") status = r.status === "passed" ? "passed" : "failed";
    if (status === undefined) continue;
    out.push({
      source: "j",
      pos: r.seq,
      event: {
        seq: feedSeq(r.ts, 0, r.seq),
        ts: iso(r.ts),
        type: "pipeline.step",
        task_id: taskId,
        run_id: runId,
        node_slug: r.node,
        payload: {
          run_id: runId,
          node_slug: r.node,
          status,
          ...(attempt === undefined ? {} : { attempt }),
        },
      },
    });
  }
  return out;
}

// ── the rail ────────────────────────────────────────────────────────────────

const TERMINAL_RUN = new Set(["completed", "failed", "canceled"]);
/** The most of a command's output a step shows: its tail. */
const OUTPUT_TAIL = 16 * 1024;

const tail = (s: string): string => (s.length > OUTPUT_TAIL ? s.slice(-OUTPUT_TAIL) : s);

function nodeType(kind: string): RunNode["type"] {
  if (kind === "human") return "human";
  if (kind === "command") return "check";
  return "agent";
}

/** The prompt of the gate that waits, as the engine rendered it for this run. */
function gatePrompts(next: NextStep | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (next && "waiting" in next && next.waiting.reason === "gate") {
    out.set(next.waiting.node_slug, next.waiting.prompt);
  }
  return out;
}

function specSnapshot(
  spec: PipelineSpec,
  prompts: ReadonlyMap<string, string>,
): RunDetail["spec_snapshot"] {
  return {
    name: spec.name,
    ...(spec.description === undefined ? {} : { description: spec.description }),
    nodes: spec.nodes.map((n): RunSpecNode => {
      const type = nodeType(n.kind);
      const prompt = prompts.get(n.slug) ?? text(n.params.prompt) ?? "";
      return {
        slug: n.slug,
        ...(n.name === undefined ? {} : { name: n.name }),
        type,
        ...(type === "human" ? { human: { roles: [], prompt } } : {}),
        ...(n.timeout === undefined ? {} : { timeout: { seconds: n.timeout } }),
      };
    }),
    // The graph: a gate shows the notes of the steps that lead into it (`RunStep.inputs`).
    edges: spec.edges.map((e) => ({
      from: e.from,
      to: e.to,
      when: e.when,
    })),
  };
}

interface HolderFacts {
  /** The session each attempt was worked in, by `<node>:<attempt>`. */
  worked: Map<string, FeedRecord>;
  records: readonly FeedRecord[];
}

/** Who held an agent's attempt: the session its feed events belong to, else the one that ran when it began. */
function agentHolder(a: AttemptFact, facts: HolderFacts): RunNodeHolder | null {
  const found =
    facts.worked.get(`${a.node}:${a.attempt}`) ??
    [...facts.records].reverse().find((r) => r.started <= (a.enteredAt ?? 0));
  return found ? { kind: "session", session_id: found.id, runner_name: found.name } : null;
}

function rowOf(
  a: AttemptFact,
  input: RunFeedInput,
  kind: string,
  superseded: boolean,
  facts: HolderFacts,
): RunNode {
  const type = nodeType(kind);
  const node = input.spec.nodes.find((n) => n.slug === a.node);
  const finished = a.finishedAt !== undefined;
  const runOver = TERMINAL_RUN.has(input.state.status);
  const paused = input.state.pauses.some((p) => p.node === a.node) && !superseded;
  const status: RunNode["status"] = finished
    ? a.status === "passed"
      ? "passed"
      : "failed"
    : runOver
      ? "canceled"
      : type === "human" && a.gateAt !== undefined
        ? "waiting"
        : paused
          ? "escalated"
          : "running";
  const outcome: RunNode["outcome"] =
    type === "human" && a.decision
      ? a.decision.decision === "approved"
        ? "approved"
        : "rejected"
      : finished
        ? a.status === "passed"
          ? "passed"
          : "failed"
        : null;

  const failed = finished && a.status === "failed";
  const why = failed
    ? {
        ...(a.source === undefined ? {} : { code: a.source }),
        ...(a.reason === undefined ? {} : { message: a.reason }),
      }
    : {};
  let output: Record<string, unknown> = {};
  const params: Array<{ key: string; value: string }> = [];
  if (type === "agent") {
    output = { ...(a.summary === undefined ? {} : { summary: a.summary }), ...why };
  } else if (type === "check") {
    const command = text(node?.params.command) ?? "";
    if (command) params.push({ key: "command", value: command });
    const kept = a.command?.outputRef ? input.outputs?.get(a.command.outputRef) : undefined;
    output = {
      ...(command ? { command } : {}),
      ...(a.command?.exit === undefined ? {} : { exit_code: a.command.exit }),
      ...(kept === undefined ? {} : { output: tail(kept) }),
      ...(a.command?.ms === undefined ? {} : { duration_ms: a.command.ms }),
      ...(a.command?.exit === undefined ? why : {}),
    };
  } else {
    const sent = input.sentBack?.get(`${a.node}:${a.attempt}`);
    output = {
      ...(a.decision?.reason ? { feedback: a.decision.reason } : {}),
      ...(sent === undefined || sent.length === 0 ? {} : { comments: sent }),
    };
  }
  // A gate the person sent back is closed by its decision, not by a retry: it reads "sent back", never "failed".
  if (failed && superseded && type !== "human") output.retried = true;

  const holder: RunNodeHolder | null =
    type === "human"
      ? {
          kind: "human",
          roles: [],
          decided_by: a.decision ? (a.decision.byAgent ? "agent" : "person") : null,
        }
      : type === "check"
        ? { kind: "platform" }
        : agentHolder(a, facts);

  const reported = input.report?.nodes
    .find((n) => n.node === a.node)
    ?.attempts.find((x) => x.attempt === a.attempt);
  const usage = reported?.usage;
  const checks = a.checks.length
    ? {
        passed: a.checks.filter((c) => c.passed).length,
        failed: a.checks.filter((c) => !c.passed).length,
        skipped: 0,
      }
    : null;
  const ended = a.finishedAt ?? a.decision?.at;
  const metrics: RunNode["metrics"] = {
    duration_ms:
      reported !== undefined
        ? Math.round(reported.seconds * 1000)
        : ended !== undefined && a.enteredAt !== undefined
          ? ended - a.enteredAt
          : null,
    tokens: usage ? usage.input + usage.output + usage.cache_read + usage.cache_write : null,
    cost_usd: usage?.usd ?? null,
    lines_added: null,
    lines_removed: null,
    checks,
  };
  const artifacts = (input.attachments ?? [])
    .filter((f) => f.node === a.node && f.attempt === a.attempt)
    .map((f) => ({ file_id: attachmentKey(f.name, f.version), name: f.name }));

  return {
    node_slug: a.node,
    type,
    status,
    outcome,
    attempt: a.attempt,
    output,
    ...(artifacts.length ? { artifacts } : {}),
    started_at: a.enteredAt === undefined ? null : iso(a.enteredAt),
    ended_at: a.finishedAt === undefined ? null : iso(a.finishedAt),
    decided_at: a.decision ? iso(a.decision.at) : null,
    holder,
    metrics,
    ...(params.length ? { params } : {}),
  };
}

/** An attachment not scanned for secrets (an image) says so wherever it is listed. */
function markUnscanned(view: RunView, attachments: readonly AttachmentInfo[]): RunView {
  const unscanned = new Set(
    attachments.filter((f) => !f.scanned).map((f) => attachmentKey(f.name, f.version)),
  );
  const version = new Map(
    attachments.map((f) => [attachmentKey(f.name, f.version), f.version] as const),
  );
  return {
    ...view,
    steps: view.steps.map((s) =>
      s.artifacts
        ? {
            ...s,
            artifacts: s.artifacts.map((x) => {
              const v = x.fileId === undefined ? undefined : version.get(x.fileId);
              const notes = [
                ...(v !== undefined && v > 1 ? [`v${v}`] : []),
                ...(x.fileId !== undefined && unscanned.has(x.fileId)
                  ? ["not scanned for secrets"]
                  : []),
              ];
              return notes.length ? { ...x, note: notes.join(" · ") } : x;
            }),
          }
        : s,
    ),
  };
}

/** The run's change windows in the contract's words; nothing where the run kept none. */
function feedChanges(found: RunChangeWindows | undefined): RunFeedChanges | undefined {
  if (found === undefined || (found.gates.length === 0 && found.attempts.length === 0)) {
    return undefined;
  }
  const one = (w: RunChangeWindows["gates"][number]): FeedChangeWindow => ({
    node_slug: w.node,
    attempt: w.attempt,
    ...(w.since ? { since: { node_slug: w.since.node, attempt: w.since.attempt } } : {}),
    ...(w.files ? { files: w.files.map((f) => ({ ...f })) } : {}),
    ...(w.unavailable === undefined ? {} : { unavailable: w.unavailable }),
    ...(w.note === undefined ? {} : { note: w.note }),
  });
  return { gates: found.gates.map(one), attempts: found.attempts.map(one) };
}

// ── the whole feed ──────────────────────────────────────────────────────────

/** The answer of the route and what the stream needs beside it, from what was read. */
export function buildRunFeed(input: RunFeedInput): RunFeedSnapshot {
  const { runId, state, spec, journal } = input;
  const taskId = state.taskKey ?? null;
  const kindOf = (slug: string) => spec.nodes.find((n) => n.slug === slug)?.kind ?? "";
  const attempts = attemptsOf(journal);
  const windows = windowsOf(attempts, kindOf);
  const records = [...input.records].sort((a, b) => a.record.started - b.record.started);

  const events: SourcedEvent[] = journalEvents(runId, taskId, journal);
  const turns: FeedTurn[] = [];
  const worked = new Map<string, FeedRecord>();
  const liveMessage = new Map<string, string>();
  let truncated = false;
  records.forEach(({ record, events: own }, i) => {
    const t = translateSession(runId, taskId, record, i + 1, own, windows);
    events.push(...t.events);
    turns.push(...t.turns);
    for (const key of t.worked) worked.set(key, record);
    if (t.liveMessage !== undefined) liveMessage.set(record.id, t.liveMessage);
    truncated ||= t.truncated;
  });
  events.sort((a, b) => a.event.seq - b.event.seq);
  turns.forEach((t, i) => {
    t.turn_index = i;
  });

  const positions = new Map<string, number>([["j", journal.at(-1)?.seq ?? 0]]);
  for (const { record, events: own } of records) positions.set(record.id, own.at(-1)?.seq ?? 0);

  const facts: HolderFacts = { worked, records: records.map((r) => r.record) };
  const latestAttempt = new Map<string, number>();
  for (const a of attempts) {
    latestAttempt.set(a.node, Math.max(latestAttempt.get(a.node) ?? 0, a.attempt));
  }
  const nodes = attempts.map((a) =>
    rowOf(a, input, kindOf(a.node), (latestAttempt.get(a.node) ?? 0) > a.attempt, facts),
  );
  const started = journal.find((r) => r.event === "run_started");
  const origin =
    typeof started?.origin === "object" && started.origin !== null
      ? (started.origin as Record<string, unknown>)
      : undefined;
  const detail: RunDetail = {
    id: runId,
    task_id: taskId ?? "",
    status: state.status,
    pipeline_slug: spec.name,
    spec_snapshot: specSnapshot(spec, gatePrompts(input.next)),
    started_at: iso(state.startedAt),
    ended_at: state.finishedAt === undefined ? null : iso(state.finishedAt),
    nodes,
    pipeline_version: null,
    started_by_name: text(origin?.by) ?? null,
    start_source: text(origin?.via) ?? null,
  };
  const latest = records.at(-1)?.record;
  const ctx = {
    sessionId: latest?.id ?? null,
    pipelineName: spec.name,
    projectKey: input.project,
    ...(state.taskKey === undefined ? {} : { taskKey: state.taskKey, taskRef: state.taskKey }),
    task: state.task,
  };
  const run = markAgentStopped(
    markUnscanned(detailToRunView(detail, ctx), input.attachments ?? []),
    input,
    records.at(-1),
  );
  const live = records.filter((r) => r.record.live).map((r) => r.record.id);
  const changes = feedChanges(input.changes);
  const answer: RunFeedAnswer = {
    ok: true,
    run,
    start: runStartCard(detail, ctx)?.info ?? null,
    events: events.map((e) => e.event),
    turns,
    cursor: formatFeedCursor(positions),
    ...(truncated ? { truncated: true } : {}),
    ...(changes ? { changes } : {}),
  };
  return {
    answer,
    events,
    positions,
    liveMessage,
    live,
    ended: TERMINAL_RUN.has(state.status) && live.length === 0,
  };
}

/**
 * Reads a run and its sessions and builds its feed; undefined for a run that is not there. The sessions are read
 * before the journal: every step an event of theirs was in is then in the journal read after.
 */
export async function loadRunFeed(
  deps: RunFeedDeps,
  runId: string,
  cache?: RunReadCache,
): Promise<RunFeedSnapshot | undefined> {
  const run = await deps.open(runId).catch(() => undefined);
  if (run === undefined) return undefined;
  const sessions = deps.sessions;
  const found = sessions ? await sessions.records(runId).catch(() => []) : [];
  const records = await Promise.all(
    found.map(async (record) => ({
      record,
      events: sessions ? await sessions.feed(record.id).catch(() => []) : [],
    })),
  );
  const state = await run.state();
  const kept = cache?.read;
  const read =
    kept !== undefined && kept.seq === state.seq && kept.status === state.status
      ? kept
      : await readRun(run, state);
  if (cache) cache.read = read;
  const { journal, spec, next, report, attachments, outputs, changes, sentBack } = read;
  return buildRunFeed({
    runId,
    project: deps.project,
    state,
    journal,
    spec,
    ...(next === undefined ? {} : { next }),
    ...(report === undefined ? {} : { report }),
    attachments,
    outputs,
    records,
    ...(changes === undefined ? {} : { changes }),
    ...(sentBack.size === 0 ? {} : { sentBack }),
    now: Date.now(),
  });
}

/**
 * What a stream keeps between its reads: the run's own records are read again only when its journal moved (every
 * step, decision, attachment and usage record is a journal record), the sessions' feeds at every read.
 */
export interface RunReadCache {
  read?: RunRead;
}

interface RunRead {
  seq: number;
  status: RunState["status"];
  journal: JournalRecord[];
  spec: PipelineSpec;
  next: NextStep | undefined;
  report: Pick<RunReport, "nodes"> | undefined;
  attachments: AttachmentInfo[];
  outputs: Map<string, string>;
  changes: RunChangeWindows | undefined;
  sentBack: Map<string, SentComment[]>;
}

/** The comments every gate of the run was sent back with: what the person asked of the next attempt. */
async function readSentBack(
  run: FeedRun,
  journal: readonly JournalRecord[],
): Promise<Map<string, SentComment[]>> {
  const out = new Map<string, SentComment[]>();
  if (!run.resultsOf) return out;
  const current = new Map<string, number>();
  const asked: { node: string; attempt: number }[] = [];
  for (const r of journal) {
    if (typeof r.node !== "string") continue;
    if (r.event === "node_entered" && typeof r.attempt === "number") current.set(r.node, r.attempt);
    if (r.event !== "gate_decided" || r.decision === "approved") continue;
    const attempt = num(r.attempt) ?? current.get(r.node);
    if (attempt !== undefined) asked.push({ node: r.node, attempt });
  }
  for (const { node, attempt } of asked) {
    const rows = (await run.resultsOf(node, attempt).catch(() => undefined))?.rows ?? [];
    const comments = rows.flatMap((row): SentComment[] =>
      typeof row.description === "string" && row.description !== ""
        ? [{ location: String(row.location ?? ""), description: row.description }]
        : [],
    );
    if (comments.length > 0) out.set(`${node}:${attempt}`, comments);
  }
  return out;
}

async function readRun(run: FeedRun, state: RunState): Promise<RunRead> {
  const [journal, spec, next, report, attachments, changes] = await Promise.all([
    run.journal(),
    run.currentSpec(state),
    run.inspect().catch(() => undefined),
    run.report?.().catch(() => undefined),
    readAttachments(run),
    run.changeWindows?.().catch(() => undefined),
  ]);
  const outputs = new Map<string, string>();
  if (run.keptOutput) {
    const refs = journal
      .filter((r) => r.event === "command_finished")
      .map((r) => refOf(r.output))
      .filter((ref): ref is string => ref !== undefined);
    for (const ref of new Set(refs)) {
      const kept = await run.keptOutput(ref).catch(() => undefined);
      if (kept !== undefined) outputs.set(ref, kept);
    }
  }
  const sentBack = await readSentBack(run, journal);
  return {
    seq: state.seq,
    status: state.status,
    sentBack,
    journal,
    spec,
    next,
    report,
    attachments,
    outputs,
    changes,
  };
}

/** Every version of every attachment of the run. */
async function readAttachments(run: FeedRun): Promise<AttachmentInfo[]> {
  if (!run.listAttachments) return [];
  try {
    const latest = await run.listAttachments();
    const all = await Promise.all(latest.map((f) => run.listAttachments?.({ name: f.name }) ?? []));
    return all.flat();
  } catch {
    return [];
  }
}

// ── the stream ──────────────────────────────────────────────────────────────

export interface RunFeedStream {
  onFrame(listener: (frame: RunFeedStreamEvent) => void): void;
  onEnd(listener: () => void): void;
  close(): void;
}

export interface RunFeedStreamOptions {
  /** How often the run and its sessions are read again. */
  pollMs?: number;
}

/** Whether an event is past where a client was. */
const after = (e: SourcedEvent, positions: ReadonlyMap<string, number>): boolean =>
  e.pos > (positions.get(e.source) ?? 0);

/**
 * The stream of a run's feed (`RunFeedStreamEvent`): `run` and `turns` first, then every event past the cursor, then
 * what changes, read again every `pollMs`; the deltas of a running session as they come. A cursor that is not one of
 * this feed (cut, of another run, not a cursor) is answered with `reset`, and the stream goes on from now. Ends with
 * `end` when the run is over and no session of it runs. Undefined for a run that is not there.
 */
export async function openRunFeedStream(
  deps: RunFeedDeps,
  runId: string,
  from: string | undefined,
  options: RunFeedStreamOptions = {},
): Promise<RunFeedStream | undefined> {
  const pollMs = options.pollMs ?? 1_000;
  const cache: RunReadCache = {};
  const first = await loadRunFeed(deps, runId, cache);
  if (first === undefined) return undefined;
  const frames: ((frame: RunFeedStreamEvent) => void)[] = [];
  const enders: (() => void)[] = [];
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const subs = new Map<string, { close(): void }>();
  let last = first;
  let lastRun = "";
  let lastTurns = "";

  const send = (frame: RunFeedStreamEvent) => {
    if (!closed) for (const l of frames) l(frame);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    for (const s of subs.values()) s.close();
    subs.clear();
  };
  const finish = () => {
    if (closed) return;
    send({ event: "end", data: { status: last.answer.run.status } });
    close();
    for (const e of enders) e();
  };

  // Where the client was. A cursor naming a session this run never had is of another feed.
  let sent = new Map<string, number>();
  let reset = false;
  if (from !== undefined) {
    const parsed = parseFeedCursor(from);
    const known = parsed && [...parsed.keys()].every((k) => k === "j" || first.positions.has(k));
    if (parsed && known) sent = parsed;
    else {
      reset = true;
      sent = new Map(first.positions);
    }
  }

  const publish = (snap: RunFeedSnapshot) => {
    last = snap;
    const run = JSON.stringify(snap.answer.run);
    if (run !== lastRun) {
      lastRun = run;
      send({ event: "run", data: snap.answer.run });
    }
    const turns = JSON.stringify(snap.answer.turns);
    if (turns !== lastTurns) {
      lastTurns = turns;
      send({ event: "turns", data: { turns: snap.answer.turns } });
    }
    const fresh = snap.events.filter((e) => after(e, sent));
    if (fresh.length > 0) {
      for (const e of fresh) sent.set(e.source, Math.max(sent.get(e.source) ?? 0, e.pos));
      for (const [source, pos] of snap.positions) {
        sent.set(source, Math.max(sent.get(source) ?? 0, pos));
      }
      send({
        event: "events",
        id: formatFeedCursor(sent),
        data: { events: fresh.map((e) => e.event) },
      });
    }
  };

  /** The deltas of each running session; a session that stopped running is let go. */
  const follow = async (snap: RunFeedSnapshot) => {
    const subscribe = deps.sessions?.subscribe;
    if (subscribe === undefined) return;
    for (const [id, sub] of subs) {
      if (!snap.live.includes(id)) {
        sub.close();
        subs.delete(id);
      }
    }
    for (const id of snap.live) {
      if (subs.has(id) || closed) continue;
      try {
        const sub = await subscribe(id, snap.positions.get(id) ?? 0);
        if (closed) {
          sub.close();
          return;
        }
        subs.set(id, sub);
        sub.onEvent((event) => {
          if (event.type !== "message.delta" || event.text === "") return;
          const messageId = last.liveMessage.get(id) ?? `${id}:${event.turn}`;
          send({ event: "delta", data: { messageId, text: event.text } });
        });
        sub.onEnd(() => {
          subs.delete(id);
        });
      } catch {
        // The session stopped since it was read: its events come from its feed at the next read.
      }
    }
  };

  const tick = async () => {
    timer = undefined;
    if (closed) return;
    try {
      const snap = await loadRunFeed(deps, runId, cache);
      if (closed) return;
      if (snap === undefined) {
        finish();
        return;
      }
      if (snap.answer.truncated && !last.answer.truncated) {
        send({ event: "reset", data: {} });
      }
      publish(snap);
      if (snap.ended) {
        finish();
        return;
      }
      await follow(snap);
    } catch {
      // A read that failed is tried again at the next tick.
    }
    if (!closed) timer = setTimeout(() => void tick(), pollMs);
  };

  // The first frames go once the caller has taken its listeners.
  setTimeout(() => {
    if (closed) return;
    if (reset) send({ event: "reset", data: {} });
    publish(first);
    if (first.ended) {
      finish();
      return;
    }
    void follow(first).then(() => {
      if (!closed) timer = setTimeout(() => void tick(), pollMs);
    });
  }, 0);

  return {
    onFrame: (listener) => void frames.push(listener),
    onEnd: (listener) => void enders.push(listener),
    close,
  };
}
