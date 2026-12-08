import { describe, expect, test } from "bun:test";
import {
  canonicalPipeline,
  capabilitiesOf,
  decide,
  defaultRegistry,
  type Effect,
  type JournalRecord,
  type PipelineSpec,
  parsePipeline,
  parseSnapshot,
  type RunEvent,
  type RunHostEffect,
  type RunState,
  unheldCheckFeature,
  validatePipeline,
} from "../src";

const doc = (...lines: string[]) => `${lines.join("\n")}\n`;

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

/** impl -> pr -> ci -> approve -> merge, with every way back the design asks for. */
const CODE = doc(
  "name: code",
  "nodes:",
  "  - { slug: impl, kind: agent, prompt: do it }",
  "  - slug: pr",
  "    kind: pr",
  "    title: 'Fix: {{task}}'",
  "    base: main",
  "  - { slug: ci, kind: ci, retry: 2, timeout: 600 }",
  "  - { slug: ci-fix, kind: agent, prompt: fix the checks }",
  "  - { slug: approve, kind: human, prompt: merge it? }",
  "  - { slug: merge, kind: merge, approval: approve, method: rebase }",
  "edges:",
  "  - { from: impl, to: pr }",
  "  - { from: pr, to: ci }",
  "  - { from: pr, to: impl, when: conflicts }",
  "  - { from: pr, to: impl, when: failed }",
  "  - { from: ci, to: approve, when: all_passed }",
  "  - { from: ci, to: ci-fix, when: failed }",
  "  - { from: ci-fix, to: pr }",
  "  - { from: approve, to: impl, when: rejected }",
  "  - { from: approve, to: merge, when: approved }",
  "  - { from: merge, to: approve, when: changed_after_approval }",
  "  - { from: merge, to: impl, when: conflicts }",
  "  - { from: merge, to: impl, when: failed }",
);

function messages(text: string): string[] {
  const result = validatePipeline(text);
  if (result.ok) throw new Error("expected the pipeline to be invalid");
  return result.issues.map((i) => i.message);
}

type HostAnswer = { outcome: string; passed: boolean; result?: Record<string, unknown> };

/** Drives a run; each `run_host` effect is answered by `host` (in order of issue), agents by the test. */
function driver(spec: PipelineSpec, host: (effect: RunHostEffect) => HostAnswer | undefined) {
  let state: RunState | undefined;
  const issued: RunHostEffect[] = [];
  const journal: JournalRecord[] = [];
  const answer = (effect: Effect): RunEvent | undefined => {
    if (effect.type !== "run_host") return undefined;
    issued.push(effect);
    const a = host(effect);
    if (a === undefined) return undefined;
    return {
      type: "work_finished",
      node: effect.node,
      attempt: effect.attempt,
      passed: a.passed,
      reason: a.passed ? "" : `host said ${a.outcome}`,
      outcome: a.outcome,
      ...(a.result === undefined ? {} : { result: a.result }),
    };
  };
  const send = (first: RunEvent) => {
    const queue = [first];
    while (queue.length > 0) {
      const result = decide(spec, state, queue.shift() as RunEvent, 0);
      if (!result.ok) throw result.error;
      state = result.state;
      journal.push(...result.journal);
      for (const effect of result.effects) {
        const next = answer(effect);
        if (next) queue.push(next);
      }
    }
  };
  send({ type: "start", runId: "r1", task: "login timeout", specHash: "h" });
  return {
    send,
    issued,
    journal,
    get state() {
      return state as RunState;
    },
    at: () => (state as RunState).active.map((v) => `${v.node}#${v.attempt}`),
  };
}

const done = (node: string, attempt = 1): RunEvent => ({
  type: "agent_completed",
  node,
  attempt,
});

