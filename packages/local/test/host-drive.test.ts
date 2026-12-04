/**
 * Decision V13: the node drives a background run one step at a time, with no client attached. The drive reads each
 * run the host drives without serving it, gives the idle agent its next step as a turn, and lets the agent of a run
 * that is over go.
 */
import { describe, expect, test } from "bun:test";
import type { NextStep, RunState } from "@kodel-ai/pipeline-core";
import { createHostDriver, type DriveWorkerView } from "../src/serve/drive";

const node = (slug: string, attempt = 1): NextStep =>
  ({ node: { slug, kind: "agent", attempt, prompt: slug } }) as NextStep;

function rig(input: { status?: string; agent?: DriveWorkerView }) {
  const run = { step: node("a"), status: input.status ?? "running" };
  let busy = false;
  const turns: { runId: string; node: string; attempt: number; text: string }[] = [];
  const finished: string[] = [];
  const lines: string[] = [];
  let agent: DriveWorkerView | undefined = input.agent ?? { state: "running", hostDriven: true };
  const driver = createHostDriver({
    host: {
      async runSummaries() {
        return [
          {
            meta: { runId: "r_1" } as never,
            state: { status: run.status } as RunState,
          },
        ];
      },
      async open() {
        return { inspect: async () => run.step };
      },
    },
    executor: {
      async statuses() {
        return new Map(agent === undefined ? [] : [["r_1", agent]]);
      },
      async turn(target) {
        if (busy) return false;
        turns.push(target);
        busy = true;
        return true;
      },
      async finish(runId) {
        finished.push(runId);
      },
    },
    log: (line) => lines.push(line),
  });
  return {
    driver,
    run,
    turns,
    finished,
    lines,
    idle: () => {
      busy = false;
    },
    setAgent: (next: DriveWorkerView | undefined) => {
      agent = next;
    },
  };
}

describe("the host's drive of a project's runs", () => {
  test("v13_the_run_goes_on_step_by_step_with_no_client_attached", async () => {
    const r = rig({});
    await r.driver.drive();
    expect(r.turns.map((t) => `${t.node}#${t.attempt}`)).toEqual(["a#1"]);
    // The agent is at work: the step is not given twice while its turn runs.
    await r.driver.drive();
    expect(r.turns).toHaveLength(1);
    // It handed `a` in and ended its turn; the host gives `b`.
    r.run.step = node("b");
    r.idle();
    await r.driver.drive();
    expect(r.turns.map((t) => t.node)).toEqual(["a", "b"]);
    expect(r.turns[1]?.text).toContain('your next step is "b"');
    // A gate: nothing is given until the person decides, then the next step is.
    r.idle();
    r.run.step = { waiting: { reason: "gate", node_slug: "g" } } as unknown as NextStep;
    await r.driver.drive();
    expect(r.turns).toHaveLength(2);
    r.run.step = node("c");
    await r.driver.drive();
    expect(r.turns.map((t) => t.node)).toEqual(["a", "b", "c"]);
  });

  test("v13_a_step_left_open_is_given_once_more_and_then_left_to_the_person", async () => {
    const r = rig({});
    for (let i = 0; i < 4; i++) {
      await r.driver.drive();
      r.idle();
    }
    expect(r.turns.map((t) => t.text.includes("still open"))).toEqual([false, true]);
  });

  test("v13_the_agent_of_a_run_that_is_over_is_let_go_once", async () => {
    const r = rig({ status: "completed" });
    r.run.step = { done: true, run_status: "completed" } as NextStep;
    await r.driver.drive();
    await r.driver.drive();
    expect(r.finished).toEqual(["r_1"]);
    expect(r.turns).toEqual([]);
  });

  test("v13_an_agent_that_drives_its_run_itself_is_never_given_a_turn", async () => {
    const r = rig({ agent: { state: "running" } });
    await r.driver.drive();
    r.setAgent(undefined);
    await r.driver.drive();
    expect(r.turns).toEqual([]);
    expect(r.finished).toEqual([]);
  });

  test("v13_a_run_that_cannot_be_driven_is_said_once", async () => {
    const r = rig({});
    r.run.step = undefined as unknown as NextStep;
    await r.driver.drive();
    await r.driver.drive();
    expect(r.lines.filter((l) => l.includes("cannot be driven"))).toHaveLength(1);
  });
});
