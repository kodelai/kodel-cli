import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PipelineSpec, parsePipeline, validatePipeline } from "@kodel-ai/pipeline-core";
import { LocalHost, type LocalRun } from "../src";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-gate-comments-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const secret = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

const SOURCE = [
  "name: planning",
  "nodes:",
  "  - slug: plan",
  "    kind: agent",
  "    prompt: write the plan",
  "  - slug: approval",
  "    kind: human",
  "    prompt: is the plan right?",
  "    results:",
  "      columns: { place: text, problem: longtext }",
  "  - slug: impl",
  "    kind: agent",
  "    prompt: build it",
  "  - slug: review",
  "    kind: agent",
  "    prompt: review it",
  "    checks:",
  "      - kind: result",
  "        columns: { note: text }",
  "edges:",
  "  - { from: plan, to: approval }",
  "  - { from: approval, to: impl, when: approved }",
  "  - { from: approval, to: plan, when: rejected }",
  "  - { from: impl, to: review }",
  "",
].join("\n");

const host = (spec: PipelineSpec = parsePipeline(SOURCE)) =>
  new LocalHost(spec, { root: dir, heartbeatMs: 0 });

/** A run waiting at the gate with the plan done once. */
async function atGate(h = host()): Promise<LocalRun> {
  const { run } = await h.start("add a limit");
  await run.completeStep("plan", 1);
  await run.settle();
  return run;
}

const comment = (place: string, problem: string) => ({ place, problem });

describe("gate_comments: recording the person's comments at a human step", () => {
  test("gate_comments_the_step_says_what_to_record_and_where", async () => {
    const run = await atGate();
    const step = await run.nextStep();
    if (!("waiting" in step)) throw new Error("expected a gate");
    expect(step.waiting).toMatchObject({
      node_slug: "approval",
      attempt: 1,
      result_spec: { columns: { place: "text", problem: "longtext" } },
    });
    expect(step.waiting.tell_the_person).toContain("pipeline_report_result");
    expect(step.waiting.results).toBeUndefined();
  });

  test("gate_comments_calls_add_up_and_the_step_shows_them", async () => {
    const run = await atGate();
    expect(
      await run.reportResult("approval", 1, { rows: [comment("plan.md:3", "too vague")] }),
    ).toEqual({ ok: true });
    await run.reportResult("approval", 1, { rows: [comment("plan.md:9", 'no "tests"')] });
    // the same call again changes nothing
    await run.reportResult("approval", 1, { rows: [comment("plan.md:9", 'no "tests"')] });
    const step = await run.nextStep();
    if (!("waiting" in step)) throw new Error("expected a gate");
    expect(step.waiting.results).toBe(
      'place,problem\nplan.md:3,too vague\nplan.md:9,"no ""tests"""',
    );
  });

  test("gate_comments_replace_starts_the_list_over", async () => {
    const run = await atGate();
    await run.reportResult("approval", 1, { rows: [comment("a", "one")] });
    await run.reportResult("approval", 1, { rows: [comment("b", "two")] }, { replace: true });
    expect(await run.gateResults("approval")).toEqual({ csv: "place,problem\nb,two", count: 1 });
  });

  test("gate_comments_are_taken_only_while_the_step_waits_and_only_if_it_asks_for_them", async () => {
    const h = host();
    const { run } = await h.start("t");
    // the plan step is running, not a human step
    expect(await run.reportResult("plan", 1, { rows: [] })).toMatchObject({
      ok: false,
      code: "PIPELINE_INVALID",
    });
    await run.completeStep("plan", 1);
    await run.settle();
    expect(await run.reportResult("approval", 1, { rows: [comment("a", "b")] })).toEqual({
      ok: true,
    });
    expect(await run.reportResult("approval", 2, { rows: [] })).toMatchObject({
      ok: false,
      code: "ATTEMPT_MISMATCH",
    });
    // a comment must fit the declared columns
    expect(await run.reportResult("approval", 1, { rows: [{ place: "a" }] })).toMatchObject({
      ok: false,
      code: "MISSING_REQUIRED_VALUE",
    });
    // no verdict at a gate: a step's findings still need a completeness
    await run.decideHuman(
      "approval",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      "drop",
    );
    await run.settle();
    await run.completeStep("impl", 1);
    await run.settle();
    expect(await run.reportResult("review", 1, { rows: [{ note: "x" }] })).toMatchObject({
      ok: false,
      code: "MISSING_REQUIRED_VALUE",
    });
  });

  test("gate_comments_a_secret_in_a_comment_does_not_reach_the_files", async () => {
    const h = host();
    const run = await atGate(h);
    await run.reportResult("approval", 1, { rows: [comment("a", `the key is ${secret}`)] });
    await run.decideHuman("approval", "rejected");
    for (const file of ["state.json", "journal.jsonl", join("reports", "approval-1.json")]) {
      const text = await readFile(join(h.store.runDir(run.runId), file), "utf8");
      expect(text, file).not.toContain(secret);
    }
  });
});

