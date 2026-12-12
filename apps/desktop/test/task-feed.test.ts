// The glue of the task screen (packages/ui/src/task-feed-model.ts) over the fake node's run (fake-feed.ts): the order of
// the feed, the cards' logs and rows, the rail, the changes, the time, the pinned card, the frames of the stream, and the
// fake node serving that run to the client.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createNodeClient } from "@kodel-ai/node-client";
import {
  buildFeedView,
  EMPTY_FEED,
  type FeedEntry,
  type FeedView,
  feedActionsOfAnswer,
  feedReducer,
  pendingGate,
  type RunFeedAnswer,
  type RunStep,
} from "@kodel-ai/run-feed";
import {
  artifactsOf,
  cardIdOf,
  cardLog,
  cardMeta,
  diffStat,
  type FeedItem,
  feedItems,
  filesOfAttempts,
  frameOf,
  gateReviewOf,
  holderLabel,
  openByDefault,
  railOf,
  reportsKey,
  runChangesOf,
  spanText,
  stoppedAgentStep,
  tail,
  timeOf,
  toolLabel,
  withoutDecisionHints,
} from "@kodel-ai/ui/task-feed-model";
import { hashOf, runWindowHash, targetOf, windowOf, workHash } from "@kodel-ai/ui/workspace-model";
import {
  decideFakeGate,
  FAKE_PLAN,
  fakeRunDetail,
  fakeRunDiff,
  fakeRunFeed,
  GATE_NOTE,
  GATE_WORDS,
} from "./fake-feed.ts";
import { type FakeNode, setFakeNode, startFakeNode } from "./fake-node.ts";

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

function viewOf(answer: RunFeedAnswer): FeedView {
  const state = feedActionsOfAnswer(answer).reduce(feedReducer, EMPTY_FEED);
  return buildFeedView(state, answer.turns);
}

const stepOf = (answer: RunFeedAnswer, slug: string, attempt = 1): RunStep => {
  const s = answer.run.steps.find((x) => x.slug === slug && x.attempt === attempt);
  if (!s) throw new Error(`no ${slug}:${attempt}`);
  return s;
};

/** The feed as a list of words: `card plan:1`, `system run started …`, `prompt`, `response`. */
const outline = (items: FeedItem[]) =>
  items.map((i) =>
    i.kind === "card"
      ? `card ${i.card.step.slug}:${i.card.step.attempt}`
      : i.kind === "system"
        ? `system ${i.line.text}`
        : i.kind === "ask"
          ? "ask"
          : i.entry.kind,
  );

