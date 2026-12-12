import { describe, expect, test } from "bun:test";
import {
  buildFeedView,
  createFeedViewCache,
  EMPTY_FEED,
  type FeedEntry,
  type FeedEvent,
  type FeedTurn,
  type FeedView,
  previewFromInput,
} from "../src/index";

function must<V>(v: V | null | undefined): V {
  if (v === null || v === undefined) throw new Error("expected a value");
  return v;
}

const ev = (
  seq: number,
  type: string,
  payload: Record<string, unknown>,
  extra: Partial<FeedEvent> = {},
): FeedEvent => ({
  seq,
  ts: new Date(Date.UTC(2026, 8, 27, 12, 0, seq)).toISOString(),
  type,
  task_id: null,
  run_id: null,
  node_slug: null,
  payload,
  ...extra,
});

const state = (events: FeedEvent[]) => ({
  ...EMPTY_FEED,
  events,
  lastSeq: events.at(-1)?.seq ?? -1,
});

const chunk = (view: FeedView, key: string, idx: number): FeedEntry[] =>
  must(must(view.stepLogs[key])[idx]);

describe("steps and subagents in the view", () => {
  test("run_feed_a_pipeline_step_event_is_keyed_by_run_node_and_attempt", () => {
    const view = buildFeedView(
      state([
        ev(
          1,
          "pipeline.step",
          { node_slug: "impl", status: "passed", attempt: 2 },
          { run_id: "r1" },
        ),
      ]),
      [],
    );
    expect(view.steps["ev-1"]).toEqual({ runId: "r1", node: "impl", attempt: 2 });
  });

  test("run_feed_a_subagent_has_its_own_log_tokens_result_model_and_tools", () => {
    const view = buildFeedView(
      state([
        ev(1, "turn.start", { turn_id: "t", message_id: "m" }),
        ev(2, "subagent.start", {
          subagent_id: "sa",
          description: "Explore protocol",
          model: "anthropic/haiku",
          tools: ["read", "grep"],
        }),
        ev(3, "tool.call", {
          parent_id: "sa",
          call_id: "c1",
          tool: "grep",
          object: "session.step",
        }),
        ev(4, "tool.result", { parent_id: "sa", call_id: "c1", ok: true, output: "3 hits" }),
        ev(5, "usage", { parent_id: "sa", tokens_in: 900, tokens_out: 100 }),
        ev(8, "subagent.end", {
          subagent_id: "sa",
          status: "ok",
          summary: "Found the frame builder",
        }),
      ]),
      [],
    );
    const sub = must(view.subagents["ev-2"]);
    expect(sub).toMatchObject({
      title: "Explore protocol",
      status: "passed",
      tokens: 1000,
      summary: "Found the frame builder",
      durationMs: 6000,
      params: [
        { key: "model", value: "anthropic/haiku" },
        { key: "tools", value: "read, grep" },
      ],
    });
    expect(sub.log.map((e) => [e.kind, e.title, e.preview])).toEqual([
      ["tool_call", "grep", "session.step"],
    ]);
    expect(sub.bodies[must(sub.log[0]).id]?.output).toBe("3 hits");
    // A subagent's action stays out of the main feed (its line counts it).
    expect(view.entries.some((e) => e.id === "ev-3")).toBe(false);
  });

  test("run_feed_older_events_with_no_parent_id_give_an_empty_log_and_a_result", () => {
    const view = buildFeedView(
      state([
        ev(1, "subagent.start", { subagent_id: "sa", description: "x" }),
        ev(2, "subagent.end", { subagent_id: "sa", status: "failed", summary: "nope" }),
      ]),
      [],
    );
    expect(view.subagents["ev-1"]).toMatchObject({ status: "failed", log: [], summary: "nope" });
  });

  test("run_feed_a_subagent_after_a_task_call_is_delegated_and_one_of_a_step_carries_the_step", () => {
    const view = buildFeedView(
      state([
        ev(1, "tool.call", { call_id: "c1", tool: "task" }),
        ev(2, "subagent.start", { subagent_id: "d", description: "delegated" }),
        ev(
          3,
          "subagent.start",
          { subagent_id: "s", description: "step" },
          {
            run_id: "r1",
            node_slug: "impl",
          },
        ),
      ]),
      [],
    );
    expect(view.subagents["ev-2"]).toMatchObject({ origin: "delegated" });
    expect(view.subagents["ev-2"]).not.toHaveProperty("runId");
    expect(view.subagents["ev-3"]).toMatchObject({ origin: "step", runId: "r1", node: "impl" });
  });
});

