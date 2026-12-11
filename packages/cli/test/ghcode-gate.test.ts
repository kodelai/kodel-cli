/**
 * The gate and the code host: an approval names the commit the person was shown (`head`), refused when the run moved
 * on since; the gate's detail carries the pull request and the checks from the journal (no network); and the PR/CI
 * block of the page (`packages/ui`) lists every check, red first, with its required mark and a line when the commit
 * approved is not the one the pull request is at.
 */
import { describe, expect, test } from "bun:test";
import type { GateCode } from "@kodel-ai/node-client";
import {
  type Decision,
  type JournalRecord,
  parsePipeline,
  type RunState,
} from "@kodel-ai/pipeline-core";
import { gateCodeOf } from "../../ui/src/gate-code-model";
import {
  commitGateDecision,
  DecisionRefused,
  type DecisionRun,
  prepareGateDecision,
} from "../src/gate-decision";
import { codeOf } from "../src/tui/gate";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

function run(heads: (string | undefined)[]): DecisionRun & { decided: (string | undefined)[] } {
  const decided: (string | undefined)[] = [];
  let i = 0;
  return {
    runId: "r_test",
    decided,
    state: async () =>
      ({
        status: "running",
        active: [{ node: "g", phase: "human", attempt: 1 }],
        pauses: [],
      }) as unknown as RunState,
    pendingChange: async () => undefined,
    changesSinceGate: async () => ({ kind: "changes", files: {} }),
    gateResults: async () => undefined,
    head: async () => heads[Math.min(i++, heads.length - 1)],
    decideHuman: async (_n, _d, _r, _b, _s, _src, _c, head) => {
      decided.push(head);
      return { ok: true } as unknown as Decision;
    },
    resume: async () => ({ ok: true }) as unknown as Decision,
  };
}

async function refusal(work: Promise<unknown>): Promise<DecisionRefused> {
  try {
    await work;
  } catch (e) {
    if (e instanceof DecisionRefused) return e;
    throw e;
  }
  throw new Error("not refused");
}

describe("ghcode: the head an approval names", () => {
  test("ghcode_approve_records_the_head_the_person_saw", async () => {
    const r = run([A]);
    const prepared = await prepareGateDecision(r, { decision: "approve", head: A });
    await commitGateDecision(r, prepared, undefined, { recheck: true });
    expect(r.decided).toEqual([A]);
  });

  test("ghcode_approve_without_a_shown_head_names_the_runs_head", async () => {
    // `kodel gate` and the terminal: the commit the run is at when the person approves.
    const r = run([B]);
    const prepared = await prepareGateDecision(r, { decision: "approve" });
    expect(prepared.head).toBe(B);
    const rejected = await prepareGateDecision(run([B]), { decision: "reject", reason: "no" });
    expect(rejected.head).toBeUndefined();
  });

  test("ghcode_approve_refused_when_shown_head_is_stale", async () => {
    const stale = await refusal(prepareGateDecision(run([B]), { decision: "approve", head: A }));
    expect(stale.message).toContain("moved since you looked");
    // Moved between the check and the write: the write looks again.
    const r = run([A, B]);
    const prepared = await prepareGateDecision(r, { decision: "approve", head: A });
    const late = await refusal(commitGateDecision(r, prepared, undefined, { recheck: true }));
    expect(late.message).toContain(`it is now at ${B.slice(0, 12)}`);
    expect(r.decided).toEqual([]);
  });
});

const spec = parsePipeline(
  [
    "name: ship",
    "nodes:",
    "  - { slug: pr, kind: pr }",
    "  - { slug: ci, kind: ci }",
    "  - { slug: fix, kind: agent, prompt: fix }",
    "  - { slug: approve, kind: human, prompt: merge? }",
    "  - { slug: merge, kind: merge, approval: approve }",
    "edges:",
    "  - { from: pr, to: ci }",
    "  - { from: pr, to: fix, when: conflicts }",
    "  - { from: pr, to: fix, when: failed }",
    "  - { from: ci, to: approve, when: all_passed }",
    "  - { from: ci, to: fix, when: failed }",
    "  - { from: fix, to: ci }",
    "  - { from: approve, to: merge, when: approved }",
    "  - { from: approve, to: fix, when: rejected }",
    "  - { from: merge, to: approve, when: changed_after_approval }",
    "  - { from: merge, to: fix, when: conflicts }",
    "  - { from: merge, to: fix, when: failed }",
    "",
  ].join("\n"),
);