describe("the task screen's feed", () => {
  test("run_feed_the_feed_reads_as_the_story_with_one_card_per_attempt", () => {
    const { answer } = fakeRunFeed("r-feed", "running", NOW);
    expect(outline(feedItems(answer.run, answer.start, viewOf(answer)))).toEqual([
      "ask",
      "system run started · pipeline feature",
      "card plan:1",
      "card plan-approval:1",
      "system approved, on to Implement",
      "card implement:1",
      "card tests:1",
      "card implement:2",
    ]);
  });

  test("run_feed_the_feed_opens_with_what_the_person_asked_then_the_start", () => {
    const { answer } = fakeRunFeed("r-feed", "running", NOW);
    const start = answer.start;
    if (!start) throw new Error("no start");
    const withTask = { ...start, task: "Say hello\n\nPrint *hello world*.", taskKey: "T-9" };
    const [first] = feedItems(answer.run, withTask, viewOf(answer));
    expect(first).toEqual({
      kind: "ask",
      ask: { key: "T-9", title: "Say hello", body: "Print *hello world*." },
    });
    // Without the task text, the person's first message stands before the start, as what was asked.
    const { task: _, ...bare } = start;
    expect(outline(feedItems(answer.run, bare, viewOf(answer))).slice(0, 3)).toEqual([
      "prompt",
      "system run started · pipeline feature",
      "card plan:1",
    ]);
  });

  test("run_feed_the_start_stands_above_a_step_entered_in_the_same_moment_or_before", () => {
    const { answer } = fakeRunFeed("r-feed", "running", NOW);
    const start = answer.start;
    const plan = stepOf(answer, "plan");
    if (!start || !plan.startedAt) throw new Error("no start");
    for (const at of [plan.startedAt, new Date(Date.parse(plan.startedAt) + 5_000).toISOString()]) {
      const items = outline(feedItems(answer.run, { ...start, startedAt: at }, viewOf(answer)));
      expect(items.slice(0, 3)).toEqual([
        "ask",
        "system run started · pipeline feature",
        "card plan:1",
      ]);
    }
  });

  test("gate_answers_the_gates_comments_are_read_again_when_the_agent_recorded_one", () => {
    const call = (id: string, tool: string, pending?: true) =>
      ({ id, kind: "tool_call", tool_name: tool, ...(pending ? { pending } : {}) }) as FeedEntry;
    const running = reportsKey({
      entries: [
        call("e1", "mcp__kodel__pipeline_next_step"),
        call("e2", "mcp__kodel__pipeline_report_result", true),
      ],
    });
    const done = reportsKey({
      entries: [
        call("e1", "mcp__kodel__pipeline_next_step"),
        call("e2", "mcp__kodel__pipeline_report_result"),
      ],
    });
    // The key moves when the call has its result, and with each new call; another tool moves nothing.
    expect(running).not.toBe(done);
    expect(
      reportsKey({
        entries: [
          call("e2", "mcp__kodel__pipeline_report_result"),
          call("e3", "pipeline_report_result"),
        ],
      }),
    ).not.toBe(done);
    expect(reportsKey({ entries: [call("e1", "mcp__kodel__pipeline_next_step")] })).toBe("");
    expect(reportsKey(undefined)).toBe("");
  });

  test("run_feed_a_tool_reads_in_words_and_keeps_its_raw_name_aside", () => {
    expect(toolLabel("mcp__kodel__pipeline_next_step")).toBe("kodel · next step");
    expect(toolLabel("mcp__kodel__pipeline_complete_step")).toBe("kodel · complete step");
    expect(toolLabel("mcp__kodel__task_get")).toBe("kodel · task get");
    expect(toolLabel("mcp__github__create_pull_request")).toBe("github · create pull request");
    expect(toolLabel("ToolSearch")).toBe("load tools");
    expect(toolLabel("read")).toBe("Read");
    expect(toolLabel("Bash")).toBe("Bash");
    expect(toolLabel("")).toBe("tool");
  });

  test("run_feed_a_card_holds_the_agents_lines_of_its_own_attempt", () => {
    const { answer } = fakeRunFeed("r-feed", "running", NOW);
    const view = viewOf(answer);
    const texts = (step: RunStep) =>
      cardLog(answer.run, view, step).map((e) => e.file_path ?? e.preview ?? e.text);
    expect(texts(stepOf(answer, "plan"))).toContain("docs/plans/discount-code.md");
    expect(texts(stepOf(answer, "implement", 1))).toContain("test/cart.test.js");
    expect(texts(stepOf(answer, "implement", 1))).not.toContain(
      "The test expects 9.9 and I return 9.900000000000002: the total needs rounding to cents.",
    );
    expect(texts(stepOf(answer, "implement", 2))[0]).toContain("The test expects 9.9");
    // A command and a gate have no agent's log.
    expect(cardLog(answer.run, view, stepOf(answer, "tests"))).toEqual([]);
    expect(cardLog(answer.run, view, stepOf(answer, "plan-approval"))).toEqual([]);
  });

  test("run_feed_a_waiting_gate_ends_the_feed_and_is_the_pinned_one", () => {
    const { answer } = fakeRunFeed("r-gate", "gate", NOW, "T-1");
    const items = outline(feedItems(answer.run, answer.start, viewOf(answer)));
    expect(items.slice(-3)).toEqual(["card implement:2", "card tests:2", "card review:1"]);
    expect(pendingGate(answer.run)?.slug).toBe("review");
    expect(holderLabel(stepOf(answer, "review"))).toBe("you");
    expect(holderLabel(stepOf(answer, "tests", 2))).toBe("command");
    expect(holderLabel(stepOf(answer, "implement", 2))).toBe("agent");
  });

  test("run_feed_a_decision_is_followed_by_a_line_that_says_where_the_run_went", () => {
    const feed = fakeRunFeed("r-gate", "gate", NOW, "T-1");
    decideFakeGate(feed, "reject", "Round in one place, not in each test.", NOW + 60_000);
    const { answer } = feed;
    const items = outline(feedItems(answer.run, answer.start, viewOf(answer)));
    expect(items.slice(-3)).toEqual([
      "card review:1",
      "system sent back to Implement after your decision",
      "card implement:3",
    ]);
    expect(stepOf(answer, "review").summary).toBe("Round in one place, not in each test.");
    expect(pendingGate(answer.run)).toBeNull();
  });
});