describe("a step handed back to the agent", () => {
  test("run_feed_a_second_turn_with_the_same_message_is_a_repeat_mark_not_a_new_prompt", () => {
    const view = buildFeedView(
      state([
        ev(1, "turn.start", { turn_id: "t1", message_id: "m1" }),
        ev(2, "turn.end", { turn_id: "t1", status: "completed" }),
        ev(3, "turn.start", { turn_id: "t2", message_id: "m1" }),
        ev(4, "turn.end", { turn_id: "t2", status: "completed" }),
      ]),
      [{ id: "m1", turn_index: 0, prompt: "Step · Implement", status: "completed" }],
    );
    const prompts = view.entries.filter((e) => e.kind === "prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]?.repeat).toBeUndefined();
    expect(prompts[1]?.repeat).toBe(true);
  });

  test("run_feed_a_call_label_comes_from_its_json_input_and_junk_gives_none", () => {
    expect(previewFromInput('{"path":"src/a.ts","x":1}')).toBe("src/a.ts");
    expect(previewFromInput('{"task_id":"PLT-2"}')).toBe("PLT-2");
    expect(previewFromInput('{"command":"bun test\\nsecond"}')).toBe("bun test");
    expect(previewFromInput('{"unknown":"value"}')).toBe("value");
    expect(previewFromInput('{"n":5}')).toBe("");
    expect(previewFromInput('{"path":"trunc')).toBe("");
    expect(previewFromInput("")).toBe("");
    const view = buildFeedView(
      state([
        ev(1, "turn.start", { turn_id: "t", message_id: "m" }),
        ev(2, "tool.call", {
          call_id: "c1",
          tool: "repo_read_file",
          input: '{"path":"AGENTS.md"}',
        }),
      ]),
      [],
    );
    expect(view.entries.find((e) => e.kind === "tool_call")?.preview).toBe("AGENTS.md");
  });

  test("run_feed_a_step_instruction_goes_to_step_prompts_not_to_the_feed", () => {
    const view = buildFeedView(
      state([
        ev(
          1,
          "turn.start",
          { turn_id: "t1", message_id: "m1" },
          { run_id: "r1", node_slug: "analyze" },
        ),
        ev(2, "message", { turn_id: "t1", text: "done" }),
        ev(3, "turn.end", { turn_id: "t1", status: "completed" }),
        // A second attempt of the same node: a second instruction, in the order of attempts.
        ev(
          4,
          "turn.start",
          { turn_id: "t2", message_id: "m2" },
          { run_id: "r1", node_slug: "analyze" },
        ),
        ev(5, "turn.end", { turn_id: "t2", status: "completed" }),
        // A person's message, as before.
        ev(6, "turn.start", { turn_id: "t3", message_id: "m3" }),
        ev(7, "turn.end", { turn_id: "t3", status: "completed" }),
      ]),
      [
        { id: "m1", turn_index: 0, prompt: "Analyse PLT-2", status: "completed" },
        { id: "m2", turn_index: 1, prompt: "Improve the analysis", status: "completed" },
        { id: "m3", turn_index: 2, prompt: "And the tests?", status: "completed" },
      ],
    );
    expect(view.stepPrompts["r1:analyze"]).toEqual(["Analyse PLT-2", "Improve the analysis"]);
    const prompts = view.entries.filter((e) => e.kind === "prompt").map((e) => e.text);
    expect(prompts).toEqual(["And the tests?"]);
  });

  test("run_feed_turns_of_one_attempt_share_one_log_and_a_new_attempt_starts_one", () => {
    // claude goes on by itself after its background work: a new message of the same attempt adds to its log.
    const stamp = { run_id: "r1", node_slug: "critique" };
    const view = buildFeedView(
      state([
        ev(1, "turn.start", { turn_id: "t1", message_id: "m1", attempt: 2 }, stamp),
        ev(2, "message", { text: "Critics are working" }, stamp),
        ev(3, "turn.end", { turn_id: "t1", status: "completed" }, stamp),
        ev(4, "turn.start", { turn_id: "t2", message_id: "m2", attempt: 2 }, stamp),
        ev(5, "message", { text: "Got the tests critic" }, stamp),
        ev(6, "turn.end", { turn_id: "t2", status: "completed" }, stamp),
        ev(7, "turn.start", { turn_id: "t3", message_id: "m3", attempt: 3 }, stamp),
        ev(8, "message", { text: "Again" }, stamp),
        ev(9, "turn.end", { turn_id: "t3", status: "completed" }, stamp),
      ]),
      [
        { id: "m1", turn_index: 0, prompt: "Critique the plan", status: "completed" },
        { id: "m2", turn_index: 1, prompt: null, status: "completed" },
        { id: "m3", turn_index: 2, prompt: "Critique it again", status: "completed" },
      ],
    );
    const texts = (idx: number) => chunk(view, "r1:critique", idx).map((e) => e.text);
    expect(texts(0)).toEqual(["Critics are working", "Got the tests critic"]);
    expect(texts(1)).toEqual(["Again"]);
    expect(view.stepPrompts["r1:critique"]).toEqual(["Critique the plan", "Critique it again"]);
  });

  test("run_feed_lead_entries_are_the_first_turn_of_an_attempt_apart_from_the_orchestrator", () => {
    // With a delegate, the first turn is the delegate's work; the same message again is the orchestrator's check.
    const stamp = { run_id: "r1", node_slug: "impl" };
    const view = buildFeedView(
      state([
        ev(1, "turn.start", { turn_id: "d1", message_id: "m1" }, stamp),
        ev(2, "tool.call", { call_id: "c1", tool: "bash", object: "bun test" }, stamp),
        ev(3, "tool.result", { call_id: "c1", ok: true, output: "ok" }, stamp),
        ev(4, "message", { text: "Done" }, stamp),
        ev(5, "turn.end", { turn_id: "d1", status: "completed" }, stamp),
        ev(6, "turn.start", { turn_id: "o1", message_id: "m1" }, stamp),
        ev(7, "message", { text: "Checking" }, stamp),
        ev(8, "turn.end", { turn_id: "o1", status: "completed" }, stamp),
        // A second attempt (a new message): its first turn is the delegate again.
        ev(9, "turn.start", { turn_id: "d2", message_id: "m2" }, stamp),
        ev(10, "message", { text: "Improved" }, stamp),
        ev(11, "turn.end", { turn_id: "d2", status: "completed" }, stamp),
      ]),
      [
        { id: "m1", turn_index: 0, prompt: "Implement", status: "completed" },
        { id: "m2", turn_index: 1, prompt: "Improve", status: "completed" },
      ],
    );
    const find = (id: string) =>
      must(view.stepLogs["r1:impl"])
        .flat()
        .find((e) => e.id === id);
    expect(find("ev-4")?.text).toBe("Done");
    // The result is merged into the call's line (ev-2): it has no line of its own.
    expect(Object.keys(view.stepLeadEntries).sort()).toEqual(["ev-10", "ev-2", "ev-4"]);
    expect(view.stepLeadEntries["ev-7"]).toBeUndefined();
  });

  describe("the lines of a step go into stepLogs", () => {
    const stamp = { run_id: "r1", node_slug: "impl" };
    const events = (): FeedEvent[] => [
      ev(1, "turn.start", { turn_id: "t1", message_id: "m1" }, stamp),
      ev(2, "message", { turn_id: "t1", text: "Starting" }, stamp),
      ev(3, "tool.call", { call_id: "c1", tool: "bash", object: "bun test" }, stamp),
      ev(4, "tool.result", { call_id: "c1", ok: true, output: "ok" }, stamp),
      ev(5, "message", { turn_id: "t1", text: "Done" }, stamp),
      ev(6, "turn.end", { turn_id: "t1", status: "completed" }, stamp),
      // The session's work outside the step stays in the feed.
      ev(7, "turn.start", { turn_id: "t2", message_id: "m2" }),
      ev(8, "message", { turn_id: "t2", text: "An answer to the person" }),
      ev(9, "turn.end", { turn_id: "t2", status: "completed" }),
      // A second attempt of the same step: a second turn.
      ev(10, "turn.start", { turn_id: "t3", message_id: "m3" }, stamp),
      ev(11, "message", { turn_id: "t3", text: "Fixing" }, stamp),
      ev(12, "turn.end", { turn_id: "t3", status: "completed" }, stamp),
    ];
    const turns: FeedTurn[] = [
      { id: "m1", turn_index: 0, prompt: "The step's instruction", status: "completed" },
      { id: "m2", turn_index: 1, prompt: "What next?", status: "completed" },
      { id: "m3", turn_index: 2, prompt: "The step's instruction 2", status: "completed" },
    ];

    test("run_feed_step_lines_go_to_step_logs_by_turn_in_order_and_not_to_the_feed", () => {
      const view = buildFeedView(state(events()), turns);
      expect(view.entries.map((e) => e.text ?? e.kind)).toEqual([
        "What next?",
        "An answer to the person",
      ]);
      expect(view.stepLogs["r1:impl"]).toHaveLength(2);
      const first = chunk(view, "r1:impl", 0);
      expect(first.map((e) => e.text ?? e.preview ?? e.kind)).toEqual([
        "Starting",
        "bun test",
        "Done",
      ]);
      expect(chunk(view, "r1:impl", 1).map((e) => e.text)).toEqual(["Fixing"]);
      // The content of actions is in the common bodies.
      const call = must(first.find((e) => e.kind === "tool_call"));
      expect(view.bodies[call.id]).toBeDefined();
      expect(view.stepByMessage).toMatchObject({
        m1: { key: "r1:impl", idx: 0 },
        m3: { key: "r1:impl", idx: 1 },
      });
    });

    test("run_feed_a_running_and_a_closed_step_have_the_same_lines", () => {
      const all = events();
      const running = buildFeedView(state(all.slice(0, 5)), turns);
      const done = buildFeedView(state(all), turns);
      expect(running.entries).toHaveLength(0);
      expect(chunk(running, "r1:impl", 0).map((e) => e.id)).toEqual(
        chunk(done, "r1:impl", 0).map((e) => e.id),
      );
    });

    test("run_feed_live_text_of_a_step_turn_goes_to_its_block_and_other_live_text_to_the_end", () => {
      const cache = createFeedViewCache();
      const s = state(events());
      const v = cache({ ...s, live: { m3: "typing…", m2: "answering…" } }, turns);
      expect(chunk(v, "r1:impl", 1).at(-1)).toMatchObject({ streaming: true, text: "typing…" });
      expect(v.entries.at(-1)).toMatchObject({ streaming: true, text: "answering…" });
      // With no live text, the view is as it was.
      expect(chunk(cache({ ...s, live: {} }, turns), "r1:impl", 1)).toHaveLength(1);
    });

    test("run_feed_the_host_step_closed_message_is_a_line_of_that_step_and_keeps_its_text", () => {
      const view = buildFeedView(
        state([
          ev(1, "turn.start", { turn_id: "t1", message_id: "m1" }, stamp),
          ev(2, "message", { turn_id: "t1", text: "Working" }, stamp),
          ev(3, "turn.end", { turn_id: "t1", status: "completed" }, stamp),
          ev(
            4,
            "pipeline.step",
            { node_slug: "impl", status: "passed", attempt: 1 },
            { run_id: "r1" },
          ),
          ev(5, "message", { text: 'Step "Implementation" closed: passed. Done, it works' }),
          // A plain answer, and the same form with no pipeline.step before it, stay answers.
          ev(6, "message", { text: "A plain answer" }),
          ev(7, "message", { text: 'Step "X" closed: passed. a quote in an answer' }),
        ]),
        [{ id: "m1", turn_index: 0, prompt: "Instruction", status: "completed" }],
      );
      expect(view.entries.filter((e) => e.kind === "response").map((e) => e.text)).toEqual([
        "A plain answer",
        'Step "X" closed: passed. a quote in an answer',
      ]);
      const log = chunk(view, "r1:impl", 0);
      expect(log.map((e) => e.kind)).toEqual(["response", "pipeline_step"]);
      const close = must(log[1]);
      expect(close.title).toBe("Implementation");
      expect(close.decision).toBe("passed");
      // Nothing is hidden: the whole text is the line's body.
      expect(view.bodies[close.id]?.output).toBe(
        'Step "Implementation" closed: passed. Done, it works',
      );
    });

    test("run_feed_an_older_check_result_message_is_a_line_of_the_step_not_an_answer", () => {
      const view = buildFeedView(
        state([
          ev(
            1,
            "turn.start",
            { turn_id: "t1", message_id: "m1" },
            { run_id: "r1", node_slug: "verify" },
          ),
          ev(
            2,
            "pipeline.step",
            { node_slug: "verify", status: "failed", attempt: 1 },
            { run_id: "r1" },
          ),
          ev(3, "message", {
            text: 'Check "verify" failed. command exited 127\nsh: 1: bun: not found',
          }),
          ev(4, "message", { text: 'Check "X" failed. a quote with no pipeline.step before it' }),
        ]),
        [{ id: "m1", turn_index: 0, prompt: "Run pipeline step verify.", status: "completed" }],
      );
      expect(view.entries.filter((e) => e.kind === "response").map((e) => e.text)).toEqual([
        'Check "X" failed. a quote with no pipeline.step before it',
      ]);
      const close = must(chunk(view, "r1:verify", 0).find((e) => e.kind === "pipeline_step"));
      expect(close.title).toBe("verify");
      expect(close.decision).toBe("failed");
      expect(view.bodies[close.id]?.output).toContain("command exited 127");
    });

    test("run_feed_with_group_steps_off_the_feed_is_flat", () => {
      const view = buildFeedView(state(events()), turns, { groupSteps: false });
      expect(view.stepLogs).toEqual({});
      expect(view.entries.some((e) => e.text === "Starting")).toBe(true);
    });
  });
});
