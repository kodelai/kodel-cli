import { describe, expect, test } from "bun:test";
import {
  type Clock,
  type CommandOutput,
  defaultHistory,
  type EffectExecutor,
  type KeptOutput,
  KodelError,
  type PipelineSpec,
  parsePipeline,
  type RefusedFollowUp,
  type RunEvent,
  RunLoop,
  type RunLoopOptions,
  type RunState,
  type RunStore,
  readRunState,
} from "../src";

const spec = parsePipeline(
  [
    "name: p",
    "nodes:",
    "  - slug: build",
    "    kind: command",
    "    command: make",
    "    checks:",
    "      - kind: command",
    "        command: make test",
    "  - slug: look",
    "    kind: human",
    "    prompt: look at it",
    "edges:",
    "  - { from: build, to: look, when: failed }",
    "  - { from: look, to: build, when: rejected }",
    "",
  ].join("\n"),
);

/** A run kept in memory as a store keeps it: what the format encoded, read back. */
class Kept {
  state: RunState | undefined;
  journal: string[] = [];
  records: Record<string, unknown>[] = [];
  outputs = new Map<string, string>();
  locked = 0;

  store(): RunStore {
    return {
      withLock: async (fn) => {
        this.locked++;
        return fn();
      },
      load: async () => ({ ok: true, state: this.state }),
      read: async () => this.state,
      commit: async (decision) => {
        this.state = readRunState(JSON.stringify(decision.encoded.state), decision.state.runId);
        this.journal.push(...decision.journal.map((r) => r.event));
        this.records.push(...decision.encoded.journal);
      },
      keepOutput: async (step, output) => {
        const ref = `artifacts/${step.node}-${step.attempt}-${step.part}.txt`;
        this.outputs.set(ref, output.tail);
        return { output: { ref, bytes: output.tail.length, truncated: output.truncated } };
      },
    };
  }
}

const clock = (now: () => number): Clock => ({
  now,
  stopwatch: () => () => 0,
  sleep: async () => undefined,
  every: () => () => undefined,
});

const ran = (exit: number, tail = ""): CommandOutput => ({
  exit,
  timedOut: false,
  aborted: false,
  tail,
  truncated: false,
  durationMs: 5,
});

function loopOf(
  kept: Kept,
  executor: EffectExecutor,
  more: Partial<RunLoopOptions> & { self?: string; alive?: (owner: string) => boolean } = {},
  pipeline: PipelineSpec = spec,
) {
  const { self = "a:1", alive = () => true, ...rest } = more;
  return new RunLoop({
    runId: "r1",
    store: kept.store(),
    executor,
    clock: clock(() => 1_000),
    owners: { self, isAlive: alive },
    redactor: { rules: [{ name: "token", pattern: /sekret-[a-z0-9]+/g }] },
    pipeline: async () => pipeline,
    engine: async () => ({}),
    ...rest,
  });
}

const start: RunEvent = { type: "start", runId: "r1", task: "t", specHash: "h" };

