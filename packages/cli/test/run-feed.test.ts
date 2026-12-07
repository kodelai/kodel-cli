/**
 * One run's feed as the node serves it (`@kodel-ai/run-feed`, `contract.ts`): the rail read from the run's journal,
 * report, attachments and kept outputs; the events of every agent session of the run merged in time order with the
 * node's own unique `seq`; the stream that resumes from a cursor exactly; and the project's redaction over all of it.
 * Built from fixture records: no run is started and no session is held.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AttachmentInfo,
  type JournalRecord,
  type NextStep,
  type NodeSpec,
  type PipelineSpec,
  type RunReport,
  type RunState,
  redactText,
  type SessionEvent,
} from "@kodel-ai/pipeline-core";
import {
  buildFeedView,
  EMPTY_FEED,
  type FeedEvent,
  feedActionOf,
  feedActionsOfAnswer,
  feedReducer,
  type RunFeedAnswer,
  type RunFeedStreamEvent,
} from "@kodel-ai/run-feed";
import { agentStateWord, railOf, systemLines } from "../../ui/src/task-feed-model";
import { attachmentKey } from "../src/tui/attachments";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebApi } from "../src/web/handler";
import {
  buildRunFeed,
  type FeedRecord,
  type FeedRun,
  loadRunFeed,
  openRunFeedStream,
  parseFeedCursor,
  type RunFeedDeps,
  type RunFeedInput,
  type RunFeedStream,
} from "../src/web/run-feed";
import { startWebServer } from "../src/web/server";
import { at, sourceOf } from "./web-source";

const RUN = "r_0mwwhh8jl_8hsz";
const A = "s-0mwwhh8jl-0001";
const B = "s-0mwwhh8jl-0002";
const T0 = Date.UTC(2026, 10, 1, 10, 0, 0);
const SECRET = "sk-ant-abcdefghijklmnopqrstuvwxyz0123";
const HOST = "127.0.0.1:4317";

// ── fixtures ────────────────────────────────────────────────────────────────

const node = (slug: string, kind: string, params: Record<string, unknown> = {}): NodeSpec => ({
  slug,
  kind,
  max_consecutive_failures: 3,
  max_attempts: 10,
  on_fail: "failed",
  checks: [],
  params,
});

const SPEC: PipelineSpec = {
  version: "1",
  name: "feature",
  description: "Plan, gate, implement, test.",
  entry: "plan",
  nodes: [
    node("plan", "agent", { prompt: "Write a plan." }),
    node("plan-approval", "human", { prompt: "Review the plan." }),
    node("implement", "agent", { prompt: "Implement it." }),
    node("test", "command", { command: "bun test" }),
  ],
  edges: [
    { from: "plan", to: "plan-approval", when: "passed" },
    { from: "plan-approval", to: "implement", when: "approved" },
    { from: "implement", to: "test", when: "passed" },
    { from: "test", to: "implement", when: "failed" },
  ],
};

/** A journal written in order: `seq` counts, `at` is milliseconds after T0. */
function journalOf(rows: [number, string, Record<string, unknown>][]): JournalRecord[] {
  return rows.map(([atMs, event, fields], i) => ({
    v: 3,
    id: randomUUID(),
    epoch: 1,
    seq: i + 1,
    ts: T0 + atMs,
    event,
    ...fields,
  }));
}

const OUTPUT_REF = "artifacts/test-1-command.txt";

/** plan → gate → implement, test failed, implement again, test passed. */
const JOURNAL_ROWS: [number, string, Record<string, unknown>][] = [
  [
    0,
    "run_started",
    { run: RUN, task: "Add a flag", task_key: "KOD-7", origin: { by: "person", via: "web" } },
  ],
  [1_000, "node_entered", { node: "plan", attempt: 1 }],
  [60_000, "agent_completed", { node: "plan", attempt: 1, summary: "Plan written." }],
  [61_000, "node_finished", { node: "plan", attempt: 1, outcome: "passed", status: "passed" }],
  [62_000, "node_entered", { node: "plan-approval", attempt: 1 }],
  [62_000, "gate_waiting", { node: "plan-approval", attempt: 1 }],
  [300_000, "gate_decided", { node: "plan-approval", decision: "approved", reason: "Looks good" }],
  [
    300_000,
    "node_finished",
    { node: "plan-approval", attempt: 1, outcome: "approved", status: "passed" },
  ],
  [301_000, "node_entered", { node: "implement", attempt: 1 }],
  [400_000, "agent_completed", { node: "implement", attempt: 1, summary: "Implemented." }],
  [
    401_000,
    "node_finished",
    { node: "implement", attempt: 1, outcome: "passed", status: "passed" },
  ],
  [402_000, "node_entered", { node: "test", attempt: 1 }],
  [
    410_000,
    "command_finished",
    {
      node: "test",
      attempt: 1,
      passed: false,
      exit: 1,
      duration_ms: 8_000,
      output: { ref: OUTPUT_REF, bytes: 30, truncated: false },
      reason: "exit 1",
    },
  ],
  [
    410_000,
    "node_finished",
    {
      node: "test",
      attempt: 1,
      outcome: "failed",
      status: "failed",
      source: "command",
      reason: "exit 1",
    },
  ],
  [411_000, "node_entered", { node: "implement", attempt: 2, rework: true }],
  [500_000, "agent_completed", { node: "implement", attempt: 2, summary: "Fixed the test." }],
  [
    501_000,
    "node_finished",
    { node: "implement", attempt: 2, outcome: "passed", status: "passed" },
  ],
  [502_000, "node_entered", { node: "test", attempt: 2 }],
  [
    510_000,
    "command_finished",
    { node: "test", attempt: 2, passed: true, exit: 0, duration_ms: 7_000 },
  ],
  [510_000, "node_finished", { node: "test", attempt: 2, outcome: "passed", status: "passed" }],
  [511_000, "run_finished", { status: "completed" }],
];

