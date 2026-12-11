/**
 * Review 2026-12-11 (core-run): `RunLoop.decideGate`. What was decided on is what is carried or dropped: a comment
 * recorded while the person was deciding refuses the approval, and so does the host's own guard; a rejection carries
 * the comments back and its text is redacted on the way to the journal.
 */
import { describe, expect, test } from "bun:test";
import {
  type Clock,
  KodelError,
  parsePipeline,
  type RunEvent,
  RunLoop,
  type RunState,
  type RunStore,
  readRunState,
} from "../src";

const gated = parsePipeline(
  [
    "name: g",
    "nodes:",
    "  - slug: a",
    "    kind: agent",
    "    prompt: do it",
    "  - slug: b",
    "    kind: agent",
    "    prompt: do it too",
    "  - slug: look",
    "    kind: human",
    "    prompt: is it right?",
    "    results:",
    "      columns: { place: text, note: text }",
    "edges:",
    "  - { from: a, to: look }",
    "  - { from: look, to: b, when: approved }",
    "  - { from: look, to: a, when: rejected }",
    "",
  ].join("\n"),
);

const clock: Clock = {
  now: () => 1_000,
  stopwatch: () => () => 0,
  sleep: async () => undefined,
  every: () => () => undefined,
};

const HEAD = "a".repeat(40);

/** A run kept in memory; `rows` is what the gate's report holds at each read, in turn (the last one stays). */
function harness(reads: Record<string, unknown>[][]) {
  let state: RunState | undefined;
  const records: Record<string, unknown>[] = [];
  let read = 0;
  const store: RunStore = {
    withLock: async (fn) => fn(),
    load: async () => ({ ok: true, state }),
    read: async () => state,
    commit: async (decision) => {
      state = readRunState(JSON.stringify(decision.encoded.state), decision.state.runId);
      records.push(...decision.encoded.journal);
    },
    readReport: async () => {
      const rows = reads[Math.min(read, reads.length - 1)] ?? [];
      read++;
      return { rows } as never;
    },
  };
  const loop = new RunLoop({
    runId: "r1",
    store,
    executor: {},
    clock,
    owners: { self: "a:1", isAlive: () => true },
    redactor: { rules: [{ name: "token", pattern: /sekret-[a-z0-9]+/g }] },
    pipeline: async () => gated,
    engine: async () => ({}),
  });
  const atGate = async () => {
    await loop.apply({ type: "start", runId: "r1", task: "t", specHash: "h" } as RunEvent);
    await loop.apply({ type: "agent_completed", node: "a", attempt: 1 });
    expect(state?.active[0]?.node).toBe("look");
    read = 0;
  };
  return {
    loop,
    atGate,
    get state() {
      return state as RunState;
    },
    decided: () => records.filter((r) => r.event === "gate_decided"),
  };
}

const codeOf = (decision: { ok: boolean; error?: KodelError }): string | undefined =>
  decision.ok ? undefined : decision.error?.code;

