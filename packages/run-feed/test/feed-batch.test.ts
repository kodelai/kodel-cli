import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import {
  buildFeedView,
  coalesceFeedActions,
  createFeedBatcher,
  createFeedViewCache,
  EMPTY_FEED,
  FEED_BATCH_MS,
  type FeedAction,
  type FeedEvent,
  type FeedState,
  type FeedTurn,
  feedReducer,
  sameTurns,
} from "../src/index";

const ev = (seq: number): FeedEvent => ({
  seq,
  ts: new Date(Date.UTC(2026, 8, 26, 12, 0, 0, seq)).toISOString(),
  type: seq % 3 === 0 ? "message" : "tool.call",
  task_id: null,
  run_id: null,
  node_slug: null,
  payload: {
    seq,
    turn_id: "t",
    text: "x",
    call_id: `c${seq}`,
    tool: "read",
    object: "a",
    input: "",
  },
});

describe("the live stream is gathered into batches", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("run_feed_events_and_deltas_of_one_window_arrive_as_one_batch_in_order", () => {
    const got: FeedAction[] = [];
    const b = createFeedBatcher((a) => got.push(a));
    b.push({ type: "events", events: [ev(1)] });
    b.push({ type: "events", events: [ev(2)] });
    b.push({ type: "delta", messageId: "m1", text: "hel" });
    b.push({ type: "delta", messageId: "m1", text: "lo" });
    b.push({ type: "events", events: [ev(3)] });
    expect(got).toHaveLength(0);
    jest.advanceTimersByTime(FEED_BATCH_MS);
    expect(got).toEqual([
      { type: "events", events: [ev(1), ev(2)] },
      { type: "delta", messageId: "m1", text: "hello" },
      { type: "events", events: [ev(3)] },
    ]);
  });

  test("run_feed_deltas_of_different_answers_are_not_joined", () => {
    const out = coalesceFeedActions([
      { type: "delta", messageId: "a", text: "1" },
      { type: "delta", messageId: "b", text: "2" },
    ]);
    expect(out).toHaveLength(2);
  });

  test("run_feed_flush_delivers_at_once_and_dispose_drops_the_rest_and_the_timer", () => {
    const got: FeedAction[] = [];
    const b = createFeedBatcher((a) => got.push(a));
    b.push({ type: "events", events: [ev(1)] });
    b.flush();
    expect(got).toHaveLength(1);
    b.push({ type: "events", events: [ev(2)] });
    b.dispose();
    jest.advanceTimersByTime(FEED_BATCH_MS * 3);
    expect(got).toHaveLength(1);
  });

  test("run_feed_after_a_delivery_the_next_event_opens_a_new_window", () => {
    const got: FeedAction[] = [];
    const b = createFeedBatcher((a) => got.push(a));
    b.push({ type: "events", events: [ev(1)] });
    jest.advanceTimersByTime(FEED_BATCH_MS);
    b.push({ type: "events", events: [ev(2)] });
    jest.advanceTimersByTime(FEED_BATCH_MS);
    expect(got).toHaveLength(2);
  });
});

describe("the same turns do not rebuild the feed", () => {
  const t = (over: Partial<FeedTurn> = {}): FeedTurn => ({
    id: "t1",
    turn_index: 0,
    prompt: "hello",
    status: "running",
    ...over,
  });

  test("run_feed_equal_turn_lists_are_the_same_and_a_changed_status_prompt_or_length_is_not", () => {
    expect(sameTurns([t()], [t()])).toBe(true);
    expect(sameTurns([t()], [t({ status: "completed" })])).toBe(false);
    expect(sameTurns([t()], [t({ prompt: "other" })])).toBe(false);
    expect(sameTurns([t()], [t(), t({ id: "t2", turn_index: 1 })])).toBe(false);
    expect(sameTurns([], [])).toBe(true);
  });
});

// The work is counted, not the time: the time varies on CI, the number of sorts does not.
describe("the work of the reducer on a live stream", () => {
  afterEach(() => mock.restore());

  test("run_feed_five_thousand_events_one_by_one_sort_the_history_never", () => {
    const sort = spyOn(Array.prototype, "sort");
    let s: FeedState = EMPTY_FEED;
    for (let i = 0; i < 5_000; i++) s = feedReducer(s, { type: "events", events: [ev(i)] });
    const sorts = sort.mock.calls.length;
    mock.restore();
    expect(s.events).toHaveLength(5_000);
    expect(sorts).toBe(0);
  });

  test("run_feed_repeats_and_events_out_of_order_are_still_sorted_and_deduplicated", () => {
    let s = feedReducer(EMPTY_FEED, { type: "events", events: [ev(5), ev(6)] });
    s = feedReducer(s, { type: "events", events: [ev(1), ev(6), ev(3)] });
    expect(s.events.map((e) => e.seq)).toEqual([1, 3, 5, 6]);
  });
});

describe("deltas of text do not rebuild the history", () => {
  // A stable reference, as a client's state keeps it (the cache compares by reference).
  const TURNS: FeedTurn[] = [];

  test("run_feed_three_thousand_events_and_two_hundred_deltas_build_the_history_once", () => {
    let builds = 0;
    const view = createFeedViewCache((...args) => {
      builds += 1;
      return buildFeedView(...args);
    });
    let s = feedReducer(EMPTY_FEED, {
      type: "events",
      events: Array.from({ length: 3_000 }, (_, i) => ev(i)),
    });
    view(s, TURNS);
    for (let i = 0; i < 200; i++) {
      s = feedReducer(s, { type: "delta", messageId: "m1", text: "a" });
      expect(view(s, TURNS).entries.at(-1)?.text).toHaveLength(i + 1);
    }
    expect(builds).toBe(1);
  });

  test("run_feed_a_new_event_rebuilds_exactly_once", () => {
    let builds = 0;
    const view = createFeedViewCache((...args) => {
      builds += 1;
      return buildFeedView(...args);
    });
    let s = feedReducer(EMPTY_FEED, { type: "events", events: [ev(0)] });
    view(s, TURNS);
    s = feedReducer(s, { type: "events", events: [ev(1)] });
    view(s, TURNS);
    view(s, TURNS);
    expect(builds).toBe(2);
  });
});
