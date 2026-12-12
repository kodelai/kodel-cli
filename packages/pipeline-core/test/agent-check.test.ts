import { describe, expect, test } from "bun:test";
import {
  decide,
  diffPipelines,
  type Effect,
  type JournalRecord,
  nextStep,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  summarizeRun,
} from "../src";

// TASK-F8Y4: a check judged in rounds (`kind: agent`) and questions to the person.

const REVIEW = `
      - kind: agent
        prompt: Review the change.
        columns:
          severity: { enum: [blocker, major, minor] }
          description: text
        fail_when: { severity: [blocker] }`;

function pipeline(extra = "", checkExtra = "", node = ""): PipelineSpec {
  return parsePipeline(`
name: p
nodes:
  - slug: impl
    kind: agent
    prompt: Do the work.
${node}
    checks:${REVIEW}${checkExtra}
  - slug: gate
    kind: human
    prompt: Look at it.
${extra}
edges:
  - { from: impl, to: gate }
  - { from: gate, to: impl, when: rejected }
`);
}

const START: RunEvent = { type: "start", runId: "r1", task: "t", specHash: "h" };

type Reviewer = (
  round: number,
  attempt: number,
  index: number,
) => Partial<Extract<RunEvent, { type: "check_finished" }>>;

const fail1 = { passed: false, reason: "1 blocking finding", findings: ["F-1", "F-2"] };
const pass = { passed: true, reason: "", findings: [] };

/** A tiny host: the agent completes as `complete` says, the reviewer answers as `review` says. */
function host(
  spec: PipelineSpec,
  review: Reviewer,
  complete: (
    attempt: number,
  ) => Partial<Extract<RunEvent, { type: "agent_completed" }>> = () => ({}),
) {
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  const effects: Effect[] = [];
  const answer = (effect: Effect): RunEvent | undefined => {
    if (effect.type === "need_agent") {
      return {
        type: "agent_completed",
        node: effect.node,
        attempt: effect.attempt,
        ...complete(effect.attempt),
      };
    }
    if (effect.type === "run_check") {
      return {
        type: "check_finished",
        node: effect.node,
        attempt: effect.attempt,
        index: effect.index,
        passed: true,
        reason: "",
        ...review(effect.round ?? 0, effect.attempt, effect.index),
      };
    }
    return undefined;
  };
  const send = (first: RunEvent) => {
    const queue = [first];
    let firstResult: ReturnType<typeof decide> | undefined;
    while (queue.length > 0) {
      const event = queue.shift() as RunEvent;
      const result = decide(spec, state, event, 0);
      firstResult ??= result;
      if (!result.ok) {
        if (event === first) return result;
        throw result.error;
      }
      state = result.state;
      journal.push(...result.journal);
      for (const effect of result.effects) {
        effects.push(effect);
        const next = answer(effect);
        if (next) queue.push(next);
      }
    }
    return firstResult as ReturnType<typeof decide>;
  };
  return {
    send,
    journal,
    effects,
    get state() {
      return state as RunState;
    },
  };
}

const rounds = (journal: JournalRecord[]) => journal.filter((j) => j.event === "check_round");

