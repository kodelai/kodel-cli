/**
 * The feed of an agent's session: a reducer that keeps the raw events, and a builder that makes the lines a person
 * reads from them.
 *
 * The events are the truth, with the session's turns beside them (a person's messages live in the turns, and
 * `turn.start` carries only `message_id`, the turn's id). The reducer keeps the events without repeats (a first read
 * and a stream may send the same one: they are told apart by `seq`), and the builder makes the whole view again each
 * time: a session has thousands of events, not millions, and a rebuild is simpler than incremental edits.
 */
import {
  type ActionClass,
  type Approval,
  baseEntry,
  type FeedEntry,
  type FeedEntryBody,
  type FeedPermission,
  type Offer,
} from "./feed-entry";
import type { StepEventRef } from "./run-detail";

/** One event of the feed. `payload` is the agent's event whole; `run_id` and `node_slug` stamp a step's turn. */
export interface FeedEvent {
  seq: number;
  ts: string;
  type: string;
  task_id: string | null;
  run_id: string | null;
  node_slug: string | null;
  payload: Record<string, unknown>;
}

/** A turn of the session (a person's message). */
export interface FeedTurn {
  id: string;
  turn_index: number;
  prompt: string | null;
  status: string;
  sent_at?: string | null;
  started_at?: string | null;
  error_message?: string | null;
}

export interface FeedState {
  /** The raw events by ascending `seq`, without repeats. */
  events: FeedEvent[];
  lastSeq: number;
  /** The live text of an answer by message id (deltas: never stored). */
  live: Record<string, string>;
}

export const EMPTY_FEED: FeedState = { events: [], lastSeq: -1, live: {} };

export type FeedAction =
  | { type: "events"; events: FeedEvent[] }
  | { type: "delta"; messageId: string; text: string }
  | { type: "reset" };

export function feedReducer(state: FeedState, action: FeedAction): FeedState {
  switch (action.type) {
    case "reset":
      return EMPTY_FEED;
    case "delta": {
      if (!action.messageId || !action.text) return state;
      return {
        ...state,
        live: {
          ...state.live,
          [action.messageId]: (state.live[action.messageId] ?? "") + action.text,
        },
      };
    }
    case "events": {
      // The fast path is the live stream: events come one at a time and newer than all. Without it each event
      // would cost a set over the whole history and a sort, quadratic over a long session.
      let events: FeedEvent[];
      const incoming = action.events.filter((e) => Number.isFinite(e.seq));
      let prev = state.lastSeq;
      const inOrder = incoming.every((e) => {
        const ok = e.seq > prev;
        prev = e.seq;
        return ok;
      });
      if (inOrder) {
        if (incoming.length === 0) return state;
        events = [...state.events, ...incoming];
      } else {
        // A batch may repeat a seq of its own as well as one already kept.
        const known = new Set(state.events.map((e) => e.seq));
        const fresh = incoming.filter((e) => {
          if (known.has(e.seq)) return false;
          known.add(e.seq);
          return true;
        });
        if (fresh.length === 0) return state;
        events = [...state.events, ...fresh].sort((a, b) => a.seq - b.seq);
      }
      // The final answer of a turn, or its end, puts out the live text of that message.
      const live = dropClosed(state.live, events, state.events, incoming);
      const last = events[events.length - 1];
      return { events, lastSeq: last ? last.seq : state.lastSeq, live };
    }
  }
}

const messageIdOf = (e: FeedEvent): string | null =>
  typeof e.payload.message_id === "string" ? e.payload.message_id : null;

const turnIdOf = (e: FeedEvent): string | null =>
  typeof e.payload.turn_id === "string" && e.payload.turn_id !== "" ? e.payload.turn_id : null;

