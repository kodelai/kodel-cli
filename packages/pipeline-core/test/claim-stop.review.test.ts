/**
 * Review 2026-12-11 (core-run): a fork worker's take (`step_claimed`) on a run marked to stop after its step. The
 * holder of a step may still renew it and hand it in; a step the mark set aside, or one whose claim lapsed, must not
 * be taken by another worker until a person resumes the run.
 */
import { describe, expect, test } from "bun:test";
import { decide, parsePipeline, type RunEvent, type RunState } from "../src";

const FORK = parsePipeline(
  [
    "name: fork",
    "nodes:",
    "  - { slug: plan, kind: agent, prompt: plan }",
    "  - { slug: a, kind: agent, prompt: a }",
    "  - { slug: b, kind: agent, prompt: b }",
    "  - { slug: merge, kind: agent, prompt: merge, join: all }",
    "edges:",
    "  - { from: plan, to: a }",
    "  - { from: plan, to: b }",
    "  - { from: a, to: merge }",
    "  - { from: b, to: merge }",
    "",
  ].join("\n"),
);

const TTL = 60_000;

/** A fork where worker t1 holds `a`, and the run is marked to stop after its step. */
function marked() {
  let state: RunState | undefined;
  const send = (event: RunEvent, now = 1_000) => {
    const result = decide(FORK, state, event, now);
    if (result.ok) state = result.state;
    return result;
  };
  const must = (event: RunEvent, now = 1_000) => {
    const result = send(event, now);
    if (!result.ok) throw result.error;
    return result;
  };
  must({ type: "start", runId: "r_claim", task: "t", specHash: "h" });
  must({ type: "agent_completed", node: "plan", attempt: 1 });
  must({ type: "step_claimed", node: "a", token: "t1", ttlMs: TTL });
  must({ type: "stop_after_step", reason: "moving" });
  return {
    send,
    get state() {
      return state as RunState;
    },
  };
}

describe("review_claim a run marked to stop", () => {
  test("review_claim_the_mark_sets_aside_the_step_nobody_holds", () => {
    const h = marked();
    expect(h.state.stopAfterStep).toMatchObject({ reason: "moving" });
    expect(h.state.active.find((v) => v.node === "b")?.stopped).toBe(true);
    expect(h.state.active.find((v) => v.node === "a")?.stopped).toBeUndefined();
    expect(h.state.pauses).toEqual([expect.objectContaining({ reason: "stop", node: "b" })]);
  });

  test("review_claim_the_holder_renews_and_hands_its_step_in", () => {
    const h = marked();
    const renew = h.send({ type: "step_claimed", node: "a", token: "t1", ttlMs: TTL }, 2_000);
    expect(renew.ok).toBe(true);
    expect(h.state.nodes.a?.claim?.tokenHash).toBe("t1");
    const done = h.send(
      { type: "agent_completed", node: "a", attempt: 1, claimToken: "t1" },
      3_000,
    );
    expect(done.ok).toBe(true);
    expect(h.state.nodes.a?.status).toBe("passed");
    expect(h.state.nodes.merge?.attempt ?? 0).toBe(0);
  });

  test("review_claim_another_worker_meets_a_live_claim_as_a_no_op", () => {
    const h = marked();
    const other = h.send({ type: "step_claimed", node: "a", token: "t2", ttlMs: TTL }, 2_000);
    expect(other.ok).toBe(true);
    if (other.ok) expect(other.noop).toBe(true);
    expect(h.state.nodes.a?.claim?.tokenHash).toBe("t1");
  });

  test("review_claim_a_step_set_aside_by_the_mark_is_not_taken", () => {
    const h = marked();
    const take = h.send({ type: "step_claimed", node: "b", token: "t2", ttlMs: TTL }, 2_000);
    expect(take.ok && take.noop === true).toBe(true);
    expect(h.state.nodes.b?.claim).toBeUndefined();
    const any = h.send({ type: "step_claimed", token: "t3", ttlMs: TTL }, 2_000);
    expect(any.ok && any.noop === true).toBe(true);
    expect(h.state.nodes.b?.claim).toBeUndefined();
  });

  test("review_claim_a_lapsed_step_is_not_taken_after_the_mark", () => {
    const h = marked();
    const take = h.send(
      { type: "step_claimed", node: "a", token: "t3", ttlMs: TTL },
      1_000 + 2 * TTL,
    );
    expect(take.ok && take.noop === true).toBe(true);
    expect(h.state.nodes.a?.claim?.tokenHash).not.toBe("t3");
    const next = h.send({ type: "step_claimed", token: "t4", ttlMs: TTL }, 1_000 + 2 * TTL);
    expect(next.ok && next.noop === true).toBe(true);
    expect(h.state.nodes.a?.claim?.tokenHash).toBe("t1");
  });

  test("review_claim_the_holder_takes_its_step_back_after_its_claim_lapsed", () => {
    const h = marked();
    const later = 1_000 + 2 * TTL;
    // Only by naming its step: asked for the next free one, it is handed none.
    const any = h.send({ type: "step_claimed", token: "t1", ttlMs: TTL }, later);
    expect(any.ok && any.noop === true).toBe(true);
    const back = h.send({ type: "step_claimed", node: "a", token: "t1", ttlMs: TTL }, later);
    expect(back.ok && back.noop !== true).toBe(true);
    expect(h.state.nodes.a?.claim).toMatchObject({ tokenHash: "t1", until: later + TTL });
    // The step the mark set aside is not its to take.
    expect(
      h.send({ type: "step_claimed", node: "b", token: "t1", ttlMs: TTL }, later).ok &&
        h.state.nodes.b?.claim === undefined,
    ).toBe(true);
    const done = h.send(
      { type: "agent_completed", node: "a", attempt: 1, claimToken: "t1" },
      later + 1,
    );
    expect(done.ok).toBe(true);
    expect(h.state.nodes.a?.status).toBe("passed");
  });

  test("review_claim_a_run_paused_by_the_mark_refuses_a_take", () => {
    let state: RunState | undefined;
    const go = (event: RunEvent) => {
      const result = decide(FORK, state, event, 1_000);
      if (result.ok) state = result.state;
      return result;
    };
    go({ type: "start", runId: "r_claim", task: "t", specHash: "h" });
    go({ type: "stop_after_step" });
    expect(state?.status).toBe("paused");
    const take = go({ type: "step_claimed", node: "plan", token: "t1", ttlMs: TTL });
    expect(take.ok).toBe(false);
    if (!take.ok) expect(take.error.code).toBe("NODE_NOT_RUNNING");
  });
});