describe("ghcode: the node kinds pr, ci and merge in a pipeline", () => {
  test("ghcode_kinds_parse_with_their_defaults", () => {
    const spec = parsePipeline(CODE);
    expect(spec.nodes.map((n) => n.kind)).toEqual(["agent", "pr", "ci", "agent", "human", "merge"]);
    expect(validatePipeline(CODE).ok).toBe(true);
  });

  test("ghcode_merge_approval_must_name_a_human_node", () => {
    expect(messages(CODE.replace("approval: approve", "approval: nowhere")).join()).toContain(
      'approval names "nowhere", which is not a node of this pipeline',
    );
    expect(messages(CODE.replace("approval: approve", "approval: impl")).join()).toContain(
      "it must be of kind human",
    );
    expect(messages(CODE.replace(", approval: approve", "")).join()).toContain("approval");
  });

  test("ghcode_ci_retry_is_zero_to_five", () => {
    expect(messages(CODE.replace("retry: 2", "retry: 6")).join()).toContain("retry");
  });

  test("ghcode_failure_labels_need_routes_except_the_ci_fallbacks", () => {
    // required_failed has no edge and follows failed; required_passed and no_ci follow all_passed.
    expect(validatePipeline(CODE).ok).toBe(true);
    expect(
      messages(CODE.replace("  - { from: pr, to: impl, when: conflicts }\n", "")).join(),
    ).toContain('can fail with "conflicts" but has no outgoing edge for it');
    expect(
      messages(CODE.replace("  - { from: ci, to: ci-fix, when: failed }\n", "")).join(),
    ).toContain('can fail with "required_failed" but has no outgoing edge for it');
  });

  test("ghcode_snapshot_round_trip_keeps_the_kinds", () => {
    const spec = parsePipeline(CODE);
    const again = parseSnapshot(CODE);
    expect(canonicalPipeline(again)).toBe(canonicalPipeline(spec));
    expect(again.nodes.find((n) => n.slug === "merge")?.params).toEqual({
      approval: "approve",
      method: "rebase",
    });
  });

  test("ghcode_format_three_holds_the_code_feature", () => {
    expect(capabilitiesOf(3).pipelineFeatures).toContain("code");
    const spec = parsePipeline(CODE);
    expect(unheldCheckFeature(spec, defaultRegistry(), capabilitiesOf(3))).toBeUndefined();
    const caps = { ...capabilitiesOf(3), pipelineFeatures: ["join" as const] };
    expect(unheldCheckFeature(spec, defaultRegistry(), caps)).toContain("code host");
  });
});