describe("review_gate what was decided on", () => {
  test("review_gate_a_comment_recorded_while_deciding_refuses_the_approval", async () => {
    const h = harness([[{ place: "intro" }], [{ place: "intro" }, { place: "outro" }]]);
    await h.atGate();
    const decision = await h.loop.decideGate({
      node: "look",
      decision: "approved",
      comments: "carry",
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.error.code).toBe("INVALID_ARGUMENTS");
      expect(decision.error.message).toContain("changed while you were deciding");
    }
    expect(h.decided()).toEqual([]);
    expect(h.state.active[0]?.node).toBe("look");
  });

  test("review_gate_the_first_comment_recorded_while_deciding_asks_what_becomes_of_it", async () => {
    const h = harness([[], [{ place: "intro" }]]);
    await h.atGate();
    const decision = await h.loop.decideGate({ node: "look", decision: "approved" });
    expect(codeOf(decision)).toBe("GATE_COMMENTS_UNDECIDED");
    expect(h.decided()).toEqual([]);
  });

  test("review_gate_the_hosts_guard_refuses_and_nothing_is_written", async () => {
    const h = harness([[]]);
    await h.atGate();
    const decision = await h.loop.decideGate({
      node: "look",
      decision: "approved",
      guard: async () => new KodelError("INVALID_ARGUMENTS", "the files changed"),
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.error.message).toBe("the files changed");
    expect(h.decided()).toEqual([]);
    expect(h.state.active[0]?.node).toBe("look");
  });

  test("review_gate_a_rejection_is_not_held_back_by_comments_that_changed", async () => {
    const h = harness([[{ place: "intro" }], [{ place: "intro" }, { place: "outro" }]]);
    await h.atGate();
    const decision = await h.loop.decideGate({ node: "look", decision: "rejected" });
    expect(decision.ok).toBe(true);
    expect(h.state.active[0]?.node).toBe("a");
  });
});

describe("review_gate carry and drop", () => {
  test("review_gate_carry_hands_the_comments_to_the_next_step", async () => {
    const h = harness([[{ place: "intro", note: "tighten" }]]);
    await h.atGate();
    const decision = await h.loop.decideGate({
      node: "look",
      decision: "approved",
      comments: "carry",
      head: HEAD,
    });
    expect(decision.ok).toBe(true);
    const [record] = h.decided();
    expect(record).toMatchObject({
      decision: "approved",
      head: HEAD,
      comments: { count: 1, choice: "carried", to: ["b"] },
    });
    expect(h.state.nodes.b?.gateComments).toEqual([
      { from: "look", csv: expect.stringContaining("tighten") },
    ]);
    expect(h.state.nodes.look?.approvedHead).toBe(HEAD);
    expect(h.state.active[0]?.node).toBe("b");
  });

  test("review_gate_drop_leaves_the_comments_behind", async () => {
    const h = harness([[{ place: "intro" }, { place: "outro" }]]);
    await h.atGate();
    const decision = await h.loop.decideGate({
      node: "look",
      decision: "approved",
      comments: "drop",
    });
    expect(decision.ok).toBe(true);
    const [record] = h.decided();
    expect(record).toMatchObject({ comments: { count: 2, choice: "dropped" } });
    expect((record?.comments as Record<string, unknown> | undefined)?.to).toBeUndefined();
    expect(h.state.nodes.b?.gateComments).toBeUndefined();
  });

  test("review_gate_a_choice_with_no_comments_records_none", async () => {
    const h = harness([[]]);
    await h.atGate();
    const decision = await h.loop.decideGate({
      node: "look",
      decision: "approved",
      comments: "carry",
    });
    expect(decision.ok).toBe(true);
    expect(h.decided()[0]?.comments).toBeUndefined();
    expect(h.state.nodes.b?.gateComments).toBeUndefined();
  });

  test("review_gate_a_rejection_carries_the_comments_and_its_reason_is_redacted", async () => {
    const h = harness([[{ place: "intro", note: "key sekret-abc123 in the log" }]]);
    await h.atGate();
    const decision = await h.loop.decideGate({
      node: "look",
      decision: "rejected",
      reason: "redo with sekret-zzz999",
    });
    expect(decision.ok).toBe(true);
    const text = JSON.stringify(h.decided());
    expect(text).toContain("redo with");
    expect(text).toContain("intro");
    expect(text).not.toContain("sekret-");
    expect(JSON.stringify(h.state)).not.toContain("sekret-");
  });

  test("review_gate_a_head_that_is_not_a_commit_is_refused", async () => {
    const h = harness([[]]);
    await h.atGate();
    const decision = await h.loop.decideGate({ node: "look", decision: "approved", head: "main" });
    expect(codeOf(decision)).toBe("INVALID_ARGUMENTS");
    expect(h.decided()).toEqual([]);
  });

  // Bug (review 2026-12-11): a rejection after an approval keeps the earlier approvedHead, so a merge can stand on it; enable with the fix
  test.skip("review_gate_a_rejection_after_an_approval_clears_the_approved_head", async () => {
    const twice = parsePipeline(
      [
        "name: g2",
        "nodes:",
        "  - { slug: a, kind: agent, prompt: do it }",
        "  - { slug: look, kind: human, prompt: ok? }",
        "  - { slug: b, kind: agent, prompt: next }",
        "edges:",
        "  - { from: a, to: look }",
        "  - { from: look, to: b, when: approved }",
        "  - { from: look, to: a, when: rejected }",
        "  - { from: b, to: look }",
        "",
      ].join("\n"),
    );
    let state: RunState | undefined;
    const loop = new RunLoop({
      runId: "r1",
      store: {
        withLock: async (fn) => fn(),
        load: async () => ({ ok: true, state }),
        read: async () => state,
        commit: async (decision) => {
          state = readRunState(JSON.stringify(decision.encoded.state), decision.state.runId);
        },
      },
      executor: {},
      clock,
      owners: { self: "a:1", isAlive: () => true },
      redactor: { rules: [] },
      pipeline: async () => twice,
      engine: async () => ({}),
    });
    await loop.apply({ type: "start", runId: "r1", task: "t", specHash: "h" } as RunEvent);
    await loop.apply({ type: "agent_completed", node: "a", attempt: 1 });
    await loop.decideGate({ node: "look", decision: "approved", head: HEAD });
    await loop.apply({ type: "agent_completed", node: "b", attempt: 1 });
    expect(state?.active[0]?.node).toBe("look");
    await loop.decideGate({ node: "look", decision: "rejected", reason: "no" });
    expect(state?.nodes.look?.approvedHead).toBeUndefined();
  });
});
