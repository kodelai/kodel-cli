/**
 * Review 2026-12-11 (cli-agents): the commit an approval records when the run's head cannot be read or moved, and the
 * resume that lifts a stop after the step (prepare and the UI's recheck), on a run that is faked so each branch shows.
 */
import { describe, expect, test } from "bun:test";
import type { Decision, PipelineSpec, RunState } from "@kodel-ai/pipeline-core";
import {
  commitGateDecision,
  commitResume,
  DecisionRefused,
  type DecisionRun,
  prepareGateDecision,
  prepareResume,
} from "../src/gate-decision";

const OK: Decision = { ok: true } as unknown as Decision;
const SHOWN = "a".repeat(40);
const OTHER = "b".repeat(40);

interface Fake extends DecisionRun {
  calls: string[];
  heads: (string | undefined)[];
}

function fake(
  over: {
    head?: () => Promise<string | undefined>;
    status?: "running" | "paused" | "completed";
    pauses?: { node: string; reason: string }[];
    stop?: boolean;
    active?: string[];
  } = {},
): Fake {
  const calls: string[] = [];
  const heads: (string | undefined)[] = [];
  const run: Fake = {
    runId: "r_review",
    calls,
    heads,
    state: async () => {
      calls.push("state");
      return {
        status: over.status ?? "running",
        active: (over.active ?? ["g"]).map((node) => ({ node, phase: "human", attempt: 1 })),
        pauses: over.pauses ?? [],
        ...(over.stop === true ? { stopAfterStep: { reason: "person" } } : {}),
      } as unknown as RunState;
    },
    pendingChange: async () => undefined,
    changesSinceGate: async () => ({ kind: "changes", files: {} }),
    gateResults: async () => undefined,
    decideHuman: async (...args) => {
      calls.push("decide");
      heads.push(args[7]);
      return OK;
    },
    resume: async (node) => {
      calls.push(`resume ${node ?? "-"}`);
      return OK;
    },
  };
  if (over.head !== undefined) run.head = over.head;
  return run;
}

async function refusal(work: Promise<unknown>): Promise<DecisionRefused> {
  try {
    await work;
  } catch (error) {
    if (error instanceof DecisionRefused) return error;
    throw error;
  }
  throw new Error("not refused");
}

describe("review: the commit an approval records", () => {
  test("review_approval_without_a_shown_head_records_the_runs_own_head", async () => {
    const run = fake({ head: async () => OTHER });
    const prepared = await prepareGateDecision(run, { decision: "approve", node: "g" });
    expect(prepared.head).toBe(OTHER);
    await commitGateDecision(run, prepared, undefined);
    expect(run.heads).toEqual([OTHER]);
  });

  test("review_approval_of_a_head_that_moved_is_refused_and_nothing_is_written", async () => {
    const run = fake({ head: async () => OTHER });
    const error = await refusal(
      prepareGateDecision(run, { decision: "approve", node: "g", head: SHOWN }),
    );
    expect(error.message).toContain("moved since you looked");
    expect(error.message).toContain(SHOWN.slice(0, 12));
    expect(error.message).toContain(OTHER.slice(0, 12));
    expect(run.calls).not.toContain("decide");
  });

  test("review_a_rejection_does_not_read_the_head_and_keeps_the_shown_one", async () => {
    let read = 0;
    const run = fake({
      head: async () => {
        read += 1;
        return OTHER;
      },
    });
    const prepared = await prepareGateDecision(run, {
      decision: "reject",
      node: "g",
      reason: "no",
      head: SHOWN,
    });
    expect(read).toBe(0);
    expect(prepared.head).toBe(SHOWN);
  });

  test("review_recheck_refuses_an_approval_whose_head_moved_after_it_was_prepared", async () => {
    let now = SHOWN;
    const run = fake({ head: async () => now });
    const prepared = await prepareGateDecision(run, {
      decision: "approve",
      node: "g",
      head: SHOWN,
    });
    expect(prepared.head).toBe(SHOWN);
    now = OTHER;
    const error = await refusal(commitGateDecision(run, prepared, undefined, { recheck: true }));
    expect(error.message).toContain("moved since you looked");
    expect(run.calls).not.toContain("decide");
    // The head back where it was shown: the same recheck lets the approval through with that head.
    now = SHOWN;
    await commitGateDecision(run, prepared, undefined, { recheck: true });
    expect(run.heads).toEqual([SHOWN]);
  });

  test("review_a_run_with_no_head_and_none_shown_records_none", async () => {
    const run = fake({ head: async () => undefined });
    const prepared = await prepareGateDecision(run, { decision: "approve", node: "g" });
    expect("head" in prepared).toBe(false);
    await commitGateDecision(run, prepared, undefined);
    expect(run.heads).toEqual([undefined]);
  });

  test("review_approval_when_the_head_cannot_be_read_is_refused_fail_closed", async () => {
    const run = fake({
      head: async () => {
        throw new Error("git failed");
      },
    });
    await refusal(prepareGateDecision(run, { decision: "approve", node: "g", head: SHOWN }));
    expect(run.calls).not.toContain("decide");
  });

  test("review_approval_of_a_shown_head_when_the_run_has_none_now_is_refused", async () => {
    const run = fake({ head: async () => undefined });
    const error = await refusal(
      prepareGateDecision(run, { decision: "approve", node: "g", head: SHOWN }),
    );
    expect(error.message).toContain("could not be read");
    expect(run.calls).not.toContain("decide");
  });

  test("review_recheck_refuses_when_the_head_cannot_be_read_any_more", async () => {
    let fail = false;
    const run = fake({
      head: async () => {
        if (fail) throw new Error("git failed");
        return SHOWN;
      },
    });
    const prepared = await prepareGateDecision(run, {
      decision: "approve",
      node: "g",
      head: SHOWN,
    });
    fail = true;
    await refusal(commitGateDecision(run, prepared, undefined, { recheck: true }));
    expect(run.calls).not.toContain("decide");
  });
});