describe("E1: the run loop of the core", () => {
  test("e1_loop_carries_work_through_to_the_end_of_the_run", async () => {
    const kept = new Kept();
    const loop = loopOf(kept, {
      command: async () => ran(0),
      check: async (effect) => ({
        kind: "command",
        command: String(effect.params.command),
        output: ran(0),
      }),
    });
    const first = await loop.apply(start);
    expect(first.ok).toBe(true);
    await loop.settle();
    expect(kept.state?.status).toBe("completed");
    expect(kept.journal).toContain("run_finished");
    // Every write went through the store's lock.
    expect(kept.locked).toBeGreaterThan(2);
  });

  test("e1_output_and_event_text_are_redacted_before_they_are_written", async () => {
    const kept = new Kept();
    const loop = loopOf(kept, {
      command: async () => ran(1, "token sekret-abc123 leaked"),
    });
    await loop.apply(start);
    await loop.settle();
    const reason = JSON.stringify(kept.records);
    expect(reason).toContain("exited with 1");
    expect(reason).not.toContain("sekret-abc123");
    for (const text of kept.outputs.values()) expect(text).not.toContain("sekret-abc123");
    expect(kept.outputs.size).toBe(1);
  });

  test("e1_a_failed_check_keeps_its_output_and_a_passing_one_does_not", async () => {
    const kept = new Kept();
    let exit = 1;
    const loop = loopOf(kept, {
      command: async () => ran(0, "built"),
      check: async () => ({ kind: "command", command: "make test", output: ran(exit, "boom") }),
    });
    await loop.apply(start);
    await loop.settle();
    // the node's own command and the failed check
    expect([...kept.outputs.keys()].sort()).toEqual([
      "artifacts/build-1-check0.txt",
      "artifacts/build-1-command.txt",
    ]);
    expect(kept.state?.active[0]?.node).toBe("look");
    // Sent back by the person: the check passes now and keeps nothing.
    exit = 0;
    kept.outputs.clear();
    await loop.apply({ type: "human_decided", node: "look", decision: "rejected" });
    await loop.settle();
    expect([...kept.outputs.keys()].every((k) => !k.includes("check"))).toBe(true);
  });

  test("e1_a_result_that_comes_after_the_run_ended_is_refused_and_told", async () => {
    const kept = new Kept();
    const refused: RefusedFollowUp[] = [];
    let release: (output: CommandOutput) => void = () => undefined;
    const loop = loopOf(
      kept,
      {
        command: () =>
          new Promise<CommandOutput>((resolve) => {
            release = resolve;
          }),
      },
      { hooks: { followUpRefused: (r) => refused.push(r) } },
    );
    await loop.apply(start);
    const cancel = await loop.apply({ type: "cancel" });
    expect(cancel.ok).toBe(true);
    release(ran(0));
    await loop.settle();
    expect(kept.state?.status).toBe("canceled");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.event.type).toBe("work_finished");
    expect(refused[0]?.afterEnd).toBe(true);
  });

  test("e1_work_a_crashed_process_issued_is_issued_again_by_the_next_tick_at_once", async () => {
    const kept = new Kept();
    // Process a:1 writes the decision and dies right after, before any of its work starts.
    let started = 0;
    const dead = loopOf(
      kept,
      {
        command: async () => {
          started++;
          return ran(0);
        },
      },
      {
        hooks: {
          afterCommit: async () => {
            throw new Error("the process died");
          },
        },
      },
    );
    await expect(dead.apply(start)).rejects.toThrow("the process died");
    expect(started).toBe(0);
    const visit = kept.state?.active[0];
    // What was asked for can be derived from the state: the work is there, and so is its owner.
    expect(visit?.phase).toBe("engine");
    expect(visit?.owner).toBe("a:1");
    // Another process, at the same moment (no time passes: nothing waits for `staleMs`).
    let runs = 0;
    const next = loopOf(
      kept,
      {
        command: async () => {
          runs++;
          return ran(0);
        },
        check: async () => ({ kind: "command", command: "make test", output: ran(0) }),
      },
      { self: "b:2", alive: (owner) => owner !== "a:1" },
    );
    await next.tick();
    await next.settle();
    expect(runs).toBe(1);
    expect(kept.journal).toContain("node_restarted");
    expect(kept.state?.status).toBe("completed");
  });

  test("e1_a_store_refusal_refuses_the_event_and_writes_nothing", async () => {
    const kept = new Kept();
    const loop = loopOf(kept, { command: async () => ran(0) });
    await loop.apply(start);
    await loop.settle();
    const before = kept.journal.length;
    const store = kept.store();
    const refusing = new RunLoop({
      runId: "r1",
      store: {
        ...store,
        load: async () => ({
          ok: false,
          error: new KodelError("STATE_MODIFIED_EXTERNALLY", "changed"),
        }),
      },
      executor: {},
      clock: clock(() => 2_000),
      owners: { self: "a:1", isAlive: () => true },
      redactor: { rules: [] },
      pipeline: async () => spec,
      engine: async () => ({}),
    });
    const decision = await refusing.apply({ type: "cancel" });
    expect(decision.ok).toBe(false);
    expect(kept.journal.length).toBe(before);
  });

  test("e1_work_the_host_cannot_do_fails_its_step_with_the_reason", async () => {
    const kept = new Kept();
    const loop = loopOf(kept, {
      command: async () => {
        throw new Error("no runner here");
      },
    });
    await loop.apply(start);
    await loop.settle();
    expect(JSON.stringify(kept.records)).toContain(
      "the host could not finish this: no runner here",
    );
  });

  test("e1_kept_output_with_a_ref_outside_artifacts_is_dropped", async () => {
    const kept = new Kept();
    const store = kept.store();
    const loop = new RunLoop({
      runId: "r1",
      store: {
        ...store,
        keepOutput: async (): Promise<KeptOutput> => ({
          output: { ref: "../../etc/passwd", bytes: 1, truncated: false },
        }),
      },
      executor: { command: async () => ran(1, "x") },
      clock: clock(() => 1_000),
      owners: { self: "a:1", isAlive: () => true },
      redactor: { rules: [] },
      pipeline: async () => spec,
      engine: async () => ({}),
    });
    await loop.apply(start);
    await loop.settle();
    expect(kept.state?.nodes.build?.status).toBe("failed");
    expect(JSON.stringify(kept.state)).not.toContain("passwd");
  });
});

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
    "      columns: { place: text }",
    "edges:",
    "  - { from: a, to: look }",
    "  - { from: look, to: b, when: approved }",
    "  - { from: look, to: a, when: rejected }",
    "",
  ].join("\n"),
);

