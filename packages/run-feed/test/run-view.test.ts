import { describe, expect, test } from "bun:test";
import {
  currentStep,
  EMPTY_FEED,
  type FeedEvent,
  feedActionOf,
  feedActionsOfAnswer,
  feedReducer,
  isRunLive,
  RUN_FEED_STREAM_EVENTS,
  type RunFeedAnswer,
  type RunFeedStreamEvent,
  type RunStep,
  type RunView,
  statusKeyOf,
  stepLabel,
  stepTone,
} from "../src/index";

const step = (slug: string, patch: Partial<RunStep> = {}): RunStep => ({
  slug,
  name: "",
  status: "pending",
  attempt: 1,
  holder: null,
  ...patch,
});

const view = (steps: RunStep[]): RunView => ({
  runId: "r1",
  pipelineName: "dev",
  status: "running",
  steps,
});

describe("the current step and the labels", () => {
  test("run_feed_the_current_step_is_the_active_one_of_this_session_first", () => {
    const run = view([
      step("a", { status: "passed" }),
      step("b", { status: "running", holder: { kind: "platform" } }),
      step("c", { status: "running", holder: { kind: "this_session" } }),
    ]);
    expect(currentStep(run)?.slug).toBe("c");
  });

  test("run_feed_with_no_active_step_the_current_is_the_last_closed_then_the_first", () => {
    expect(
      currentStep(
        view([step("a", { status: "passed" }), step("b", { status: "failed" }), step("c")]),
      )?.slug,
    ).toBe("b");
    expect(currentStep(view([step("a"), step("b")]))?.slug).toBe("a");
    expect(currentStep(view([]))).toBeNull();
  });

  test("run_feed_a_retried_attempt_has_its_own_status_key", () => {
    expect(statusKeyOf({ status: "failed", retried: true })).toBe("failedRetried");
    expect(statusKeyOf({ status: "failed" })).toBe("failed");
    expect(statusKeyOf({ status: "waiting", retried: true })).toBe("waiting");
  });

  test("run_feed_a_step_label_is_its_name_else_its_slug_and_tones_are_semantic", () => {
    expect(stepLabel({ name: "", slug: "impl" })).toBe("impl");
    expect(stepLabel({ name: "Implement", slug: "impl" })).toBe("Implement");
    expect(
      ["passed", "approved", "failed", "rejected", "running", "waiting", "pending"].map((s) =>
        stepTone(s as RunStep["status"]),
      ),
    ).toEqual(["pass", "pass", "fail", "fail", "wait", "human", "idle"]);
  });

  test("run_feed_a_running_or_paused_run_is_live", () => {
    expect(isRunLive("running")).toBe(true);
    expect(isRunLive("paused")).toBe(true);
    expect(isRunLive("completed")).toBe(false);
    expect(isRunLive(undefined)).toBe(false);
  });
});

describe("the contract of a run's feed", () => {
  const ev = (seq: number): FeedEvent => ({
    seq,
    ts: new Date(Date.UTC(2026, 8, 26, 12, 0, seq)).toISOString(),
    type: "message",
    task_id: null,
    run_id: "r1",
    node_slug: null,
    payload: { text: `m${seq}` },
  });

  test("run_feed_an_answer_starts_the_feed_over_whatever_was_kept", () => {
    const answer: RunFeedAnswer = {
      ok: true,
      run: view([]),
      start: null,
      events: [ev(1), ev(2)],
      turns: [],
      cursor: "c2",
    };
    let s = feedReducer(EMPTY_FEED, { type: "events", events: [ev(7)] });
    for (const a of feedActionsOfAnswer(answer)) s = feedReducer(s, a);
    expect(s.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  test("run_feed_stream_frames_of_events_and_deltas_are_reducer_actions_and_the_rest_are_not", () => {
    const frames: RunFeedStreamEvent[] = [
      { event: "events", id: "c3", data: { events: [ev(3)] } },
      { event: "delta", data: { messageId: "m1", text: "hi" } },
      { event: "run", data: view([]) },
      { event: "turns", data: { turns: [] } },
      { event: "reset", data: {} },
      { event: "end", data: { status: "completed" } },
    ];
    expect(frames.map((f) => f.event).sort()).toEqual([...RUN_FEED_STREAM_EVENTS].sort());
    expect(frames.map((f) => feedActionOf(f)?.type ?? null)).toEqual([
      "events",
      "delta",
      null,
      null,
      null,
      null,
    ]);
  });
});
