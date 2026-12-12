/**
 * A person's question at a gate (`gate-question.ts`): to the live agent as a person's message, to the session that
 * ended at the gate continued for it (a run the host drives), and refused where there is no gate or no agent to ask.
 * Over fakes of the run, the records and the launcher; no engine.
 */
import { describe, expect, test } from "bun:test";
import { type NextStep, SessionError } from "@kodel-ai/pipeline-core";
import { askAtGate, type GateQuestionDeps, gateQuestionText } from "../src/gate-question";
import type { AskInput, WorkerStatus } from "../src/worker-launcher";

const RUN = "r_0mw53d7fj_o2lc";

const atGate = { waiting: { reason: "gate", node_slug: "review" } } as unknown as NextStep;
const running = { running: {} } as unknown as NextStep;

const status = (over: Partial<WorkerStatus> = {}): WorkerStatus => ({
  id: "a_000000001_fake",
  name: `kw-${RUN}`,
  state: "running",
  label: "running",
  started: 1,
  resumed: [],
  resumes: 0,
  mode: "sdk",
  ...over,
});

function world(opts: { step?: NextStep; latest?: WorkerStatus | undefined; sendGone?: true }) {
  const sent: { id: string; text: string; shown: string }[] = [];
  const asked: AskInput[] = [];
  let locked = 0;
  const deps: GateQuestionDeps = {
    open: async () => ({
      inspect: async () => opts.step ?? atGate,
      location: async () => ({ path: "/wt/x" }),
      inProject: async (p) => p,
    }),
    statuses: async () => new Map(opts.latest === undefined ? [] : [[RUN, opts.latest] as const]),
    send: async (id, text, shown) => {
      if (opts.sendGone) throw new SessionError("NOT_RUNNING", "gone");
      sent.push({ id, text, shown });
    },
    ask: async (input) => {
      asked.push(input);
      return { name: `kw-${RUN}` };
    },
    withWorkerStartLock: async (fn) => {
      locked++;
      return fn();
    },
    root: "/proj",
  };
  return { deps, sent, asked, locked: () => locked };
}

describe("review: the gate and the agent are looked at again under the start lock", () => {
  test("review_gate_question_a_gate_decided_while_the_lock_was_awaited_is_not_asked", async () => {
    const w = world({ latest: status({ state: "exited", label: "exited", hostDriven: true }) });
    let looks = 0;
    const open = w.deps.open;
    w.deps.open = async (id) => {
      const run = await open(id);
      if (run === undefined) return undefined;
      return { ...run, inspect: async () => (++looks === 1 ? atGate : running) };
    };
    const done = await askAtGate(w.deps, { runId: RUN, question: "Why?", via: "web" });
    expect(done).toMatchObject({ ok: false, why: "not_at_gate" });
    expect(w.locked()).toBe(1);
    expect(w.asked).toEqual([]);
  });

  test("review_gate_question_a_session_stopped_while_the_lock_was_awaited_stays_stopped", async () => {
    const w = world({ latest: status({ state: "exited", label: "exited", hostDriven: true }) });
    let reads = 0;
    w.deps.statuses = async () =>
      new Map([
        [
          RUN,
          ++reads === 1
            ? status({ state: "exited", label: "exited", hostDriven: true })
            : status({ state: "killed", label: "stopped", stopped: true }),
        ] as const,
      ]);
    const done = await askAtGate(w.deps, { runId: RUN, question: "Why?", via: "web" });
    expect(done).toMatchObject({ ok: false, why: "no_agent" });
    expect(w.asked).toEqual([]);
  });
});