describe("gate_comments: rejecting", () => {
  test("gate_comments_a_rejection_without_a_reason_sends_the_comments_back", async () => {
    const run = await atGate();
    await run.reportResult("approval", 1, {
      rows: [comment("plan.md:3", "too vague"), comment("plan.md:9", "no tests")],
    });
    expect((await run.decideHuman("approval", "rejected")).ok).toBe(true);
    await run.settle();
    const step = await run.nextStep();
    if (!("node" in step)) throw new Error("expected the plan step again");
    expect(step.node).toMatchObject({ slug: "plan", attempt: 2 });
    expect(step.node.reentry_feedback).toContain("A person sent this back");
    expect(step.node.reentry_feedback).toContain(
      "place,problem\nplan.md:3,too vague\nplan.md:9,no tests",
    );
  });

  test("gate_comments_the_persons_own_reason_comes_first", async () => {
    const run = await atGate();
    await run.reportResult("approval", 1, { rows: [comment("a", "b")] });
    await run.decideHuman("approval", "rejected", "start from the API");
    await run.settle();
    const reason = (await run.state()).nodes.plan?.lastFailure?.reason ?? "";
    expect(
      reason.startsWith(
        "start from the API\n\nThe person's comments on this gate. Address every one:\nplace,problem\na,b",
      ),
    ).toBe(true);
  });

  test("gate_comments_a_rejection_with_nothing_to_say_is_as_before", async () => {
    const run = await atGate();
    await run.decideHuman("approval", "rejected");
    await run.settle();
    expect((await run.state()).nodes.plan?.lastFailure?.reason).toBe("rejected without a reason");
  });

  test("gate_comments_each_attempt_has_its_own_comments", async () => {
    const run = await atGate();
    await run.reportResult("approval", 1, { rows: [comment("a", "old")] });
    await run.decideHuman("approval", "rejected");
    await run.settle();
    await run.completeStep("plan", 2);
    await run.settle();
    expect(await run.gateResults("approval")).toBeUndefined();
    await run.decideHuman("approval", "rejected", "again");
    await run.settle();
    expect((await run.state()).nodes.plan?.lastFailure?.reason).toBe("again");
  });
});

/** The fork after the gate: two agent steps the approval leads into at once, and their join. */
const FORKED = [
  "name: planning",
  "nodes:",
  "  - { slug: plan, kind: agent, prompt: write the plan }",
  "  - slug: approval",
  "    kind: human",
  "    prompt: is the plan right?",
  "    results:",
  "      columns: { place: text, problem: longtext }",
  "  - { slug: impl, kind: agent, prompt: build it }",
  "  - { slug: docs, kind: agent, prompt: write the docs }",
  "  - { slug: merge, kind: agent, prompt: merge, join: all }",
  "edges:",
  "  - { from: plan, to: approval }",
  "  - { from: approval, to: impl, when: approved }",
  "  - { from: approval, to: docs, when: approved }",
  "  - { from: approval, to: plan, when: rejected }",
  "  - { from: impl, to: merge }",
  "  - { from: docs, to: merge }",
  "",
].join("\n");

