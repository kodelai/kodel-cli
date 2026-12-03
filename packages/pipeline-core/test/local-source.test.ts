/**
 * The local socket of the node marks what a person decides over it: `decided_via: "local"` on the record of a
 * gate decision, a cancel and a resume (format 2 only: format 1 is frozen as its engine wrote it), never on an
 * agent's decision, and a record that carries it is read by the same rules as one that does not.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  capabilitiesOf,
  decide,
  type Effect,
  type JournalRecord,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  summarizeRun,
} from "../src";

const feature = parsePipeline(
  readFileSync(new URL("../../../examples/pipelines/feature.yaml", import.meta.url), "utf8"),
);
const START: RunEvent = { type: "start", runId: "r1", task: "add a thing", specHash: "h" };

function host(spec: PipelineSpec, answer: (effect: Effect) => RunEvent | undefined, v = 2) {
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  const send = (first: RunEvent) => {
    const queue = [first];
    while (queue.length > 0) {
      const event = queue.shift() as RunEvent;
      const result = decide(spec, state, event, 0);
      if (!result.ok) throw result.error;
      state = result.state;
      if (event === START && v === 1) {
        // What a run that began in format 1 looks like: no pipeline version on the work in flight.
        state = {
          ...state,
          v: 1,
          active: state.active.map(({ spec: _spec, ...visit }) => visit),
        } as RunState;
      }
      journal.push(...result.journal);
      for (const effect of result.effects) {
        const next = answer(effect);
        if (next) queue.push(next);
      }
    }
  };
  return { send, journal, state: () => state as RunState };
}

const passAll = (effect: Effect): RunEvent | undefined => {
  switch (effect.type) {
    case "need_agent":
      return { type: "agent_completed", node: effect.node, attempt: effect.attempt };
    case "run_command":
      return {
        type: "work_finished",
        node: effect.node,
        attempt: effect.attempt,
        passed: true,
        reason: "",
      };
    case "run_check":
      return {
        type: "check_finished",
        node: effect.node,
        attempt: effect.attempt,
        index: effect.index,
        passed: true,
        reason: "",
      };
    default:
      return undefined;
  }
};
const failBuild = (effect: Effect): RunEvent | undefined =>
  effect.type === "run_command" && effect.node === "build"
    ? {
        type: "work_finished",
        node: "build",
        attempt: effect.attempt,
        passed: false,
        reason: "exit 1",
      }
    : passAll(effect);

const last = (journal: JournalRecord[], event: string) =>
  journal.filter((r) => r.event === event).at(-1);

describe("lsok the source of a person's decision in the journal", () => {
  test("lsok_source_marks_gate_cancel_and_resume_in_format_2", () => {
    const gate = host(feature, passAll);
    gate.send(START);
    gate.send({
      type: "human_decided",
      node: "plan-approval",
      decision: "approved",
      source: "local",
    });
    expect(last(gate.journal, "gate_decided")).toMatchObject({
      decision: "approved",
      decided_via: "local",
    });
    // A person's mark, not an agent's: nothing says the agent decided.
    expect(last(gate.journal, "gate_decided")).not.toHaveProperty("decided_by");

    const cancel = host(feature, passAll);
    cancel.send(START);
    cancel.send({ type: "cancel", reason: "a duplicate", source: "local" });
    expect(last(cancel.journal, "run_finished")).toMatchObject({
      status: "canceled",
      decided_via: "local",
    });

    const paused = host(feature, failBuild);
    paused.send(START);
    paused.send({ type: "human_decided", node: "plan-approval", decision: "approved" });
    expect(paused.state().pauses.length).toBeGreaterThan(0);
    paused.send({ type: "resume", source: "local" });
    expect(last(paused.journal, "run_resumed")).toMatchObject({ decided_via: "local" });
  });

  test("lsok_a_decision_without_the_source_has_no_mark", () => {
    const gate = host(feature, passAll);
    gate.send(START);
    gate.send({ type: "human_decided", node: "plan-approval", decision: "approved" });
    expect(last(gate.journal, "gate_decided")).not.toHaveProperty("decided_via");
  });

  test("lsok_an_agents_decision_keeps_its_own_mark", () => {
    const gate = host(feature, passAll);
    gate.send(START);
    gate.send({
      type: "human_decided",
      node: "plan-approval",
      decision: "approved",
      byAgent: { instruction: "approve it", viaManager: true },
      source: "local",
    });
    expect(last(gate.journal, "gate_decided")).toMatchObject({
      decided_by: "agent",
      decided_via: "manager",
    });
  });

  test("lsok_format_1_writes_no_mark", () => {
    expect(capabilitiesOf(2).decisionSource).toBe(true);
    expect(capabilitiesOf(1).decisionSource).toBe(false);
    const gate = host(feature, passAll, 1);
    gate.send(START);
    gate.send({
      type: "human_decided",
      node: "plan-approval",
      decision: "approved",
      source: "local",
    });
    const record = last(gate.journal, "gate_decided");
    expect(record).toBeDefined();
    expect(record).not.toHaveProperty("decided_via");
    const cancel = host(feature, passAll, 1);
    cancel.send(START);
    cancel.send({ type: "cancel", reason: "a duplicate", source: "local" });
    expect(last(cancel.journal, "run_finished")).not.toHaveProperty("decided_via");
  });

  test("lsok_the_mark_decides_nothing", () => {
    const run = host(feature, passAll);
    run.send(START);
    run.send({
      type: "human_decided",
      node: "plan-approval",
      decision: "approved",
      source: "local",
    });
    const stripped = run.journal.map((r) => {
      const { decided_via: _via, ...rest } = r;
      return rest as JournalRecord;
    });
    expect(stripped).not.toEqual(run.journal);
    // A report that reads the decisions of the agent sees none either way.
    expect(summarizeRun(run.state(), stripped)).toEqual(summarizeRun(run.state(), run.journal));
  });
});