describe("review: a page's approval of a gate a merge stands on", () => {
  const withSpec = (run: Fake, merge: boolean | "unreadable"): Fake => {
    run.specFor = async () => {
      if (merge === "unreadable") throw new Error("the kept copy is gone");
      return {
        nodes: [
          { slug: "g", kind: "human", params: {} },
          ...(merge ? [{ slug: "m", kind: "merge", params: { approval: "g" } }] : []),
        ],
      } as unknown as PipelineSpec;
    };
    return run;
  };

  test("review_page_approval_before_a_merge_needs_the_shown_head", async () => {
    const run = withSpec(fake({ head: async () => OTHER }), true);
    const error = await refusal(
      prepareGateDecision(run, { decision: "approve", node: "g", headRequired: true }),
    );
    expect(error.message).toContain("a merge stands on the approval");
    expect(run.calls).not.toContain("decide");
    // with the commit the page showed it goes through
    const shown = withSpec(fake({ head: async () => SHOWN }), true);
    const prepared = await prepareGateDecision(shown, {
      decision: "approve",
      node: "g",
      head: SHOWN,
      headRequired: true,
    });
    expect(prepared.head).toBe(SHOWN);
  });

  test("review_page_approval_needs_no_head_where_no_merge_stands_on_the_gate", async () => {
    const run = withSpec(fake({ head: async () => OTHER }), false);
    const prepared = await prepareGateDecision(run, {
      decision: "approve",
      node: "g",
      headRequired: true,
    });
    expect(prepared.head).toBe(OTHER);
    // a rejection never needs one
    const merge = withSpec(fake({ head: async () => OTHER }), true);
    await prepareGateDecision(merge, {
      decision: "reject",
      node: "g",
      reason: "no",
      headRequired: true,
    });
  });

  test("review_page_approval_is_refused_when_the_pipeline_cannot_be_read", async () => {
    const run = withSpec(fake({ head: async () => OTHER }), "unreadable");
    await refusal(prepareGateDecision(run, { decision: "approve", node: "g", headRequired: true }));
    // the terminal, which approves the commit the run is at, is not asked for one
    const terminal = withSpec(fake({ head: async () => OTHER }), true);
    const prepared = await prepareGateDecision(terminal, { decision: "approve", node: "g" });
    expect(prepared.head).toBe(OTHER);
  });
});

