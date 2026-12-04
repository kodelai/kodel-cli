/**
 * Stop after the step (concept, section 11, task 5): a run marked to stop holds every route with a
 * `stop` pause, sets aside an open agent step nobody holds, tells the agent to stop instead of handing
 * it a step, and goes on only by a person's `resume`.
 */
import { describe, expect, test } from "bun:test";
import {
  decide,
  type Effect,
  type JournalRecord,
  nextStep,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  runStands,
} from "../src";

const yaml = (lines: string[]) => `${lines.join("\n")}\n`;

/** An agent step, a command, a gate, and a last agent step. */
const LINE = parsePipeline(
  yaml([
    "name: line",
    "nodes:",
    "  - { slug: build, kind: agent, prompt: build it }",
    "  - { slug: test, kind: command, command: make test }",
    "  - { slug: gate, kind: human, prompt: ok? }",
    "  - { slug: ship, kind: agent, prompt: ship it }",
    "edges:",
    "  - { from: build, to: test }",
    "  - { from: test, to: gate }",
    "  - { from: test, to: build, when: failed }",
    "  - { from: gate, to: ship }",
    "  - { from: gate, to: build, when: rejected }",
  ]),
);

/** Two agent branches that meet at a join. */
const FORK = parsePipeline(
  yaml([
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
  ]),
);

const START: RunEvent = { type: "start", runId: "r_stop", task: "stop it", specHash: "h" };
const MARK: RunEvent = { type: "stop_after_step", reason: "the project moves" };
const done = (node: string, attempt = 1): RunEvent => ({ type: "agent_completed", node, attempt });

/** Commands answer only when `commands` is on; agents and gates never answer by themselves. */
function drive(spec: PipelineSpec, opts: { commands?: boolean } = {}) {
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  const answer = (effect: Effect): RunEvent | undefined =>
    effect.type === "run_command" && opts.commands !== false
      ? {
          type: "work_finished",
          node: effect.node,
          attempt: effect.attempt,
          passed: true,
          reason: "",
        }
      : undefined;
  const send = (first: RunEvent) => {
    const queue = [first];
    let firstResult: ReturnType<typeof decide> | undefined;
    while (queue.length > 0) {
      const event = queue.shift() as RunEvent;
      const result = decide(spec, state, event, 1_000);
      firstResult ??= result;
      if (!result.ok) {
        if (event === first) return result;
        throw result.error;
      }
      state = result.state;
      journal.push(...result.journal);
      for (const effect of result.effects) {
        const next = answer(effect);
        if (next) queue.push(next);
      }
    }
    return firstResult as ReturnType<typeof decide>;
  };
  const must = (event: RunEvent) => {
    const result = send(event);
    if (!result.ok) throw result.error;
    return result;
  };
  must(START);
  return {
    send,
    must,
    journal,
    get state() {
      return state as RunState;
    },
    next: (options: Parameters<typeof nextStep>[4] = {}) =>
      nextStep(spec, state as RunState, 1_000, undefined, options),
  };
}

const events = (journal: JournalRecord[]) => journal.map((r) => r.event);