describe("t_gate_question a person's question at a gate", () => {
  test("t_gate_question_the_agent_is_told_to_answer_and_change_nothing", () => {
    const text = gateQuestionText(RUN, "review", "Why round here?");
    expect(text).toContain(`Kodel run ${RUN}: this is the person's question at the gate "review"`);
    expect(text).toContain("Do not change any file");
    expect(text).toContain("pipeline_complete_step");
    expect(text).toContain("Then end your turn");
    expect(text.endsWith("The person's question:\nWhy round here?")).toBe(true);
  });

  test("t_gate_question_at_a_gate_that_records_comments_the_answers_go_there", () => {
    const text = gateQuestionText(RUN, "review", "Q-1 B", { attempt: 2 });
    expect(text).toContain(`pipeline_report_result (run_id ${RUN}, node_slug review, attempt 2)`);
    expect(text).toContain("in their words and never your own findings");
    expect(text).toContain("`(gate)`");
    expect(text).toContain("Send back on the gate in the window");
    expect(text).toContain("Never give them a kodel command to decide");
    // Recording is the one thing it may do: completing and deciding stay forbidden.
    expect(text).toContain(
      "do not call pipeline_complete_step or any other tool that completes or decides",
    );
    expect(text).not.toContain("pipeline_complete_step, pipeline_report_result");
    expect(text.endsWith("The person's question:\nQ-1 B")).toBe(true);
    // A gate that records none: reporting stays forbidden too.
    expect(gateQuestionText(RUN, "review", "Why?")).toContain(
      "pipeline_complete_step, pipeline_report_result",
    );
  });

  test("t_gate_question_the_gates_attempt_reaches_the_agent", async () => {
    const step = {
      waiting: { reason: "gate", node_slug: "review", attempt: 3, result_spec: { columns: {} } },
    } as unknown as NextStep;
    const w = world({ step, latest: status() });
    await askAtGate(w.deps, { runId: RUN, question: "Q-2 A", via: "web" });
    expect(w.sent[0]?.text).toBe(gateQuestionText(RUN, "review", "Q-2 A", { attempt: 3 }));
  });

  test("t_gate_question_a_live_agent_gets_it_as_a_persons_message_and_the_gate_waits", async () => {
    const w = world({ latest: status() });
    const done = await askAtGate(w.deps, { runId: RUN, question: " Why? ", via: "web" });
    expect(done).toEqual({ ok: true, how: "sent" });
    expect(w.sent).toEqual([
      { id: "a_000000001_fake", text: gateQuestionText(RUN, "review", "Why?"), shown: "Why?" },
    ]);
    expect(w.asked).toEqual([]);
    // Asked again: another message to the same session.
    await askAtGate(w.deps, { runId: RUN, question: "And?", via: "web" });
    expect(w.sent.map((s) => s.shown)).toEqual(["Why?", "And?"]);
  });

  test("t_gate_question_host_driven_a_session_that_ended_at_the_gate_is_continued_for_it", async () => {
    const w = world({ latest: status({ state: "exited", label: "exited", hostDriven: true }) });
    const done = await askAtGate(w.deps, { runId: RUN, question: "Why?", via: "local" });
    expect(done).toEqual({ ok: true, how: "resumed" });
    expect(w.locked()).toBe(1);
    expect(w.asked).toEqual([
      {
        runId: RUN,
        workdir: "/wt/x",
        text: gateQuestionText(RUN, "review", "Why?"),
        shown: "Why?",
        via: "local",
      },
    ]);
    // One that ended since the records were read is continued too.
    const late = world({ latest: status(), sendGone: true });
    expect(await askAtGate(late.deps, { runId: RUN, question: "Why?", via: "web" })).toEqual({
      ok: true,
      how: "resumed",
    });
  });

  test("t_gate_question_refused_without_a_gate_or_an_agent_to_ask", async () => {
    const notAtGate = world({ step: running, latest: status() });
    expect(
      await askAtGate(notAtGate.deps, { runId: RUN, question: "?", via: "web" }),
    ).toMatchObject({ ok: false, why: "not_at_gate" });
    expect(notAtGate.sent).toEqual([]);
    const none = world({ latest: undefined });
    expect(await askAtGate(none.deps, { runId: RUN, question: "?", via: "web" })).toMatchObject({
      ok: false,
      why: "no_agent",
    });
    const terminal = world({ latest: status({ mode: "pty" }) });
    expect(await askAtGate(terminal.deps, { runId: RUN, question: "?", via: "web" })).toMatchObject(
      { ok: false, why: "no_agent" },
    );
    // One a person stopped stays stopped.
    const stopped = world({ latest: status({ state: "killed", label: "stopped", stopped: true }) });
    expect(await askAtGate(stopped.deps, { runId: RUN, question: "?", via: "web" })).toMatchObject({
      ok: false,
      why: "no_agent",
    });
    expect(stopped.asked).toEqual([]);
  });
});