const stateOf = (over: Partial<RunState> = {}): RunState =>
  ({
    v: 3,
    runId: RUN,
    epoch: 1,
    task: "Add a flag",
    taskKey: "KOD-7",
    specHash: "h",
    status: "completed",
    startedAt: T0,
    finishedAt: T0 + 511_000,
    nodes: {},
    active: [],
    trail: [],
    pauses: [],
    nextVisitId: 1,
    seq: JOURNAL_ROWS.length,
    ...over,
  }) as RunState;

/** A session event: `seq` counts within the session, `at` is milliseconds after T0. */
function sessionOf(rows: [number, Record<string, unknown>][]): SessionEvent[] {
  return rows.map(
    ([atMs, body], i) =>
      ({ v: 2, id: randomUUID(), seq: i + 1, ts: T0 + atMs, ...body }) as SessionEvent,
  );
}

const TOKENS = { input: 1_000, output: 200, cache_read: 300 };

/** The first session: one turn that starts before the plan is entered, then works it. */
const A_EVENTS: [number, Record<string, unknown>][] = [
  [700, { type: "turn.started", turn: 1, origin: "start" }],
  [800, { type: "tool.started", turn: 1, tool: "t1", name: "pipeline_next_step" }],
  [900, { type: "tool.completed", turn: 1, tool: "t1", ok: true }],
  [30_000, { type: "message.completed", turn: 1, text: "I will write the plan." }],
  [
    40_000,
    { type: "tool.started", turn: 1, tool: "t2", name: "write", summary: "docs/plans/x.md" },
  ],
  [41_000, { type: "tool.completed", turn: 1, tool: "t2", ok: true }],
  [61_500, { type: "message.completed", turn: 1, text: "The plan is handed in." }],
  [62_000, { type: "turn.completed", turn: 1, status: "ok", tokens: TOKENS }],
];

/** The resume after the gate: a step per turn (the host drives it), and a person's message between. */
const B_EVENTS: [number, Record<string, unknown>][] = [
  [301_500, { type: "turn.started", turn: 1, origin: "wake" }],
  [
    350_000,
    { type: "message.completed", turn: 1, text: `Using the token ${SECRET} from the fixture.` },
  ],
  [401_500, { type: "turn.completed", turn: 1, status: "ok" }],
  [405_000, { type: "turn.started", turn: 2, origin: "person" }],
  [405_000, { type: "message.person", turn: 2, text: "Run the tests too." }],
  [406_000, { type: "message.completed", turn: 2, text: "They run now." }],
  [406_500, { type: "turn.completed", turn: 2, status: "ok" }],
  [411_500, { type: "turn.started", turn: 3, origin: "wake" }],
  [450_000, { type: "message.completed", turn: 3, text: "Fixed." }],
  [501_500, { type: "turn.completed", turn: 3, status: "ok", tokens: TOKENS }],
];

const recordA = (over: Partial<FeedRecord> = {}): FeedRecord => ({
  id: A,
  name: `kw-${RUN}`,
  started: T0 + 500,
  live: false,
  ...over,
});
const recordB = (over: Partial<FeedRecord> = {}): FeedRecord => ({
  id: B,
  name: `kw-${RUN}-d7`,
  started: T0 + 300_500,
  live: false,
  ...over,
});

const usage = (usd: number) => ({
  input: 1_000,
  output: 200,
  cache_read: 300,
  cache_write: 0,
  calls: 3,
  usd,
});

const REPORT: Pick<RunReport, "nodes"> = {
  nodes: [
    {
      node: "plan",
      gate: false,
      seconds: 60,
      attempts: [{ attempt: 1, seconds: 60, usage: usage(0.05) }],
    },
    {
      node: "implement",
      gate: false,
      seconds: 189,
      attempts: [
        { attempt: 1, seconds: 100, usage: usage(0.1) },
        { attempt: 2, seconds: 89, usage: usage(0.08) },
      ],
    },
  ],
};