describe("ph1stop: the mark", () => {
  test("ph1stop_marking_a_run_whose_agent_step_nobody_holds_stops_it_at_once", () => {
    const h = drive(LINE);
    h.must(MARK);
    expect(h.state.stopAfterStep).toEqual({ at: 1_000, reason: "the project moves" });
    expect(h.state.status).toBe("paused");
    expect(h.state.active[0]).toMatchObject({ node: "build", phase: "agent", stopped: true });
    expect(h.state.pauses).toEqual([{ reason: "stop", node: "build" }]);
    expect(runStands(h.state)).toBe(true);
    const marked = h.journal.find((r) => r.event === "stop_marked");
    expect(marked).toMatchObject({ reason: "the project moves", set_aside: ["build"] });
    const step = h.next();
    expect("stopped" in step && step.stopped).toMatchObject({
      node_slug: "build",
      standing: true,
      reason: "the project moves",
      how_to_resume: { cli: "kodel resume r_stop" },
    });
  });

  test("ph1stop_marking_twice_writes_nothing_and_an_ended_run_refuses", () => {
    const h = drive(LINE);
    h.must(MARK);
    const again = h.must(MARK);
    expect(again.noop).toBe(true);
    h.must({ type: "cancel", reason: "done with it" });
    const late = h.send({ type: "stop_after_step" });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("NODE_NOT_RUNNING");
  });

  test("ph1stop_a_run_of_format_1_has_no_place_for_the_mark", () => {
    const h = drive(LINE);
    const old = { ...structuredClone(h.state), v: 1 as const };
    const result = decide(LINE, old, MARK, 1_000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("UNSUPPORTED_FORMAT_FEATURE");
  });
});

describe("ph1stop: the step in flight", () => {
  test("ph1stop_the_agent_that_was_working_hands_its_step_in_and_the_route_is_held", () => {
    const h = drive(LINE);
    h.must(MARK);
    h.must(done("build"));
    // The step is handed in although the run read as paused; its route waits instead of the command.
    expect(h.state.nodes.build?.status).toBe("passed");
    expect(h.state.active).toEqual([]);
    expect(h.state.pauses).toHaveLength(1);
    expect(h.state.pauses[0]).toMatchObject({
      reason: "stop",
      node: "build",
      blocked: { from: "build", to: "test" },
    });
    expect(h.state.status).toBe("paused");
    expect(h.state.nodes.test?.attempt).toBe(0);
    const step = h.next();
    expect("stopped" in step && step.stopped.node_slug).toBe("build");
    expect("stopped" in step && step.stopped.tell_the_person).toContain("end your turn");
  });

  test("ph1stop_engine_work_in_flight_runs_to_its_end_and_then_holds", () => {
    const h = drive(LINE, { commands: false });
    h.must(done("build"));
    expect(h.state.active[0]).toMatchObject({ node: "test", phase: "engine" });
    h.must(MARK);
    // Nothing is set aside: a command is no agent's step, and it goes on.
    expect(h.state.status).toBe("running");
    expect(h.state.pauses).toEqual([]);
    const meanwhile = h.next();
    expect("stopped" in meanwhile && meanwhile.stopped.standing).toBe(false);
    h.must({ type: "work_finished", node: "test", attempt: 1, passed: true, reason: "" });
    expect(h.state.pauses[0]).toMatchObject({ reason: "stop", node: "test" });
    expect(h.state.active).toEqual([]);
    expect(runStands(h.state)).toBe(true);
  });

  test("ph1stop_a_gate_that_waits_is_unaffected_and_its_decision_is_held", () => {
    const h = drive(LINE);
    h.must(done("build"));
    expect(h.state.active[0]).toMatchObject({ node: "gate", phase: "human" });
    h.must(MARK);
    expect(h.state.status).toBe("running");
    expect(h.state.pauses).toEqual([]);
    const atGate = h.next();
    expect("waiting" in atGate && atGate.waiting.reason).toBe("gate");
    h.must({ type: "human_decided", node: "gate", decision: "approved" });
    expect(h.state.nodes.ship?.attempt).toBe(0);
    expect(h.state.pauses[0]).toMatchObject({ reason: "stop", node: "gate" });
    const after = h.next();
    expect("stopped" in after).toBe(true);
  });

  test("ph1stop_a_worker_is_told_to_report_the_stop_back", () => {
    const h = drive(LINE);
    h.must(MARK);
    const step = h.next({ worker: true });
    expect("stopped" in step && step.stopped.tell_the_person).toContain("worker");
  });
});

describe("ph1stop: resume", () => {
  test("ph1stop_resume_lifts_the_mark_and_takes_the_held_route_without_more_attempts", () => {
    const h = drive(LINE, { commands: false });
    h.must(MARK);
    h.must(done("build"));
    h.must({ type: "resume" });
    expect(h.state.stopAfterStep).toBeUndefined();
    expect(h.state.pauses).toEqual([]);
    expect(h.state.status).toBe("running");
    expect(h.state.active[0]).toMatchObject({ node: "test", phase: "engine" });
    expect(Object.values(h.state.nodes).every((n) => n.extraAttempts === 0)).toBe(true);
    const resumed = h.journal.filter((r) => r.event === "run_resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ reason: "stop", node: "build" });
  });

  test("ph1stop_resume_hands_a_step_set_aside_out_again", () => {
    const h = drive(LINE);
    h.must(MARK);
    h.must({ type: "resume" });
    expect(h.state.active[0]?.stopped).toBeUndefined();
    expect(h.state.status).toBe("running");
    const step = h.next();
    expect("node" in step && step.node.slug).toBe("build");
  });

  test("ph1stop_resume_before_any_step_settled_takes_only_the_mark", () => {
    const h = drive(LINE, { commands: false });
    h.must(done("build"));
    h.must(MARK);
    h.must({ type: "resume" });
    expect(h.state.stopAfterStep).toBeUndefined();
    expect(events(h.journal)).toContain("stop_cleared");
    expect(events(h.journal)).not.toContain("run_resumed");
    h.must({ type: "work_finished", node: "test", attempt: 1, passed: true, reason: "" });
    expect(h.state.active[0]).toMatchObject({ node: "gate", phase: "human" });
  });

  test("ph1stop_in_a_fork_every_branch_stops_and_one_resume_lifts_them_all", () => {
    const h = drive(FORK);
    h.must(done("plan"));
    expect(h.state.active.map((v) => v.node).sort()).toEqual(["a", "b"]);
    h.must(MARK);
    expect(h.state.pauses.map((p) => p.node).sort()).toEqual(["a", "b"]);
    expect(h.state.status).toBe("paused");
    h.must(done("a"));
    // `a` arrived at the join; `b` is still set aside, so the join waits.
    expect(h.state.nodes.merge?.attempt).toBe(0);
    h.must({ type: "resume" });
    expect(h.state.pauses).toEqual([]);
    const step = h.next();
    expect("node" in step && step.node.slug).toBe("b");
    h.must(done("b"));
    expect(h.state.active[0]).toMatchObject({ node: "merge", phase: "agent" });
  });

  test("ph1stop_a_fork_held_back_before_it_fires_fires_once_on_resume", () => {
    const h = drive(FORK);
    h.must(MARK);
    h.must(done("plan"));
    expect(h.state.forks).toBeUndefined();
    expect(h.state.pauses[0]).toMatchObject({ reason: "stop", node: "plan" });
    expect(h.state.pauses[0]?.blocked?.heads).toEqual(["a", "b"]);
    h.must({ type: "resume" });
    expect(Object.keys(h.state.forks ?? {})).toEqual(["f1"]);
    expect(h.state.active.map((v) => v.node).sort()).toEqual(["a", "b"]);
  });
});
