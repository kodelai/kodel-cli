/**
 * `kodel answer` (TASK-F8Y4): the person answers the question a step asks, by flags or at the terminal; the
 * step goes on with the answer, and `kodel wait` ends on it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun } from "@kodel-ai/local";
import { runCli } from "../src/cli";

let dir: string;

const PIPELINE = [
  "name: asks",
  "nodes:",
  "  - { slug: impl, kind: agent, prompt: do it }",
  "  - { slug: gate, kind: human, prompt: fine? }",
  "edges:",
  "  - { from: impl, to: gate }",
  "  - { from: gate, to: impl, when: rejected }",
  "",
].join("\n");

const QUESTIONS = [
  {
    id: "Q-1",
    question: "Journal or state?",
    context: "Where the findings are kept.",
    options: [
      { id: "A", label: "Journal", leads_to: "no new format" },
      { id: "B", label: "State" },
    ],
    recommendation: "A",
  },
  {
    id: "Q-2",
    question: "One round or two?",
    options: [
      { id: "A", label: "One" },
      { id: "B", label: "Two" },
    ],
    recommendation: "B",
  },
];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-answer-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, ".kodel", "pipelines", "asks.yaml"), PIPELINE);
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function cli(args: string[], person: { interactive?: boolean; lines?: string[] } = {}) {
  let out = "";
  let err = "";
  const lines = [...(person.lines ?? [])];
  const code = await runCli(args, {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: person.interactive ?? true,
    environment: {},
    select: async () => [],
    confirm: async () => true,
    readLine: async () => lines.shift() ?? "",
  });
  return { code, out, err };
}

async function asking(): Promise<LocalRun> {
  const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const run = (await host.start({ pipeline: "asks", task: "t", restart: false })).run as LocalRun;
  const asked = await run.ask({ message: "Two ways to keep it.", questions: QUESTIONS });
  if (!asked.ok) throw asked.error;
  return run;
}

describe("TASK-F8Y4 kodel answer", () => {
  test("key_answer_by_flags_and_recommendations", async () => {
    const run = await asking();
    const { code, out } = await cli(["answer", run.runId, "--choice", "Q-1=B", "--reply", "go on"]);
    expect(code).toBe(0);
    expect(out).toContain("Two ways to keep it.");
    expect(out).toContain("(recommended)");
    expect(out).toContain("Answer sent.");
    const journal = await run.journal();
    const answered = journal.find((r) => r.event === "question_answered");
    expect(answered).toMatchObject({
      reply: "go on",
      answers: [
        { question: "Q-1", option: "B", by: "person" },
        { question: "Q-2", option: "B", by: "default" },
      ],
    });
    // the step is the agent's again, with the question and the answer
    const step = await run.nextStep({ nodeSlug: "impl" });
    expect("node" in step && step.node.question).toMatchObject({
      message: "Two ways to keep it.",
      reply: "go on",
      decided_by: "person",
    });
    // nothing waits any more
    expect((await cli(["answer", run.runId])).code).not.toBe(0);
  });

  test("key_answer_command_on_a_terminal", async () => {
    const run = await asking();
    // an option's id picks it; any other text is the person's own answer; then the free reply
    const { code } = await cli(["answer", run.runId], {
      lines: ["B", "both, the journal first", "fine"],
    });
    expect(code).toBe(0);
    const answered = (await run.journal()).find((r) => r.event === "question_answered");
    expect(answered).toMatchObject({
      reply: "fine",
      answers: [
        { question: "Q-1", option: "B", by: "person" },
        { question: "Q-2", other: "both, the journal first", by: "person" },
      ],
    });
  });

  test("key_answer_takes_own_words_by_flag", async () => {
    const run = await asking();
    const both = await cli(["answer", run.runId, "--choice", "Q-1=A", "--other", "Q-1=neither"]);
    expect(both.code).not.toBe(0);
    const { code } = await cli(["answer", run.runId, "--other", "Q-1=neither, use both"]);
    expect(code).toBe(0);
    const answered = (await run.journal()).find((r) => r.event === "question_answered");
    expect(answered).toMatchObject({
      answers: [
        { question: "Q-1", other: "neither, use both", by: "person" },
        { question: "Q-2", option: "B", by: "default" },
      ],
    });
  });

  test("key_answer_refuses_without_a_terminal", async () => {
    const run = await asking();
    const { code, err } = await cli(["answer", run.runId, "--choice", "Q-1=A"], {
      interactive: false,
    });
    expect(code).not.toBe(0);
    expect(err.length).toBeGreaterThan(0);
    expect((await run.journal()).some((r) => r.event === "question_answered")).toBe(false);
  });

  test("key_wait_wakes_on_an_answer", async () => {
    const run = await asking();
    let watching: () => void = () => {};
    const watched = new Promise<void>((resolve) => {
      watching = resolve;
    });
    const waited = (async () => {
      let out = "";
      const code = await runCli(["wait", run.runId, "--json"], {
        cwd: dir,
        out: (t) => {
          out += t;
        },
        err: () => {},
        interactive: false,
        environment: {},
        pollMs: 10,
        onWatching: () => watching(),
        select: async () => [],
        confirm: async () => true,
      });
      return { code, out };
    })();
    await watched;
    const done = await run.answerQuestion({
      node: "impl",
      question: "q-1-1-1",
      answers: [],
    });
    expect(done.ok).toBe(true);
    const { code, out } = await waited;
    expect(code).toBe(0);
    expect(JSON.parse(out.trim()).last_decision.what).toBe('question answered at "impl"');
  });
});

describe("TASK-F8Y4 a manager answers for the person", () => {
  test("key_manager_answers_only_when_allowed", async () => {
    const { createAgentDecider } = await import("../src/agent-decisions");
    const { newDialogState } = await import("../src/elicit");
    const { PipelineService } = await import("@kodel-ai/pipeline-core");
    const { decisionTools } = await import("@kodel-ai/pipeline-core/mcp");
    const run = await asking();
    const state = newDialogState();
    const decider = createAgentDecider({ open: async () => run }, state, {
      lookWith: "manager_inbox",
    });
    // the tool exists only under the key
    expect(decisionTools({ gate: true }, decider).map((t) => t.name)).not.toContain(
      "pipeline_answer_question",
    );
    expect(
      decisionTools({ answerQuestion: true }, decider, { lookWith: "manager_inbox" }).map(
        (t) => t.name,
      ),
    ).toContain("pipeline_answer_question");
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const service = new PipelineService(host);
    const done = await decider.answerQuestion?.(service, {
      run_id: run.runId,
      node_slug: "impl",
      question_id: "q-1-1-1",
      answers: [{ question: "Q-1", option: "B" }],
      instruction: "answer B",
    });
    expect(done?.ok).toBe(true);
    const answered = (await run.journal()).find((r) => r.event === "question_answered");
    expect(answered).toMatchObject({ decided_by: "agent", instruction: "answer B" });
    expect(answered?.answers).toMatchObject([
      { question: "Q-1", option: "B", by: "agent" },
      { question: "Q-2", option: "B", by: "default" },
    ]);
  });
});