const attachment = (over: Partial<AttachmentInfo>): AttachmentInfo => ({
  name: "plan.md",
  version: 1,
  type: "text",
  bytes: 100,
  sha256: "0".repeat(64),
  node: "plan",
  attempt: 1,
  at: T0 + 50_000,
  seq: 3,
  scanned: true,
  state: "ok",
  ...over,
});

const ATTACHMENTS = [
  attachment({}),
  attachment({
    name: "shot.png",
    type: "png",
    node: "implement",
    attempt: 2,
    scanned: false,
  }),
];

function inputOf(over: Partial<RunFeedInput> = {}): RunFeedInput {
  return {
    runId: RUN,
    project: "demo",
    state: stateOf(),
    journal: journalOf(JOURNAL_ROWS),
    spec: SPEC,
    report: REPORT,
    attachments: ATTACHMENTS,
    outputs: new Map([[OUTPUT_REF, "FAIL src/flag.test.ts\n1 failed"]]),
    records: [
      { record: recordA(), events: sessionOf(A_EVENTS) },
      { record: recordB(), events: sessionOf(B_EVENTS) },
    ],
    ...over,
  };
}

const seqsOf = (events: readonly FeedEvent[]) => events.map((e) => e.seq);

// ── the answer ──────────────────────────────────────────────────────────────