/**
 * Only what the incoming events closed is put out: the model's next step in the same turn streams text under the
 * same message id again, and must stay until its own `message`. Closing a message for good on its first answer lost
 * that text on the next unrelated event.
 *
 * A `message` closes the turn it names (`turn_id`), or, with none, the turn it lies in, between `turn.start` and
 * `turn.end`: once the committed text came, the streamed copy is not needed (a turn that stood, waiting for an
 * approval or a long tool, would otherwise show the reply twice). A `turn.end` names the base turn and closes it with
 * every step part of it (`<base>~<node>:<attempt>`), which may never have got a message of its own. A subagent's
 * events (`parent_id`) do not count.
 */
function dropClosed(
  live: Record<string, string>,
  all: FeedEvent[],
  prev: FeedEvent[],
  incoming: FeedEvent[],
): Record<string, string> {
  if (Object.keys(live).length === 0) return live;
  const byTurn = new Map<string, string>();
  for (const e of all) {
    const turn = turnIdOf(e);
    const msg = messageIdOf(e);
    if (e.type === "turn.start" && turn && msg) byTurn.set(turn, msg);
  }
  let open: string | null = null;
  for (let i = prev.length - 1; i >= 0; i--) {
    const e = prev[i];
    if (!e || e.type === "turn.end") break;
    if (e.type === "turn.start") {
      open = messageIdOf(e);
      break;
    }
  }
  const closed = new Set<string>();
  const closedTurns: string[] = [];
  for (const e of [...incoming].sort((a, b) => a.seq - b.seq)) {
    const turn = turnIdOf(e);
    if (e.type === "turn.start") open = messageIdOf(e);
    else if (e.type === "turn.end") {
      if (turn) {
        closed.add(byTurn.get(turn) ?? turn);
        closedTurns.push(turn);
      } else if (open) closed.add(open);
      open = null;
    } else if (e.type === "message" && !e.payload.parent_id) {
      if (turn) closed.add(byTurn.get(turn) ?? turn);
      else if (open) closed.add(open);
    }
  }
  for (const base of closedTurns) {
    const part = `${base}~`;
    for (const [turn, msg] of byTurn) if (turn.startsWith(part)) closed.add(msg);
    for (const id of Object.keys(live)) if (id.startsWith(part)) closed.add(id);
  }
  if (closed.size === 0) return live;
  return Object.fromEntries(Object.entries(live).filter(([id]) => !closed.has(id)));
}

// The builder: events to lines.

export interface FeedView {
  entries: FeedEntry[];
  /** By the entry id of the request. */
  approvals: Record<string, Approval>;
  offers: Record<string, Offer>;
  /** The content of actions by entry id: the events carry it. */
  bodies: Record<string, FeedEntryBody>;
  /** Messages waiting for their turn (not started). */
  queued: Array<{ id: string; text: string }>;
  tokens: number;
  /**
   * How much context is taken now (not spent over the session): the input and the answer of the last top-level
   * model step, which is where the next call starts; after a compaction, the size of the compacted conversation.
   * `window` is the model's window from the `usage` event, null when the event has none.
   */
  context: { tokens: number; window: number | null } | null;
  /** How many events changed the session's rules: a client reads the rules again when it changes. */
  ruleEvents: number;
  /** `pipeline_step` entries by entry id: which step of which run (to merge with a run's cards). */
  steps: Record<string, StepEventRef>;
  /** The instructions of pipeline steps by `<run>:<node>`, one per attempt: not a person's messages. */
  stepPrompts: Record<string, string[]>;
  /** The lines of step turns: `<run>:<node>` to one list per attempt of this session, in order. */
  stepLogs: Record<string, FeedEntry[][]>;
  /** The message id of a step's turn to where its live text goes (`stepLogs[key][idx]`). */
  stepByMessage: Record<string, { key: string; idx: number }>;
  /**
   * Entries of the first turn of a step's attempt. With a delegate that is the delegate's work, and later turns
   * with the same message are the orchestrator's check: a step's panel tells the two logs apart by this.
   */
  stepLeadEntries: Record<string, true>;
  /** Subagents by entry id: their own log, numbers and result. */
  subagents: Record<string, SubagentView>;
}

