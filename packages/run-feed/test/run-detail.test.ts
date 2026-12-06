import { describe, expect, test } from "bun:test";
import {
  baseEntry,
  checkFailureCode,
  checkOf,
  detailToRunView,
  errorOf,
  execKey,
  type FeedEntry,
  findExec,
  mergeRunCards,
  nodeStatus,
  pendingGate,
  type RunDetail,
  type RunNode,
  runCards,
  runStartCard,
  showAttempt,
  statusChangeOf,
  summaryOf,
  toMetrics,
} from "../src/index";

const T = (min: number) => new Date(Date.UTC(2026, 8, 27, 12, min)).toISOString();

function must<V>(v: V | null | undefined): V {
  if (v === null || v === undefined) throw new Error("expected a value");
  return v;
}

function node(slug: string, patch: Partial<RunNode> = {}): RunNode {
  return { node_slug: slug, type: "agent", status: "pending", outcome: null, attempt: 1, ...patch };
}

function detail(nodes: RunNode[]): RunDetail {
  return {
    id: "run-1",
    task_id: "task-1",
    status: "running",
    pipeline_slug: "checklist",
    started_at: T(0),
    ended_at: null,
    spec_snapshot: {
      name: "Checklist Flow",
      nodes: [
        { slug: "analyze", name: "Analysis" },
        {
          slug: "plan-gate",
          name: "Plan gate",
          type: "human",
          human: { roles: ["Admin"], prompt: "Approve the plan" },
        },
        { slug: "implement", name: "Implementation" },
        { slug: "tests", name: "Tests" },
        { slug: "ios", name: "iOS build" },
      ],
    },
    nodes,
  };
}

const entry = (id: string, at: string, patch: Partial<FeedEntry> = {}): FeedEntry => ({
  ...baseEntry(id, "tool_call", at),
  ...patch,
});

const THIS = "sess-this";

const full = detail([
  node("analyze", {
    status: "passed",
    outcome: "passed",
    started_at: T(0),
    ended_at: T(3),
    holder: { kind: "session", session_id: THIS, runner_name: "linux-1" },
    metrics: {
      duration_ms: 180000,
      tokens: 41200,
      cost_usd: 0.31,
      lines_added: 3,
      lines_removed: 1,
      checks: null,
    },
    output: { summary: "solution.md is attached" },
    artifacts: [{ file_id: "f1", name: "solution.md" }],
    params: [{ key: "engine", value: "kodel" }],
  }),
  node("plan-gate", {
    type: "human",
    status: "passed",
    outcome: "approved",
    started_at: T(3),
    ended_at: T(20),
    decided_at: T(20),
    holder: { kind: "human", roles: ["Admin"], decided_by: "Yuriy Tyurin" },
  }),
  node("implement", {
    status: "failed",
    outcome: "failed",
    attempt: 1,
    started_at: T(21),
    ended_at: T(25),
    holder: { kind: "session", session_id: THIS, runner_name: "linux-1" },
  }),
  node("implement", {
    status: "running",
    attempt: 2,
    started_at: T(26),
    holder: { kind: "session", session_id: THIS, runner_name: "linux-1" },
  }),
  node("ios", {
    status: "running",
    started_at: T(27),
    holder: { kind: "session", session_id: "sess-mac", runner_name: "mac-mini-1" },
  }),
]);