describe("run_feed the answer of one run", () => {
  test("run_feed_answer_for_plan_gate_implement_with_a_failed_command_between", () => {
    const { answer } = buildRunFeed(inputOf());
    expect(answer.ok).toBe(true);
    const { run } = answer;
    expect(run).toMatchObject({
      runId: RUN,
      pipelineName: "feature",
      status: "completed",
      taskKey: "KOD-7",
      projectKey: "demo",
    });
    // One element per attempt, in the order they started.
    expect(run.steps.map((s) => `${s.slug}:${s.attempt}:${s.status}`)).toEqual([
      "plan:1:passed",
      "plan-approval:1:approved",
      "implement:1:passed",
      "test:1:failed",
      "implement:2:passed",
      "test:2:passed",
    ]);
    const [plan, gate, impl1, test1, impl2, test2] = run.steps;

    // An agent's step: who worked it, what it said, its numbers from the report, what it left.
    expect(plan?.holder).toEqual({ kind: "other_session", sessionId: A, runner: `kw-${RUN}` });
    expect(plan?.summary).toBe("Plan written.");
    expect(plan?.metrics).toMatchObject({ durationMs: 60_000, tokens: 1_500, costUsd: 0.05 });
    expect(plan?.artifacts).toEqual([
      { name: "plan.md", kind: "file", fileId: attachmentKey("plan.md", 1) },
    ]);
    expect(impl1?.holder).toEqual({ kind: "this_session" });
    expect(impl1?.attempts).toBe(2);
    expect(impl2?.summary).toBe("Fixed the test.");
    expect(impl2?.metrics).toMatchObject({ tokens: 1_500, costUsd: 0.08 });
    // An image is marked wherever it is listed.
    expect(impl2?.artifacts?.[0]).toMatchObject({
      name: "shot.png",
      note: "not scanned for secrets",
    });

    // A person's step: the prompt, the decision and its words.
    expect(gate?.holder).toEqual({ kind: "human", roles: [], decidedBy: "person" });
    expect(gate?.prompt).toBe("Review the plan.");
    expect(gate?.summary).toBe("Looks good");
    expect(gate?.endedAt).toBe(new Date(T0 + 300_000).toISOString());

    // A command step: its command, exit and output; the failed attempt was closed by the retry.
    expect(test1?.holder).toEqual({ kind: "platform" });
    expect(test1?.retried).toBe(true);
    expect(test1?.check).toEqual({
      command: "bun test",
      exitCode: 1,
      output: "FAIL src/flag.test.ts\n1 failed",
      durationMs: 8_000,
    });
    expect(test1?.error).toEqual({ code: "check_exit", exit: 1 });
    expect(test2?.check).toMatchObject({ command: "bun test", exitCode: 0 });
    expect(test2?.retried).toBeUndefined();

    // The "pipeline started" block.
    expect(answer.start).toMatchObject({
      runId: RUN,
      pipelineName: "feature",
      description: "Plan, gate, implement, test.",
      source: "web",
      startedBy: "person",
      stepCount: 4,
      taskKey: "KOD-7",
      task: "Add a flag",
    });

    // The turns: the person's message carries its words; a host's turn has none.
    const person = answer.turns.find((t) => t.prompt === "Run the tests too.");
    expect(person).toMatchObject({ id: `${B}:2`, status: "completed" });
    expect(answer.turns.find((t) => t.id === `${B}:1`)?.prompt).toBeNull();

    // The cursor is where each source was read to.
    expect(parseFeedCursor(answer.cursor)).toEqual(
      new Map([
        ["j", JOURNAL_ROWS.length],
        [A, A_EVENTS.length],
        [B, B_EVENTS.length],
      ]),
    );
  });

  test("e2e_gate_outcome_approved_is_approved_and_a_send_back_reads_sent_back", () => {
    // The engine writes `approved` and `rejected` (a send-back finishes the gate `failed`): the plan is sent back
    // once, then approved.
    const rows: [number, string, Record<string, unknown>][] = [
      [0, "run_started", { run: RUN, task: "Add a flag" }],
      [1_000, "node_entered", { node: "plan", attempt: 1 }],
      [2_000, "node_finished", { node: "plan", attempt: 1, outcome: "passed", status: "passed" }],
      [3_000, "node_entered", { node: "plan-approval", attempt: 1 }],
      [3_000, "gate_waiting", { node: "plan-approval", attempt: 1 }],
      [4_000, "gate_decided", { node: "plan-approval", decision: "rejected", reason: "Too big" }],
      [
        4_000,
        "node_finished",
        {
          node: "plan-approval",
          attempt: 1,
          outcome: "rejected",
          status: "failed",
          source: "human",
          reason: "Too big",
        },
      ],
      [5_000, "node_entered", { node: "plan", attempt: 2, rework: true }],
      [6_000, "node_finished", { node: "plan", attempt: 2, outcome: "passed", status: "passed" }],
      [7_000, "node_entered", { node: "plan-approval", attempt: 2 }],
      [7_000, "gate_waiting", { node: "plan-approval", attempt: 2 }],
      [8_000, "gate_decided", { node: "plan-approval", decision: "approved" }],
      [
        8_000,
        "node_finished",
        { node: "plan-approval", attempt: 2, outcome: "approved", status: "passed" },
      ],
      [9_000, "node_entered", { node: "implement", attempt: 1 }],
    ];
    const { answer } = buildRunFeed(
      inputOf({
        journal: journalOf(rows),
        state: stateOf({ status: "running", finishedAt: undefined, seq: rows.length }),
        records: [],
      }),
    );
    expect(answer.ok).toBe(true);
    const gates = answer.run.steps.filter((s) => s.slug === "plan-approval");
    expect(gates.map((s) => `${s.attempt}:${s.status}`)).toEqual(["1:rejected", "2:approved"]);
    expect(gates[0]?.retried).toBeUndefined();
    const rail = railOf(answer.run, T0 + 10_000).filter((r) => r.step.slug === "plan-approval");
    expect(rail.map((r) => r.meta)).toEqual(["sent back", "approved"]);
    expect(systemLines(answer.run, null).map((l) => l.text)).toEqual([
      "sent back to plan after your decision",
      "approved, on to implement",
    ]);
  });

  test("e2e_ux_14_a_send_back_carries_its_comments_and_the_next_gate_lists_them_marked", async () => {
    const rows: [number, string, Record<string, unknown>][] = [
      [0, "run_started", { run: RUN, task: "Add a flag" }],
      [1_000, "node_entered", { node: "plan", attempt: 1 }],
      [2_000, "node_finished", { node: "plan", attempt: 1, outcome: "passed", status: "passed" }],
      [3_000, "node_entered", { node: "plan-approval", attempt: 1 }],
      [3_000, "gate_waiting", { node: "plan-approval", attempt: 1 }],
      [4_000, "gate_decided", { node: "plan-approval", decision: "rejected", reason: "Too big" }],
      [
        4_000,
        "node_finished",
        { node: "plan-approval", attempt: 1, outcome: "rejected", status: "failed" },
      ],
      [5_000, "node_entered", { node: "plan", attempt: 2, rework: true }],
      [6_000, "node_finished", { node: "plan", attempt: 2, outcome: "passed", status: "passed" }],
      [7_000, "node_entered", { node: "plan-approval", attempt: 2 }],
      [7_000, "gate_waiting", { node: "plan-approval", attempt: 2 }],
    ];
    const results = new Map([
      [
        "plan-approval:1",
        {
          rows: [
            { location: "docs/plans/x.md:3-4", description: "Split this step" },
            { location: "src/cli.ts:10", description: "Keep the old flag" },
            { location: "", description: "" },
          ],
        },
      ],
    ]);
    const run: FeedRun = {
      state: async () => stateOf({ status: "running", finishedAt: undefined, seq: rows.length }),
      journal: async () => journalOf(rows),
      currentSpec: async () => SPEC,
      inspect: async () =>
        ({ waiting: { reason: "gate", node_slug: "plan-approval", prompt: "Look" } }) as NextStep,
      resultsOf: async (node, attempt) => results.get(`${node}:${attempt}`),
    };
    const feed = await loadRunFeed({ project: "demo", open: async () => run }, RUN);
    if (!feed) throw new Error("no feed");
    const gates = feed.answer.run.steps.filter((s) => s.slug === "plan-approval");
    // The send-back carries its comments on files (an empty row is dropped); its overall comment is its summary.
    expect(gates[0]?.comments).toEqual([
      { location: "docs/plans/x.md:3-4", description: "Split this step" },
      { location: "src/cli.ts:10", description: "Keep the old flag" },
    ]);
    expect(gates[0]?.summary).toBe("Too big");
    expect(gates[1]?.comments).toBeUndefined();
  });

  test("e2e_run_panel_a_finished_run_ends_its_feed_and_its_agent_reads_finished", () => {
    const { answer } = buildRunFeed(inputOf());
    expect(answer.run.endedAt).toBe(new Date(T0 + 511_000).toISOString());
    const lines = systemLines(answer.run, null);
    expect(lines.at(-1)).toEqual({
      id: `sys:end:${RUN}`,
      text: "run completed",
      at: new Date(T0 + 511_000).toISOString(),
    });
    const failed = buildRunFeed(inputOf({ state: stateOf({ status: "failed" }) })).answer;
    expect(systemLines(failed.run, null).at(-1)?.text).toBe("run failed");
    // A run that goes on has no end line.
    const going = buildRunFeed(
      inputOf({ state: stateOf({ status: "running", finishedAt: undefined }) }),
    ).answer;
    expect(going.run.endedAt).toBeUndefined();
    expect(systemLines(going.run, null).some((l) => l.id.startsWith("sys:end:"))).toBe(false);
    // The holder's last state is not the run's: once it is over its agent finished.
    expect(agentStateWord("killed", false)).toBe("finished");
    expect(agentStateWord("running", true)).toBe("running");
  });

  test("run_feed_steps_turns_build_one_block_per_attempt", () => {
    const { answer } = buildRunFeed(inputOf());
    const state = feedActionsOfAnswer(answer).reduce(feedReducer, EMPTY_FEED);
    const view = buildFeedView(state, answer.turns);
    // The plan's turn began before the step: its part from the step on is the step's block.
    expect(view.stepLogs[`${RUN}:plan`]?.length).toBe(1);
    expect(view.stepLogs[`${RUN}:plan`]?.[0]?.map((e) => e.text ?? e.tool_name)).toEqual([
      "I will write the plan.",
      "write",
      "The plan is handed in.",
    ]);
    // Two attempts of a step in two turns of the resumed session: two blocks.
    expect(view.stepLogs[`${RUN}:implement`]?.map((c) => c.map((e) => e.text))).toEqual([
      [`Using the token ${SECRET} from the fixture.`],
      ["Fixed."],
    ]);
    // A person's message stays in the main feed, with the answer to it.
    const main = view.entries.map((e) => e.text).filter(Boolean);
    expect(main).toContain("Run the tests too.");
    expect(main).toContain("They run now.");
    // The journal's steps are lines the client merges with the step cards.
    expect(Object.values(view.steps).map((s) => `${s.node}:${s.attempt}`)).toContain("test:1");
    expect(view.tokens).toBe(2 * (1_000 + 300 + 200));
  });

  test("run_feed_merges_two_agent_records_into_one_ordered_feed_with_unique_seq", () => {
    // Both sessions count their own seq from 1, and one event of each falls in the same millisecond as a journal
    // record: the node's seq is unique, ascending, and in the order of time.
    const a = sessionOf(A_EVENTS);
    const b = sessionOf([
      [62_000, { type: "turn.started", turn: 1, origin: "wake" }],
      ...B_EVENTS.slice(1),
    ]);
    const { answer, events } = buildRunFeed(
      inputOf({
        records: [
          { record: recordB({ started: T0 + 61_000 }), events: b },
          { record: recordA(), events: a },
        ],
      }),
    );
    const seqs = seqsOf(answer.events);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);
    const times = answer.events.map((e) => Date.parse(e.ts));
    expect([...times].sort((x, y) => x - y)).toEqual(times);
    // Every source is in it, each event with its own place.
    expect(new Set(events.map((e) => e.source))).toEqual(new Set(["j", A, B]));
    const sessionEvents = events.filter((e) => e.source !== "j");
    expect(new Set(sessionEvents.map((e) => e.event.type))).toEqual(
      new Set(["turn.start", "tool.call", "tool.result", "message", "turn.end", "usage"]),
    );
    // Three events at T0+62000 (the plan's turn ends, the gate is entered and waits, the resumed turn starts): the
    // journal's first, then the sessions by when they started.
    const at62 = events.filter((e) => Date.parse(e.event.ts) === T0 + 62_000);
    expect(at62.map((e) => e.source)).toEqual(["j", "j", A, A, B]);
    // A call's id names its session: two sessions' `t1` are two calls.
    const calls = answer.events.filter((e) => e.type === "tool.call").map((e) => e.payload.call_id);
    expect(calls).toEqual([`${A}:t1`, `${A}:t2`]);
    // The same input gives the same seq: the answer and the stream agree.
    expect(seqsOf(buildRunFeed(inputOf()).answer.events)).toEqual(
      seqsOf(buildRunFeed(inputOf()).answer.events),
    );
  });

  test("run_feed_a_cut_session_feed_marks_the_answer_truncated", () => {
    const events = sessionOf([[100, { type: "log.truncated", dropped: 40 }], ...A_EVENTS]);
    const { answer } = buildRunFeed(inputOf({ records: [{ record: recordA(), events }] }));
    expect(answer.truncated).toBe(true);
  });

  test("run_feed_the_answer_sends_the_graph_so_a_gate_knows_the_steps_that_lead_into_it", () => {
    const { answer } = buildRunFeed(inputOf());
    const inputs = (slug: string) => answer.run.steps.find((s) => s.slug === slug)?.inputs;
    expect(inputs("plan-approval")).toEqual(["plan"]);
    expect(inputs("implement")).toEqual(["plan-approval", "test"]);
    expect(inputs("plan")).toEqual([]);
  });

  test("run_feed_the_answer_carries_what_each_gate_and_each_attempt_changed", () => {
    const changes = {
      gates: [
        {
          node: "plan-approval",
          attempt: 1,
          files: [{ path: "docs/plans/x.md", added: 12, removed: 0 }],
        },
      ],
      attempts: [
        { node: "plan", attempt: 1, files: [{ path: "docs/plans/x.md", added: 12, removed: 0 }] },
        {
          node: "implement",
          attempt: 1,
          since: { node: "plan", attempt: 1 },
          files: [{ path: "logo.png", added: 0, removed: 0, binary: true as const }],
        },
        {
          node: "implement",
          attempt: 2,
          since: { node: "implement", attempt: 1 },
          unavailable: "the files were not recorded at this hand-in",
        },
      ],
    };
    const { answer } = buildRunFeed(inputOf({ changes }));
    expect(answer.changes?.gates).toEqual([
      {
        node_slug: "plan-approval",
        attempt: 1,
        files: [{ path: "docs/plans/x.md", added: 12, removed: 0 }],
      },
    ]);
    expect(answer.changes?.attempts[1]).toEqual({
      node_slug: "implement",
      attempt: 1,
      since: { node_slug: "plan", attempt: 1 },
      files: [{ path: "logo.png", added: 0, removed: 0, binary: true }],
    });
    // A window that cannot be told says why, and lists no files: never "nothing changed".
    expect(answer.changes?.attempts[2]?.files).toBeUndefined();
    expect(answer.changes?.attempts[2]?.unavailable).toContain("not recorded");
    // A run that kept no trees sends nothing.
    expect(buildRunFeed(inputOf()).answer.changes).toBeUndefined();
    expect(
      buildRunFeed(inputOf({ changes: { gates: [], attempts: [] } })).answer.changes,
    ).toBeUndefined();
  });
});