/** The work of a subagent, built from the session's events that carry its `parent_id`. */
export interface SubagentView {
  title: string;
  /** `step`: the host started it for a step with `context: subagent`; `delegated`: the agent did, with `task`. */
  origin: "step" | "delegated";
  /** The step it did (`origin: step`), so a closed step shows as one card and not beside a subagent panel. */
  runId?: string | null;
  node?: string | null;
  status: "running" | "passed" | "failed";
  durationMs?: number;
  tokens: number;
  summary?: string;
  params: Array<{ key: string; value: string }>;
  /** Its log; empty for older events with no `parent_id`. */
  log: FeedEntry[];
  bodies: Record<string, FeedEntryBody>;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Tools whose object is a file. */
const FILE_TOOLS = new Set(["read", "write", "edit"]);

/** States of a turn after which it no longer runs. */
const TERMINAL_TURN = new Set(["failed", "completed", "done", "canceled", "cancelled"]);

function approvalStatus(decision: string): Approval["status"] {
  if (decision === "deny") return "denied";
  if (decision === "aborted") return "aborted";
  return "approved";
}

/** A rule from an event; anything not of its shape is none (a client must not fail on a foreign payload). */
function ruleOf(v: unknown): FeedPermission["rule"] | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  return typeof r.tool === "string" && typeof r.class === "string" && typeof r.detail === "string"
    ? { tool: r.tool, class: r.class, detail: r.detail }
    : undefined;
}

function permissionOf(
  decision: string,
  extra: Omit<FeedPermission, "status" | "rule"> & { rule?: FeedPermission["rule"] | undefined },
): FeedPermission {
  const status: FeedPermission["status"] =
    decision === "deny" ? "denied" : decision === "aborted" ? "aborted" : "allowed";
  const out: FeedPermission = { status };
  if (extra.via) out.via = extra.via;
  if (extra.policy) out.policy = extra.policy;
  if (extra.rule) out.rule = extra.rule;
  if (extra.always) out.always = true;
  if (extra.note) out.note = extra.note;
  return out;
}

/**
 * The host's message that a step closed (`Step "X" closed: …`). Older runs also carry the result of a check in the
 * same form (`Check "X" passed|failed. …`).
 */
const STEP_CLOSED_RE =
  /^(?:Step ".*" (?:closed: |could not be closed: )|Check ".*" (?:passed|failed)\. |Check ".*" could not be closed: )/;

type SubagentStart = {
  entry: FeedEntry;
  actions: number;
  description: string;
  start: FeedEvent;
  origin: SubagentView["origin"];
};

type OpenTurn = { msg: string; end: number; tools: FeedEntry[]; approvals: string[] };

export interface BuildOptions {
  /**
   * Put the lines of a step's turns (events stamped with `run_id` and `node_slug`) into `stepLogs`, not into the
   * main feed: the step's block shows them. Nested builds (a subagent) turn it off: they need a flat feed.
   */
  groupSteps?: boolean;
}

