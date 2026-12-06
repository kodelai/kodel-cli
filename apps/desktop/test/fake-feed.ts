/**
 * The feed of a run as the fake node serves it (`GET /v1/projects/{p}/runs/{run}/feed`, `@kodel-ai/run-feed`), so the
 * task screen can be seen and tested without a node. One story, at two places: a feature run that planned, had its
 * plan approved, implemented, failed its tests and implements again (`running`), and the same run later, its tests
 * passed and the final approval waiting for the person (`gate`). A decision of the gate closes it (`decideFakeGate`).
 */
import type { GateDetail, WebDiff, WebDiffRow } from "@kodel-ai/node-client";
import type {
  FeedEvent,
  FeedTurn,
  RunFeedAnswer,
  RunFeedChanges,
  RunStep,
  RunView,
} from "@kodel-ai/run-feed";

export type FakeFeedStage = "running" | "gate";

/** A run's feed as the fake keeps it: the answer, and the streams that follow it. */
export interface FakeFeed {
  answer: RunFeedAnswer;
  /** When its story started: the times of what is added later are counted from it. */
  t0: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

const PROMPT =
  "Add applyDiscount(cart, code): SAVE10 takes 10% off the total, an unknown code throws.";

const TEST_OUTPUT_FAILED = `▶ cart
  ✔ sums the items (1.1ms)
  ✔ an empty cart is 0 (0.2ms)
  ✔ an unknown code throws (0.3ms)
  ✖ applyDiscount rounds to cents (0.9ms)
    Expected: 9.9
    Actual:   9.900000000000002
# tests 4
# pass 3
# fail 1`;

const TEST_OUTPUT_PASSED = `▶ cart
  ✔ sums the items (1.0ms)
  ✔ an empty cart is 0 (0.2ms)
  ✔ an unknown code throws (0.3ms)
  ✔ applyDiscount rounds to cents (0.4ms)
# tests 4
# pass 4
# fail 0`;

/** The feed of run `runId` at `stage`, its story ending a little before `now`. */
export function fakeRunFeed(
  runId: string,
  stage: FakeFeedStage,
  now = Date.now(),
  taskKey?: string,
): FakeFeed {
  // The story takes 13 minutes up to the second implementation, 2.5 more to the final approval.
  const t0 = now - (stage === "running" ? 13 * 60_000 : 16 * 60_000);
  const at = (min: number, sec = 0) => t0 + min * 60_000 + sec * 1000;
  const session = `kw-${runId}`;
  const owner: RunStep["holder"] = { kind: "human", roles: ["owner"] };

  const steps: RunStep[] = [
    {
      slug: "plan",
      name: "Plan",
      status: "passed",
      attempt: 1,
      attempts: 1,
      holder: { kind: "this_session" },
      startedAt: iso(at(0, 20)),
      endedAt: iso(at(3, 0)),
      summary:
        'applyDiscount in `src/cart.js`, the codes in the module; an unknown code throws `Error("unknown code")`. Tests: SAVE10 on a cart of 11 gives 9.9; an unknown code throws.',
      metrics: { durationMs: 160_000, tokens: 38_200, costUsd: 0.11 },
      artifacts: [{ name: "plan.md", kind: "file", note: "+28", fileId: FAKE_PLAN_KEY }],
      params: [{ key: "model", value: "sonnet" }],
    },
    {
      slug: "plan-approval",
      name: "Plan approval",
      status: "approved",
      attempt: 1,
      attempts: 1,
      holder: { kind: "human", roles: ["owner"], decidedBy: "you" },
      startedAt: iso(at(3, 1)),
      endedAt: iso(at(5, 10)),
      prompt: "Read the plan. Approve it to start the work.",
      summary: "ok, keep the codes in the module",
      artifacts: [{ name: "plan.md", kind: "file" }],
    },
    {
      slug: "implement",
      name: "Implement",
      status: "passed",
      attempt: 1,
      attempts: 2,
      holder: { kind: "other_session", sessionId: `${session}-d1`, runner: "claude" },
      startedAt: iso(at(5, 12)),
      endedAt: iso(at(9, 17)),
      summary: "Added applyDiscount and two tests.",
      metrics: {
        durationMs: 245_000,
        tokens: 61_400,
        costUsd: 0.19,
        linesAdded: 34,
        linesRemoved: 2,
      },
    },
    {
      slug: "tests",
      name: "Tests",
      status: "failed",
      attempt: 1,
      attempts: stage === "running" ? 1 : 2,
      holder: { kind: "platform" },
      startedAt: iso(at(9, 18)),
      endedAt: iso(at(9, 21)),
      metrics: { durationMs: 3_100, checks: { passed: 3, failed: 1 } },
      check: { command: "npm test", exitCode: 1, output: TEST_OUTPUT_FAILED, durationMs: 3_100 },
      error: { code: "check_exit", exit: 1 },
      summary: "Sent back to Implement with the output.",
    },
    stage === "running"
      ? {
          slug: "implement",
          name: "Implement",
          status: "running",
          attempt: 2,
          attempts: 2,
          holder: { kind: "this_session" },
          startedAt: iso(at(9, 22)),
          metrics: { tokens: 22_300 },
        }
      : {
          slug: "implement",
          name: "Implement",
          status: "passed",
          attempt: 2,
          attempts: 2,
          holder: { kind: "this_session" },
          startedAt: iso(at(9, 22)),
          endedAt: iso(at(11, 25)),
          summary: GATE_NOTE,
          metrics: {
            durationMs: 123_000,
            tokens: 27_100,
            costUsd: 0.08,
            linesAdded: 3,
            linesRemoved: 1,
          },
        },
  ];
  if (stage === "gate") {
    steps.push({
      slug: "tests",
      name: "Tests",
      status: "passed",
      attempt: 2,
      attempts: 2,
      holder: { kind: "platform" },
      startedAt: iso(at(11, 26)),
      endedAt: iso(at(11, 29)),
      metrics: { durationMs: 2_900, checks: { passed: 4, failed: 0 } },
      check: { command: "npm test", exitCode: 0, output: TEST_OUTPUT_PASSED, durationMs: 2_900 },
      artifacts: [{ name: "test-output.txt", kind: "file" }],
    });
  }
  steps.push({
    slug: "review",
    name: "Final approval",
    status: stage === "gate" ? "waiting" : "pending",
    attempt: 1,
    holder: owner,
    prompt: "Check the change and the tests. Approve to finish.",
    ...(stage === "gate" ? { startedAt: iso(at(11, 30)) } : {}),
  });

  for (const s of steps) s.inputs = FAKE_INPUTS[s.slug] ?? [];

  const run: RunView = {
    runId,
    pipelineName: "feature",
    status: "running",
    startedAt: iso(at(0, 0)),
    steps,
    ...(taskKey === undefined ? {} : { taskKey }),
  };

  const events: FeedEvent[] = [];
  const turns: FeedTurn[] = [];
  const ev = (ms: number, type: string, payload: Record<string, unknown>, node?: string) => {
    events.push({
      seq: events.length + 1,
      ts: iso(ms),
      type,
      task_id: null,
      run_id: node === undefined ? null : runId,
      node_slug: node ?? null,
      payload: node === undefined ? payload : { ...payload, run_id: runId },
    });
  };
  const turn = (id: string, ms: number, prompt: string, done: boolean) =>
    turns.push({
      id,
      turn_index: turns.length,
      prompt,
      status: done ? "completed" : "running",
      sent_at: iso(ms),
      started_at: iso(ms),
    });
  let call = 0;
  const tool = (
    ms: number,
    node: string,
    name: string,
    object: string,
    result: { output?: string; added?: number; removed?: number; kind?: string; ok?: boolean },
  ) => {
    call += 1;
    const id = `c${call}`;
    ev(
      ms,
      "tool.call",
      { call_id: id, tool: name, object, input: JSON.stringify({ path: object }) },
      node,
    );
    ev(
      ms + 900,
      "tool.result",
      {
        call_id: id,
        ok: result.ok ?? true,
        output: result.output ?? "",
        duration_ms: 900,
        ...(result.added === undefined
          ? {}
          : { diffstat: { added: result.added, removed: result.removed ?? 0 } }),
      },
      node,
    );
    if (result.kind) ev(ms + 901, "file.change", { call_id: id, kind: result.kind }, node);
  };
  const step = (ms: number, node: string, status: string, attempt: number) =>
    ev(ms, "pipeline.step", { node_slug: node, status, attempt, run_id: runId }, node);

  // The person's message the run was started with.
  turn("m0", at(0, 0), PROMPT, true);
  ev(at(0, 0), "turn.start", { turn_id: "m0", message_id: "m0" });
  ev(at(0, 1), "turn.end", { turn_id: "m0", status: "completed" });

  // Plan.
  turn("m1", at(0, 20), "Write the plan of the change to docs/plans/discount-code.md.", true);
  step(at(0, 20), "plan", "running", 1);
  ev(at(0, 20), "turn.start", { turn_id: "m1", message_id: "m1" }, "plan");
  tool(at(0, 25), "plan", "ToolSearch", "select:pipeline_complete_step", { output: "1 tool" });
  tool(at(0, 30), "plan", "read", "src/cart.js", { output: "export function total(cart) { … }" });
  tool(at(0, 50), "plan", "read", "test/cart.test.js", { output: "test('sums the items', …)" });
  ev(
    at(1, 40),
    "message",
    {
      text: "The cart keeps items and sums the total; no discounts yet. Writing the plan to docs/plans/discount-code.md.",
    },
    "plan",
  );
  tool(at(2, 20), "plan", "write", "docs/plans/discount-code.md", { added: 28, kind: "create" });
  ev(at(2, 58), "message", { text: "The plan is written. Handing the step in." }, "plan");
  tool(at(2, 59), "plan", "mcp__kodel__pipeline_complete_step", "plan", {
    output: "next: plan-approval",
  });
  ev(at(3, 0), "turn.end", { turn_id: "m1", status: "completed" }, "plan");
  ev(at(3, 0), "usage", { tokens_in: 31_000, tokens_out: 7_200, context_window: 200_000 }, "plan");
  step(at(3, 0), "plan", "passed", 1);

  // Implement, the first time.
  turn("m2", at(5, 12), "Implement the approved plan.", true);
  step(at(5, 12), "implement", "running", 1);
  ev(at(5, 12), "turn.start", { turn_id: "m2", message_id: "m2" }, "implement");
  tool(at(5, 40), "implement", "edit", "src/cart.js", { added: 22, removed: 1, kind: "modify" });
  tool(at(6, 50), "implement", "edit", "test/cart.test.js", {
    added: 12,
    removed: 1,
    kind: "modify",
  });
  tool(at(7, 30), "implement", "bash", "npm test", { output: "# pass 4\n# fail 0" });
  ev(at(9, 10), "message", { text: "Added applyDiscount and two tests." }, "implement");
  ev(at(9, 17), "turn.end", { turn_id: "m2", status: "completed" }, "implement");
  ev(
    at(9, 17),
    "usage",
    { tokens_in: 52_000, tokens_out: 9_400, context_window: 200_000 },
    "implement",
  );
  step(at(9, 17), "implement", "passed", 1);
  step(at(9, 21), "tests", "failed", 1);

  // Implement again, with the output of the tests.
  turn(
    "m3",
    at(9, 22),
    "The tests failed. Fix the code and hand the step in again.",
    stage === "gate",
  );
  step(at(9, 22), "implement", "running", 2);
  ev(at(9, 22), "turn.start", { turn_id: "m3", message_id: "m3" }, "implement");
  ev(
    at(9, 50),
    "message",
    {
      text: "The test expects 9.9 and I return 9.900000000000002: the total needs rounding to cents.",
    },
    "implement",
  );
  tool(at(10, 10), "implement", "edit", "src/cart.js", { added: 3, removed: 1, kind: "modify" });
  tool(at(10, 40), "implement", "bash", "npm test", { output: "# pass 4\n# fail 0" });
  ev(at(11, 0), "message", { text: "All tests pass. Handing the step in." }, "implement");
  if (stage === "gate") {
    ev(at(11, 25), "turn.end", { turn_id: "m3", status: "completed" }, "implement");
    ev(
      at(11, 25),
      "usage",
      { tokens_in: 23_000, tokens_out: 4_100, context_window: 200_000 },
      "implement",
    );
    step(at(11, 25), "implement", "passed", 2);
    step(at(11, 29), "tests", "passed", 2);
    step(at(11, 30), "review", "waiting", 1);
  }

  // What each gate changed since the gate before: the plan at the plan's approval, the code at the final one.
  const changes: RunFeedChanges = {
    gates: [
      {
        node_slug: "plan-approval",
        attempt: 1,
        files: [{ path: FAKE_PLAN_PATH, added: FAKE_PLAN.split("\n").length, removed: 0 }],
      },
      ...(stage === "gate"
        ? [
            {
              node_slug: "review",
              attempt: 1,
              since: { node_slug: "plan-approval", attempt: 1 },
              files: [
                { path: "src/cart.js", added: 8, removed: 0 },
                { path: "test/cart.test.js", added: 5, removed: 1 },
              ],
            },
          ]
        : []),
    ],
    attempts: [],
  };

  return {
    t0,
    answer: {
      ok: true,
      changes,
      run,
      start: {
        runId,
        pipelineName: "feature",
        version: 3,
        source: "ui",
        startedBy: "you",
        startedAt: iso(at(0, 0)),
        task: PROMPT,
        stepCount: 5,
        status: "running",
        ...(taskKey === undefined ? {} : { taskKey }),
      },
      events,
      turns,
      cursor: `${session}:${events.length}`,
    },
  };
}

/**
 * The person decided the gate: approved, the run completes; sent back, the implementation runs a third time. The
 * events of the decision are added to the feed and returned, for the open streams.
 */
export function decideFakeGate(
  feed: FakeFeed,
  decision: "approve" | "reject",
  reason: string | undefined,
  now = Date.now(),
): FeedEvent[] {
  const { run } = feed.answer;
  const gate = run.steps.find((s) => s.status === "waiting" && s.holder?.kind === "human");
  if (!gate) return [];
  gate.status = decision === "approve" ? "approved" : "rejected";
  gate.endedAt = iso(now);
  if (gate.holder?.kind === "human") gate.holder = { ...gate.holder, decidedBy: "you" };
  if (reason) gate.summary = reason;
  if (decision === "approve") {
    run.status = "completed";
    feed.answer.start = feed.answer.start && { ...feed.answer.start, status: "completed" };
  } else {
    const impl = run.steps.filter((s) => s.slug === "implement");
    for (const s of impl) s.attempts = impl.length + 1;
    run.steps.push({
      slug: "implement",
      name: "Implement",
      status: "running",
      attempt: impl.length + 1,
      attempts: impl.length + 1,
      holder: { kind: "this_session" },
      startedAt: iso(now + 1000),
      inputs: FAKE_INPUTS.implement ?? [],
    });
  }
  const seq = feed.answer.events.length + 1;
  const added: FeedEvent = {
    seq,
    ts: iso(now),
    type: "pipeline.step",
    task_id: null,
    run_id: run.runId,
    node_slug: gate.slug,
    payload: {
      node_slug: gate.slug,
      status: gate.status,
      attempt: gate.attempt,
      run_id: run.runId,
    },
  };
  feed.answer.events.push(added);
  feed.answer.cursor = `kw-${run.runId}:${seq}`;
  return [added];
}

/** A person's message to the run's agent, and the agent's answer, as events of the feed and the turn they make. */
export function fakeAgentTurn(
  feed: FakeFeed,
  text: string,
  answer: string,
  now = Date.now(),
): { events: FeedEvent[]; turn: FeedTurn } {
  const id = `p${feed.answer.turns.length}`;
  const turn: FeedTurn = {
    id,
    turn_index: feed.answer.turns.length,
    prompt: text,
    status: "completed",
    sent_at: iso(now),
    started_at: iso(now),
  };
  feed.answer.turns.push(turn);
  const base = feed.answer.events.length;
  const mk = (n: number, type: string, payload: Record<string, unknown>): FeedEvent => ({
    seq: base + n,
    ts: iso(now + n),
    type,
    task_id: null,
    run_id: null,
    node_slug: null,
    payload,
  });
  const events = [
    mk(1, "turn.start", { turn_id: id, message_id: id }),
    mk(2, "message", { text: answer }),
    mk(3, "turn.end", { turn_id: id, status: "completed" }),
  ];
  feed.answer.events.push(...events);
  feed.answer.cursor = `kw-${feed.answer.run.runId}:${base + 3}`;
  return { events, turn };
}

/**
 * The run's detail as the run screen and the step screen read it (`GET /v1/projects/{p}/runs/{run}`): enough for the
 * task screen's "step details" to lead to the attempt, one visit per attempt in the order they ran.
 */
export function fakeRunDetail(feed: FakeFeed): GateDetail {
  const { run } = feed.answer;
  const gate = run.steps.find((s) => s.status === "waiting" && s.holder?.kind === "human");
  const started = run.steps.filter((s) => s.status !== "pending");
  const stateOf = (s: RunStep) =>
    s.status === "running"
      ? ("running" as const)
      : s.status === "waiting"
        ? ("waiting" as const)
        : s.status === "failed" || s.status === "rejected"
          ? ("failed" as const)
          : ("done" as const);
  const ms = (s: RunStep) =>
    s.startedAt && s.endedAt ? Date.parse(s.endedAt) - Date.parse(s.startedAt) : undefined;
  return {
    kind: gate ? "gate" : "running",
    node: gate?.slug ?? started.at(-1)?.slug ?? "",
    attempt: gate?.attempt ?? 1,
    position: `step ${started.length} of ${run.steps.length}`,
    prompt: gate?.prompt ?? "",
    ...(gate ? { report: { text: GATE_WORDS, ts: Date.now(), from: "log" as const } } : {}),
    visits: started.map((s) => {
      const span = ms(s);
      return {
        slug: s.slug,
        kind: s.holder?.kind === "human" ? "human" : s.check ? "check" : "agent",
        human: s.holder?.kind === "human",
        state: stateOf(s),
        rework: s.attempt > 1,
        attempt: {
          n: s.attempt,
          ...(s.status === "running" || s.status === "waiting" ? {} : { outcome: s.status }),
          ...(span === undefined ? {} : { ms: span }),
          ...(s.summary ? { summary: s.summary } : {}),
          checks: [],
          log: [],
          ...(s.startedAt ? { from: Date.parse(s.startedAt) } : {}),
          ...(s.endedAt ? { to: Date.parse(s.endedAt) } : {}),
        },
      };
    }),
    checks: [],
    changes: {
      kind: "files",
      files: FAKE_CHANGES.map((f): [string, number] => [f.path, f.lines]),
      totalFiles: FAKE_CHANGES.length,
      totalLines: FAKE_CHANGES.reduce((n, f) => n + f.lines, 0),
    },
    changedAfterChecks: [],
    comments: [],
    metrics: {
      workMs: 0,
      waitMs: 0,
      stepsDone: started.filter((s) => s.endedAt).length,
      stepsTotal: run.steps.length,
      retries: started.filter((s) => s.attempt > 1).length,
      checksPassed: 0,
      checksTotal: 0,
    },
    journal: [],
  };
}

/** The plan the run wrote, a new file: the gate's review opens it as it reads. */
export const FAKE_PLAN = `# Discount codes

Add \`applyDiscount(cart, code)\` to \`src/cart.js\`.

## What changes

- The codes live in the module: \`SAVE10\` takes 10% off the total.
- An unknown code throws \`Error("unknown code")\`.
- The total is rounded to cents.

## Tests

1. SAVE10 on a cart of 11 gives 9.9.
2. An unknown code throws.

## Out of scope

Codes from a file or a server; several codes on one cart.`;

/** The fake pipeline's graph: the steps with an edge into each (a rejected plan and failed tests lead back). */
const FAKE_INPUTS: Record<string, string[]> = {
  plan: ["plan-approval"],
  "plan-approval": ["plan"],
  implement: ["plan-approval", "tests"],
  tests: ["implement"],
  review: ["tests"],
};

/**
 * The note the last implementation handed in (its summary): what was done, what to decide, what to check. It ends
 * with the command that decides the gate, as an agent may write it; the window does not show that.
 */
export const GATE_NOTE = `Rounded the total to cents; the four tests pass.

**What to decide:** whether \`applyDiscount\` may round the total itself, or the caller should.

**What to check:** \`src/cart.js\`, the rounding in \`applyDiscount\`.

\`\`\`sh
kodel gate approve r-gate --reason "ok"
\`\`\``;

/** What the agent said last before the gate, as the node's detail reads it: shown only with no note. */
export const GATE_WORDS = `The change is done and the four tests pass.

**What to decide:** whether \`applyDiscount\` may round the total to cents itself, or the caller should.

What I did:

- \`applyDiscount(cart, code)\` in \`src/cart.js\`, the codes kept in the module as the plan says;
- two tests in \`test/cart.test.js\`;
- the first run of the tests failed on 9.900000000000002, so the total is rounded with \`Math.round(x * 100) / 100\`.

The plan is in \`docs/plans/discount-code.md\`.`;

/** Where the fake run keeps its plan in the project, and the key of the run's attachment of it. */
export const FAKE_PLAN_PATH = "docs/plans/discount-code.md";
export const FAKE_PLAN_KEY = "/attachment:plan.md@1";

/** The files the fake run changed, as the node's detail counts them. */
const FAKE_CHANGES = [
  { path: FAKE_PLAN_PATH, lines: FAKE_PLAN.split("\n").length },
  { path: "src/cart.js", lines: 8 },
  { path: "test/cart.test.js", lines: 6 },
];

const row = (kind: WebDiffRow["kind"], text: string, old?: number, now?: number): WebDiffRow => ({
  kind,
  ...(old === undefined ? {} : { old }),
  ...(now === undefined ? {} : { new: now }),
  segs: [{ text }],
});

const CART_BEFORE = [
  "export function total(cart) {",
  "  return cart.items.reduce((s, i) => s + i.price, 0);",
  "}",
];

const CART_ADDED = [
  "",
  "const CODES = { SAVE10: 0.1 };",
  "",
  "export function applyDiscount(cart, code) {",
  "  const off = CODES[code];",
  '  if (off === undefined) throw new Error("unknown code");',
  "  return Math.round(total(cart) * (1 - off) * 100) / 100;",
  "}",
];

const TEST_ADDED = [
  'import { test } from "node:test";',
  'import assert from "node:assert";',
  'test("SAVE10 takes 10% off", () => {',
  '  assert.equal(applyDiscount({ items: [{ price: 11 }] }, "SAVE10"), 9.9);',
  "});",
];

/**
 * The diff of a file the fake run changed (`GET …/runs/{run}/diff?path=`): a new file only adds lines. The files are
 * short, so a diff from a gate (`since`) or whole (`full`) is the same one; the plan is also the run's attachment.
 */
export function fakeRunDiff(path: string): WebDiff {
  switch (path) {
    case FAKE_PLAN_KEY:
    case FAKE_PLAN_PATH:
      return {
        kind: "rows",
        truncated: false,
        rows: [
          row("hunk", "@@ -0,0 +1 @@"),
          ...FAKE_PLAN.split("\n").map((l, i) => row("add", l, undefined, i + 1)),
        ],
      };
    case "src/cart.js":
      return {
        kind: "rows",
        truncated: false,
        rows: [
          row("hunk", "@@ -1,3 +1,11 @@"),
          ...CART_BEFORE.map((l, i) => row("ctx", l, i + 1, i + 1)),
          ...CART_ADDED.map((l, i) => row("add", l, undefined, i + 4)),
        ],
      };
    case "test/cart.test.js":
      return {
        kind: "rows",
        truncated: false,
        rows: [
          row("hunk", "@@ -1,2 +1,6 @@"),
          row("ctx", 'import { total } from "../src/cart.js";', 1, 1),
          row("del", 'import { test } from "node:test";', 2),
          ...TEST_ADDED.map((l, i) => row("add", l, undefined, i + 2)),
        ],
      };
    default:
      return { kind: "missing" };
  }
}