/** The prompt each open agent step is handed now, by its slug. */
async function prompts(run: LocalRun): Promise<Record<string, string>> {
  const step = await run.nextStep();
  if (!("node" in step)) throw new Error("expected an agent step");
  const steps = step.node.steps ?? [step.node];
  return Object.fromEntries(steps.map((s) => [s.slug, s.prompt]));
}

const CARRIED =
  'The person\'s comments on the gate "approval" (approved). Address every one:\nplace,problem\nplan.md:3,too vague';

describe("t_approve_comments: approving a gate that has comments", () => {
  test("t_approve_comments_an_approval_must_say_what_becomes_of_them", async () => {
    const run = await atGate();
    await run.reportResult("approval", 1, { rows: [comment("plan.md:3", "too vague")] });
    const refused = await run.decideHuman("approval", "approved");
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.error.code).toBe("GATE_COMMENTS_UNDECIDED");
    expect(refused.error.details).toEqual({ count: 1 });
    // nothing was decided
    expect((await run.state()).active.map((v) => v.node)).toEqual(["approval"]);
  });

  test("t_approve_comments_without_comments_an_approval_needs_no_choice", async () => {
    const run = await atGate();
    expect((await run.decideHuman("approval", "approved")).ok).toBe(true);
    await run.settle();
    expect((await run.state()).trail).toEqual(["plan", "approval", "impl"]);
    expect((await prompts(run)).impl).toBe("build it");
  });

  test("t_approve_comments_carried_to_the_next_agent", async () => {
    const h = host();
    const run = await atGate(h);
    await run.reportResult("approval", 1, { rows: [comment("plan.md:3", "too vague")] });
    const done = await run.decideHuman(
      "approval",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      "carry",
    );
    expect(done.ok).toBe(true);
    await run.settle();
    expect((await run.state()).trail).toEqual(["plan", "approval", "impl"]);
    expect((await prompts(run)).impl).toBe(`build it\n\n${CARRIED}`);
    const journal = await readFile(join(h.store.runDir(run.runId), "journal.jsonl"), "utf8");
    const decided = journal
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => record.event === "gate_decided");
    expect(decided?.comments).toEqual({ count: 1, choice: "carried", to: ["impl"] });
  });

  test("t_approve_comments_carried_for_that_attempt_only", async () => {
    const run = await atGate();
    await run.reportResult("approval", 1, { rows: [comment("plan.md:3", "too vague")] });
    await run.decideHuman(
      "approval",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      "carry",
    );
    await run.settle();
    await run.completeStep("impl", 1);
    await run.settle();
    // the step after the next one is not handed them
    expect((await prompts(run)).review).not.toContain("The person's comments");
    expect((await run.state()).nodes.impl?.gateComments).toBeUndefined();
  });

  test("t_approve_comments_carried_to_every_step_of_a_fork", async () => {
    const run = await atGate(host(parsePipeline(FORKED)));
    await run.reportResult("approval", 1, { rows: [comment("plan.md:3", "too vague")] });
    await run.decideHuman(
      "approval",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      "carry",
    );
    await run.settle();
    const open = await prompts(run);
    expect(open.impl).toBe(`build it\n\n${CARRIED}`);
    expect(open.docs).toBe(`write the docs\n\n${CARRIED}`);
  });

  test("t_approve_comments_dropped_reach_no_one", async () => {
    const h = host();
    const run = await atGate(h);
    await run.reportResult("approval", 1, { rows: [comment("plan.md:3", "too vague")] });
    const done = await run.decideHuman(
      "approval",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      "drop",
    );
    expect(done.ok).toBe(true);
    await run.settle();
    expect((await run.state()).trail).toEqual(["plan", "approval", "impl"]);
    expect((await prompts(run)).impl).toBe("build it");
    const journal = await readFile(join(h.store.runDir(run.runId), "journal.jsonl"), "utf8");
    expect(journal).toContain('"comments":{"count":1,"choice":"dropped"}');
  });

  test("t_approve_comments_dropped_in_a_fork_reach_no_branch", async () => {
    const run = await atGate(host(parsePipeline(FORKED)));
    await run.reportResult("approval", 1, { rows: [comment("a", "b")] });
    await run.decideHuman(
      "approval",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      "drop",
    );
    await run.settle();
    expect(await prompts(run)).toEqual({ impl: "build it", docs: "write the docs" });
  });

  test("t_approve_comments_a_secret_carried_on_does_not_reach_the_files", async () => {
    const h = host();
    const run = await atGate(h);
    await run.reportResult("approval", 1, { rows: [comment("a", `the key is ${secret}`)] });
    await run.decideHuman(
      "approval",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      "carry",
    );
    await run.settle();
    for (const file of ["state.json", "journal.jsonl"]) {
      const text = await readFile(join(h.store.runDir(run.runId), file), "utf8");
      expect(text, file).not.toContain(secret);
    }
    expect((await prompts(run)).impl).not.toContain(secret);
  });
});