export function buildFeedView(
  state: FeedState,
  turns: readonly FeedTurn[],
  opts: BuildOptions = {},
): FeedView {
  const groupSteps = opts.groupSteps !== false;
  const promptById = new Map(turns.map((t) => [t.id, t.prompt ?? ""]));
  const started = new Set<string>();
  const entries: FeedEntry[] = [];
  const approvals: Record<string, Approval> = {};
  const approvalEntry = new Map<string, string>();
  const offers: Record<string, Offer> = {};
  const bodies: Record<string, FeedEntryBody> = {};
  const toolEntry = new Map<string, FeedEntry>();
  // The input of edits by call id: a request for approval has only a summary, the diff comes with the `tool.call`
  // (before it). Taken before the subagent filter, so a subagent's approvals show the edit too.
  const fileInputs = new Map<string, { input: string; truncated: boolean }>();
  const subagentEntry = new Map<string, SubagentStart>();
  // A `task` call of this level that has not started its subagent yet: the next `subagent.start` is its.
  let pendingDelegate = false;
  const subagentEnd = new Map<string, FeedEvent>();
  const childEvents = new Map<string, FeedEvent[]>();
  const steps: FeedView["steps"] = {};
  const stepPrompts: FeedView["stepPrompts"] = {};
  const entryStep = new Map<string, { key: string; idx: number }>();
  const chunkOf = new Map<string, number>();
  // The attempt of the step each step's latest turn was of, where the source says it.
  const attemptOf = new Map<string, number>();
  // The turn within a step's attempt: 0 is the first; the same message again is the next.
  const turnInChunk = new Map<string, number>();
  const stepLeadEntries: FeedView["stepLeadEntries"] = {};
  const stepByMessage: FeedView["stepByMessage"] = {};
  let currentPrompt = "";
  let tokens = 0;
  let context: FeedView["context"] = null as FeedView["context"];
  let ruleEvents = 0;
  // A turn started in the feed and not closed in it. The source closes such turns itself (a lost runner, a restart)
  // and writes the outcome only into the turn: it is checked against the turns after the pass.
  const openTurns: OpenTurn[] = [];
  let current: OpenTurn | null = null;

  for (let i = 0; i < state.events.length; i++) {
    const e = state.events[i];
    if (!e) continue;
    const p = e.payload;
    const parent = str(p.parent_id);
    const id = `ev-${e.seq}`;
    const stepKey =
      groupSteps && e.run_id && e.node_slug && e.type !== "pipeline.step"
        ? `${e.run_id}:${e.node_slug}`
        : null;
    const before = entries.length;
    if (e.type === "tool.call" && (p.tool === "edit" || p.tool === "write")) {
      fileInputs.set(str(p.call_id), { input: str(p.input), truncated: p.truncated === true });
    }

    // A subagent's actions live inside its line: the feed shows only a count.
    const sub = parent ? subagentEntry.get(parent) : undefined;
    if (sub) {
      const list = childEvents.get(parent) ?? [];
      list.push(e);
      childEvents.set(parent, list);
      if (e.type === "tool.call") {
        sub.actions += 1;
        continue;
      }
    }
    if (parent && e.type !== "approval.request" && e.type !== "approval.resolved") continue;

    switch (e.type) {
      case "turn.start": {
        pendingDelegate = false;
        const msg = str(p.message_id);
        if (!msg) break;
        // A second turn with the same message: the step was handed back to the agent. The same attempt, not a new
        // message: drawn as a mark, not a second prompt.
        const repeat = started.has(msg);
        started.add(msg);
        // One list of lines per attempt of a step: a later turn of the same attempt (a message, the engine going on
        // after its background work) adds to it. A source that does not say the attempt gets a list per message.
        const attempt = typeof p.attempt === "number" ? p.attempt : undefined;
        const sameAttempt =
          stepKey !== null && attempt !== undefined && attemptOf.get(stepKey) === attempt;
        if (stepKey && attempt !== undefined) attemptOf.set(stepKey, attempt);
        if (stepKey && !repeat && !sameAttempt)
          chunkOf.set(stepKey, (chunkOf.get(stepKey) ?? -1) + 1);
        const again = repeat || sameAttempt;
        if (stepKey) turnInChunk.set(stepKey, again ? (turnInChunk.get(stepKey) ?? 0) + 1 : 0);
        if (stepKey) {
          stepByMessage[msg] = { key: stepKey, idx: Math.max(0, chunkOf.get(stepKey) ?? 0) };
        }
        if (current) current.end = entries.length;
        current = { msg, end: -1, tools: [], approvals: [] };
        openTurns.push(current);
        currentPrompt = promptById.get(msg) ?? "";
        // A step's instruction is not a person's message (the node's author and the platform wrote it): it goes
        // to `stepPrompts`, and the step's panel shows it.
        if (e.run_id && e.node_slug && !again) {
          const key = `${e.run_id}:${e.node_slug}`;
          stepPrompts[key] ??= [];
          stepPrompts[key].push(currentPrompt);
        } else if (currentPrompt && !(e.run_id && e.node_slug)) {
          entries.push({
            ...baseEntry(id, "prompt", e.ts),
            text: currentPrompt,
            ...(repeat ? { repeat: true } : {}),
          });
        }
        break;
      }
      case "message": {
        // The host's message that a step closed is not the agent's answer: it stays a line of that step's log, not
        // a reply in the main feed.
        const prev = state.events[i - 1];
        const text = str(p.text);
        if (prev?.type === "pipeline.step" && STEP_CLOSED_RE.test(text)) {
          const entry = baseEntry(id, "pipeline_step", e.ts);
          entry.title = text.match(/^(?:Step|Check) "(.*?)" /)?.[1] ?? "";
          entry.decision = str(prev.payload.status) || "passed";
          entry.has_body = true;
          bodies[id] = { title: "step", input: "", output: text };
          entries.push(entry);
          const runId = str(prev.payload.run_id) || prev.run_id || "";
          const node = str(prev.payload.node_slug) || prev.node_slug || "";
          if (groupSteps && runId && node) {
            const key = `${runId}:${node}`;
            entryStep.set(id, { key, idx: Math.max(0, chunkOf.get(key) ?? 0) });
          }
          break;
        }
        entries.push({ ...baseEntry(id, "response", e.ts), text });
        break;
      }
      case "reasoning": {
        const entry = baseEntry(id, "reasoning", e.ts);
        entry.duration_ms = num(p.duration_ms);
        entry.has_body = true;
        bodies[id] = { title: "reasoning", input: "", output: str(p.text) };
        entries.push(entry);
        break;
      }
      case "tool.call": {
        const tool = str(p.tool);
        if (tool === "task") pendingDelegate = true;
        // An MCP tool's `object` is often empty or repeats the name: the label comes from the input then.
        const object = str(p.object) || previewFromInput(str(p.input));
        const entry = baseEntry(id, "tool_call", e.ts);
        entry.title = tool;
        entry.tool_name = tool;
        if (FILE_TOOLS.has(tool)) entry.file_path = object;
        else entry.preview = object;
        entry.has_body = true;
        // No result yet: the action may wait for approval, so "done" would be untrue.
        entry.pending = true;
        bodies[id] = { title: tool, input: str(p.input), output: "" };
        toolEntry.set(str(p.call_id), entry);
        current?.tools.push(entry);
        entries.push(entry);
        break;
      }
      case "tool.result": {
        const entry = toolEntry.get(str(p.call_id));
        if (!entry) break;
        delete entry.pending;
        const exit = typeof p.exit === "number" ? p.exit : null;
        if (p.ok === false || (exit !== null && exit !== 0)) entry.status = "error";
        const diff = p.diffstat as { added?: number; removed?: number } | undefined;
        if (diff) {
          entry.lines_added = num(diff.added);
          entry.lines_removed = num(diff.removed);
          entry.edit = true;
        }
        entry.duration_ms = num(p.duration_ms);
        const body = bodies[entry.id] ?? { title: entry.tool_name, input: "", output: "" };
        bodies[entry.id] = { ...body, output: str(p.output) };
        break;
      }
      case "file.change": {
        const target = toolEntry.get(str(p.call_id));
        const kind = str(p.kind);
        if (target && (kind === "create" || kind === "modify" || kind === "delete")) {
          target.change_kind = kind;
        }
        break;
      }
      case "approval.request": {
        const aid = str(p.approval_id);
        approvals[id] = {
          id: aid,
          callId: str(p.call_id),
          actionClass: (str(p.class) || "exec") as ActionClass,
          tool: str(p.tool),
          summary: str(p.summary),
          status: "pending",
          ...fileInputs.get(str(p.call_id)),
        };
        approvalEntry.set(aid, id);
        current?.approvals.push(id);
        // The waiting state lives on the call's own line.
        const waiting = toolEntry.get(str(p.call_id));
        if (waiting) waiting.permission = { status: "pending", via: "user" };
        break;
      }
      case "approval.rule.revoked":
        ruleEvents += 1;
        break;
      case "approval.resolved": {
        const eid = approvalEntry.get(str(p.approval_id));
        const a = eid ? approvals[eid] : undefined;
        const decision = str(p.decision);
        if (decision === "approve_always" && ruleOf(p.rule)) ruleEvents += 1;
        if (eid && a) {
          const note = str(p.note);
          approvals[eid] = {
            ...a,
            status: approvalStatus(decision),
            ...(note ? { note } : {}),
            decidedAt: e.ts,
          };
          const target = toolEntry.get(a.callId ?? str(p.call_id));
          if (target) {
            target.permission = permissionOf(decision, {
              via: "user",
              note,
              rule: ruleOf(p.rule),
              always: decision === "approve_always",
            });
          }
        } else {
          // Decided by a policy or a rule: no request went to a person, only the call id links it.
          const target = toolEntry.get(str(p.call_id));
          const policy = str(p.policy);
          if (target) {
            target.permission = permissionOf(decision, {
              via: p.via === "rule" ? "rule" : p.via === "user" ? "user" : "policy",
              ...(policy ? { policy } : {}),
              rule: ruleOf(p.rule),
            });
          }
        }
        break;
      }
      case "task.offer":
        offers[id] = {
          id: str(p.offer_id),
          prefillTitle: (currentPrompt.split("\n")[0] ?? "").slice(0, 200),
        };
        entries.push(baseEntry(id, "task_offer", e.ts));
        break;
      case "subagent.start": {
        const entry = baseEntry(id, "subagent", e.ts);
        const description = str(p.description);
        entry.title = description;
        const origin = pendingDelegate ? "delegated" : "step";
        pendingDelegate = false;
        subagentEntry.set(str(p.subagent_id), { entry, actions: 0, description, start: e, origin });
        entries.push(entry);
        break;
      }
      case "subagent.end": {
        const s = subagentEntry.get(str(p.subagent_id));
        if (!s) break;
        subagentEnd.set(str(p.subagent_id), e);
        if (p.status === "failed") s.entry.status = "error";
        const summary = str(p.summary);
        if (summary) {
          s.entry.has_body = true;
          bodies[s.entry.id] = { title: "subagent", input: s.description, output: summary };
        }
        break;
      }
      case "pipeline.step": {
        const entry = baseEntry(id, "pipeline_step", e.ts);
        // The status as a machine word in `decision`: a client translates it.
        entry.title = str(p.node_slug);
        entry.decision = str(p.status);
        steps[id] = {
          runId: e.run_id ?? (str(p.run_id) || null),
          node: str(p.node_slug) || e.node_slug || "",
          attempt: typeof p.attempt === "number" ? p.attempt : null,
        };
        entries.push(entry);
        break;
      }
      case "turn.end":
        // The turn closed: a call with no result (interrupted, refused) no longer runs.
        for (const t of toolEntry.values()) delete t.pending;
        if (current) openTurns.splice(openTurns.indexOf(current), 1);
        current = null;
        if (p.status === "failed") {
          const entry = baseEntry(id, "turn_failed", e.ts);
          entry.status = "error";
          entry.preview = str(p.error) || str(p.error_code);
          if (str(p.error_code)) entry.error_code = str(p.error_code);
          entries.push(entry);
        }
        // Stopped by a person: a quiet mark, not an error, or the message would hang as if lost.
        if (p.status === "aborted") {
          const entry = baseEntry(id, "turn_failed", e.ts);
          entry.decision = "aborted";
          entries.push(entry);
        }
        break;
      case "usage":
        tokens += num(p.tokens_in) + num(p.tokens_out);
        context = {
          tokens: num(p.tokens_in) + num(p.tokens_out),
          window: num(p.context_window) || context?.window || null,
        };
        break;
      case "context.compacted":
        // The conversation was compacted: until the model's next step, this much is taken.
        context = { tokens: num(p.after_tokens), window: context?.window ?? null };
        break;
      default:
        break;
    }
    if (stepKey) {
      const idx = Math.max(0, chunkOf.get(stepKey) ?? 0);
      const lead = (turnInChunk.get(stepKey) ?? 0) === 0;
      for (const en of entries.slice(before)) {
        entryStep.set(en.id, { key: stepKey, idx });
        if (lead) stepLeadEntries[en.id] = true;
      }
    }
  }

  // A turn the source closed without an event: its calls no longer run, its open approvals have nobody to decide
  // them (the source put them out), and the reason is in the turn. Else the screen would show "running" forever.
  const turnById = new Map(turns.map((t) => [t.id, t]));
  for (const ot of [...openTurns].reverse()) {
    const row = turnById.get(ot.msg);
    if (!row || !TERMINAL_TURN.has(row.status)) continue;
    for (const t of ot.tools) delete t.pending;
    for (const eid of ot.approvals) {
      const a = approvals[eid];
      if (a?.status === "pending") {
        approvals[eid] = { ...a, status: "aborted" };
        const target = a.callId ? toolEntry.get(a.callId) : undefined;
        if (target) target.permission = { status: "aborted", via: "user" };
      }
    }
    if (row.status === "failed") {
      const at = ot.end >= 0 ? ot.end : entries.length;
      const entry = baseEntry(`turn-failed-${ot.msg}`, "turn_failed", entries[at - 1]?.at ?? "");
      entry.status = "error";
      entry.preview = row.error_message ?? "";
      entries.splice(at, 0, entry);
      const tag = stepByMessage[ot.msg];
      if (groupSteps && tag) entryStep.set(entry.id, tag);
    }
  }

  // The count of a subagent's actions goes into its label.
  const subagents: FeedView["subagents"] = {};
  for (const [subId, s] of subagentEntry) {
    s.entry.title = s.actions > 0 ? `${s.description} · ${s.actions}` : s.description;
    subagents[s.entry.id] = subagentView(
      s.description,
      s.origin,
      s.start,
      subagentEnd.get(subId),
      childEvents.get(subId) ?? [],
    );
  }

  // A message sent and not started is already part of the conversation; only those waiting for the agent queue.
  for (const t of turns) {
    if (t.status === "sent" && !started.has(t.id) && t.prompt) {
      entries.push({
        ...baseEntry(`turn-${t.id}`, "prompt", t.sent_at ?? new Date().toISOString()),
        text: t.prompt,
      });
    }
  }

  // The live text of an open turn comes last (deltas, not an answer yet).
  entries.push(...liveEntries(state.live));

  const stepLogs: FeedView["stepLogs"] = {};
  let mainEntries = entries;
  if (groupSteps && (entryStep.size > 0 || Object.keys(stepByMessage).length > 0)) {
    mainEntries = [];
    for (const en of entries) {
      const tag =
        entryStep.get(en.id) ??
        (en.id.startsWith("live-") ? stepByMessage[en.id.slice("live-".length)] : undefined);
      if (!tag) mainEntries.push(en);
      else pushChunk(stepLogs, tag, en);
    }
  }

  const queued = turns
    .filter((t) => !started.has(t.id) && t.status === "queued")
    .map((t) => ({ id: t.id, text: t.prompt ?? "" }))
    .filter((q) => q.text);

  return {
    entries: mainEntries,
    approvals,
    offers,
    bodies,
    queued,
    tokens,
    context,
    ruleEvents,
    steps,
    stepPrompts,
    stepLogs,
    stepByMessage,
    stepLeadEntries,
    subagents,
  };
}

