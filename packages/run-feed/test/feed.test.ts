import { describe, expect, test } from "bun:test";
import {
  buildFeedView,
  EMPTY_FEED,
  type FeedEntry,
  type FeedEvent,
  type FeedTurn,
  type FeedView,
  feedReducer,
} from "../src/index";

function must<V>(v: V | null | undefined): V {
  if (v === null || v === undefined) throw new Error("expected a value");
  return v;
}

let seq = 0;
function ev(type: string, payload: Record<string, unknown>, s?: number): FeedEvent {
  const n = s ?? seq++;
  return {
    seq: n,
    ts: new Date(Date.UTC(2026, 8, 26, 12, 0, n)).toISOString(),
    type,
    task_id: null,
    run_id: null,
    node_slug: null,
    payload: { type, seq: n, ...payload },
  };
}

const turns: FeedTurn[] = [
  { id: "m1", turn_index: 0, prompt: "fix the timeout", status: "done" },
  { id: "m2", turn_index: 1, prompt: "and commit", status: "queued" },
];

function feed(events: FeedEvent[]) {
  return feedReducer(EMPTY_FEED, { type: "events", events });
}

const firstApproval = (v: FeedView) => must(Object.values(v.approvals)[0]);

describe("the reducer", () => {
  test("run_feed_events_are_kept_by_seq_without_repeats_in_any_order", () => {
    seq = 0;
    const a = ev("message", { text: "a" }, 2);
    const b = ev("message", { text: "b" }, 1);
    let s = feedReducer(EMPTY_FEED, { type: "events", events: [a, b] });
    s = feedReducer(s, { type: "events", events: [a] });
    expect(s.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(s.lastSeq).toBe(2);
  });

  test("run_feed_a_repeat_with_nothing_new_is_the_same_state_object", () => {
    const s = feed([ev("message", { text: "a" }, 5)]);
    expect(feedReducer(s, { type: "events", events: [ev("message", { text: "a" }, 5)] })).toBe(s);
  });

  test("run_feed_deltas_add_up_by_message_and_go_out_when_the_turn_answers", () => {
    seq = 0;
    let s = feed([ev("turn.start", { turn_id: "t1", message_id: "m1" })]);
    s = feedReducer(s, { type: "delta", messageId: "m1", text: "Do" });
    s = feedReducer(s, { type: "delta", messageId: "m1", text: "ne" });
    expect(s.live.m1).toBe("Done");
    s = feedReducer(s, {
      type: "events",
      events: [ev("message", { turn_id: "t1", text: "Done." })],
    });
    expect(s.live.m1).toBeUndefined();
    const v = buildFeedView(s, turns);
    expect(v.entries.filter((e) => e.kind === "response").map((e) => e.text)).toEqual(["Done."]);
  });

  test("run_feed_reset_drops_everything", () => {
    const s = feed([ev("message", { text: "a" }, 1)]);
    expect(feedReducer(s, { type: "reset" })).toBe(EMPTY_FEED);
  });
});

describe("live text and a message with no turn_id", () => {
  // A message event carries no turn_id: its turn is the one it lies in.
  test("run_feed_text_before_a_tool_call_is_not_shown_twice_while_the_turn_waits_for_approval", () => {
    seq = 0;
    let s = feed([ev("turn.start", { turn_id: "t1", message_id: "m1" })]);
    s = feedReducer(s, { type: "delta", messageId: "m1", text: "Let me read the log:" });
    expect(s.live.m1).toBe("Let me read the log:");
    s = feedReducer(s, {
      type: "events",
      events: [
        ev("message", { text: "Let me read the log:" }),
        ev("tool.call", { call_id: "c1", tool: "task_step_log" }),
        ev("approval.request", { approval_id: "a1", call_id: "c1" }),
      ],
    });
    // The turn did not end, but the streamed copy is no longer needed.
    expect(s.live.m1).toBeUndefined();
    const texts = buildFeedView(s, turns)
      .entries.filter((e) => e.kind === "response")
      .map((e) => e.text);
    expect(texts).toEqual(["Let me read the log:"]);
  });

  test("run_feed_the_next_model_step_of_the_same_turn_streams_again_and_is_kept", () => {
    seq = 0;
    let s = feed([ev("turn.start", { turn_id: "t1", message_id: "m1" })]);
    s = feedReducer(s, { type: "delta", messageId: "m1", text: "step 1" });
    s = feedReducer(s, { type: "events", events: [ev("message", { text: "step 1" })] });
    s = feedReducer(s, { type: "delta", messageId: "m1", text: "step 2 goes" });
    // An event with no answer text does not put out the second step's live text.
    s = feedReducer(s, { type: "events", events: [ev("usage", {})] });
    expect(s.live.m1).toBe("step 2 goes");
    s = feedReducer(s, { type: "events", events: [ev("message", { text: "step 2 goes" })] });
    expect(s.live.m1).toBeUndefined();
  });

  test("run_feed_a_subagent_message_does_not_put_out_the_top_level_live_text", () => {
    seq = 0;
    let s = feed([ev("turn.start", { turn_id: "t1", message_id: "m1" })]);
    s = feedReducer(s, { type: "delta", messageId: "m1", text: "writing" });
    s = feedReducer(s, {
      type: "events",
      events: [ev("message", { text: "from the subagent", parent_id: "sub-1" })],
    });
    expect(s.live.m1).toBe("writing");
  });
});

describe("the view", () => {
  test("run_feed_a_person_message_comes_from_the_turns_and_the_answer_is_the_whole_text", () => {
    seq = 0;
    const v = buildFeedView(
      feed([
        ev("turn.start", { turn_id: "t1", message_id: "m1" }),
        ev("message", { turn_id: "t1", text: "Done" }),
      ]),
      turns,
    );
    expect(v.entries.map((e) => [e.kind, e.text])).toEqual([
      ["prompt", "fix the timeout"],
      ["response", "Done"],
    ]);
  });

  test("run_feed_a_tool_call_and_its_result_are_one_line_with_file_diff_error_and_body", () => {
    seq = 0;
    const v = buildFeedView(
      feed([
        ev("tool.call", {
          call_id: "c1",
          tool: "edit",
          verb: "edit",
          object: "src/a.ts",
          input: '{"path":"src/a.ts"}',
        }),
        ev("tool.result", {
          call_id: "c1",
          ok: true,
          output: "ok",
          diffstat: { added: 4, removed: 2 },
        }),
        ev("tool.call", {
          call_id: "c2",
          tool: "bash",
          verb: "run",
          object: "bun test",
          input: "{}",
        }),
        ev("tool.result", { call_id: "c2", ok: true, exit: 1, output: "1 fail" }),
      ]),
      turns,
    );
    const [edit, bash] = v.entries.map(must);
    expect(edit).toMatchObject({
      kind: "tool_call",
      title: "edit",
      file_path: "src/a.ts",
      lines_added: 4,
      lines_removed: 2,
      has_body: true,
    });
    expect(bash).toMatchObject({ title: "bash", preview: "bun test", status: "error" });
    expect(v.bodies[must(bash).id]).toMatchObject({ input: "{}", output: "1 fail" });
  });

  test("run_feed_an_mcp_call_with_no_object_is_labelled_from_its_input", () => {
    seq = 0;
    const v = buildFeedView(
      feed([ev("tool.call", { call_id: "c1", tool: "task_get", input: '{"key":"PLT-7"}' })]),
      turns,
    );
    expect(v.entries[0]?.preview).toBe("PLT-7");
  });

  describe("the context taken", () => {
    const usage = (inT: number, outT: number, extra: Record<string, unknown> = {}) =>
      ev("usage", { model: "p/m", tokens_in: inT, tokens_out: outT, ...extra });

    test("run_feed_no_usage_no_context", () => {
      seq = 0;
      expect(buildFeedView(feed([ev("message", { text: "a" })]), turns).context).toBeNull();
    });

    test("run_feed_the_context_is_the_last_model_step_and_the_window_comes_from_the_event", () => {
      seq = 0;
      const v = buildFeedView(
        feed([
          usage(1_000, 200, { context_window: 200_000 }),
          usage(5_000, 300, { context_window: 200_000 }),
        ]),
        turns,
      );
      expect(v.context).toEqual({ tokens: 5_300, window: 200_000 });
      // What the session spent still adds up.
      expect(v.tokens).toBe(6_500);
    });

    test("run_feed_events_with_no_window_give_a_null_window", () => {
      seq = 0;
      expect(buildFeedView(feed([usage(10, 5)]), turns).context).toEqual({
        tokens: 15,
        window: null,
      });
    });

    test("run_feed_after_a_compaction_the_context_is_its_after_tokens_until_the_next_usage", () => {
      seq = 0;
      const before = usage(150_000, 10, { context_window: 200_000 });
      const compacted = ev("context.compacted", { before_tokens: 160_000, after_tokens: 20_000 });
      const v = buildFeedView(feed([before, compacted]), turns);
      expect(v.context).toEqual({ tokens: 20_000, window: 200_000 });
      const after = usage(21_000, 500);
      // The window is kept when the new event has none.
      expect(buildFeedView(feed([before, compacted, after]), turns).context).toEqual({
        tokens: 21_500,
        window: 200_000,
      });
    });

    test("run_feed_a_subagent_usage_does_not_move_the_session_context", () => {
      seq = 0;
      const v = buildFeedView(
        feed([
          ev("subagent.start", { subagent_id: "s1", description: "x" }),
          usage(1_000, 100, { context_window: 200_000 }),
          usage(90_000, 10, { parent_id: "s1", context_window: 32_000 }),
        ]),
        turns,
      );
      expect(v.context).toEqual({ tokens: 1_100, window: 200_000 });
    });
  });

  describe("rule events: when to read the session's rules again", () => {
    const rule = { tool: "bash", class: "exec", detail: "git status" };

    test("run_feed_allow_in_session_with_a_rule_and_a_revoked_rule_count_and_nothing_else", () => {
      seq = 0;
      const v = buildFeedView(
        feed([
          ev("approval.resolved", { approval_id: "a1", decision: "approve_always", rule }),
          ev("approval.resolved", { approval_id: "a2", decision: "approve" }),
          // No rule (a destructive action).
          ev("approval.resolved", { approval_id: "a3", decision: "approve_always" }),
          ev("approval.resolved", { approval_id: "a4", decision: "auto", via: "rule", rule }),
          ev("approval.rule.revoked", { rule }),
        ]),
        turns,
      );
      expect(v.ruleEvents).toBe(2);
    });

    test("run_feed_no_rule_events_is_zero", () => {
      seq = 0;
      expect(buildFeedView(feed([ev("message", { text: "a" })]), turns).ruleEvents).toBe(0);
    });
  });

  describe("a permission decision lives on the call's line", () => {
    const call = (id: string, tool = "edit", extra: Record<string, unknown> = {}) =>
      ev("tool.call", { call_id: id, tool, verb: tool, object: "src/a.ts", input: "{}", ...extra });
    const ask = (aid: string, cid: string) =>
      ev("approval.request", {
        approval_id: aid,
        call_id: cid,
        tool: "edit",
        class: "edit",
        summary: "Edit src/a.ts",
      });
    const entryOf = (v: FeedView, tool = "edit"): FeedEntry =>
      must(v.entries.find((x) => x.kind === "tool_call" && x.title === tool));

    test("run_feed_a_request_makes_no_line_of_its_own_and_the_call_is_pending", () => {
      seq = 0;
      const v = buildFeedView(feed([call("c1"), ask("a1", "c1")]), turns);
      expect(v.entries).toHaveLength(1);
      expect(entryOf(v).permission).toEqual({ status: "pending", via: "user" });
      // The pinned card still gets the request.
      expect(firstApproval(v)).toMatchObject({ status: "pending", callId: "c1" });
    });

    test("run_feed_a_person_decision_with_a_note_and_allow_in_session_with_its_rule", () => {
      seq = 0;
      const rule = { tool: "edit", class: "edit", detail: "src" };
      const v = buildFeedView(
        feed([
          call("c1"),
          ask("a1", "c1"),
          ev("approval.resolved", {
            approval_id: "a1",
            decision: "approve_always",
            via: "user",
            rule,
          }),
          call("c2"),
          ask("a2", "c2"),
          ev("approval.resolved", { approval_id: "a2", decision: "deny", note: "leave it" }),
        ]),
        turns,
      );
      const [first, second] = v.entries.filter((x) => x.kind === "tool_call");
      expect(first?.permission).toEqual({ status: "allowed", via: "user", always: true, rule });
      expect(second?.permission).toEqual({ status: "denied", via: "user", note: "leave it" });
    });

    test("run_feed_a_policy_decision_links_by_call_id_and_names_the_policy", () => {
      seq = 0;
      const v = buildFeedView(
        feed([
          call("c1"),
          ev("approval.resolved", {
            approval_id: "x1",
            decision: "auto",
            call_id: "c1",
            via: "policy",
            policy: "auto_edits",
          }),
        ]),
        turns,
      );
      expect(entryOf(v).permission).toEqual({
        status: "allowed",
        via: "policy",
        policy: "auto_edits",
      });
      expect(Object.keys(v.approvals)).toHaveLength(0);
    });

    test("run_feed_a_rule_decision_carries_the_rule", () => {
      seq = 0;
      const rule = { tool: "bash", class: "exec", detail: "git status" };
      const v = buildFeedView(
        feed([
          call("c1", "bash"),
          ev("approval.resolved", {
            approval_id: "x1",
            decision: "auto",
            call_id: "c1",
            via: "rule",
            rule,
          }),
        ]),
        turns,
      );
      expect(entryOf(v, "bash").permission).toEqual({ status: "allowed", via: "rule", rule });
    });

    test("run_feed_a_broken_rule_payload_and_a_call_with_no_decision_do_not_break_the_feed", () => {
      seq = 0;
      const v = buildFeedView(
        feed([
          call("c1"),
          ev("approval.resolved", {
            approval_id: "x1",
            decision: "auto",
            call_id: "c1",
            via: "rule",
            rule: { tool: 5 },
          }),
          call("c2", "read"),
        ]),
        turns,
      );
      expect(entryOf(v).permission).toEqual({ status: "allowed", via: "rule" });
      expect(entryOf(v, "read").permission).toBeUndefined();
    });

    test("run_feed_a_decision_for_a_call_not_in_the_feed_does_not_throw", () => {
      seq = 0;
      expect(() =>
        buildFeedView(
          feed([
            ev("approval.resolved", {
              approval_id: "x1",
              decision: "auto",
              call_id: "no-such-call",
              via: "policy",
              policy: "auto",
            }),
          ]),
          turns,
        ),
      ).not.toThrow();
    });

    test("run_feed_a_turn_the_source_closed_before_a_decision_aborts_the_permission", () => {
      seq = 0;
      const open = [
        ev("turn.start", { turn_id: "t1", message_id: "m1" }),
        call("c1"),
        ask("a1", "c1"),
      ];
      const failed: FeedTurn[] = [
        { id: "m1", turn_index: 0, prompt: "x", status: "failed", error_message: "runner lost" },
      ];
      const v = buildFeedView(feed(open), failed);
      expect(entryOf(v).permission).toEqual({ status: "aborted", via: "user" });
      expect(firstApproval(v).status).toBe("aborted");
    });
  });

  describe("the input of an edit reaches its approval", () => {
    const call = (id: string, tool: string, input: string, extra: Record<string, unknown> = {}) =>
      ev("tool.call", { call_id: id, tool, verb: tool, object: "src/a.ts", input, ...extra });
    const ask = (aid: string, cid: string, tool: string, extra: Record<string, unknown> = {}) =>
      ev("approval.request", {
        approval_id: aid,
        call_id: cid,
        tool,
        class: "edit",
        summary: `${tool} src/a.ts`,
        ...extra,
      });

    test("run_feed_the_input_of_an_edit_comes_from_the_tool_call_of_the_same_call_id", () => {
      seq = 0;
      const input = JSON.stringify({ path: "src/a.ts", old_string: "a", new_string: "b" });
      const v = buildFeedView(feed([call("c1", "edit", input), ask("a1", "c1", "edit")]), turns);
      const a = firstApproval(v);
      expect(a.input).toBe(input);
      expect(a.truncated).toBe(false);
    });

    test("run_feed_a_cut_input_is_marked_and_other_tools_or_calls_get_no_input", () => {
      seq = 0;
      const v = buildFeedView(
        feed([
          call("c1", "write", '{"path":"x","content":"', { truncated: true }),
          ask("a1", "c1", "write"),
          call("c2", "bash", '{"command":"ls"}'),
          ask("a2", "c2", "bash", { class: "exec" }),
          ask("a3", "no-such-call", "edit"),
        ]),
        turns,
      );
      const [w, b, none] = Object.values(v.approvals).map(must);
      expect(w?.truncated).toBe(true);
      expect(w?.input).toContain("content");
      expect(b?.input).toBeUndefined();
      expect(none?.input).toBeUndefined();
    });

    test("run_feed_a_subagent_approval_gets_the_input_of_its_edit_too", () => {
      seq = 0;
      const input = JSON.stringify({ path: "src/a.ts", old_string: "a", new_string: "b" });
      const v = buildFeedView(
        feed([
          ev("subagent.start", { subagent_id: "s1", description: "fix" }),
          call("c1", "edit", input, { parent_id: "s1" }),
          ask("a1", "c1", "edit", { parent_id: "s1" }),
        ]),
        turns,
      );
      expect(firstApproval(v).input).toBe(input);
    });

    test("run_feed_a_decided_approval_keeps_its_input", () => {
      seq = 0;
      const input = '{"path":"a","content":"x"}';
      const v = buildFeedView(
        feed([
          call("c1", "write", input),
          ask("a1", "c1", "write"),
          ev("approval.resolved", { approval_id: "a1", decision: "approve" }),
        ]),
        turns,
      );
      const a = firstApproval(v);
      expect(a.status).toBe("approved");
      expect(a.input).toBe(input);
    });
  });

  test("run_feed_an_approval_is_pending_then_decided_with_a_note_and_auto_is_approved", () => {
    seq = 0;
    const base = [
      ev("approval.request", {
        approval_id: "a1",
        call_id: "c1",
        tool: "bash",
        class: "outside",
        summary: "git push",
      }),
      ev("approval.request", {
        approval_id: "a2",
        call_id: "c2",
        tool: "bash",
        class: "exec",
        summary: "make",
      }),
    ];
    let v = buildFeedView(feed(base), turns);
    expect(Object.values(v.approvals).map((a) => a.status)).toEqual(["pending", "pending"]);
    v = buildFeedView(
      feed([
        ...base,
        ev("approval.resolved", { approval_id: "a1", decision: "deny", note: "do not push" }),
        ev("approval.resolved", { approval_id: "a2", decision: "auto" }),
      ]),
      turns,
    );
    const [a1, a2] = Object.values(v.approvals);
    expect(a1).toMatchObject({
      id: "a1",
      actionClass: "outside",
      status: "denied",
      note: "do not push",
    });
    expect(a2?.status).toBe("approved");
  });

  test("run_feed_a_subagent_actions_stay_out_of_the_feed_and_only_count_in_its_line", () => {
    seq = 0;
    const v = buildFeedView(
      feed([
        ev("subagent.start", { subagent_id: "s1", description: "Explore protocol" }),
        ev("tool.call", { parent_id: "s1", call_id: "x", tool: "read", object: "a", input: "" }),
        ev("tool.call", { parent_id: "s1", call_id: "y", tool: "read", object: "b", input: "" }),
        ev("subagent.end", { subagent_id: "s1", status: "completed", summary: "found it" }),
      ]),
      turns,
    );
    expect(v.entries).toHaveLength(1);
    expect(v.entries[0]).toMatchObject({
      kind: "subagent",
      title: "Explore protocol · 2",
      has_body: true,
    });
    const sub = must(v.subagents[must(v.entries[0]).id]);
    expect(sub).toMatchObject({ status: "passed", summary: "found it", origin: "step" });
    expect(sub.log.map((e) => e.file_path)).toEqual(["a", "b"]);
  });

  test("run_feed_a_task_offer_takes_its_title_from_the_turn_and_a_failed_turn_is_an_error_line", () => {
    seq = 0;
    const v = buildFeedView(
      feed([
        ev("turn.start", { turn_id: "t1", message_id: "m1" }),
        ev("task.offer", { offer_id: "o1", reason: "x" }),
        ev("turn.end", { turn_id: "t1", status: "failed", error: "MODEL_NOT_SET" }),
      ]),
      turns,
    );
    expect(Object.values(v.offers)[0]).toEqual({ id: "o1", prefillTitle: "fix the timeout" });
    expect(v.entries.at(-1)).toMatchObject({
      kind: "turn_failed",
      status: "error",
      preview: "MODEL_NOT_SET",
    });
  });

  test("run_feed_a_failed_turn_carries_its_error_code", () => {
    seq = 0;
    const v = buildFeedView(
      feed([
        ev("turn.start", { turn_id: "t1", message_id: "m1" }),
        ev("turn.end", {
          turn_id: "t1",
          status: "failed",
          error: "User not found.",
          error_code: "LLM_AUTH_FAILED",
        }),
      ]),
      turns,
    );
    expect(v.entries.at(-1)).toMatchObject({
      kind: "turn_failed",
      preview: "User not found.",
      error_code: "LLM_AUTH_FAILED",
    });
  });

  test("run_feed_queued_messages_wait_sent_ones_are_in_the_conversation_and_tokens_add_up", () => {
    seq = 0;
    const v = buildFeedView(feed([ev("usage", { model: "m", tokens_in: 10, tokens_out: 5 })]), [
      ...turns,
      { id: "m3", turn_index: 2, prompt: "just now", status: "sent" },
    ]);
    expect(v.queued).toEqual([{ id: "m2", text: "and commit" }]);
    expect(v.entries.map((e) => e.text)).toEqual(["just now"]);
    expect(v.tokens).toBe(15);
  });
});

describe("a tool call in progress", () => {
  test("run_feed_a_call_is_pending_until_its_result_or_the_end_of_the_turn", () => {
    seq = 0;
    const start = ev("turn.start", { turn_id: "t1", message_id: "m1" });
    const call = ev("tool.call", { turn_id: "t1", call_id: "c1", tool: "bash", object: "ls" });
    const running: FeedTurn[] = [{ id: "m1", turn_index: 0, prompt: "ls", status: "running" }];
    const find = (events: FeedEvent[]) =>
      must(buildFeedView(feed(events), running).entries.find((x) => x.kind === "tool_call"));
    expect(find([start, call]).pending).toBe(true);
    const result = ev("tool.result", { turn_id: "t1", call_id: "c1", ok: true, output: "a" });
    expect(find([start, call, result]).pending).toBeUndefined();
    const end = ev("turn.end", { turn_id: "t1", status: "aborted" });
    expect(find([start, call, end]).pending).toBeUndefined();
  });
});

describe("a turn the source closed with no event in the feed", () => {
  // A lost runner or a restart: the source marks the turn failed and puts out its approvals, and writes no event.
  const events = () => {
    seq = 0;
    return [
      ev("turn.start", { turn_id: "t1", message_id: "m1" }),
      ev("tool.call", { turn_id: "t1", call_id: "c1", tool: "bash", object: "rm -rf tmp" }),
      ev("approval.request", {
        turn_id: "t1",
        approval_id: "a1",
        call_id: "c1",
        tool: "bash",
        class: "destructive",
        summary: "rm -rf tmp",
      }),
    ];
  };

  test("run_feed_a_failed_turn_ends_its_calls_aborts_its_approvals_and_says_why", () => {
    const v = buildFeedView(feed(events()), [
      {
        id: "m1",
        turn_index: 0,
        prompt: "delete it",
        status: "failed",
        error_message: "runner disconnected",
      },
    ]);
    expect(must(v.entries.find((e) => e.kind === "tool_call")).pending).toBeUndefined();
    expect(firstApproval(v).status).toBe("aborted");
    const failed = must(v.entries.find((e) => e.kind === "turn_failed"));
    expect(failed.preview).toBe("runner disconnected");
    expect(v.entries.at(-1)).toBe(failed);
  });

  test("run_feed_a_running_turn_keeps_its_approval_open_and_its_call_pending", () => {
    const v = buildFeedView(feed(events()), [
      { id: "m1", turn_index: 0, prompt: "delete it", status: "running" },
    ]);
    expect(firstApproval(v).status).toBe("pending");
    expect(must(v.entries.find((e) => e.kind === "tool_call")).pending).toBe(true);
    expect(v.entries.some((e) => e.kind === "turn_failed")).toBe(false);
  });

  test("run_feed_a_failed_turn_in_the_middle_stands_before_the_next_message", () => {
    const evs = [...events(), ev("turn.start", { turn_id: "t2", message_id: "m2" })];
    const v = buildFeedView(feed(evs), [
      { id: "m1", turn_index: 0, prompt: "delete it", status: "failed", error_message: "x" },
      { id: "m2", turn_index: 1, prompt: "again", status: "running" },
    ]);
    const kinds = v.entries.map((e) => e.kind);
    expect(kinds.indexOf("turn_failed")).toBe(kinds.lastIndexOf("prompt") - 1);
  });

  test("run_feed_a_turn_closed_by_its_own_event_gets_no_second_line", () => {
    const evs = [...events(), ev("turn.end", { turn_id: "t1", status: "failed", error: "boom" })];
    const v = buildFeedView(feed(evs), [
      { id: "m1", turn_index: 0, prompt: "delete it", status: "failed", error_message: "boom" },
    ]);
    expect(v.entries.filter((e) => e.kind === "turn_failed")).toHaveLength(1);
  });
});

test("run_feed_a_stopped_turn_is_a_quiet_mark_not_an_error", () => {
  seq = 0;
  const v = buildFeedView(
    feed([
      ev("turn.start", { turn_id: "t1", message_id: "m1" }),
      ev("turn.end", { turn_id: "t1", status: "aborted" }),
    ]),
    [
      {
        id: "m1",
        turn_index: 0,
        prompt: "long",
        status: "failed",
        error_message: "turn interrupted by user",
      },
    ],
  );
  const marks = v.entries.filter((e) => e.kind === "turn_failed");
  expect(marks).toHaveLength(1);
  expect(marks[0]).toMatchObject({ decision: "aborted", status: "ok" });
});