/** The gate as the web page records a person's comments at it: a place and a text, no rank among them. */
const REVIEWED = SOURCE.replace(
  "      columns: { place: text, problem: longtext }",
  "      columns: { location: location, description: text }",
);

/** A comment made on selected text, as the page sends it: the quote leads its description. */
const quoted = {
  location: "attachment:plan.md@1:9",
  description: '"rounded to cents" — say to which side',
};

describe("t_review: the quote of a comment reaches the agent", () => {
  test("t_review_a_send_back_hands_the_rerun_every_comment_with_its_place_and_quote", async () => {
    const run = await atGate(host(parsePipeline(REVIEWED)));
    expect(
      await run.reportResult("approval", 1, {
        rows: [quoted, { location: "src/cart.js", description: "more cases" }],
      }),
    ).toEqual({ ok: true });
    await run.decideHuman("approval", "rejected", "Not yet.");
    await run.settle();
    const step = await run.nextStep();
    if (!("node" in step)) throw new Error("expected the plan step again");
    const feedback = step.node.reentry_feedback ?? "";
    expect(feedback).toContain(
      [
        "Not yet.",
        "",
        "The person's comments on this gate. Address every one:",
        "location,description",
        'attachment:plan.md@1:9,"""rounded to cents"" — say to which side"',
        "src/cart.js,more cases",
      ].join("\n"),
    );
    expect(feedback).not.toMatch(/severity/i);
  });

  test("t_review_an_approval_carries_every_comment_with_its_quote_to_the_next_agent", async () => {
    const run = await atGate(host(parsePipeline(REVIEWED)));
    await run.reportResult("approval", 1, { rows: [quoted] });
    await run.decideHuman(
      "approval",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      "carry",
    );
    await run.settle();
    expect((await prompts(run)).impl).toBe(
      [
        "build it",
        "",
        'The person\'s comments on the gate "approval" (approved). Address every one:',
        "location,description",
        'attachment:plan.md@1:9,"""rounded to cents"" — say to which side"',
      ].join("\n"),
    );
  });
});

describe("gate_comments: the pipeline file", () => {
  const withResults = (results: string) =>
    SOURCE.replace("      columns: { place: text, problem: longtext }", results);

  test("gate_comments_results_needs_columns_and_knows_no_other_key", () => {
    expect(validatePipeline(withResults("      columns: {}")).ok).toBe(false);
    expect(validatePipeline(withResults("      fail_when: { place: [x] }")).ok).toBe(false);
    expect(validatePipeline(withResults("      columns: { place: text }")).ok).toBe(true);
  });

  test("gate_comments_a_human_step_without_results_takes_the_window_comments", async () => {
    const spec = parsePipeline(
      SOURCE.replace("    results:\n      columns: { place: text, problem: longtext }\n", ""),
    );
    const run = await atGate(host(spec));
    expect(
      await run.reportResult("approval", 1, {
        rows: [{ location: "plan.md:7", description: "pin 24.19" }],
      }),
    ).toMatchObject({ ok: true });
    expect((await run.gateResults("approval"))?.count).toBe(1);
  });
});
