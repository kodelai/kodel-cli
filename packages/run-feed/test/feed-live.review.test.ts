import { describe, expect, test } from "bun:test";
import { EMPTY_FEED, type FeedEvent, type FeedState, feedReducer } from "../src/index";

/**
 * Events in the shape the node sends them (`cli/src/web/run-feed.ts`): `turn.start` and `message` carry the
 * turn's message id as `turn_id`, a step's part of a turn is `base~node:attempt`, and `turn.end` names the base.
 */
function ev(seq: number, type: string, payload: Record<string, unknown> = {}): FeedEvent {
  return {
    seq,
    ts: "2026-12-11T12:00:00.000Z",
    type,
    task_id: null,
    run_id: null,
    node_slug: null,
    payload: { type, ...payload },
  };
}

const events = (state: FeedState, list: FeedEvent[]) =>
  feedReducer(state, { type: "events", events: list });
const delta = (state: FeedState, messageId: string, text: string) =>
  feedReducer(state, { type: "delta", messageId, text });

describe("the reducer's events", () => {
  test("review_events_without_a_finite_seq_are_dropped", () => {
    const s = events(EMPTY_FEED, [ev(Number.NaN, "message"), ev(1, "message"), ev(Infinity, "x")]);
    expect(s.events.map((e) => e.seq)).toEqual([1]);
    expect(s.lastSeq).toBe(1);
  });

  test("review_an_empty_batch_and_an_empty_delta_change_nothing", () => {
    const s = events(EMPTY_FEED, [ev(1, "message")]);
    expect(events(s, [])).toBe(s);
    expect(delta(s, "", "text")).toBe(s);
    expect(delta(s, "m1", "")).toBe(s);
  });

  test("review_an_older_batch_is_merged_by_seq_and_repeats_of_known_events_are_dropped", () => {
    let s = events(EMPTY_FEED, [ev(1, "a"), ev(4, "d")]);
    s = events(s, [ev(3, "c"), ev(1, "a"), ev(2, "b"), ev(4, "d")]);
    expect(s.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(s.lastSeq).toBe(4);
  });

  test("review_a_batch_of_only_known_events_out_of_order_is_the_same_state", () => {
    const s = events(EMPTY_FEED, [ev(1, "a"), ev(2, "b")]);
    expect(events(s, [ev(2, "b"), ev(1, "a")])).toBe(s);
  });

  // Bug (review 2026-12-11): a seq repeated inside one batch is kept twice; enable with the fix
  test.skip("review_a_seq_repeated_inside_one_batch_is_kept_once", () => {
    const s = events(EMPTY_FEED, [
      ev(5, "message", { text: "a" }),
      ev(5, "message", { text: "a" }),
    ]);
    expect(s.events.map((e) => e.seq)).toEqual([5]);
  });

  // Bug (review 2026-12-11): a seq repeated inside a batch that also holds older events is kept twice; enable with the fix
  test.skip("review_a_seq_repeated_inside_an_out_of_order_batch_is_kept_once", () => {
    let s = events(EMPTY_FEED, [ev(3, "c")]);
    s = events(s, [ev(1, "a"), ev(2, "b"), ev(2, "b")]);
    expect(s.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });
});

describe("live text in the node's shape of events", () => {
  test("review_turn_end_puts_out_the_live_text_of_the_base_turn", () => {
    let s = events(EMPTY_FEED, [ev(1, "turn.start", { turn_id: "s:1", message_id: "s:1" })]);
    s = delta(s, "s:1", "thinking");
    expect(s.live["s:1"]).toBe("thinking");
    s = events(s, [ev(2, "turn.end", { turn_id: "s:1", status: "done" })]);
    expect(s.live["s:1"]).toBeUndefined();
  });

  test("review_a_message_puts_out_the_live_text_of_the_step_part_it_lies_in", () => {
    let s = events(EMPTY_FEED, [
      ev(1, "turn.start", { turn_id: "s:1", message_id: "s:1" }),
      ev(2, "turn.start", { turn_id: "s:1~plan:1", message_id: "s:1~plan:1", attempt: 1 }),
    ]);
    s = delta(s, "s:1~plan:1", "the plan");
    expect(s.live["s:1~plan:1"]).toBe("the plan");
    s = events(s, [ev(3, "message", { text: "the plan", turn_id: "s:1~plan:1" })]);
    expect(s.live["s:1~plan:1"]).toBeUndefined();
  });

  test("review_live_text_of_another_turn_stays_when_one_turn_answers", () => {
    let s = events(EMPTY_FEED, [ev(1, "turn.start", { turn_id: "s:1", message_id: "s:1" })]);
    s = delta(s, "s:2", "queued turn text");
    s = delta(s, "s:1", "first");
    s = events(s, [ev(2, "message", { text: "first", turn_id: "s:1" })]);
    expect(s.live["s:1"]).toBeUndefined();
    expect(s.live["s:2"]).toBe("queued turn text");
  });

  // Bug (review 2026-12-11): pruneLive closes a turn for good on its first message (matched by turn_id), so the
  // next model step of the same turn loses its live text on the next unrelated event; enable with the fix
  test.skip("review_the_next_step_of_a_turn_keeps_its_live_text_when_messages_carry_turn_id", () => {
    let s = events(EMPTY_FEED, [ev(1, "turn.start", { turn_id: "s:1", message_id: "s:1" })]);
    s = delta(s, "s:1", "step 1");
    s = events(s, [ev(2, "message", { text: "step 1", turn_id: "s:1" })]);
    expect(s.live["s:1"]).toBeUndefined();
    s = delta(s, "s:1", "step 2 goes");
    s = events(s, [ev(3, "tool.call", { call_id: "c1", tool: "bash", object: "ls" })]);
    expect(s.live["s:1"]).toBe("step 2 goes");
  });

  // Bug (review 2026-12-11): turn.end names the base turn, so the live text of a step part (`base~node:attempt`)
  // that never got its message stays after the turn ended; enable with the fix
  test.skip("review_turn_end_puts_out_the_live_text_of_a_step_part_of_the_turn", () => {
    let s = events(EMPTY_FEED, [
      ev(1, "turn.start", { turn_id: "s:1", message_id: "s:1" }),
      ev(2, "turn.start", { turn_id: "s:1~plan:1", message_id: "s:1~plan:1", attempt: 1 }),
    ]);
    s = delta(s, "s:1~plan:1", "half an answer");
    s = events(s, [ev(3, "turn.end", { turn_id: "s:1", status: "aborted" })]);
    expect(s.live["s:1~plan:1"]).toBeUndefined();
  });
});
