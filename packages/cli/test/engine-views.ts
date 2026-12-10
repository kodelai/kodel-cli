/**
 * What a person and a manager are shown of a recorded engine stream (`fixtures/engine-streams/`): the stream is
 * played through the engine's reader, its events are stamped into a session's feed by the holder's rules, and that
 * feed goes through every view that reads it — the run's feed and the card of its step, the chat of a session, the
 * manager's lines and turn state, and the rule of an agent that stopped. The result is a short text, kept beside the
 * recording (`<scenario>.views.txt`), so a new version of an engine, or a change of a reader or a view, shows as a
 * diff of what people see.
 */
import type { NextStep, RunState, SessionEvent } from "@kodel-ai/pipeline-core";
import { sessionEventLine, sessionTurnState } from "@kodel-ai/pipeline-core";
import { AGENT_STOPPED_MS, idleSinceOf } from "@kodel-ai/pipeline-core/serve";
import {
  buildFeedView,
  EMPTY_FEED,
  type FeedEntry,
  feedActionsOfAnswer,
  feedReducer,
} from "@kodel-ai/run-feed";
import { chatReduce, EMPTY_CHAT } from "../../ui/src/chat-model";
import { cardLog, cardMeta } from "../../ui/src/task-feed-model";
import type { StreamReplay } from "../src/claude-sdk";
import { buildRunFeed } from "../src/web/run-feed";

const RUN = "r_0000000000_0000";
const SESSION = "a_000000001_fake";
const T0 = Date.UTC(2026, 0, 1, 10, 0, 0);
/** Every stamped event is one second after the one before: the views read order and gaps, never the clock. */
const STEP_MS = 1_000;

/** A line kodel wrote that gives the engine a new message (a turn of the holder), by engine. */
const STARTS_TURN: Readonly<Record<string, (sent: Record<string, unknown>) => boolean>> = {
  claude: (sent) => sent.type === "user",
  codex: (sent) => sent.method === "turn/start",
  opencode: (sent) =>
    sent.method === "POST" && typeof sent.path === "string" && /\/prompt(_async)?$/.test(sent.path),
};

