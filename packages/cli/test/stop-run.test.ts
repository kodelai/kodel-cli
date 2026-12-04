/**
 * Stop after the step from the person's side (concept, section 11, task 5): the call the command and the
 * page share, and the resume that lifts the stop.
 */
import { describe, expect, test } from "bun:test";
import { decide, parsePipeline, type RunEvent, type RunState } from "@kodel-ai/pipeline-core";
import { liftsStop } from "../src/gate-decision";
import { type StoppableRun, stopRunAfterStep } from "../src/stop-run";

const LINE = parsePipeline(
  [
    "name: line",
    "nodes:",
    "  - { slug: build, kind: agent, prompt: build it }",
    "  - { slug: ship, kind: agent, prompt: ship it }",
    "edges:",
    "  - { from: build, to: ship }",
    "",
  ].join("\n"),
);

function runOf(events: RunEvent[]): { run: StoppableRun; state: () => RunState } {
  let state: RunState | undefined;
  const apply = (event: RunEvent) => {
    const result = decide(LINE, state, event, 1_000);
    if (result.ok) state = result.state;
    return result;
  };
  for (const event of [
    { type: "start", runId: "r_1", task: "t", specHash: "h" } as RunEvent,
    ...events,
  ]) {
    apply(event);
  }
  return {
    run: {
      state: async () => state as RunState,
      stopAfterStep: async (o) => apply({ type: "stop_after_step", ...o }),
    },
    state: () => state as RunState,
  };
}

describe("ph1stop: the person's call", () => {
  test("ph1stop_a_run_whose_step_nobody_works_is_stopped_at_once_and_a_second_stop_is_already", async () => {
    const { run } = runOf([]);
    expect(await stopRunAfterStep(run, { source: "local" })).toEqual({
      status: "stopped",
      run_id: "r_1",
      at: ["build"],
    });
    expect(await stopRunAfterStep(run)).toEqual({
      status: "already",
      run_id: "r_1",
      at: ["build"],
    });
  });

  test("ph1stop_an_ended_run_or_one_of_another_checkout_is_refused", async () => {
    const ended = runOf([{ type: "cancel", reason: "no" }]);
    expect(await stopRunAfterStep(ended.run)).toMatchObject({
      status: "refused",
      code: "RUN_FINISHED",
    });
    const foreign = runOf([]);
    expect(
      await stopRunAfterStep({ ...foreign.run, foreignRoot: async () => "/elsewhere" }),
    ).toMatchObject({ status: "refused", code: "WORKDIR_INVALID" });
  });

  test("ph1stop_resume_lifts_a_stop_and_names_every_step_it_held_after", async () => {
    const { run, state } = runOf([]);
    expect(liftsStop(state(), undefined)).toBeUndefined();
    await stopRunAfterStep(run);
    expect(liftsStop(state(), undefined)).toEqual(["build"]);
    expect(liftsStop(state(), "build")).toEqual(["build"]);
    expect(liftsStop(state(), "ship")).toBeUndefined();
  });
});