describe("a card's row and the run's panel", () => {
  test("run_feed_the_collapsed_row_says_time_tokens_cost_lines_and_what_was_left", () => {
    const { answer, t0 } = fakeRunFeed("r-feed", "running", NOW);
    const now = t0 + 13 * 60_000;
    const words = (step: RunStep) =>
      cardMeta(step, now).map((p) => (p.art ? `[${p.text}]` : p.text));
    expect(words(stepOf(answer, "plan"))).toEqual(["2m 40s", "38k tok", "$0.11", "[plan.md]"]);
    expect(words(stepOf(answer, "implement", 1))).toEqual(["4m 05s", "61k tok", "$0.19", "+34 −2"]);
    expect(words(stepOf(answer, "tests"))).toEqual(["1 of 4 failed", "3s"]);
    expect(words(stepOf(answer, "implement", 2))).toEqual(["running 3m 38s", "22k tok"]);
    expect(words(stepOf(answer, "plan-approval"))[0]).toMatch(/^approved \d\d:\d\d$/);
    const gate = fakeRunFeed("r-gate", "gate", NOW).answer;
    expect(words(stepOf(gate, "review"))).toEqual(["waiting for you"]);
  });

  test("run_feed_the_rail_marks_the_attempt_that_runs_and_the_steps_to_come", () => {
    const { answer, t0 } = fakeRunFeed("r-feed", "running", NOW);
    const rail = railOf(answer.run, t0 + 13 * 60_000);
    expect(rail.map((r) => [r.label, r.attempt ?? null, r.meta, r.current, r.todo])).toEqual([
      ["Plan", null, "2:40 · 38k", false, false],
      ["Plan approval", null, "approved", false, false],
      ["Implement", 1, "4:05 · 61k", false, false],
      ["Tests", null, "failed", false, false],
      ["Implement", 2, "running · 22k", true, false],
      ["Final approval", null, "", false, true],
    ]);
  });

  test("run_feed_the_changes_come_from_the_node_not_from_the_feeds_calls", () => {
    const feed = fakeRunFeed("r-feed", "running", NOW);
    // The node reads the working copy: a file written by a command is there too.
    expect(runChangesOf(fakeRunDetail(feed))?.files.map((f) => f.path)).toEqual([
      "docs/plans/discount-code.md",
      "src/cart.js",
      "test/cart.test.js",
    ]);
    expect(runChangesOf(undefined)).toBeUndefined();
    const detail = fakeRunDetail(feed);
    expect(runChangesOf({ ...detail, changes: { kind: "none" } })).toEqual({ files: [], more: 0 });
    expect(runChangesOf({ ...detail, changes: { kind: "no_repo" } })?.note).toBe(
      "This project is not a git repository.",
    );
    expect(
      runChangesOf({
        ...detail,
        changes: { kind: "files", files: [["a.ts", 3]], totalFiles: 4, totalLines: 9 },
      }),
    ).toEqual({ files: [{ path: "a.ts", lines: 3 }], more: 3 });
  });

  test("run_feed_a_gate_shows_the_note_of_the_step_that_leads_into_it_and_the_changed_files", () => {
    const feed = fakeRunFeed("r-gate", "gate", NOW);
    const { run } = feed.answer;
    const view = viewOf(feed.answer);
    const gate = pendingGate(run);
    const detail = fakeRunDetail(feed);
    const review = gateReviewOf(run, view, gate, detail);
    // review <- tests (a command) <- implement: its last attempt's note, the command that decides the gate taken out.
    expect(review?.notes.map((n) => [n.key, n.from])).toEqual([
      [cardIdOf(run.runId, stepOf(feed.answer, "implement", 2)), "summary"],
    ]);
    expect(review?.notes[0]?.text).toContain("**What to decide:**");
    expect(review?.notes[0]?.text).not.toContain("kodel gate");
    expect(GATE_NOTE).toContain("kodel gate approve");
    expect(review?.changes?.files[0]).toEqual({
      path: "docs/plans/discount-code.md",
      lines: FAKE_PLAN.split("\n").length,
    });
    expect(gateReviewOf(run, view, null, detail)).toBeUndefined();
    // No detail yet: the notes show, the files are still being read.
    expect(gateReviewOf(run, view, gate, undefined)?.changes).toBeUndefined();
  });

  test("run_feed_a_note_falls_back_to_the_agents_last_words_then_to_the_nodes_report", () => {
    const feed = fakeRunFeed("r-gate", "gate", NOW);
    const { run } = feed.answer;
    const gate = pendingGate(run);
    const detail = fakeRunDetail(feed);
    for (const s of run.steps) if (s.slug === "implement") delete s.summary;
    const words = gateReviewOf(run, viewOf(feed.answer), gate, detail);
    expect(words?.notes.map((n) => [n.from, n.text])).toEqual([
      ["log", "All tests pass. Handing the step in."],
    ]);
    // Nothing said in the feed either: the agent's last message the node read before the gate.
    const quiet = gateReviewOf(run, viewOf({ ...feed.answer, events: [] }), gate, detail);
    expect(quiet?.notes.map((n) => n.text)).toEqual([GATE_WORDS]);
  });

  test("run_feed_after_a_join_a_gate_shows_one_note_per_branch_by_the_graph_not_the_feed", () => {
    const at = (min: number) => new Date(NOW + min * 60_000).toISOString();
    const agent = (slug: string, from: number, to: number, inputs: string[]): RunStep => ({
      slug,
      name: slug,
      status: "passed",
      attempt: 1,
      holder: { kind: "this_session" },
      startedAt: at(from),
      endedAt: at(to),
      summary: `note of ${slug}`,
      inputs,
    });
    const run = {
      runId: "r-join",
      pipelineName: "fork",
      status: "running" as const,
      steps: [
        agent("plan", 0, 1, []),
        {
          slug: "plan-ok",
          name: "Plan approval",
          status: "approved" as const,
          attempt: 1,
          holder: { kind: "human" as const, roles: [] },
          startedAt: at(1),
          endedAt: at(2),
          inputs: ["plan"],
        },
        // Two branches, interleaved in time; the docs branch closed last, outside the graph of the gate.
        agent("api", 2, 6, ["plan-ok"]),
        agent("ui", 2, 4, ["plan-ok"]),
        agent("docs", 2, 8, ["plan-ok"]),
        {
          slug: "join",
          name: "Join",
          status: "passed" as const,
          attempt: 1,
          holder: { kind: "platform" as const },
          startedAt: at(6),
          endedAt: at(6),
          inputs: ["api", "ui"],
        },
        {
          slug: "review",
          name: "Review",
          status: "waiting" as const,
          attempt: 1,
          holder: { kind: "human" as const, roles: [] },
          startedAt: at(9),
          inputs: ["join"],
        },
      ],
    };
    const review = gateReviewOf(
      run,
      viewOf({ ...fakeRunFeed("r-join", "gate", NOW).answer, events: [] }),
      { slug: "review" },
      undefined,
    );
    expect(review?.notes.map((n) => n.text)).toEqual(["note of ui", "note of api"]);
    // With no graph from the source, only the last agent attempt before the gate.
    const flat = { ...run, steps: run.steps.map(({ inputs: _, ...s }) => s) };
    const last = gateReviewOf(
      flat,
      viewOf({ ...fakeRunFeed("r-join", "gate", NOW).answer, events: [] }),
      { slug: "review" },
      undefined,
    );
    expect(last?.notes.map((n) => n.text)).toEqual(["note of docs"]);
  });

  test("run_feed_the_commands_that_decide_a_gate_are_taken_out_of_the_agents_text", () => {
    expect(
      withoutDecisionHints(
        [
          "Done.",
          "",
          "```bash",
          'kodel gate approve r_1 --reason "looks good"',
          'kodel gate reject r_1 --reason "…"',
          "```",
          "",
          "- `kodel gate approve r_1`",
          "$ node /x/kodel.js --root /p gate approve r_1",
          "Run `kodel gate approve` when you are happy.",
          "```ts",
          "const x = 1;",
          "```",
        ].join("\n"),
      ),
    ).toBe(
      [
        "Done.",
        "",
        "Run `kodel gate approve` when you are happy.",
        "```ts",
        "const x = 1;",
        "```",
      ].join("\n"),
    );
  });

  test("run_feed_a_changed_file_counts_its_lines_added_and_removed", () => {
    const plan = fakeRunDiff("docs/plans/discount-code.md");
    const cart = fakeRunDiff("src/cart.js");
    const tests = fakeRunDiff("test/cart.test.js");
    if (plan.kind !== "rows" || cart.kind !== "rows" || tests.kind !== "rows") {
      throw new Error("no rows");
    }
    expect(diffStat(plan.rows).removed).toBe(0);
    expect(diffStat(cart.rows)).toEqual({ added: 8, removed: 0 });
    expect(diffStat(tests.rows)).toEqual({ added: 5, removed: 1 });
  });

  test("run_feed_a_finished_attempt_lists_the_changed_files_its_edits_name", () => {
    const feed = fakeRunFeed("r-gate", "gate", NOW);
    const { run } = feed.answer;
    const files = filesOfAttempts(run, viewOf(feed.answer), runChangesOf(fakeRunDetail(feed)));
    const id = (slug: string, attempt: number) =>
      cardIdOf(run.runId, stepOf(feed.answer, slug, attempt));
    expect(files.get(id("plan", 1))).toEqual(["docs/plans/discount-code.md"]);
    expect(files.get(id("implement", 1))).toEqual(["src/cart.js", "test/cart.test.js"]);
    expect(files.get(id("implement", 2))).toEqual(["src/cart.js"]);
    // With no edit in the feed (written by a command), the files go to the last finished agent attempt.
    const quiet = { ...feed.answer, events: [] };
    const fallback = filesOfAttempts(run, viewOf(quiet), runChangesOf(fakeRunDetail(feed)));
    expect([...fallback.keys()]).toEqual([id("implement", 2)]);
    expect(fallback.get(id("implement", 2))).toHaveLength(3);
  });

  test("run_feed_the_time_is_split_by_step_with_the_wait_for_the_person_last", () => {
    const { answer, t0 } = fakeRunFeed("r-feed", "running", NOW);
    const time = timeOf(answer.run, t0 + 13 * 60_000);
    expect(time.parts.map((p) => [p.key, spanText(p.ms)])).toEqual([
      ["plan", "2m 40s"],
      ["implement", "7m 43s"],
      ["tests", "3s"],
      ["wait", "2m 09s"],
    ]);
    expect(time.tokens).toBe(38_200 + 61_400 + 22_300);
    expect(time.costUsd).toBeCloseTo(0.3, 5);
  });

  test("run_feed_an_agent_gone_in_the_middle_of_a_step_is_pinned_but_not_at_a_gate", () => {
    const running = fakeRunFeed("r-feed", "running", NOW).answer.run;
    expect(stoppedAgentStep(running, { state: "exited" })?.attempt).toBe(2);
    expect(stoppedAgentStep(running, { state: "lost" })?.slug).toBe("implement");
    expect(stoppedAgentStep(running, { state: "running" })).toBeNull();
    expect(stoppedAgentStep(running, undefined)).toBeNull();
    const gate = fakeRunFeed("r-gate", "gate", NOW).answer.run;
    expect(stoppedAgentStep(gate, { state: "exited" })).toBeNull();
  });

  test("run_feed_the_card_of_the_gate_that_waits_opens_by_itself", () => {
    const { answer } = fakeRunFeed("r-gate", "gate", NOW);
    const gate = pendingGate(answer.run);
    const review = stepOf(answer, "review");
    expect(openByDefault(review, null, gate)).toBe(true);
    // Without a gate that waits there, it stays a row like the others that ended.
    expect(openByDefault(review, null, null)).toBe(false);
    expect(openByDefault(stepOf(answer, "plan"), null, gate)).toBe(false);
  });

  test("run_feed_the_run_window_lists_each_artifact_once_with_its_latest_file", () => {
    const { run } = fakeRunFeed("r-feed", "running", NOW).answer;
    const step = run.steps[0];
    if (!step) throw new Error("no step");
    const twice: typeof run = {
      ...run,
      steps: [
        {
          ...step,
          artifacts: [{ name: "plan.md", kind: "file", fileId: "/attachment:plan.md@1" }],
        },
        { ...step, artifacts: [{ name: "notes", kind: "file" }] },
        {
          ...step,
          artifacts: [{ name: "plan.md", kind: "file", fileId: "/attachment:plan.md@2" }],
        },
      ],
    };
    expect(artifactsOf(twice)).toEqual([
      { name: "plan.md", fileId: "/attachment:plan.md@2" },
      { name: "notes" },
    ]);
  });

  test("run_feed_a_long_output_keeps_its_tail", () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const out = tail(text, 3).split("\n");
    expect(out).toEqual(["…", "line 47", "line 48", "line 49"]);
    expect(tail("a\nb\n\n")).toBe("a\nb");
  });
});