describe("review: a resume that lifts a stop after the step", () => {
  test("review_resume_of_a_run_marked_to_stop_before_any_step_settled_takes_the_mark_off", async () => {
    const run = fake({ stop: true, pauses: [] });
    const prepared = await prepareResume(run, {});
    expect(prepared.stop).toEqual([]);
    expect(prepared.question).toContain("marked to stop after its current step");
    await commitResume(run, prepared, { recheck: true });
    expect(run.calls).toContain("resume -");
  });

  test("review_resume_of_a_run_stopped_after_steps_names_every_one", async () => {
    const run = fake({
      stop: true,
      status: "paused",
      pauses: [
        { node: "build", reason: "stop" },
        { node: "lint", reason: "stop" },
      ],
    });
    // Two stop pauses and no name: not refused as "say which", the stop is lifted from all of them.
    const prepared = await prepareResume(run, {});
    expect(prepared.stop).toEqual(["build", "lint"]);
    expect(prepared.node).toBe("build");
    expect(prepared.question).toContain('after "build", "lint"');
  });

  test("review_naming_an_ordinary_pause_beside_a_stop_is_an_ordinary_resume", async () => {
    const run = fake({
      stop: true,
      status: "paused",
      pauses: [
        { node: "build", reason: "stop" },
        { node: "check", reason: "restarts" },
      ],
    });
    const prepared = await prepareResume(run, { node: "check" });
    expect(prepared.stop).toBeUndefined();
    expect(prepared.node).toBe("check");
    // Without a name a mixed set of pauses is not a lift of the stop: the person must say which.
    const error = await refusal(prepareResume(run, {}));
    expect(error.message).toContain("Say which with --node");
  });

  test("review_a_stop_on_a_run_that_ended_is_not_lifted", async () => {
    const run = fake({ stop: true, status: "completed", pauses: [] });
    const error = await refusal(prepareResume(run, {}));
    expect(error.message).toContain("is not paused");
  });

  test("review_recheck_refuses_a_lift_when_the_stop_went_meanwhile", async () => {
    const marked = fake({
      stop: true,
      status: "paused",
      pauses: [{ node: "build", reason: "stop" }],
    });
    const prepared = await prepareResume(marked, {});
    expect(prepared.stop).toEqual(["build"]);
    // Someone resumed it already: the mark is gone, the pause too.
    const lifted = fake({ status: "running", pauses: [] });
    const error = await refusal(commitResume(lifted, prepared, { recheck: true }));
    expect(error.message).toContain("no longer marked to stop");
    expect(lifted.calls.some((c) => c.startsWith("resume"))).toBe(false);
    // An ended run is refused before the mark is looked at.
    const ended = fake({ stop: true, status: "completed" });
    expect((await refusal(commitResume(ended, prepared, { recheck: true }))).message).toContain(
      "not paused any more",
    );
    // A run of another checkout is refused by the recheck as well.
    const foreign = fake({
      stop: true,
      status: "paused",
      pauses: [{ node: "build", reason: "stop" }],
    });
    foreign.foreignRoot = async () => "/elsewhere";
    expect((await refusal(commitResume(foreign, prepared, { recheck: true }))).message).toContain(
      "/elsewhere",
    );
    expect(foreign.calls.some((c) => c.startsWith("resume"))).toBe(false);
  });

  test("review_recheck_lets_a_lift_through_while_the_mark_stays_even_without_the_pause", async () => {
    const marked = fake({
      stop: true,
      status: "paused",
      pauses: [{ node: "build", reason: "stop" }],
    });
    const prepared = await prepareResume(marked, {});
    // The step settled meanwhile into a different shape, the mark is still there: the lift goes on.
    const still = fake({ stop: true, status: "running", pauses: [] });
    await commitResume(still, prepared, { recheck: true });
    expect(still.calls).toContain("resume -");
  });

  test("review_a_resume_of_another_checkout_is_refused_before_the_stop_is_looked_at", async () => {
    const run = fake({ stop: true, pauses: [] });
    run.foreignRoot = async () => "/other/checkout";
    const error = await refusal(prepareResume(run, {}));
    expect(error.message).toContain("/other/checkout");
    expect(run.calls).not.toContain("state");
  });
});