// ── the stream ──────────────────────────────────────────────────────────────

/** A run and its sessions in memory; the test changes them between reads. */
function fakeStore() {
  const store = {
    journal: journalOf(JOURNAL_ROWS.slice(0, 6)),
    state: stateOf({ status: "running", finishedAt: undefined, seq: 6 }),
    records: [{ record: recordA(), events: sessionOf(A_EVENTS) }] as {
      record: FeedRecord;
      events: SessionEvent[];
    }[],
    delta: undefined as ((event: SessionEvent) => void) | undefined,
  };
  const run: FeedRun = {
    state: async () => store.state,
    journal: async () => store.journal,
    currentSpec: async () => SPEC,
    inspect: async () =>
      ({
        waiting: { reason: "gate", node_slug: "plan-approval", prompt: "Review docs/plans/x.md." },
      }) as NextStep,
  };
  const deps: RunFeedDeps = {
    project: "demo",
    open: async (id) => (id === RUN ? run : undefined),
    sessions: {
      records: async () => store.records.map((r) => r.record),
      feed: async (id) => store.records.find((r) => r.record.id === id)?.events ?? [],
      subscribe: async () => ({
        onEvent: (listener) => {
          store.delta = listener;
        },
        onEnd: () => undefined,
        close: () => {
          store.delta = undefined;
        },
      }),
    },
  };
  /** The gate is decided and the resumed session works the next step. */
  const goOn = () => {
    store.journal = journalOf(JOURNAL_ROWS.slice(0, 9));
    store.state = { ...store.state, seq: 9 };
    store.records.push({
      record: recordB({ live: true }),
      events: sessionOf(B_EVENTS.slice(0, 2)),
    });
  };
  const end = () => {
    store.journal = journalOf(JOURNAL_ROWS);
    store.state = stateOf();
    store.records = [
      { record: recordA(), events: sessionOf(A_EVENTS) },
      { record: recordB(), events: sessionOf(B_EVENTS) },
    ];
  };
  return { store, deps, goOn, end };
}