describe("the stream and the address", () => {
  test("run_feed_a_frame_of_the_stream_is_read_by_its_name_and_shape", () => {
    const { answer } = fakeRunFeed("r-feed", "running", NOW);
    expect(frameOf("run", JSON.stringify(answer.run))?.event).toBe("run");
    expect(frameOf("events", JSON.stringify({ events: [] }))).toEqual({
      event: "events",
      id: "",
      data: { events: [] },
    });
    expect(frameOf("delta", JSON.stringify({ messageId: "m3", text: "Hand" }))).toEqual({
      event: "delta",
      data: { messageId: "m3", text: "Hand" },
    });
    expect(frameOf("end", JSON.stringify({ status: "completed" }))?.event).toBe("end");
    expect(frameOf("reset", "{}")?.event).toBe("reset");
    // Anything else is no frame: an unknown name, text that is not JSON, data of another shape.
    expect(frameOf("message", "{}")).toBeNull();
    expect(frameOf("events", "not json")).toBeNull();
    expect(frameOf("events", JSON.stringify({ events: "x" }))).toBeNull();
    expect(frameOf("run", JSON.stringify({ runId: 1 }))).toBeNull();
    expect(frameOf("delta", JSON.stringify({ messageId: "m" }))).toBeNull();
  });

  test("run_feed_the_task_screen_has_an_address_and_the_run_window_one_that_keeps_the_place", () => {
    expect(workHash("my app", "r/1")).toBe("#/work/my%20app/r%2F1");
    expect(targetOf("#/work/my%20app/r%2F1")).toEqual({
      route: { kind: "work", project: "my app", run: "r/1" },
    });
    const work = { kind: "work", project: "etude", run: "r-feed" } as const;
    expect(targetOf(hashOf(work))).toEqual({ route: work });
    // The status of a board card opens the run's window beside the board: no place of its own.
    expect(runWindowHash("etude", "r-feed")).toBe("#/work/etude/r-feed/run");
    const target = targetOf(runWindowHash("my app", "r/1"));
    expect(target).toEqual({ run: "r/1", project: "my app" });
    expect(windowOf(target)).toEqual({ kind: "run", id: "r/1", project: "my app" });
    // A malformed one is the home, as every other address that leads nowhere.
    expect(targetOf("#/work/%zz/r")).toEqual({ route: { kind: "home" } });
  });
});