describe("a run's detail as the rail", () => {
  test("run_feed_a_gate_outcome_wins_over_the_node_status_and_rework_reads_rejected", () => {
    expect(nodeStatus({ status: "passed", outcome: "approved" })).toBe("approved");
    expect(nodeStatus({ status: "failed", outcome: "rejected" })).toBe("rejected");
    expect(nodeStatus({ status: "rework", outcome: null })).toBe("rejected");
    expect(nodeStatus({ status: "escalated", outcome: null })).toBe("waiting");
    expect(nodeStatus({ status: "canceled", outcome: null })).toBe("skipped");
  });

  test("run_feed_a_step_stopped_by_a_failure_with_no_route_is_marked_stopped", () => {
    const run = detailToRunView(
      detail([
        node("analyze", {
          status: "escalated",
          started_at: T(1),
          output: { stopped: true, feedback: "LLM_ERROR: User not found." },
        }),
        node("implement", { status: "pending" }),
      ]),
      { sessionId: THIS },
    );
    const step = must(run.steps.find((s) => s.slug === "analyze"));
    expect(step.status).toBe("waiting");
    expect(step.stopped).toBe(true);
    expect(step.summary).toBe("LLM_ERROR: User not found.");
    // An escalation for spent retries is not a stop.
    const plain = detailToRunView(
      detail([node("analyze", { status: "escalated", output: { feedback: "x" } })]),
      { sessionId: THIS },
    );
    expect(must(plain.steps.find((s) => s.slug === "analyze")).stopped).toBeUndefined();
  });

  test("run_feed_a_step_knows_the_steps_with_an_edge_into_it_when_the_spec_has_edges", () => {
    const d = detail([node("analyze", { status: "passed", started_at: T(1) })]);
    const graph = {
      ...d,
      spec_snapshot: {
        ...d.spec_snapshot,
        edges: [
          { from: "analyze", to: "plan-gate" },
          { from: "plan-gate", to: "implement", when: "approved" },
          { from: "plan-gate", to: "analyze", when: "rejected" },
          { from: "tests", to: "implement", when: "failed" },
          { from: "implement", to: "tests" },
        ],
      },
    };
    const run = detailToRunView(graph, { sessionId: THIS });
    const inputs = (slug: string) => run.steps.find((s) => s.slug === slug)?.inputs;
    expect(inputs("plan-gate")).toEqual(["analyze"]);
    expect(inputs("implement")).toEqual(["plan-gate", "tests"]);
    expect(inputs("ios")).toEqual([]);
    // A spec with no edges says nothing of the graph.
    expect(detailToRunView(d, { sessionId: THIS }).steps[0]?.inputs).toBeUndefined();
  });

  test("run_feed_accept_partial_only_when_the_node_allows_it_and_the_worker_said_partial", () => {
    const build = (accept: Record<string, unknown> | undefined, output: Record<string, unknown>) =>
      must(
        detailToRunView(
          {
            ...detail([node("analyze", { status: "escalated", started_at: T(1), output })]),
            spec_snapshot: {
              name: "Checklist Flow",
              nodes: [{ slug: "analyze", name: "Analysis", ...(accept ? { accept } : {}) }],
            },
          },
          { sessionId: THIS },
        ).steps.find((s) => s.slug === "analyze"),
      );

    expect(
      build(
        { allow_partial: true },
        { step_result: "partial", step_result_reason: "no docker", feedback: "x" },
      ),
    ).toMatchObject({ acceptPartial: true, stepResult: "partial", stepResultReason: "no docker" });
    expect(build(undefined, { step_result: "partial" }).acceptPartial).toBeUndefined();
    expect(
      build({ allow_partial: true }, { step_result: "blocked" }).acceptPartial,
    ).toBeUndefined();
    expect(build({ allow_partial: true }, { feedback: "x" }).acceptPartial).toBeUndefined();
    expect(
      build({ allow_partial: true, requires_artifact: "a.md" }, { step_result: "partial" })
        .acceptPartial,
    ).toBeUndefined();
    // A person cannot supply telemetry either.
    expect(
      build({ allow_partial: true, requires_telemetry: true }, { step_result: "partial" })
        .acceptPartial,
    ).toBeUndefined();
  });

  test("run_feed_a_retried_attempt_reads_failed_retried_and_only_the_last_attempt_waits", () => {
    // Older data: attempt 1 stayed escalated while attempt 2 runs.
    const old = detailToRunView(
      detail([
        node("analyze", {
          attempt: 1,
          status: "escalated",
          started_at: T(1),
          output: { stopped: true, feedback: "LLM_ERROR: User not found." },
        }),
        node("analyze", { attempt: 2, status: "running", started_at: T(5) }),
      ]),
      { sessionId: THIS },
    );
    const [first, second] = old.steps.filter((s) => s.slug === "analyze").map(must);
    expect(first).toMatchObject({ attempt: 1, status: "failed", retried: true });
    expect(first?.stopped).toBeUndefined();
    expect(first?.summary).toBe("LLM_ERROR: User not found.");
    expect(second).toMatchObject({ attempt: 2, status: "running" });
    expect(second?.retried).toBeUndefined();
    expect(old.steps.some((s) => s.status === "waiting")).toBe(false);

    // Newer data: the source already closed the attempt (failed and retried).
    const fresh = detailToRunView(
      detail([
        node("analyze", {
          attempt: 1,
          status: "failed",
          outcome: "failed",
          started_at: T(1),
          output: { stopped: true, retried: true, superseded_by: 2, feedback: "x" },
        }),
        node("analyze", { attempt: 2, status: "running", started_at: T(5) }),
      ]),
      { sessionId: THIS },
    );
    expect(fresh.steps.find((s) => s.attempt === 1)).toMatchObject({
      status: "failed",
      retried: true,
    });
  });

  test("run_feed_a_stopped_last_attempt_still_waits_and_carries_stopped", () => {
    const run = detailToRunView(
      detail([
        node("analyze", {
          attempt: 1,
          status: "failed",
          outcome: "failed",
          started_at: T(1),
          output: { retried: true },
        }),
        node("analyze", {
          attempt: 2,
          status: "escalated",
          started_at: T(5),
          output: { stopped: true, feedback: "again" },
        }),
      ]),
      { sessionId: THIS },
    );
    expect(run.steps.find((s) => s.attempt === 2)).toMatchObject({
      status: "waiting",
      stopped: true,
    });
    expect(run.steps.find((s) => s.attempt === 1)).toMatchObject({
      status: "failed",
      retried: true,
    });
  });

  test("run_feed_the_rail_is_a_chronology_of_attempts_with_steps_not_started_last", () => {
    const run = detailToRunView(full, { sessionId: THIS });
    expect(run.pipelineName).toBe("Checklist Flow");
    expect(run.taskRef).toBe("task-1");
    expect(run.steps.map((s) => [s.slug, s.status, s.attempt, s.attempts])).toEqual([
      ["analyze", "passed", 1, 1],
      ["plan-gate", "approved", 1, 1],
      ["implement", "failed", 1, 2],
      ["implement", "running", 2, 2],
      ["ios", "running", 1, 1],
      ["tests", "pending", 1, undefined],
    ]);
    const [analyze, gate, , , ios, tests] = run.steps;
    expect(analyze?.holder).toEqual({ kind: "this_session" });
    expect(analyze?.summary).toBe("solution.md is attached");
    expect(analyze?.metrics).toEqual({
      durationMs: 180000,
      tokens: 41200,
      costUsd: 0.31,
      linesAdded: 3,
      linesRemoved: 1,
    });
    expect(analyze?.artifacts?.[0]).toMatchObject({
      name: "solution.md",
      kind: "file",
      fileId: "f1",
    });
    expect(gate?.holder).toEqual({ kind: "human", roles: ["Admin"], decidedBy: "Yuriy Tyurin" });
    expect(tests?.holder).toBeNull();
    expect(ios?.holder).toEqual({
      kind: "other_session",
      sessionId: "sess-mac",
      runner: "mac-mini-1",
    });
  });

  test("run_feed_metrics_fall_back_to_the_older_columns_and_unmeasured_is_not_zero", () => {
    expect(
      toMetrics(
        node("x", {
          started_at: T(0),
          ended_at: T(2),
          tokens_input: 10,
          tokens_output: 5,
          cost_usd: 0.02,
        }),
      ),
    ).toEqual({ durationMs: 120000, tokens: 15, costUsd: 0.02 });
    expect(toMetrics(node("x"))).toBeUndefined();
  });

  test("run_feed_a_delegate_holder_maps_to_session_and_engine", () => {
    const run = detailToRunView(
      detail([
        node("implement", {
          status: "running",
          holder: { kind: "delegate", session_id: "child-1", engine: "claude-code" },
        }),
      ]),
      { sessionId: THIS },
    );
    expect(run.steps.find((s) => s.slug === "implement")?.holder).toEqual({
      kind: "delegate",
      sessionId: "child-1",
      engine: "claude-code",
    });
  });

  test("run_feed_a_step_delegate_is_a_field_of_its_own_and_the_orchestrator_holds_the_step", () => {
    const run = detailToRunView(
      detail([
        node("impl", {
          status: "passed",
          holder: { kind: "session", session_id: THIS, runner_name: "linux-1" },
          delegate: { session_id: "child-9", engine: "claude-code", status: "completed" },
        }),
        node("plan", { status: "passed", delegate: null }),
      ]),
      { sessionId: THIS },
    );
    const impl = run.steps.find((s) => s.slug === "impl");
    expect(impl?.holder).toEqual({ kind: "this_session" });
    expect(impl?.delegate).toEqual({
      sessionId: "child-9",
      engine: "claude-code",
      status: "completed",
    });
    expect(run.steps.find((s) => s.slug === "plan")).not.toHaveProperty("delegate");
  });

  test("run_feed_without_holder_the_holder_comes_from_claimed_by_session_id", () => {
    const run = detailToRunView(
      detail([node("analyze", { status: "running", claimed_by_session_id: "other" })]),
      { sessionId: THIS },
    );
    expect(run.steps[0]?.holder).toMatchObject({ kind: "other_session", sessionId: "other" });
  });

  test("run_feed_rows_out_of_order_with_postgres_times_make_the_right_chronology", () => {
    const pg = (s: string) => `2026-09-27 ${s}+00`;
    const d: RunDetail = {
      ...detail([]),
      spec_snapshot: {
        nodes: [
          { slug: "impl", name: "Implement" },
          { slug: "gate", name: "Review gate", type: "human", human: { roles: ["Admin"] } },
          { slug: "review", name: "Review" },
        ],
      },
      // The rows are not in time order: review comes before the second attempt of impl.
      nodes: [
        node("impl", {
          status: "passed",
          outcome: "passed",
          started_at: pg("17:58:22.918886"),
          ended_at: pg("17:58:28.025778"),
        }),
        node("gate", {
          type: "human",
          status: "failed",
          outcome: "rejected",
          started_at: pg("17:58:28.025778"),
          decided_at: pg("18:13:06.699284"),
        }),
        node("review", { status: "passed", outcome: "passed", started_at: pg("18:14:05.729276") }),
        node("impl", {
          attempt: 2,
          status: "passed",
          outcome: "passed",
          started_at: pg("18:13:06.699284"),
        }),
        node("gate", {
          type: "human",
          attempt: 2,
          status: "passed",
          outcome: "approved",
          started_at: pg("18:13:11.940849"),
        }),
      ],
    };
    const run = detailToRunView(d, { sessionId: THIS });
    expect(run.steps.map((s) => [execKey(s), s.status])).toEqual([
      ["impl:1", "passed"],
      // A gate that sent the work back is rejected, not failed.
      ["gate:1", "rejected"],
      ["impl:2", "passed"],
      ["gate:2", "approved"],
      ["review:1", "passed"],
    ]);
    expect(run.steps.map((s) => showAttempt(s))).toEqual([true, true, true, true, false]);
  });

  test("run_feed_an_exec_key_names_one_attempt_and_a_bare_slug_the_last", () => {
    const run = detailToRunView(full, { sessionId: THIS });
    expect(findExec(run, "implement:1")?.status).toBe("failed");
    expect(findExec(run, "implement")?.attempt).toBe(2);
    expect(findExec(run, "implement:9")).toBeNull();
    expect(findExec(run, "")).toBeNull();
  });

  test("run_feed_the_summary_of_a_step_closed_by_complete_step_is_its_feedback", () => {
    const n = node("impl", {
      status: "passed",
      output: { output: "", source: "local", feedback: "wrote impl.txt" },
    });
    expect(summaryOf(n)).toBe("wrote impl.txt");
    expect(summaryOf(node("a", { output: { summary: "S", feedback: "F" } }))).toBe("S");
  });
});