const sentOf = (line: string): Record<string, unknown> | undefined => {
  if (!line.includes('"kodel_sent"')) return undefined;
  try {
    const parsed = JSON.parse(line) as { kodel_sent?: unknown };
    const sent = parsed.kodel_sent;
    return typeof sent === "object" && sent !== null && !Array.isArray(sent)
      ? (sent as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The session's feed the holder would write for a recording: a turn begins where kodel gave the engine a message
 * and none runs, or where the engine says it begins one while none runs (claude after its background work); the
 * engine's events go into the turn that runs, or the last one; an engine's turn end with no turn running is dropped,
 * and so is the end of work that never ran in the background, as the holder drops them. Deltas are left out: the
 * views take the finished text.
 */
export function stampedSession(
  engine: string,
  text: string,
  replay: (text: string) => StreamReplay,
): SessionEvent[] {
  const starts = STARTS_TURN[engine];
  if (starts === undefined) throw new Error(`no rule for the turns of ${engine}`);
  const lines = text.split("\n");
  const events = replay(text).events;
  // Where each turn begins: how many events the reader released before kodel's message.
  const begins: number[] = [];
  lines.forEach((line, i) => {
    const sent = sentOf(line);
    if (sent !== undefined && starts(sent)) {
      begins.push(replay(lines.slice(0, i).join("\n")).events.length);
    }
  });
  const out: SessionEvent[] = [];
  let seq = 0;
  let turn = 0;
  let inTurn = false;
  const push = (body: Record<string, unknown>) => {
    seq++;
    out.push({ v: 2, id: `e${seq}`, seq, ts: T0 + seq * STEP_MS, ...body } as SessionEvent);
  };
  const open = new Set<string>();
  const begin = (origin?: "engine") => {
    turn++;
    inTurn = true;
    push({ type: "turn.started", turn, origin: origin ?? (turn === 1 ? "start" : "wake") });
  };
  events.forEach((event, i) => {
    for (const at of begins) if (at === i && !inTurn) begin();
    switch (event.type) {
      case "message.delta":
      case "tool.output.delta":
        return;
      case "turn.completed":
        if (!inTurn) return;
        inTurn = false;
        push({ ...event, turn });
        return;
      case "turn.begun":
        if (turn > 0 && !inTurn) begin("engine");
        return;
      case "task.started":
        open.add(event.task);
        push({ ...event });
        return;
      case "task.completed":
        if (open.delete(event.task)) push({ ...event });
        return;
      case "usage.limits":
      case "error":
        push({ ...event });
        return;
      default:
        push({ ...event, turn });
    }
  });
  for (const at of begins) if (at >= events.length && !inTurn) begin();
  return out;
}

const SPEC = {
  version: "1",
  name: "engine-views",
  entry: "work",
  nodes: [
    {
      slug: "work",
      kind: "agent",
      max_consecutive_failures: 3,
      max_attempts: 10,
      on_fail: "failed",
      checks: [],
      params: { prompt: "Do the work." },
    },
  ],
  edges: [],
};

const STATE = {
  v: 3,
  runId: RUN,
  epoch: 1,
  task: "engine views",
  specHash: "h",
  status: "running",
  startedAt: T0 - 2_000,
  nodes: { work: { slug: "work", status: "running", outcome: null, attempt: 1 } },
  active: [{ node: "work", attempt: 1, phase: "agent" }],
  trail: ["work"],
  pauses: [],
  nextVisitId: 1,
  seq: 2,
} as unknown as RunState;

const journalRecord = (event: string, seq: number, ts: number, more: object = {}) => ({
  v: 3 as const,
  id: "00000000-0000-7000-8000-000000000000",
  epoch: 1,
  seq,
  ts,
  event,
  ...more,
});

const JOURNAL = [
  journalRecord("run_started", 1, T0 - 2_000),
  journalRecord("node_entered", 2, T0 - 1_000, { node: "work", attempt: 1 }),
];

const one = (text: string | undefined, cap = 72): string => {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > cap ? `${flat.slice(0, cap - 1)}…` : flat;
};

const entryLine = (e: FeedEntry): string => {
  const what =
    e.kind === "tool_call"
      ? `${e.tool_name}${e.status === "error" ? " (error)" : ""}${e.pending ? " (pending)" : ""}`
      : one(e.text ?? e.title ?? e.preview);
  return `${e.kind}: ${what}`;
};

/** Every view of one recording as text: what the snapshot keeps. */
export function viewsText(events: readonly SessionEvent[]): string {
  const last = events.at(-1)?.ts ?? T0;
  const out: string[] = [];

  // The run's feed, read after the agent has been quiet past the grace of a stop.
  const feed = (now: number) =>
    buildRunFeed({
      runId: RUN,
      project: "p",
      state: STATE,
      journal: JOURNAL as never,
      spec: SPEC as never,
      next: { node: { slug: "work", attempt: 1 } } as unknown as NextStep,
      records: [
        {
          record: { id: SESSION, name: `kw-${RUN}`, started: T0 - 1_500, live: true },
          events,
        },
      ],
      now,
    }).answer;
  const answer = feed(last + AGENT_STOPPED_MS + STEP_MS);
  const view = buildFeedView(
    feedActionsOfAnswer(answer).reduce(feedReducer, EMPTY_FEED),
    answer.turns,
  );
  out.push("## task feed: the step's card");
  for (const step of answer.run.steps) {
    out.push(`step ${step.slug}#${step.attempt} ${step.status}`);
    for (const meta of cardMeta(step, last + AGENT_STOPPED_MS + STEP_MS)) {
      // The clock in a card is the reader's local time: masked, so the snapshot holds in every time zone.
      out.push(`  meta: ${meta.text.replace(/\b\d\d:\d\d\b/g, "hh:mm")}`);
    }
    for (const e of cardLog(answer.run, view, step)) out.push(`  ${entryLine(e)}`);
  }
  if (view.entries.length > 0) {
    out.push("## task feed: outside the step");
    for (const e of view.entries) out.push(`  ${entryLine(e)}`);
  }
  out.push(`turns: ${answer.turns.map((t) => t.status).join(", ") || "none"}`);

  out.push("## session chat");
  const chat = events.reduce(chatReduce, EMPTY_CHAT);
  for (const line of chat.lines) {
    out.push(`  ${line.kind}${line.ok === false ? " (failed)" : ""}: ${one(line.text)}`);
  }
  out.push(`working: ${chat.working}`);
  if (chat.limits) out.push(`limits: ${chat.limits.map((l) => l.name).join(", ")}`);

  out.push("## manager");
  for (const e of events) {
    const line = sessionEventLine(e);
    if (line) out.push(`  ${line.kind}: ${one(line.text)}`);
  }
  const state = sessionTurnState(events);
  out.push(`turn state: ${state.phase} (turn ${state.turn})`);
  const idle = idleSinceOf(events);
  out.push(`idle since: ${idle === undefined ? "no" : `event ${(idle - T0) / STEP_MS}`}`);
  // What a turn cost changes with every recording and says nothing of what a person is shown: masked.
  return `${out.join("\n").replace(/\$\d+(?:\.\d+)?/g, "$n")}\n`;
}
