/**
 * A run whose agent stopped (the person's ask: "the run must go to waiting for me"): its step is open for the agent,
 * the agent's sdk session is alive and ended its turn after the step was entered, and nobody woke it. After a short
 * grace the list of runs, the inbox and the board say it waits for the person; a turn that ended before the step was
 * entered (the hand-in of the step before, the stop at a gate) or a turn that still goes never does.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sessionAgents } from "@kodel-ai/local";
import type { Session } from "@kodel-ai/node-client";
import { waitsForPerson } from "@kodel-ai/node-client";
import {
  agentFacts,
  type JournalRecord,
  type NextStep,
  type RunState,
  type SessionEvent,
  type SessionListEntry,
} from "@kodel-ai/pipeline-core";
import {
  AGENT_STOPPED_MS,
  agentStoppedAt,
  idleSinceOf,
  type ServeRunView,
  type ServeWorkerView,
  stepEnteredAt,
} from "@kodel-ai/pipeline-core/serve";
import { agentStoppedText, cardNote } from "../../ui/src/board-model";
import { inboxKindOf } from "../../ui/src/cards-model";
import { cardMeta, idleAgentStep } from "../../ui/src/task-feed-model";
import type { RunAgents } from "../src/agent-exited";
import { loadSessions, type SessionSource } from "../src/tui/load";
import { buildRunFeed } from "../src/web/run-feed";
import type { WorkerStatus } from "../src/worker-launcher";

const RUN = "r_0mwwhh8jl_8hsz";
const NOW = 10_000_000;
const ENTERED = NOW - 60_000;

const record = (event: string, seq: number, ts: number, more: object = {}): JournalRecord => ({
  v: 3,
  id: "00000000-0000-7000-8000-000000000000",
  epoch: 1,
  seq,
  ts,
  event,
  ...more,
});
const journal = [
  record("run_started", 1, NOW - 120_000),
  record("node_entered", 2, ENTERED, { node: "plan", attempt: 2 }),
];

let seq = 0;
const turn = (type: "turn.started" | "turn.completed", n: number, ts: number): SessionEvent =>
  ({
    v: 2,
    id: `e${++seq}`,
    seq,
    ts,
    type,
    turn: n,
    ...(type === "turn.completed" ? { status: "ok" } : { origin: "message" }),
  }) as unknown as SessionEvent;

describe("agent stopped: the rule", () => {
  test("agent_stopped_a_turn_that_ended_after_the_step_and_stays_idle_past_the_grace", () => {
    const events = [
      turn("turn.started", 1, ENTERED + 1_000),
      turn("turn.completed", 1, NOW - 30_000),
    ];
    expect(idleSinceOf(events)).toBe(NOW - 30_000);
    expect(stepEnteredAt(journal)).toBe(ENTERED);
    expect(
      agentStoppedAt({ live: true, idleSince: NOW - 30_000, enteredAt: ENTERED, now: NOW }),
    ).toBe(NOW - 30_000);
  });

  test("agent_stopped_never_while_a_turn_goes_within_the_grace_or_from_the_step_before", () => {
    // A turn goes: not idle.
    expect(
      idleSinceOf([turn("turn.completed", 1, NOW - 40_000), turn("turn.started", 2, NOW - 30_000)]),
    ).toBeUndefined();
    // The hand-over between steps, the wake after a decision: within the grace.
    const fresh = NOW - (AGENT_STOPPED_MS - 1_000);
    expect(agentStoppedAt({ live: true, idleSince: fresh, enteredAt: ENTERED, now: NOW })).toBe(
      undefined,
    );
    // The turn that handed in the step before, or stopped at the gate before: not this step's.
    expect(
      agentStoppedAt({ live: true, idleSince: ENTERED - 1, enteredAt: ENTERED, now: NOW }),
    ).toBeUndefined();
    // An agent that is not alive is the other rule's (`agentExited`).
    expect(
      agentStoppedAt({ live: false, idleSince: NOW - 30_000, enteredAt: ENTERED, now: NOW }),
    ).toBeUndefined();
  });
});

// ── the inbox ────────────────────────────────────────────────────────────────

const serveWorker = (over: Partial<ServeWorkerView> = {}): ServeWorkerView => ({
  id: "a_000000001_fake",
  name: `kw-${RUN}`,
  state: "running",
  label: "running",
  started: NOW - 120_000,
  resumed: [],
  resumes: 0,
  terminal: true,
  ...over,
});
const serveRun = (over: Partial<ServeRunView> = {}): ServeRunView => ({
  runId: RUN,
  status: "running",
  canNote: true,
  waitsForPerson: false,
  noted: [],
  agentStep: true,
  enteredAt: ENTERED,
  worker: serveWorker({ idleSince: NOW - 30_000 }),
  ...over,
});
const facts = (run: ServeRunView) =>
  agentFacts([{ run, pipeline: "dev", step: { node_slug: "plan", attempt: 2 } }], {
    sha256: (text: string) => createHash("sha256").update(text, "utf8").digest("hex"),
    now: NOW,
    stalledAfterS: 0,
    processesVisible: true,
  }).facts;

describe("agent stopped: the inbox", () => {
  test("agent_stopped_the_inbox_lists_it_as_not_moving_with_why_agent_stopped", () => {
    const found = facts(serveRun());
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: "worker_not_moving",
      why: "agent_stopped",
      run_id: RUN,
      node_slug: "plan",
      seconds: 30,
    });
  });

  test("agent_stopped_the_inbox_says_nothing_while_the_engine_works_or_a_turn_goes", () => {
    // The engine runs a check (the run's answer is `running`): the agent waits for it, rightly.
    expect(facts(serveRun({ agentStep: false }))).toEqual([]);
    expect(facts(serveRun({ worker: serveWorker() }))).toEqual([]);
    expect(facts(serveRun({ enteredAt: NOW - 10_000 }))).toEqual([]);
  });
});

// ── the list of runs and the board ───────────────────────────────────────────

const state = {
  v: 3,
  runId: RUN,
  epoch: 1,
  task: "add a flag",
  specHash: "h",
  status: "running",
  startedAt: NOW - 120_000,
  nodes: { plan: { slug: "plan", status: "running", outcome: null, attempt: 2 } },
  active: [{ node: "plan", attempt: 2, phase: "agent" }],
  trail: ["plan"],
  pauses: [],
  nextVisitId: 1,
  seq: 2,
} as unknown as RunState;

function source(next: NextStep): SessionSource {
  return {
    runSummaries: async () => [
      {
        meta: { runId: RUN, pipeline: "dev", task: "add a flag", createdAt: NOW - 120_000 },
        state,
      },
    ],
    open: async () => ({
      integrityStatus: async () => "ok",
      sealStatus: async () => "sealed",
      inspect: async () => next,
      journal: async () => journal,
    }),
    pipelineProposals: async () => [],
  };
}

const live: WorkerStatus = {
  id: "a_000000001_fake",
  name: `kw-${RUN}`,
  state: "running",
  label: "running",
  started: NOW - 120_000,
  resumed: [],
  resumes: 0,
  mode: "sdk",
  staysAtWait: true,
  engine: "claude",
};
const agents = (idleSince: number | undefined): RunAgents => ({
  statuses: async () => new Map([[RUN, live]]),
  lastError: async () => undefined,
  idleSince: async () => idleSince,
});

describe("agent stopped: the list of runs", () => {
  test("agent_stopped_a_running_run_whose_agent_ended_its_turn_waits_for_the_person", async () => {
    const node = { node: {} } as unknown as NextStep;
    const { sessions } = await loadSessions(source(node), NOW, agents(NOW - 30_000));
    const s = sessions[0] as Session;
    expect(s.status).toBe("running");
    expect(s.agentStopped).toEqual({ agent: `kw-${RUN}`, at: NOW - 30_000 });
    expect(waitsForPerson(s)).toBe(true);
    expect(agentStoppedText(s)).toMatch(/^waiting for you · the agent stopped \(\d\d:\d\d\)$/);
    expect(cardNote({ kind: "run", project: "p", run: s, column: "waiting" })).toBe(
      agentStoppedText(s),
    );
  });

  test("agent_stopped_not_while_the_engine_works_or_a_turn_goes", async () => {
    const running = { running: {} } as unknown as NextStep;
    expect(
      (await loadSessions(source(running), NOW, agents(NOW - 30_000))).sessions[0]?.agentStopped,
    ).toBeUndefined();
    const node = { node: {} } as unknown as NextStep;
    expect(
      (await loadSessions(source(node), NOW, agents(undefined))).sessions[0]?.agentStopped,
    ).toBeUndefined();
  });
});

// ── the run's feed ───────────────────────────────────────────────────────────

describe("agent stopped: the run's feed", () => {
  const spec = {
    version: "1",
    name: "dev",
    entry: "plan",
    nodes: [
      {
        slug: "plan",
        kind: "agent",
        max_consecutive_failures: 3,
        max_attempts: 10,
        on_fail: "failed",
        checks: [],
        params: { prompt: "Plan it." },
      },
    ],
    edges: [],
  };
  const feed = (now: number, events: SessionEvent[]) =>
    buildRunFeed({
      runId: RUN,
      project: "p",
      state,
      journal: [...journal, record("step_served", 3, ENTERED + 500, { node: "plan", attempt: 2 })],
      spec: spec as never,
      next: { node: {} } as unknown as NextStep,
      records: [
        {
          record: { id: "a_000000001_fake", name: `kw-${RUN}`, started: NOW - 120_000, live: true },
          events,
        },
      ],
      now,
    }).answer.run;

  test("agent_stopped_the_open_step_is_marked_and_reads_waiting_for_you", () => {
    const events = [
      turn("turn.started", 1, ENTERED + 1_000),
      turn("turn.completed", 1, NOW - 30_000),
    ];
    const run = feed(NOW, events);
    const step = idleAgentStep(run);
    expect(step?.slug).toBe("plan");
    expect(step?.agentStopped).toBe(new Date(NOW - 30_000).toISOString());
    expect(cardMeta(step as NonNullable<typeof step>, NOW)[0]?.text).toMatch(
      /^Waiting for you · the agent stopped \(\d\d:\d\d\)$/,
    );
    // Within the grace the step still runs.
    expect(idleAgentStep(feed(NOW - 20_000, events))).toBeNull();
  });
});

describe("agent stopped: what the watch reads of a session", () => {
  test("agent_stopped_a_live_sdk_session_says_when_its_last_turn_ended", async () => {
    const entry = {
      id: "a_000000001_fake",
      name: `kw-${RUN}`,
      mode: "sdk",
      status: { state: "running" },
    } as SessionListEntry;
    const read: string[] = [];
    const agents = sessionAgents({
      sessions: {
        list: async () => [entry],
        feed: async (id) => {
          read.push(id);
          return [
            turn("turn.started", 1, ENTERED + 1_000),
            turn("turn.completed", 1, NOW - 30_000),
          ];
        },
      },
      runOf: () => RUN,
      statusOf: () => serveWorker(),
    });
    const { workers } = await agents.statuses([RUN]);
    expect(workers.get(RUN)?.idleSince).toBe(NOW - 30_000);
    expect(read).toEqual(["a_000000001_fake"]);
    // An inbox row of it is worded as waiting, not as an agent that does not move.
    expect(inboxKindOf("worker_not_moving", "agent_stopped")).toMatchObject({ tone: "waiting" });
    expect(inboxKindOf("worker_not_moving", "since_decision").label).toBe("Agent not moving");
  });
});