describe("the step cards of the feed", () => {
  test("run_feed_cards_of_this_session_start_at_the_start_others_too_and_a_gate_at_its_decision", () => {
    const cards = runCards(full, { sessionId: THIS });
    expect(cards.map((c) => [c.entry.id, c.entry.at])).toEqual([
      ["run:run-1:analyze:1", T(0)],
      ["run:run-1:plan-gate:1", T(20)],
      ["run:run-1:implement:1", T(21)],
      ["run:run-1:implement:2", T(26)],
      ["run:run-1:ios:1", T(27)],
    ]);
    expect(cards.every((c) => c.entry.between_turns && c.entry.kind === "pipeline_step")).toBe(
      true,
    );
  });

  test("run_feed_cards_go_in_by_time_and_replace_the_step_event_of_the_same_attempt", () => {
    const cards = runCards(full, { sessionId: THIS });
    const session = [
      entry("p1", T(0), { kind: "prompt" }),
      entry("a1", T(1)),
      entry("ev-step", T(3), { kind: "pipeline_step", title: "analyze" }),
      entry("p2", T(21), { kind: "prompt" }),
      entry("a2", T(26)),
      entry("live", T(99), { kind: "response", streaming: true }),
    ];
    const merged = mergeRunCards(session, cards, {
      "ev-step": { runId: "run-1", node: "analyze", attempt: 1 },
    });
    expect(merged.map((e) => e.id)).toEqual([
      "p1",
      "run:run-1:analyze:1",
      "a1",
      "run:run-1:plan-gate:1",
      "p2",
      "run:run-1:implement:1",
      "a2",
      "run:run-1:implement:2",
      "run:run-1:ios:1",
      "live",
    ]);
  });

  test("run_feed_a_step_event_with_no_attempt_matches_any_attempt_and_another_run_is_kept", () => {
    const cards = runCards(full, { sessionId: THIS });
    const merged = mergeRunCards(
      [
        entry("ev-a", T(25), { kind: "pipeline_step" }),
        entry("ev-b", T(25), { kind: "pipeline_step" }),
      ],
      cards,
      {
        "ev-a": { runId: "run-1", node: "implement", attempt: null },
        "ev-b": { runId: "run-other", node: "implement", attempt: 1 },
      },
    );
    expect(merged.some((e) => e.id === "ev-a")).toBe(false);
    expect(merged.some((e) => e.id === "ev-b")).toBe(true);
  });

  test("run_feed_with_no_cards_the_feed_is_the_same_reference", () => {
    const session = [entry("a", T(0))];
    expect(mergeRunCards(session, [], {})).toBe(session);
  });

  test("run_feed_steps_not_run_or_skipped_have_no_card", () => {
    const d = detail([
      node("analyze", {
        status: "passed",
        started_at: T(1),
        ended_at: T(2),
        holder: { kind: "platform" },
      }),
      node("implement", { status: "skipped", output: { reason: "unreachable" } }),
      node("tests", { status: "pending" }),
    ]);
    expect(runCards(d, { sessionId: "s1" }).map((c) => c.step.slug)).toEqual(["analyze"]);
  });

  test("run_feed_the_start_block_has_name_version_source_author_and_step_count", () => {
    const d: RunDetail = {
      ...detail([]),
      pipeline_version: 4,
      start_source: "ui",
      started_by_name: "Yuriy",
    };
    const c = must(runStartCard(d, { sessionId: "s1", taskKey: "PLT-2" }));
    expect(c.entry.id).toBe("runstart:run-1");
    expect(c.info).toMatchObject({
      pipelineName: "Checklist Flow",
      version: 4,
      source: "ui",
      startedBy: "Yuriy",
      taskKey: "PLT-2",
      stepCount: 5,
    });
    expect(runStartCard({ ...d, started_at: null }, { sessionId: "s1" })).toBeNull();
  });

  test("run_feed_the_start_block_carries_what_the_person_asked", () => {
    const d = detail([]);
    const task = "Say hello\n\nPrint hello world.";
    expect(must(runStartCard(d, { sessionId: null, task: `  ${task}\n` })).info.task).toBe(task);
    expect(must(runStartCard(d, { sessionId: null, task: "  " })).info.task).toBeUndefined();
  });

  test("run_feed_the_start_block_goes_in_by_time_and_is_not_merged_with_step_events", () => {
    const d = detail([
      node("analyze", {
        status: "passed",
        started_at: T(2),
        ended_at: T(3),
        holder: { kind: "platform" },
      }),
    ]);
    const start = must(runStartCard(d, { sessionId: "s1" }));
    const merged = mergeRunCards(
      [entry("a", T(1)), entry("b", T(5))],
      [start, ...runCards(d, { sessionId: "s1" })],
      {},
    );
    expect(merged.map((e) => e.id)).toEqual(["runstart:run-1", "a", "run:run-1:analyze:1", "b"]);
  });
});