function pushChunk(
  logs: FeedView["stepLogs"],
  tag: { key: string; idx: number },
  entry: FeedEntry,
): void {
  logs[tag.key] ??= [];
  const chunks = logs[tag.key] as FeedEntry[][];
  chunks[tag.idx] ??= [];
  (chunks[tag.idx] as FeedEntry[]).push(entry);
}

/** A subagent's panel: its log is its own events built by the same builder, its numbers from its `usage`. */
function subagentView(
  title: string,
  origin: SubagentView["origin"],
  start: FeedEvent,
  end: FeedEvent | undefined,
  children: FeedEvent[],
): SubagentView {
  const own = children.map((c) => ({ ...c, payload: { ...c.payload, parent_id: undefined } }));
  const last = own[own.length - 1];
  const inner = last
    ? buildFeedView({ events: own, lastSeq: last.seq, live: {} }, [], { groupSteps: false })
    : null;
  const sp = start.payload;
  const params: SubagentView["params"] = [];
  if (str(sp.model)) params.push({ key: "model", value: str(sp.model) });
  if (Array.isArray(sp.tools) && sp.tools.length) {
    params.push({ key: "tools", value: sp.tools.map(String).join(", ") });
  }
  const startedMs = Date.parse(start.ts);
  const endedMs = end ? Date.parse(end.ts) : Number.NaN;
  const summary = end ? str(end.payload.summary) : "";
  const view: SubagentView = {
    title,
    origin,
    status: !end ? "running" : end.payload.status === "failed" ? "failed" : "passed",
    tokens: inner?.tokens ?? 0,
    params,
    log: inner?.entries ?? [],
    bodies: inner?.bodies ?? {},
  };
  if (origin === "step") {
    view.runId = start.run_id;
    view.node = start.node_slug;
  }
  if (Number.isFinite(startedMs) && Number.isFinite(endedMs)) view.durationMs = endedMs - startedMs;
  if (summary) view.summary = summary;
  return view;
}

