/**
 * Decision V13 of the executor protocol: the host drives a background run one step at a time. The host reads the run
 * without serving it and gives the agent of the run its next step as a turn; the agent hands the step in and ends
 * its turn. These are the pure rules of that drive.
 */
import { describe, expect, test } from "bun:test";
import type { NextStep } from "../src";
import {
  HOST_TURNS_PER_ATTEMPT,
  hostTurnOver,
  planHostTurn,
  stepTurnText,
  turnKey,
} from "../src/serve";

const node = (slug: string, attempt = 1, extra: Record<string, unknown> = {}): NextStep =>
  ({ node: { slug, kind: "agent", attempt, prompt: `do ${slug}`, ...extra } }) as NextStep;
const live = { live: true, hostDriven: true };

describe("planHostTurn", () => {
  test("v13_the_host_gives_the_open_step_as_a_turn", () => {
    const action = planHostTurn({
      runId: "r_1",
      step: node("impl", 2),
      agent: live,
      given: () => 0,
    });
    expect(action).toEqual({
      kind: "turn",
      key: turnKey("r_1", "impl", 2),
      node: "impl",
      attempt: 2,
      text: stepTurnText("r_1", "impl", 2, false),
    });
    if (action.kind !== "turn") throw new Error("a turn");
    expect(action.text).toContain("node_slug impl");
    expect(action.text).toContain("end your turn");
  });

  test("v13_one_more_turn_for_an_attempt_left_open_and_no_more_after_that", () => {
    const again = planHostTurn({ runId: "r_1", step: node("impl"), agent: live, given: () => 1 });
    expect(again).toMatchObject({ kind: "turn", text: expect.stringContaining("still open") });
    const over = planHostTurn({
      runId: "r_1",
      step: node("impl"),
      agent: live,
      given: () => HOST_TURNS_PER_ATTEMPT,
    });
    expect(over).toEqual({ kind: "none", why: "given" });
  });

  test("v13_nothing_is_given_while_a_person_or_the_engine_has_the_run", () => {
    const waiting = { waiting: { reason: "gate", node_slug: "g" } } as unknown as NextStep;
    const running = {
      running: { active: [], completed_in_run: 1, hint: "" },
    } as unknown as NextStep;
    const stopped = { stopped: { standing: true } } as unknown as NextStep;
    for (const [step, why] of [
      [waiting, "waiting"],
      [running, "running"],
      [stopped, "stopped"],
    ] as const) {
      expect(planHostTurn({ runId: "r", step, agent: live, given: () => 0 })).toEqual({
        kind: "none",
        why,
      });
    }
  });

  test("v13_a_step_a_fork_worker_holds_is_given_to_nobody", () => {
    const held = node("a", 1, { taken_by: "w1" });
    expect(planHostTurn({ runId: "r", step: held, agent: live, given: () => 0 })).toEqual({
      kind: "none",
      why: "taken",
    });
  });

  test("v13_the_host_lets_the_agent_of_a_run_that_is_over_go", () => {
    const done = { done: true, run_status: "completed" } as NextStep;
    expect(planHostTurn({ runId: "r", step: done, agent: live, given: () => 0 })).toEqual({
      kind: "finish",
    });
  });

  test("v13_an_agent_the_host_does_not_drive_or_that_is_gone_is_left_alone", () => {
    const step = node("a");
    expect(
      planHostTurn({ runId: "r", step, agent: { live: true, hostDriven: false }, given: () => 0 }),
    ).toEqual({ kind: "none", why: "not_driven" });
    expect(
      planHostTurn({ runId: "r", step, agent: { live: false, hostDriven: true }, given: () => 0 }),
    ).toEqual({ kind: "none", why: "not_live" });
  });
});

describe("hostTurnOver", () => {
  test("v13_a_completion_ends_the_turn_unless_its_own_step_came_back", () => {
    expect(hostTurnOver(node("b"), "a")).toBe(true);
    expect(hostTurnOver(node("a", 2), "a")).toBe(false);
    expect(hostTurnOver({ running: {} } as unknown as NextStep, "a")).toBe(true);
    expect(hostTurnOver({ done: true, run_status: "completed" } as NextStep, "a")).toBe(false);
    expect(hostTurnOver({ waiting: {} } as unknown as NextStep, "a")).toBe(false);
  });
});