/** The frames of a stream as they come; `until` waits for one that holds. */
function collect(stream: RunFeedStream) {
  const frames: RunFeedStreamEvent[] = [];
  let ended = false;
  stream.onFrame((f) => frames.push(f));
  stream.onEnd(() => {
    ended = true;
  });
  const until = async (ok: (f: RunFeedStreamEvent[]) => boolean, ms = 3_000) => {
    const stop = Date.now() + ms;
    while (!ok(frames) && Date.now() < stop) await new Promise((r) => setTimeout(r, 5));
    expect(ok(frames)).toBe(true);
  };
  return { frames, until, ended: () => ended };
}

const eventsIn = (frames: RunFeedStreamEvent[]) =>
  frames.flatMap((f) => (f.event === "events" ? f.data.events : []));

describe("run_feed the stream of one run", () => {
  test("run_feed_stream_resumes_from_a_cursor", async () => {
    const { store, deps, goOn, end } = fakeStore();
    const first = await loadRunFeed(deps, RUN);
    if (!first) throw new Error("no feed");
    // The gate waits: its prompt is the one the engine rendered for this run.
    expect(first.answer.run.steps.find((s) => s.slug === "plan-approval")).toMatchObject({
      status: "waiting",
      prompt: "Review docs/plans/x.md.",
    });

    // From the answer's cursor: the view and the turns, and no event the client has.
    const s1 = await openRunFeedStream(deps, RUN, first.answer.cursor, { pollMs: 10 });
    if (!s1) throw new Error("no stream");
    const c1 = collect(s1);
    await c1.until((f) => f.some((x) => x.event === "turns"));
    expect(c1.frames.map((f) => f.event)).toEqual(["run", "turns"]);

    // The gate is decided, the resumed session works: exactly the new events, with the new cursor.
    goOn();
    await c1.until((f) => f.some((x) => x.event === "events"));
    const fresh = eventsIn(c1.frames);
    const before = new Set(seqsOf(first.answer.events));
    expect(fresh.every((e) => !before.has(e.seq))).toBe(true);
    expect(fresh.map((e) => `${e.type}:${String(e.payload.status ?? "")}`)).toEqual([
      "pipeline.step:approved",
      "pipeline.step:passed",
      "pipeline.step:running",
      "turn.start:",
      "message:",
    ]);
    const frame = c1.frames.find((f) => f.event === "events");
    const cursor = frame?.event === "events" ? frame.id : "";
    expect(parseFeedCursor(cursor)?.get(B)).toBe(2);
    // The view changed with it.
    await c1.until((f) => f.filter((x) => x.event === "run").length >= 2);
    // A delta of the live session goes under its open turn's message.
    await c1.until(() => store.delta !== undefined);
    store.delta?.({
      v: 2,
      id: randomUUID(),
      seq: 3,
      ts: T0 + 360_000,
      type: "message.delta",
      turn: 1,
      text: "Wri",
    });
    await c1.until((f) => f.some((x) => x.event === "delta"));
    expect(c1.frames.find((f) => f.event === "delta")?.data).toEqual({
      messageId: `${B}:1`,
      text: "Wri",
    });
    s1.close();

    // The same cursor again gives the same events; the newer cursor gives none.
    const s2 = await openRunFeedStream(deps, RUN, first.answer.cursor, { pollMs: 10 });
    if (!s2) throw new Error("no stream");
    const c2 = collect(s2);
    await c2.until((f) => f.some((x) => x.event === "events"));
    expect(seqsOf(eventsIn(c2.frames))).toEqual(seqsOf(fresh));
    s2.close();
    const s3 = await openRunFeedStream(deps, RUN, cursor, { pollMs: 10 });
    if (!s3) throw new Error("no stream");
    const c3 = collect(s3);
    await c3.until((f) => f.some((x) => x.event === "turns"));
    await new Promise((r) => setTimeout(r, 50));
    expect(eventsIn(c3.frames)).toEqual([]);

    // The client's reducer ends up with the whole feed, without repeats.
    const reduced = [...c1.frames, ...c2.frames]
      .map(feedActionOf)
      .filter((a) => a !== null)
      .reduce(feedReducer, feedActionsOfAnswer(first.answer).reduce(feedReducer, EMPTY_FEED));
    const all = (await loadRunFeed(deps, RUN))?.answer.events ?? [];
    expect(seqsOf(reduced.events)).toEqual(seqsOf(all));

    // The run ends and its sessions stop: the end.
    end();
    await c3.until((f) => f.some((x) => x.event === "end"));
    expect(c3.frames.at(-1)).toEqual({ event: "end", data: { status: "completed" } });
    expect(c3.ended()).toBe(true);
  });

  test("run_feed_stream_answers_a_cursor_of_another_feed_with_reset", async () => {
    const { deps } = fakeStore();
    for (const bad of ["nonsense", "j:3;s-0mwwhh8jl-0999:4"]) {
      const s = await openRunFeedStream(deps, RUN, bad, { pollMs: 10 });
      if (!s) throw new Error("no stream");
      const c = collect(s);
      await c.until((f) => f.some((x) => x.event === "turns"));
      expect(c.frames.map((f) => f.event)).toEqual(["reset", "run", "turns"]);
      s.close();
    }
    // Without a cursor: everything from the start.
    const s = await openRunFeedStream(deps, RUN, undefined, { pollMs: 10 });
    if (!s) throw new Error("no stream");
    const c = collect(s);
    await c.until((f) => f.some((x) => x.event === "events"));
    expect(seqsOf(eventsIn(c.frames))).toEqual(
      seqsOf((await loadRunFeed(deps, RUN))?.answer.events ?? []),
    );
    s.close();
    expect(await openRunFeedStream(deps, "r_0mwwhh8jl_none", undefined)).toBeUndefined();
  });
});