const INPUT_KEYS = [
  "path",
  "file_path",
  "file",
  "command",
  "query",
  "pattern",
  "name",
  "key",
  "task_id",
  "task",
  "id",
  "project",
  "url",
];

const firstLine = (s: string): string => s.trim().split("\n")[0] ?? "";

/** A short label of a call from its JSON input: the first meaningful string field. */
export function previewFromInput(input: string): string {
  if (!input) return "";
  try {
    const v = JSON.parse(input) as unknown;
    if (!v || typeof v !== "object") return "";
    const rec = v as Record<string, unknown>;
    for (const k of INPUT_KEYS) {
      const x = rec[k];
      if (typeof x === "string" && x.trim()) return firstLine(x).slice(0, 120);
    }
    for (const x of Object.values(rec)) {
      if (typeof x === "string" && x.trim() && x.length <= 120) return firstLine(x);
    }
  } catch {
    // A cut JSON: no label.
  }
  return "";
}

/** The live text of open turns as answer lines at the end of the feed. */
export function liveEntries(live: Record<string, string>): FeedEntry[] {
  const out: FeedEntry[] = [];
  for (const [msg, text] of Object.entries(live)) {
    if (!text) continue;
    out.push({
      ...baseEntry(`live-${msg}`, "response", new Date().toISOString()),
      text,
      streaming: true,
    });
  }
  return out;
}