describe("TASK-F8Y4 kind: agent check", () => {
  test("key_agent_check_parses_and_refuses", () => {
    const spec = pipeline(
      "",
      "\n        min_rounds: 1\n        max_rounds: 3\n        carry_findings: true",
    );
    expect(spec.nodes[0]?.checks[0]?.kind).toBe("agent");
    const refused = (yaml: string) => {
      try {
        parsePipeline(yaml);
        return "";
      } catch (error) {
        return String(error);
      }
    };
    const base = (checkExtra: string, nodeExtra = "", kind = "agent\n    prompt: x") => `
name: p
nodes:
  - slug: impl
    kind: ${kind}
${nodeExtra}
    checks:${REVIEW}${checkExtra}
`;
    expect(refused(base("\n        min_rounds: 3\n        max_rounds: 2"))).toContain(
      "max_rounds (2)",
    );
    expect(refused(base("\n        on_fail: bad"))).toContain("takes no on_fail");
    expect(
      refused(
        base("\n        max_rounds: 4", "    max_attempts: 4\n    max_consecutive_failures: 2"),
      ),
    ).toContain("must be less than the node's max_attempts");
    expect(refused(base("", "", "command\n    command: make"))).toContain(
      'a check of kind "agent"',
    );
  });

  test("key_failed_review_returns_every_finding_to_the_author", () => {
    const h = host(pipeline(), (round) => (round === 1 ? fail1 : pass));
    h.send(START);
    expect(h.state.nodes.impl).toMatchObject({ attempt: 2, status: "passed" });
    // the round's failure is the work going on, not a step stuck
    expect(h.journal.filter((j) => j.event === "run_paused")).toEqual([]);
    const entered = h.journal.filter((j) => j.event === "node_entered" && j.node === "impl");
    expect(entered.map((j) => j.rework)).toEqual([false, true]);
    expect(rounds(h.journal).map((j) => [j.round, j.passed])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  test("the author's next step names the round, the most rounds and whether it may stop", () => {
    const spec = pipeline();
    const h = host(
      spec,
      () => fail1,
      () => ({}),
    );
    // stop after the first failed round: only the start
    let state: RunState | undefined;
    for (const event of [START] as RunEvent[]) {
      const r = decide(spec, state, event, 0);
      if (!r.ok) throw r.error;
      state = r.state;
    }
    let s = state as RunState;
    const step = (st: RunState) => nextStep(spec, st, 0);
    const done = decide(spec, s, { type: "agent_completed", node: "impl", attempt: 1 }, 0);
    if (!done.ok) throw done.error;
    s = done.state;
    const failed = decide(
      spec,
      s,
      { type: "check_finished", node: "impl", attempt: 1, index: 0, ...fail1 },
      0,
    );
    if (!failed.ok) throw failed.error;
    const out = step(failed.state);
    expect("node" in out && out.node.rounds).toEqual({
      check_id: "impl/agent#1",
      round: 1,
      max_rounds: 3,
      can_stop: true,
    });
    expect("node" in out && out.node.reentry_feedback).toContain("1 blocking finding");
    expect(h).toBeDefined();
  });

  test("key_rounds_do_not_trip_consecutive_failures", () => {
    // three failures in a row would pause the node; three failed rounds ask the person instead
    const h = host(pipeline("", "", "    max_consecutive_failures: 3"), () => fail1);
    h.send(START);
    expect(h.state.pauses).toEqual([]);
    expect(h.state.nodes.impl?.consecutiveFailures).toBe(0);
    const visit = h.state.active.find((v) => v.node === "impl");
    expect(visit?.phase).toBe("question");
    expect(visit?.question?.from).toBe("engine");
    expect(rounds(h.journal).length).toBe(3);
    const asked = h.journal.find((j) => j.event === "question_opened");
    expect(asked).toMatchObject({ from: "engine", check_id: "impl/agent#1" });
    const waiting = nextStep(pipeline("", "", "    max_consecutive_failures: 3"), h.state, 0);
    expect("waiting" in waiting && waiting.waiting.reason).toBe("question");
    expect("waiting" in waiting && waiting.waiting.how_to_decide.cli).toBe("kodel answer r1");
  });

  test("key_broken_reviewer_pauses_and_counts_no_round", () => {
    let broken = true;
    const h = host(pipeline(), () =>
      broken ? { passed: false, broken: true, reason: "no claude" } : pass,
    );
    h.send(START);
    expect(h.state.pauses.map((p) => p.reason)).toEqual(["check_broken"]);
    expect(h.state.nodes.impl?.attempt).toBe(1);
    expect(h.state.nodes.impl?.checkRounds).toBeUndefined();
    broken = false;
    h.send({ type: "resume", node: "impl" } as RunEvent);
    expect(h.state.nodes.impl?.status).toBe("passed");
    expect(rounds(h.journal).map((j) => j.round)).toEqual([1]);
  });

  test("key_stopping_rounds_needs_a_reply_to_every_finding", () => {
    const spec = pipeline("", "\n        max_rounds: 4");
    const replies = [
      { check: "impl/agent#1", finding: "F-1", status: "fixed" as const },
      { check: "impl/agent#1", finding: "F-2", status: "rejected" as const, reason: "by design" },
    ];
    // the first hand-in has nothing to reply to; the second stops with every finding answered
    const h = host(
      spec,
      () => fail1,
      (attempt) => (attempt === 2 ? { recheck: false, replies } : {}),
    );
    h.send(START);
    expect(h.state.nodes.impl?.status).toBe("passed");
    expect(
      h.journal.find((j) => j.event === "check_round" && j.stopped_by_author === true),
    ).toBeDefined();
    const completed = h.journal.filter((j) => j.event === "agent_completed");
    expect(completed[1]).toMatchObject({ recheck: false, replies });

    // without a reply to every finding the hand-in is refused
    const h2 = host(
      spec,
      () => fail1,
      (attempt) => (attempt === 2 ? { recheck: false, replies: replies.slice(0, 1) } : {}),
    );
    expect(() => h2.send(START)).toThrow(/reply to every finding/);

    // a rejection without a reason, an unknown finding, a finding of another check
    const bad = (reply: object) => {
      const h3 = host(
        spec,
        () => fail1,
        (attempt) => (attempt === 2 ? { replies: [reply as never] } : {}),
      );
      try {
        h3.send(START);
        return "";
      } catch (error) {
        return String(error);
      }
    };
    expect(bad({ check: "impl/agent#1", finding: "F-2", status: "rejected" })).toContain(
      "needs a reason",
    );
    expect(bad({ check: "impl/agent#1", finding: "F-9", status: "fixed" })).toContain(
      "no finding F-9",
    );
    expect(bad({ check: "x/agent#1", finding: "F-1", status: "fixed" })).toContain(
      "no open findings",
    );
  });

  test("key_min_rounds_are_mandatory", () => {
    const spec = pipeline("", "\n        min_rounds: 2\n        max_rounds: 4");
    const replies = [
      { check: "impl/agent#1", finding: "F-1", status: "fixed" as const },
      { check: "impl/agent#1", finding: "F-2", status: "fixed" as const },
    ];
    // recheck: false before min_rounds is ignored: round 2 runs and passes
    const h = host(
      spec,
      (round) => (round === 1 ? fail1 : pass),
      (attempt) => (attempt === 1 ? { recheck: false } : { recheck: false, replies }),
    );
    h.send(START);
    expect(rounds(h.journal).map((j) => j.round)).toEqual([1, 2]);
    expect(h.journal.some((j) => j.stopped_by_author === true)).toBe(false);
  });

  test("author_can_stop: false refuses recheck: false", () => {
    const spec = pipeline("", "\n        author_can_stop: false");
    const h = host(
      spec,
      () => fail1,
      (attempt) => (attempt === 2 ? { recheck: false } : {}),
    );
    expect(() => h.send(START)).toThrow(/author_can_stop: false/);
  });

  test("a failed round stays in its step even when the node has an edge for failed", () => {
    const spec = parsePipeline(`
name: p
nodes:
  - slug: impl
    kind: agent
    prompt: Do the work.
    checks:${REVIEW}
  - slug: fix
    kind: agent
    prompt: Fix the build.
  - slug: gate
    kind: human
    prompt: Look at it.
edges:
  - { from: impl, to: gate }
  - { from: impl, to: fix, when: failed }
  - { from: fix, to: impl }
  - { from: gate, to: impl, when: rejected }
`);
    const h = host(spec, (round) => (round === 1 ? fail1 : pass));
    h.send(START);
    expect(h.state.trail).toEqual(["impl", "gate"]);
    expect(h.state.nodes.impl).toMatchObject({ attempt: 2, status: "passed" });
    expect(h.state.nodes.fix?.attempt ?? 0).toBe(0);
  });

  test("key_round_counter_lives_per_visit", () => {
    const h = host(pipeline(), (round) => (round < 2 ? fail1 : pass));
    h.send(START);
    expect(h.state.nodes.impl?.checkRounds).toEqual({ "impl/agent#1": 2 });
  });

  test("key_exhausted_rounds_ask_the_person", () => {
    const spec = pipeline("", "\n        max_rounds: 1");
    const asked = () => {
      const h = host(spec, () => fail1);
      h.send(START);
      const question = h.state.active.find((v) => v.node === "impl")?.question;
      return { h, id: question?.id as string };
    };
    // accept: the check counts as passed and the step goes on; only a person may
    {
      const { h, id } = asked();
      const byAgent = h.send({
        type: "question_answered",
        node: "impl",
        question: id,
        answers: [{ question: "Q-1", option: "accept" }],
        byAgent: { instruction: "go" },
      });
      expect(byAgent.ok).toBe(false);
      h.send({
        type: "question_answered",
        node: "impl",
        question: id,
        answers: [{ question: "Q-1", option: "accept" }],
      });
      expect(h.state.nodes.impl?.status).toBe("passed");
      expect(h.journal.find((j) => j.event === "question_answered")).toMatchObject({
        answers: [{ question: "Q-1", option: "accept", by: "person" }],
      });
    }
    // round: one more round; the author gets the findings; failing it asks again
    {
      const { h, id } = asked();
      h.send({ type: "question_answered", node: "impl", question: id, answers: [] });
      expect(h.journal.find((j) => j.event === "question_answered")).toMatchObject({
        answers: [{ question: "Q-1", option: "round", by: "default" }],
      });
      expect(h.state.nodes.impl?.attempt).toBe(2);
      expect(h.state.active.find((v) => v.node === "impl")?.phase).toBe("question");
      expect(h.state.nodes.impl?.extraRounds).toEqual({ "impl/agent#1": 1 });
    }
    // back: as a round, with the person's words (the reply) in the author's feedback
    {
      const { h, id } = asked();
      h.send({
        type: "question_answered",
        node: "impl",
        question: id,
        reply: "fix the tests first",
        answers: [{ question: "Q-1", option: "back" }],
      });
      expect(h.state.nodes.impl?.lastFailure?.reason).toContain("The person: fix the tests first");
    }
    // the engine's question takes one of its options: own words go in the reply
    {
      const { h, id } = asked();
      const own = h.send({
        type: "question_answered",
        node: "impl",
        question: id,
        answers: [{ question: "Q-1", other: "do something else" }],
      });
      expect(!own.ok && own.error.message).toContain("takes one of its options");
    }
  });

  test("key_ask_finds_the_step_or_refuses", () => {
    const spec = pipeline();
    let state: RunState | undefined;
    const r = decide(spec, state, START, 0);
    if (!r.ok) throw r.error;
    state = r.state;
    const ask = (event: Partial<Extract<RunEvent, { type: "question_asked" }>>) =>
      decide(
        spec,
        state,
        { type: "question_asked", message: "Which way?", questions: [], ...event } as RunEvent,
        0,
      );
    const asked = ask({});
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;
    expect(asked.state.active[0]?.phase).toBe("question");
    // a second question while one is open, and a hand-in while it is open
    const again = decide(
      spec,
      asked.state,
      { type: "question_asked", message: "and?", questions: [] },
      0,
    );
    expect(!again.ok && again.error.code).toBe("QUESTION_OPEN");
    const handIn = decide(
      spec,
      asked.state,
      { type: "agent_completed", node: "impl", attempt: 1 },
      0,
    );
    expect(handIn.ok).toBe(false);
  });

  test("key_question_waits_and_returns_the_answer", () => {
    const spec = pipeline();
    const r0 = decide(spec, undefined, START, 0);
    if (!r0.ok) throw r0.error;
    const questions = [
      {
        id: "Q-1",
        question: "Journal or state?",
        options: [
          { id: "A", label: "Journal" },
          { id: "B", label: "State" },
        ],
        recommendation: "A",
      },
    ];
    const r1 = decide(
      spec,
      r0.state,
      { type: "question_asked", message: "Two ways.", questions },
      0,
    );
    if (!r1.ok) throw r1.error;
    const id = r1.state.active[0]?.question?.id as string;
    const waiting = nextStep(spec, r1.state, 0, undefined, { nodeSlug: "impl" });
    expect("waiting" in waiting && waiting.waiting).toMatchObject({
      reason: "question",
      question_id: id,
      question_from: "agent",
    });
    // an unknown option is refused; the answer of a closed question too
    const wrong = decide(
      spec,
      r1.state,
      {
        type: "question_answered",
        node: "impl",
        question: id,
        answers: [{ question: "Q-1", option: "Z" }],
      },
      0,
    );
    expect(wrong.ok).toBe(false);
    const r2 = decide(
      spec,
      r1.state,
      {
        type: "question_answered",
        node: "impl",
        question: id,
        reply: "go",
        answers: [{ question: "Q-1", option: "B" }],
      },
      0,
    );
    if (!r2.ok) throw r2.error;
    expect(r2.effects.some((e) => e.type === "need_agent")).toBe(true);
    const step = nextStep(spec, r2.state, 0);
    expect("node" in step && step.node).toMatchObject({
      slug: "impl",
      attempt: 1,
      answered_question: id,
    });
    const twice = decide(
      spec,
      r2.state,
      { type: "question_answered", node: "impl", question: id, answers: [] },
      0,
    );
    expect(twice.ok).toBe(false);
    expect(r2.journal.find((j) => j.event === "question_answered")).toMatchObject({
      reply: "go",
      answers: [{ question: "Q-1", option: "B", by: "person" }],
    });
  });
});

describe("TASK-F8Y4 the report of rounds and questions", () => {
  test("key_report_counts_a_question_as_waiting_and_the_reviewer_by_round", () => {
    const spec = pipeline();
    let state: RunState | undefined;
    const journal: JournalRecord[] = [];
    const send = (event: RunEvent, now: number) => {
      const result = decide(spec, state, event, now);
      if (!result.ok) throw result.error;
      state = result.state;
      journal.push(...result.journal);
      return result;
    };
    send(START, 0);
    const asked = send({ type: "question_asked", message: "Which way?", questions: [] }, 10_000);
    const id = asked.state.active[0]?.question?.id as string;
    send(
      { type: "question_answered", node: "impl", question: id, answers: [], reply: "A" },
      70_000,
    );
    send({ type: "agent_completed", node: "impl", attempt: 1 }, 80_000);
    send(
      {
        type: "check_finished",
        node: "impl",
        attempt: 1,
        index: 0,
        passed: true,
        reason: "",
        findings: [],
        duration_ms: 4_000,
        usage: { usd: 0.0125, input: 1_000, output: 200 },
      },
      84_000,
    );
    const report = summarizeRun(state as RunState, journal);
    // the minute the step waited for its answer is the person's, not work
    expect(report.questions).toEqual({ asked: 1, waiting_s: 60 });
    expect(report.nodes.find((n) => n.node === "impl")?.seconds).toBe(24);
    expect(report.waiting_s).toBe(60);
    expect(report.checks.find((c) => c.kind === "agent")?.rounds).toMatchObject({
      run: 1,
      failed: 0,
      seconds: 4,
      usage: { usd: 0.0125, input: 1_000, output: 200 },
    });
  });
});

describe("TASK-F8Y4 stopping the rounds of one check of several", () => {
  test("key_author_stop_ends_only_the_checks_that_allow_it", () => {
    // Found on a real run: a second reviewer with author_can_stop: false, which had not run yet, made the
    // author's stop of the first one count for nothing, though the step said can_stop: true.
    const second = `
      - kind: agent
        prompt: Review the docs.
        author_can_stop: false
        max_rounds: 2
        columns:
          severity: { enum: [blocker, minor] }
          description: text
        fail_when: { severity: [blocker] }`;
    const spec = pipeline("", `\n        max_rounds: 3${second}`);
    const replies = [
      {
        check: "impl/agent#1",
        finding: "F-1",
        status: "rejected" as const,
        reason: "the task forbids it",
      },
      {
        check: "impl/agent#1",
        finding: "F-2",
        status: "rejected" as const,
        reason: "the task forbids it",
      },
    ];
    const h = host(
      spec,
      (_round, attempt) => (attempt === 1 ? fail1 : pass),
      (attempt) => (attempt === 2 ? { recheck: false, replies } : {}),
    );
    h.send(START);
    expect(h.state.nodes.impl?.status).toBe("passed");
    expect(
      rounds(h.journal).map((j) => [j.check_id, j.round, j.stopped_by_author === true, j.passed]),
    ).toEqual([
      ["impl/agent#1", 1, false, false],
      ["impl/agent#1", 1, true, undefined],
      ["impl/agent#2", 1, false, true],
    ]);
  });
});

describe("TASK-F8Y4 a check the person accepted", () => {
  test("key_accepted_check_does_not_run_again_in_the_visit", () => {
    // Found on a real run: after `accept`, the next hand-in (for another check's findings) ran the accepted
    // reviewer again, past its rounds, and asked the person once more.
    const second = `
      - kind: agent
        prompt: Review the docs.
        columns:
          severity: { enum: [blocker, minor] }
          description: text
        fail_when: { severity: [blocker] }`;
    const spec = pipeline("", `\n        max_rounds: 1${second}`);
    const h = host(spec, (_round, attempt, index) =>
      index === 0 ? fail1 : attempt === 1 ? { ...fail1, findings: ["F-3"] } : pass,
    );
    h.send(START);
    const id = h.state.active.find((v) => v.node === "impl")?.question?.id as string;
    expect(id).toBeDefined();
    // the person is shown what is left, not sent to look for it
    expect(h.journal.find((j) => j.event === "question_opened")?.message).toBe(
      "The last round of impl/agent#1 failed:\n1 blocking finding",
    );
    h.send({
      type: "question_answered",
      node: "impl",
      question: id,
      answers: [{ question: "Q-1", option: "accept" }],
    });
    expect(h.state.nodes.impl?.status).toBe("passed");
    expect(h.state.nodes.impl?.attempt).toBe(2);
    expect(
      rounds(h.journal).map((j) => [j.check_id, j.round, j.accepted_by_person === true, j.passed]),
    ).toEqual([
      ["impl/agent#1", 1, false, false],
      ["impl/agent#2", 1, false, false],
      ["impl/agent#1", 1, true, undefined],
      ["impl/agent#2", 2, false, true],
    ]);
    expect(h.journal.filter((j) => j.event === "question_opened").length).toBe(1);
  });
});

describe("TASK-F8Y4 the person's own answer", () => {
  test("key_a_question_takes_an_option_or_the_persons_own_words", () => {
    const spec = pipeline();
    const r0 = decide(spec, undefined, START, 0);
    if (!r0.ok) throw r0.error;
    const questions = [
      {
        id: "Q-1",
        question: "Journal or state?",
        options: [
          { id: "A", label: "Journal" },
          { id: "B", label: "State" },
        ],
        recommendation: "A",
      },
      {
        id: "Q-2",
        question: "Tests?",
        options: [
          { id: "A", label: "Unit" },
          { id: "B", label: "E2E" },
        ],
        recommendation: "B",
      },
    ];
    const r1 = decide(
      spec,
      r0.state,
      { type: "question_asked", message: "Two ways.", questions },
      0,
    );
    if (!r1.ok) throw r1.error;
    const id = r1.state.active[0]?.question?.id as string;
    const answer = (answers: { question: string; option?: string; other?: string }[]) =>
      decide(spec, r1.state, { type: "question_answered", node: "impl", question: id, answers }, 0);
    // both at once is refused
    const both = answer([{ question: "Q-1", option: "A", other: "neither" }]);
    expect(!both.ok && both.error.message).toContain("not both");
    // own words in place of the options; blank words are no answer and take the recommendation
    const r2 = answer([
      { question: "Q-1", other: "both, the journal first" },
      { question: "Q-2", other: "   " },
    ]);
    if (!r2.ok) throw r2.error;
    expect(r2.journal.find((j) => j.event === "question_answered")?.answers).toEqual([
      { question: "Q-1", other: "both, the journal first", by: "person" },
      { question: "Q-2", option: "B", by: "default" },
    ]);
    const step = nextStep(spec, r2.state, 0);
    expect("node" in step && step.node.answered_question).toBe(id);
  });
});

describe("TASK-F8Y4 found by the code review", () => {
  test("key_a_question_outside_the_agents_work_is_refused_not_dropped", () => {
    // The step was handed in and its checks run: a question then was a silent no-op the agent took for asked.
    const spec = pipeline();
    let state: RunState | undefined;
    const r0 = decide(spec, state, START, 0);
    if (!r0.ok) throw r0.error;
    state = r0.state;
    const handedIn = decide(spec, state, { type: "agent_completed", node: "impl", attempt: 1 }, 0);
    if (!handedIn.ok) throw handedIn.error;
    const asked = decide(
      spec,
      handedIn.state,
      { type: "question_asked", node: "impl", message: "late?", questions: [] },
      0,
    );
    expect(asked.ok).toBe(false);
    expect(!asked.ok && asked.error.code).toBe("NODE_NOT_RUNNING");
  });

  test("key_a_reply_longer_than_the_limit_is_refused", () => {
    const spec = pipeline();
    const r0 = decide(spec, undefined, START, 0);
    if (!r0.ok) throw r0.error;
    const r1 = decide(spec, r0.state, { type: "question_asked", message: "?", questions: [] }, 0);
    if (!r1.ok) throw r1.error;
    const id = r1.state.active[0]?.question?.id as string;
    const long = decide(
      spec,
      r1.state,
      {
        type: "question_answered",
        node: "impl",
        question: id,
        answers: [],
        reply: "x".repeat(4_001),
      },
      0,
    );
    expect(!long.ok && long.error.message).toContain("longer than 4000");
  });

  test("key_accept_sets_the_step_running_again", () => {
    // After accept the step's other checks run: it is not waiting for anyone.
    const spec = pipeline("", `\n        max_rounds: 1\n      - { kind: diff, paths: ["**"] }`);
    let state: RunState | undefined;
    const send = (event: RunEvent) => {
      const r = decide(spec, state, event, 0);
      if (!r.ok) throw r.error;
      state = r.state;
      return r;
    };
    send(START);
    send({ type: "agent_completed", node: "impl", attempt: 1 });
    send({ type: "check_finished", node: "impl", attempt: 1, index: 0, ...fail1 });
    const id = state?.active[0]?.question?.id as string;
    expect(state?.nodes.impl?.status).toBe("waiting");
    send({
      type: "question_answered",
      node: "impl",
      question: id,
      answers: [{ question: "Q-1", option: "accept" }],
    });
    expect(state?.nodes.impl?.status).toBe("running");
    expect(state?.active[0]?.phase).toBe("checks");
  });

  test("key_stopped_check_needs_no_reply_again", () => {
    // A check the author stopped keeps no open findings: a later stop does not ask for them again.
    const second = `
      - kind: agent
        prompt: Review the docs.
        max_rounds: 3
        columns:
          severity: { enum: [blocker, minor] }
          description: text
        fail_when: { severity: [blocker] }`;
    const spec = pipeline("", `\n        max_rounds: 3${second}`);
    const first = [
      { check: "impl/agent#1", finding: "F-1", status: "rejected" as const, reason: "no" },
      { check: "impl/agent#1", finding: "F-2", status: "rejected" as const, reason: "no" },
    ];
    const secondReplies = [
      { check: "impl/agent#2", finding: "F-3", status: "rejected" as const, reason: "no" },
    ];
    const h = host(
      spec,
      (_round, attempt, index) =>
        index === 0
          ? attempt === 1
            ? fail1
            : pass
          : attempt === 2
            ? { ...fail1, findings: ["F-3"] }
            : pass,
      (attempt) =>
        attempt === 2
          ? { recheck: false, replies: first }
          : attempt === 3
            ? { recheck: false, replies: secondReplies }
            : {},
    );
    h.send(START);
    expect(h.state.nodes.impl?.status).toBe("passed");
    expect(h.state.nodes.impl?.lastFindings).toBeUndefined();
  });

  test("key_the_asker_keeps_its_claim", () => {
    const spec = pipeline();
    const r0 = decide(spec, undefined, START, 0);
    if (!r0.ok) throw r0.error;
    const claimed = {
      ...r0.state,
      nodes: {
        ...r0.state.nodes,
        impl: {
          ...(r0.state.nodes.impl as NonNullable<RunState["nodes"]["impl"]>),
          claim: { by: "w1", tokenHash: "t1", at: 0, until: 60_000 },
        },
      },
    } as RunState;
    const r1 = decide(
      spec,
      claimed,
      { type: "question_asked", message: "?", questions: [], claimToken: "t1" },
      0,
    );
    if (!r1.ok) throw r1.error;
    expect(r1.state.nodes.impl?.claim).toBeDefined();
  });
});

describe("TASK-F8Y4 a change of the checks while the engine asks", () => {
  test("key_checks_do_not_change_under_the_engines_question", () => {
    const spec = pipeline("", "\n        max_rounds: 1");
    let state: RunState | undefined;
    for (const event of [
      START,
      { type: "agent_completed", node: "impl", attempt: 1 } as RunEvent,
      { type: "check_finished", node: "impl", attempt: 1, index: 0, ...fail1 } as RunEvent,
    ]) {
      const r = decide(spec, state, event, 0);
      if (!r.ok) throw r.error;
      state = r.state;
    }
    expect(state?.active[0]?.question?.from).toBe("engine");
    const after = pipeline("", "\n        max_rounds: 2");
    const diff = diffPipelines(spec, after, state as RunState);
    expect(diff.refused).toContain("answer it first");
  });
});

describe("TASK-F8Y4 a question behind a change of the pipeline", () => {
  test("key_a_question_is_listed_beside_a_change_that_waits", () => {
    const spec = pipeline();
    const r0 = decide(spec, undefined, START, 0);
    if (!r0.ok) throw r0.error;
    const r1 = decide(spec, r0.state, { type: "question_asked", message: "?", questions: [] }, 0);
    if (!r1.ok) throw r1.error;
    const pending = {
      changes: [{ slug: "gate", changes: ["work"] }],
      redo: [],
      apply: "kodel pipeline changes apply r1",
      blocking: true,
    } as unknown as NonNullable<Parameters<typeof nextStep>[4]>["pending"];
    const step = nextStep(spec, r1.state, 0, undefined, { pending });
    expect("waiting" in step && step.waiting.reason).toBe("pipeline_changed");
    expect("waiting" in step && step.waiting.also_waiting).toEqual([
      expect.objectContaining({ reason: "question", node_slug: "impl" }),
    ]);
  });
});