const finished = (node: string, outcome: string, result: Record<string, unknown>): JournalRecord =>
  ({
    event: "command_finished",
    node,
    attempt: 1,
    passed: true,
    outcome,
    result,
  }) as unknown as JournalRecord;

describe("ghcode: the PR/CI block of a gate", () => {
  test("ghcode_gate_detail_reads_pr_and_checks_from_the_journal", () => {
    const journal = [
      finished("pr", "passed", {
        number: 7,
        url: "https://x/pull/7",
        head_sha: A,
        draft: true,
        mergeable: true,
      }),
      finished("ci", "required_failed", { head_sha: A, checks: [], reruns: 0 }),
      finished("ci", "required_passed", {
        head_sha: B,
        reruns: 1,
        checks: [
          { name: "build", status: "completed", conclusion: "success", required: true, url: "u1" },
          { name: "lint", status: "completed", conclusion: "failure", required: false },
          { name: "bad", status: "exploded" },
        ],
      }),
    ];
    expect(codeOf(spec, journal)).toEqual({
      pr: { number: 7, url: "https://x/pull/7", head_sha: A, draft: true, mergeable: true },
      ci: {
        head_sha: B,
        outcome: "required_passed",
        reruns: 1,
        checks: [
          { name: "build", status: "completed", conclusion: "success", required: true, url: "u1" },
          { name: "lint", status: "completed", conclusion: "failure", required: false },
        ],
      },
      pushed: B,
    });
    expect(codeOf(spec, [])).toBeUndefined();
  });

  test("ghcode_gate_block_lists_red_first_with_required_marks", () => {
    const code: GateCode = {
      pr: { number: 7, url: "https://x/pull/7", head_sha: A, draft: true, mergeable: false },
      ci: {
        head_sha: B,
        outcome: "required_failed",
        reruns: 1,
        checks: [
          { name: "docs", status: "completed", conclusion: "success", required: false },
          { name: "build", status: "completed", conclusion: "success", required: true },
          { name: "lint", status: "completed", conclusion: "failure", required: false },
          {
            name: "test",
            status: "completed",
            conclusion: "timed_out",
            required: true,
            url: "https://ci/u",
          },
          { name: "e2e", status: "in_progress", required: false },
          { name: "spell", status: "completed", conclusion: "skipped", required: false },
        ],
      },
      pushed: B,
    };
    const view = gateCodeOf(code, B);
    expect(view?.pr).toEqual({
      label: "#7",
      url: "https://x/pull/7",
      draft: true,
      conflicts: true,
    });
    expect(view?.checks.map((c) => [c.name, c.state, c.required])).toEqual([
      ["test", "failed", true],
      ["lint", "failed", false],
      ["e2e", "running", false],
      ["build", "passed", true],
      ["docs", "passed", false],
      ["spell", "skipped", false],
    ]);
    expect(view?.checks[0]).toMatchObject({ word: "timed_out", url: "https://ci/u" });
    expect(view?.checks[2]?.word).toBe("in progress");
    expect(view?.summary).toBe(
      "Checks of bbbbbbb: required checks failed (2 failed, 1 running, 2 passed, 1 skipped), after 1 rerun",
    );
    expect(view?.moved).toBeUndefined();
    expect(gateCodeOf(code, C)?.moved).toBe(
      "You approve ccccccc, but the pull request is at bbbbbbb: the merge waits for an approval of the commit it is at.",
    );
    expect(gateCodeOf(undefined, C)).toBeUndefined();
  });
});