/**
 * A cache of the view: the history is built again only when the events or the turns change (by reference); a delta
 * of text (dozens a second) only adds live lines to the history already built. `build` is a parameter so a test can
 * count the builds.
 */
export function createFeedViewCache(
  build: typeof buildFeedView = buildFeedView,
): (state: FeedState, turns: readonly FeedTurn[]) => FeedView {
  let events: FeedEvent[] | null = null;
  let turnsRef: readonly FeedTurn[] | null = null;
  let base: FeedView | null = null;
  let live: Record<string, string> | null = null;
  let view: FeedView | null = null;
  return (state, turns) => {
    if (!base || state.events !== events || turns !== turnsRef) {
      base = build({ ...state, live: {} }, turns);
      events = state.events;
      turnsRef = turns;
      view = null;
    }
    if (view && state.live === live) return view;
    const extra = liveEntries(state.live);
    if (!extra.length) view = base;
    else {
      // The live text of a step's turn goes into the step's block, the rest at the end of the feed.
      const main: FeedEntry[] = [];
      const logs = { ...base.stepLogs };
      for (const en of extra) {
        const t = base.stepByMessage[en.id.slice("live-".length)];
        if (!t) {
          main.push(en);
          continue;
        }
        const chunks = [...(logs[t.key] ?? [])];
        chunks[t.idx] = [...(chunks[t.idx] ?? []), en];
        logs[t.key] = chunks;
      }
      view = { ...base, entries: [...base.entries, ...main], stepLogs: logs };
    }
    live = state.live;
    return view;
  };
}