describe("why a step failed and a change of status", () => {
  test("run_feed_a_failed_step_takes_its_reason_and_text_from_the_output", () => {
    expect(errorOf(node("a", { status: "failed", output: { reason: "timeout" } }))).toEqual({
      code: "timeout",
    });
    expect(
      errorOf(
        node("a", {
          status: "failed",
          output: { reason: "WORKSPACE_FAILED", message: "clone failed", detail: "exit 128" },
        }),
      ),
    ).toEqual({ code: "WORKSPACE_FAILED", message: "clone failed\nexit 128" });
    expect(
      errorOf(
        node("a", {
          status: "failed",
          output: { reason: "status_mismatch", expected: "x", actual: "y" },
        }),
      ),
    ).toEqual({ code: "status_mismatch", message: "expected x, actual y" });
    expect(errorOf(node("a", { status: "failed", output: "plain text" }))).toEqual({
      message: "plain text",
    });
    expect(errorOf(node("a", { status: "failed" }))).toBeUndefined();
    expect(errorOf(node("a", { status: "passed", output: { reason: "x" } }))).toBeUndefined();
  });

  test("run_feed_a_status_change_is_only_of_a_control_node_with_names", () => {
    const out = { from: "u1", to: "u2", from_name: "Backlog", to_name: "In Progress" };
    expect(statusChangeOf(node("s", { type: "control", output: out }))).toEqual({
      from: "Backlog",
      to: "In Progress",
    });
    expect(
      statusChangeOf(
        node("s", { type: "control", output: { to: "u2", to_name: "Done", noop: true } }),
      ),
    ).toEqual({ to: "Done", noop: true });
    // Bare ids are not shown to a person.
    expect(
      statusChangeOf(node("s", { type: "control", output: { from: "u1", to: "u2" } })),
    ).toBeUndefined();
    expect(statusChangeOf(node("s", { type: "agent", output: out }))).toBeUndefined();
  });
});