// ── over HTTP: the route, the stream and the redaction ─────────────────────

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-run-feed-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function paired(api: WebApi) {
  const devices = new DeviceStore(join(dir, "web"));
  const handler = createHandler({
    source: sourceOf([{ api }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: () => undefined,
  });
  const { code } = await devices.createPairing();
  const answer = await handler.handle({
    method: "POST",
    path: "/v1/pair",
    query: new URLSearchParams(),
    headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
    body: JSON.stringify({ code, name: "phone" }),
    ip: "127.0.0.1",
  });
  const cookie = (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  const get = (path: string, who = cookie) =>
    handler.handle({
      method: "GET",
      path: at(api.project, path),
      query: new URLSearchParams(),
      headers: { host: HOST, ...(who === "" ? {} : { cookie: who }) },
      ip: "127.0.0.1",
    });
  return { handler, cookie, get };
}

async function feedApi(deps: RunFeedDeps): Promise<WebApi> {
  return {
    ...(await demoApi(Date.now())),
    source: "project",
    runFeed: async (runId) => (await loadRunFeed(deps, runId))?.answer,
    runFeedEvents: (runId, from) => openRunFeedStream(deps, runId, from, { pollMs: 10 }),
  };
}

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
if (loopback !== undefined) console.log(`skipped: the run feed's stream over HTTP: ${loopback}`);
const portTest = test.skipIf(loopback !== undefined);

describe("run_feed the node's routes", () => {
  test("run_feed_route_redacts_secrets_in_agent_text", async () => {
    const { deps, end } = fakeStore();
    end();
    const { get } = await paired(await feedApi(deps));
    const answer = await get(`/runs/${RUN}/feed`);
    expect(answer.status).toBe(200);
    const body = String(answer.body);
    expect(body).not.toContain(SECRET);
    expect(body).toContain("[REDACTED:api-key]");
    expect(body).toBe(
      JSON.stringify(
        JSON.parse(redactText(JSON.stringify((await loadRunFeed(deps, RUN))?.answer))),
      ),
    );
    const parsed = JSON.parse(body) as RunFeedAnswer;
    expect(parsed.ok).toBe(true);
    expect(parsed.run.steps).toHaveLength(6);
    // A run that is not there, and a caller that is not paired.
    expect((await get("/runs/r_0mwwhh8jl_none/feed")).status).toBe(404);
    expect((await get(`/runs/${RUN}/feed`, "")).status).toBe(401);
  });

  test("run_feed_route_a_diff_since_a_gate_is_asked_by_node_and_attempt_and_whole_with_full", async () => {
    const asked: unknown[] = [];
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      diff: async (_run, _path, options) => {
        asked.push(options);
        return { kind: "missing" };
      },
    };
    const { handler, cookie } = await paired(api);
    const diff = async (query: string) =>
      (
        await handler.handle({
          method: "GET",
          path: at(api.project, `/runs/${RUN}/diff`),
          query: new URLSearchParams(query),
          headers: { host: HOST, cookie },
          ip: "127.0.0.1",
        })
      ).status;
    expect(await diff("path=a.ts")).toBe(200);
    expect(await diff("path=a.ts&since=plan-approval:2")).toBe(200);
    expect(await diff("path=a.ts&since=plan-approval")).toBe(400);
    expect(await diff("path=a.ts&since=../x:1")).toBe(400);
    expect(await diff("path=a.ts&full=1")).toBe(200);
    expect(asked).toEqual([{}, { since: { node: "plan-approval", attempt: 2 } }, { full: true }]);
  });

  portTest("run_feed_stream_over_http_sends_named_frames_redacted", async () => {
    const { deps, end } = fakeStore();
    end();
    const api = await feedApi(deps);
    const { handler, cookie } = await paired(api);
    const web = startWebServer({ handler, source: sourceOf([{ api }]), keepAliveMs: 60_000 });
    await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = web.server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}${at("demo", `/runs/${RUN}/feed/events`)}`, {
        headers: { cookie },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toStartWith("text/event-stream");
      // The run is over: every frame, then the end, then the stream closes.
      const text = await res.text();
      const blocks = text.split("\n\n").filter((b) => b.includes("event: "));
      expect(blocks.map((b) => /event: (\w+)/.exec(b)?.[1])).toEqual([
        "run",
        "turns",
        "events",
        "end",
      ]);
      // Only the events frame carries an id: the cursor.
      expect(blocks.filter((b) => b.startsWith("id: "))).toHaveLength(1);
      expect(text).not.toContain(SECRET);
      expect(text).toContain("[REDACTED:api-key]");
      const unknown = await fetch(
        `http://127.0.0.1:${port}${at("demo", "/runs/r_0mwwhh8jl_none/feed/events")}`,
        { headers: { cookie } },
      );
      expect(unknown.status).toBe(404);
      await unknown.text();
    } finally {
      await web.close(1_000);
    }
  });
});