describe("the fake node's feed, through the client", () => {
  let node: FakeNode;
  beforeAll(async () => {
    node = await startFakeNode();
  });
  afterAll(() => node.close());

  const client = () => {
    const c = createNodeClient({
      baseUrl: "http://localhost",
      auth: { kind: "transport" },
      fetch: (input, init) => fetch(input, { ...init, unix: node.socket }),
    });
    c.setProject("etude");
    return c;
  };

  test("run_feed_the_fake_node_serves_a_feed_streams_a_decision_and_answers_a_message", async () => {
    const api = client();
    const answer = await api.runFeed("r-gate");
    expect(pendingGate(answer.run)?.slug).toBe("review");
    // The gate's review: the detail names the changed files, and a file's diff is served by path.
    const review = gateReviewOf(
      answer.run,
      viewOf(answer),
      pendingGate(answer.run),
      await api.detail("r-gate"),
    );
    expect(review?.notes).toHaveLength(1);
    expect(review?.changes?.files.map((f) => f.path)).toContain("docs/plans/discount-code.md");
    const plan = await api.diff("r-gate", "docs/plans/discount-code.md");
    const text =
      plan.kind === "rows"
        ? plan.rows
            .filter((r) => r.kind === "add")
            .map((r) => r.segs.map((s) => s.text).join(""))
            .join("\n")
        : undefined;
    expect(text).toBe(FAKE_PLAN);
    expect(answer.cursor).toBe(`kw-r-gate:${answer.events.length}`);
    const frames: string[] = [];
    const stream = api.runFeedEvents("r-gate", answer.cursor, {
      events: Object.fromEntries(
        ["run", "events", "end"].map((name) => [
          name,
          (data: string) => {
            const frame = frameOf(name, data);
            if (frame) frames.push(frame.event);
          },
        ]),
      ),
    });
    // The stream is open before the decision: its first comment came.
    await Bun.sleep(50);
    const { flow, result } = await api.check(
      "r-gate",
      { kind: "gate", node: "review", attempt: 1, prompt: "", command: "" },
      "approve",
    );
    expect(result).toEqual({ ok: true, questions: [] });
    expect((await api.decide("r-gate", flow)).ok).toBe(true);
    for (let i = 0; i < 40 && !frames.includes("end"); i++) await Bun.sleep(25);
    stream.close();
    expect(frames).toEqual(["run", "events", "end"]);
    expect((await api.runFeed("r-gate")).run.status).toBe("completed");
    // A message to the agent of the run that goes on is answered in its feed.
    await api.agentSend("r-feed", "Keep the codes sorted.");
    const after = await api.runFeed("r-feed");
    const items = feedItems(after.run, after.start, viewOf(after));
    expect(items.at(-2)).toMatchObject({ kind: "entry", entry: { kind: "prompt" } });
    expect(items.at(-1)).toMatchObject({ kind: "entry", entry: { kind: "response" } });
    // The test handle puts the feeds back as they started.
    await setFakeNode(node.socket, { feeds: "reset" });
    expect(pendingGate((await api.runFeed("r-gate")).run)?.slug).toBe("review");
  });
});