describe("the gate that waits", () => {
  test("run_feed_a_waiting_gate_is_pinned_with_its_roles_and_prompt", () => {
    const d = detail([
      node("plan-gate", {
        type: "human",
        status: "waiting",
        started_at: T(3),
        holder: { kind: "human", roles: ["Admin"], decided_by: null },
      }),
    ]);
    expect(pendingGate(detailToRunView(d, { sessionId: THIS }))).toMatchObject({
      runId: "run-1",
      slug: "plan-gate",
      name: "Plan gate",
      roles: ["Admin"],
      prompt: "Approve the plan",
    });
    expect(runCards(d, { sessionId: THIS })).toEqual([]);
  });

  test("run_feed_no_waiting_gate_no_pin", () => {
    expect(pendingGate(detailToRunView(full, { sessionId: THIS }))).toBeNull();
  });
});

describe("a check by command is a structured result, not an agent's answer", () => {
  const CMD = "bun install && cd packages/server && npm run typecheck:gate";
  const failed = (patch: Record<string, unknown> = {}) =>
    node("verify", {
      type: "check",
      status: "failed",
      started_at: T(1),
      params: [{ key: "command", value: CMD }],
      output: {
        output: "sh: 1: bun: not found",
        command: CMD,
        exit_code: 127,
        duration_ms: 40,
        feedback: "command exited 127\nsh: 1: bun: not found",
        source: "local",
        ...patch,
      },
    });

  test("run_feed_a_check_reads_command_exit_output_and_duration_from_the_output", () => {
    expect(checkOf(failed())).toEqual({
      command: CMD,
      exitCode: 127,
      output: "sh: 1: bun: not found",
      durationMs: 40,
    });
  });

  test("run_feed_a_check_says_where_it_ran", () => {
    const row = failed();
    row.executor = { where: "local-dev" };
    expect(checkOf(row)?.where).toBe("local-dev");
  });

  test("run_feed_a_running_check_has_its_command_from_params_and_no_exit_yet", () => {
    const running = node("verify", {
      type: "check",
      status: "running",
      params: [{ key: "command", value: CMD }],
    });
    expect(checkOf(running)).toEqual({ command: CMD });
  });

  test("run_feed_not_a_check_node_or_no_command_is_no_check", () => {
    expect(
      checkOf(node("a", { type: "agent", output: { command: "x", exit_code: 1 } })),
    ).toBeUndefined();
    expect(checkOf(node("verify", { type: "check", status: "failed" }))).toBeUndefined();
  });

  test("run_feed_an_empty_output_is_no_field_and_exit_zero_is_kept", () => {
    const ok = node("verify", {
      type: "check",
      status: "passed",
      output: { command: "true", exit_code: 0, output: "", duration_ms: 12 },
    });
    expect(checkOf(ok)).toEqual({ command: "true", exitCode: 0, durationMs: 12 });
  });

  test("run_feed_a_failed_check_step_has_only_a_reason_code_not_its_output_again", () => {
    const run = detailToRunView(detail([failed()]), { sessionId: THIS });
    const step = must(run.steps.find((s) => s.slug === "verify"));
    expect(step.check).toMatchObject({ command: CMD, exitCode: 127 });
    expect(step.error).toEqual({ code: "check_not_found", exit: 127 });
  });

  test("run_feed_an_exit_code_maps_to_a_reason_code", () => {
    expect(checkFailureCode(127)).toBe("check_not_found");
    expect(checkFailureCode(126)).toBe("check_denied");
    expect(checkFailureCode(124)).toBe("check_timeout");
    expect(checkFailureCode(130)).toBe("check_canceled");
    expect(checkFailureCode(1)).toBe("check_exit");
    expect(checkFailureCode(undefined)).toBe("check_exit");
  });

  test("run_feed_a_passed_check_has_a_check_and_no_error", () => {
    const run = detailToRunView(
      detail([
        node("verify", {
          type: "check",
          status: "passed",
          started_at: T(1),
          output: { command: "true", exit_code: 0, output: "", duration_ms: 5 },
        }),
      ]),
      { sessionId: THIS },
    );
    const step = must(run.steps.find((s) => s.slug === "verify"));
    expect(step.check).toMatchObject({ command: "true", exitCode: 0 });
    expect(step.error).toBeUndefined();
  });

  test("run_feed_an_agent_node_with_check_like_output_is_not_a_check", () => {
    const run = detailToRunView(
      detail([
        node("analyze", {
          status: "failed",
          started_at: T(1),
          output: { command: "x", exit_code: 1, feedback: "boom" },
        }),
      ]),
      { sessionId: THIS },
    );
    const step = must(run.steps.find((s) => s.slug === "analyze"));
    expect(step.check).toBeUndefined();
    expect(step.error).toEqual({ message: "boom" });
  });

  test("run_feed_a_timeout_carries_the_limit_of_the_spec", () => {
    const d: RunDetail = {
      ...detail([
        node("analyze", { status: "failed", started_at: T(1), output: { reason: "timeout" } }),
      ]),
      spec_snapshot: { nodes: [{ slug: "analyze", timeout: { seconds: 900 } }] },
    };
    const step = must(detailToRunView(d, { sessionId: THIS }).steps[0]);
    expect(step.error).toEqual({ code: "timeout", limitMs: 900_000 });
  });
});