describe("ghcode: the run of pr, ci and merge", () => {
  const spec = parsePipeline(CODE);

  test("ghcode_pr_effect_carries_rendered_params_and_routes_passed", () => {
    const run = driver(spec, (e) =>
      e.op === "pr" ? { outcome: "passed", passed: true } : undefined,
    );
    run.send(done("impl"));
    const pr = run.issued[0];
    expect(pr).toMatchObject({
      type: "run_host",
      node: "pr",
      op: "pr",
      params: { draft: true, title: "Fix: login timeout", base: "main" },
      restart: false,
    });
    expect(run.at()).toEqual(["ci#1"]);
    expect(run.issued[1]).toMatchObject({ op: "ci", params: { retry: 2 }, timeout: 600 });
    expect(run.state.active[0]?.phase).toBe("engine");
  });

  test("ghcode_pr_conflicts_goes_back_to_the_work", () => {
    const run = driver(spec, () => ({ outcome: "conflicts", passed: false }));
    run.send(done("impl"));
    expect(run.state.nodes.pr).toMatchObject({ outcome: "conflicts", status: "failed" });
    expect(run.at()).toEqual(["impl#2"]);
  });

  for (const [outcome, passed, to] of [
    ["all_passed", true, "approve#1"],
    ["required_passed", true, "approve#1"],
    ["no_ci", true, "approve#1"],
    ["required_failed", false, "ci-fix#1"],
    ["failed", false, "ci-fix#1"],
  ] as const) {
    test(`ghcode_ci_${outcome}_routes_to_${to.split("#")[0]}`, () => {
      const run = driver(spec, (e) =>
        e.op === "pr" ? { outcome: "passed", passed: true } : { outcome, passed },
      );
      run.send(done("impl"));
      // the node ends with the label the host answered, the route may be the fallback's
      expect(run.state.nodes.ci?.outcome).toBe(outcome);
      expect(run.at()).toEqual([to]);
    });
  }

  test("ghcode_ci_label_with_its_own_edge_takes_it", () => {
    const own = parsePipeline(
      CODE.replace(
        "  - { from: ci-fix, to: pr }",
        "  - { from: ci-fix, to: pr }\n  - { from: ci, to: ci-fix, when: no_ci }",
      ),
    );
    const run = driver(own, (e) =>
      e.op === "pr" ? { outcome: "passed", passed: true } : { outcome: "no_ci", passed: true },
    );
    run.send(done("impl"));
    expect(run.at()).toEqual(["ci-fix#1"]);
  });

  test("ghcode_unknown_or_missing_outcome_fails_closed", () => {
    const unknown = driver(spec, () => ({ outcome: "merged_somehow", passed: true }));
    unknown.send(done("impl"));
    expect(unknown.state.nodes.pr?.outcome).toBe("failed");
    expect(unknown.state.nodes.pr?.lastFailure?.reason).toContain("not an outcome");
    // a pass that names no label on a node whose usual label is not `passed`
    const silent = driver(spec, (e) =>
      e.op === "pr" ? { outcome: "passed", passed: true } : undefined,
    );
    silent.send(done("impl"));
    silent.send({ type: "work_finished", node: "ci", attempt: 1, passed: true, reason: "" });
    expect(silent.state.nodes.ci).toMatchObject({ outcome: "failed", status: "failed" });
    // a success label said to have failed
    const mixed = driver(spec, () => ({ outcome: "passed", passed: false }));
    mixed.send(done("impl"));
    expect(mixed.state.nodes.pr?.outcome).toBe("failed");
  });

  test("ghcode_merge_gets_the_head_approved_at_its_gate", () => {
    const run = driver(spec, (e) =>
      e.op === "merge"
        ? undefined
        : { outcome: e.op === "ci" ? "all_passed" : "passed", passed: true },
    );
    run.send(done("impl"));
    expect(run.at()).toEqual(["approve#1"]);
    run.send({ type: "human_decided", node: "approve", decision: "approved", head: HEAD_A });
    expect(run.state.nodes.approve?.approvedHead).toBe(HEAD_A);
    const merge = run.issued.find((e) => e.op === "merge");
    expect(merge?.params).toEqual({ method: "rebase", ready: true, approved_head: HEAD_A });
    run.send({
      type: "work_finished",
      node: "merge",
      attempt: 1,
      passed: false,
      reason: "head moved",
      outcome: "changed_after_approval",
      result: { head_sha: HEAD_B },
    });
    expect(run.at()).toEqual(["approve#2"]);
    const decided = run.journal.find((r) => r.event === "gate_decided");
    expect(decided?.head).toBe(HEAD_A);
    const finished = run.journal.filter(
      (r) => r.event === "command_finished" && r.node === "merge",
    );
    expect(finished[0]).toMatchObject({
      outcome: "changed_after_approval",
      result: { head_sha: HEAD_B },
      passed: false,
    });
    // a new approval of the new head: the next merge carries it
    run.send({ type: "human_decided", node: "approve", decision: "approved", head: HEAD_B });
    const second = run.issued.filter((e) => e.op === "merge")[1];
    expect(second?.params.approved_head).toBe(HEAD_B);
    run.send({
      type: "work_finished",
      node: "merge",
      attempt: 2,
      passed: true,
      reason: "",
      outcome: "passed",
    });
    expect(run.state.status).toBe("completed");
  });

  test("ghcode_approval_without_head_leaves_merge_none", () => {
    const run = driver(spec, (e) =>
      e.op === "merge"
        ? undefined
        : { outcome: e.op === "ci" ? "all_passed" : "passed", passed: true },
    );
    run.send(done("impl"));
    run.send({ type: "human_decided", node: "approve", decision: "approved" });
    const merge = run.issued.find((e) => e.op === "merge");
    expect(merge?.params).toEqual({ method: "rebase", ready: true });
  });

  test("ghcode_gate_head_must_be_a_commit", () => {
    const run = driver(spec, (e) => ({
      outcome: e.op === "ci" ? "all_passed" : "passed",
      passed: true,
    }));
    run.send(done("impl"));
    expect(() =>
      run.send({ type: "human_decided", node: "approve", decision: "approved", head: "HEAD" }),
    ).toThrow("40 lowercase hexadecimal digits");
  });
});