describe("E1: the answers of the loop", () => {
  test("e1_claim_says_held_then_renewed_and_taken_for_another_token", async () => {
    const kept = new Kept();
    const loop = loopOf(kept, {}, {}, gated);
    await loop.apply(start);
    const mine = await loop.claim({ node: "a", tokenHash: "t1", ttlMs: 60_000, maxParallel: 4 });
    expect(mine).toEqual({ status: "held", node: "a", renewed: false });
    const again = await loop.claim({ node: "a", tokenHash: "t1", ttlMs: 60_000, maxParallel: 4 });
    expect(again).toEqual({ status: "held", node: "a", renewed: true });
    const other = await loop.claim({ node: "a", tokenHash: "t2", ttlMs: 60_000, maxParallel: 4 });
    expect(other.status).toBe("taken");
    const missing = await loop.claim({ node: "b", tokenHash: "t1", ttlMs: 60_000, maxParallel: 4 });
    expect(missing.status).toBe("none");
  });

  test("e1_claim_on_a_run_marked_to_stop_says_none_not_queued", async () => {
    const fork = parsePipeline(
      [
        "name: f",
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
    const loop = loopOf(new Kept(), {}, {}, fork);
    await loop.apply(start);
    expect((await loop.apply({ type: "agent_completed", node: "plan", attempt: 1 })).ok).toBe(true);
    const take = (node: string, tokenHash: string) =>
      loop.claim({ node, tokenHash, ttlMs: 60_000, maxParallel: 4 });
    expect(await take("a", "t1")).toEqual({ status: "held", node: "a", renewed: false });
    expect((await loop.apply({ type: "stop_after_step" })).ok).toBe(true);
    // The step the mark set aside is held back by the mark, not by the cap.
    expect(await take("b", "t2")).toEqual({ status: "none" });
    expect(await take("a", "t2")).toMatchObject({ status: "taken" });
    expect(await take("a", "t1")).toEqual({ status: "held", node: "a", renewed: true });
  });

  test("e1_a_rejection_carries_the_comments_and_an_approval_must_say_what_becomes_of_them", async () => {
    const kept = new Kept();
    let rows: Record<string, unknown>[] = [];
    const store = kept.store();
    const loop = new RunLoop({
      runId: "r1",
      store: { ...store, readReport: async () => ({ rows }) as never },
      executor: {},
      clock: clock(() => 1_000),
      owners: { self: "a:1", isAlive: () => true },
      redactor: { rules: [] },
      pipeline: async () => gated,
      engine: async () => ({}),
    });
    await loop.apply(start);
    await loop.apply({ type: "agent_completed", node: "a", attempt: 1 });
    expect(kept.state?.active[0]?.node).toBe("look");
    rows = [{ place: "intro" }];
    const unsaid = await loop.decideGate({ node: "look", decision: "approved" });
    expect(unsaid.ok).toBe(false);
    if (!unsaid.ok) expect(unsaid.error.code).toBe("GATE_COMMENTS_UNDECIDED");
    const back = await loop.decideGate({ node: "look", decision: "rejected", reason: "redo" });
    expect(back.ok).toBe(true);
    const reason = JSON.stringify(kept.records.filter((r) => r.event === "gate_decided"));
    expect(reason).toContain("redo");
    expect(reason).toContain("intro");
  });

  test("e1_a_step_is_served_once_per_key_and_a_failed_write_is_journaled", async () => {
    const kept = new Kept();
    const written: string[] = [];
    let fail = false;
    const store = kept.store();
    const loop = new RunLoop({
      runId: "r1",
      store: {
        ...store,
        writeServed: async (ref) => {
          if (fail) throw new Error("disk full");
          written.push(ref);
        },
      },
      executor: {},
      clock: clock(() => 1_000),
      owners: { self: "a:1", isAlive: () => true },
      redactor: { rules: [] },
      pipeline: async () => gated,
      engine: async () => ({}),
    });
    await loop.apply({ ...start, history: defaultHistory() });
    const state = () => kept.state as RunState;
    expect(state().served).toBeDefined();
    const serve = {
      node: "a",
      attempt: 1,
      answer: { prompt: "do it" },
      promptHash: "h1",
      key: "k1",
    };
    await loop.serve(state(), serve);
    await loop.serve(state(), serve);
    expect(written).toHaveLength(1);
    fail = true;
    await loop.serve(state(), { ...serve, promptHash: "h2", key: "k2" });
    expect(kept.journal).toContain("served_write_failed");
  });
});