describe("the order of attempts", () => {
  const order = (steps: Array<{ slug: string; attempt: number }>, slug: string) =>
    steps.filter((s) => s.slug === slug).map((s) => s.attempt);

  test("run_feed_an_attempt_closed_without_a_start_stands_by_its_close_not_in_the_tail", () => {
    // A retry queued as rework that never started is closed by a reaper with `ended_at` only.
    const run = detailToRunView(
      detail([
        node("tests", { attempt: 1, status: "failed", started_at: T(1), ended_at: T(2) }),
        node("tests", {
          attempt: 2,
          status: "failed",
          ended_at: T(5),
          output: { reason: "stalled" },
        }),
        node("tests", { attempt: 3, status: "running", started_at: T(10) }),
      ]),
      { sessionId: THIS },
    );
    expect(order(run.steps, "tests")).toEqual([1, 2, 3]);
  });

  test("run_feed_nodes_canceled_before_they_started_stay_in_the_tail", () => {
    const run = detailToRunView(
      detail([
        node("tests", { attempt: 1, status: "failed", started_at: T(1), ended_at: T(2) }),
        node("ios", { attempt: 1, status: "canceled", ended_at: T(3) }),
      ]),
      { sessionId: THIS },
    );
    const slugs = run.steps.map((s) => s.slug);
    expect(slugs.indexOf("tests")).toBeLessThan(slugs.indexOf("ios"));
  });
});
