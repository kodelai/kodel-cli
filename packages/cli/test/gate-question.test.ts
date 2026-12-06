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

describe("t_gate_question a person's question at a gate", () => {
  test("t_gate_question_the_agent_is_told_to_answer_and_change_nothing", () => {
    const text = gateQuestionText(RUN, "review", "Why round here?");
    expect(text).toContain(`Kodel run ${RUN}: this is the person's question at the gate "review"`);
    expect(text).toContain("Do not change any file");
    expect(text).toContain("pipeline_complete_step");
    expect(text).toContain("Then end your turn");
    expect(text.endsWith("The person's question:\nWhy round here?")).toBe(true);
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
