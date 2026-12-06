import { expect, test } from "bun:test";
import type { Session } from "@kodel-ai/node-client";
import { WaitNotes } from "../src/node/notes.ts";

const run = (id: string, fields: Partial<Session> = {}): Session =>
  ({
    id,
    title: `Run ${id}`,
    pipeline: "dev",
    status: "running",
    step: "implement",
    since: 1_000,
    steps: [],
    log: [],
    ...fields,
  }) as Session;

const gate = (id: string, since = 2_000, fields: Partial<Session> = {}) =>
  run(id, { status: "waiting", need: "approve", step: "review", since, ...fields });

test("what waits at the first look of a project is taken in, not told", () => {
  const notes = new WaitNotes();
  expect(notes.next("etude", [gate("r1"), run("r2")])).toEqual([]);
  // Sent again (a reconnect, another event of the project): still nothing.
  expect(notes.next("etude", [gate("r1"), run("r2")])).toEqual([]);
});

test("a run that comes to a gate or a pause while the app runs is told once", () => {
  const notes = new WaitNotes();
  notes.next("etude", [run("r1"), run("r2")]);
  expect(
    notes.next("etude", [gate("r1", 2_000, { headline: "Review the plan" }), run("r2")]),
  ).toEqual([
    {
      title: "Waits for your decision: Run r1",
      body: "etude · review\nReview the plan",
      runId: "r1",
    },
  ]);
  expect(
    notes.next("etude", [gate("r1"), gate("r2", 3_000, { need: "paused", step: "test" })]),
  ).toEqual([{ title: "Paused: Run r2", body: "etude · test", runId: "r2" }]);
  // The same waits again, in any order: nothing.
  expect(
    notes.next("etude", [gate("r2", 3_000, { need: "paused", step: "test" }), gate("r1")]),
  ).toEqual([]);
});

test("a run that waits again later is a new wait; the same wait that comes back is not", () => {
  const notes = new WaitNotes();
  notes.next("etude", [gate("r1", 2_000)]);
  // Decided: it runs; then the same wait shows up again (a stale snapshot): not told again.
  notes.next("etude", [run("r1")]);
  expect(notes.next("etude", [gate("r1", 2_000)])).toEqual([]);
  // The next gate of the same run begins later: told.
  expect(notes.next("etude", [gate("r1", 5_000, { step: "final" })]).map((n) => n.body)).toEqual([
    "etude · final",
  ]);
});

test("a run that fails while the app runs is told once, with why", () => {
  const notes = new WaitNotes();
  notes.next("etude", [run("r1"), run("r2"), run("r3", { status: "failed", since: 1 })]);
  expect(
    notes.next("etude", [
      run("r1", { status: "failed", step: "build", reason: "tests failed: 3", since: 4_000 }),
      run("r2", { status: "failed", step: "agent gone", reason: "agent gone", since: 4_000 }),
      // Failed already at the first look: not told.
      run("r3", { status: "failed", since: 1 }),
    ]),
  ).toEqual([
    { title: "Failed: Run r1", body: "etude · build\ntests failed: 3", runId: "r1" },
    { title: "Failed: Run r2", body: "etude · agent gone", runId: "r2" },
  ]);
  // The same failure again: nothing; resumed and failed again later: told again.
  expect(
    notes.next("etude", [run("r1", { status: "failed", step: "build", since: 4_000 })]),
  ).toEqual([]);
  notes.next("etude", [run("r1")]);
  expect(
    notes.next("etude", [run("r1", { status: "failed", step: "build", since: 9_000 })]),
  ).toHaveLength(1);
});

test("other waits (a hand edit, a pipeline change) and other states are not told", () => {
  const notes = new WaitNotes();
  notes.next("etude", []);
  expect(
    notes.next("etude", [
      gate("a", 1, { need: "hand_edit" }),
      gate("b", 1, { need: "pipeline_edit" }),
      gate("c", 1, { need: undefined }),
      run("e", { status: "done" }),
      run("f", { status: "canceled" }),
    ]),
  ).toEqual([]);
});

test("each project has its own first look", () => {
  const notes = new WaitNotes();
  notes.next("etude", []);
  // A project seen for the first time later (added while the app runs): taken in.
  expect(notes.next("notes", [gate("n1")])).toEqual([]);
  // The same run id in two projects: two runs.
  expect(notes.next("etude", [gate("n1")])).toHaveLength(1);
  expect(notes.next("notes", [gate("n1")])).toEqual([]);
});

test("task_zdxq_a_run_whose_agent_exited_is_told_once_with_its_last_error", () => {
  const notes = new WaitNotes();
  notes.next("etude", [run("r1")]);
  const dead = run("r1", {
    step: "plan",
    agentExited: {
      agent: "kw-r1",
      label: "exited (1)",
      code: 1,
      at: 3_000,
      line: "unknown option",
    },
  });
  expect(notes.next("etude", [dead])).toEqual([
    { title: "Agent exited (1): Run r1", body: "etude · plan\nunknown option", runId: "r1" },
  ]);
  expect(notes.next("etude", [dead])).toEqual([]);
  // Started again, and ended again later: a new end.
  notes.next("etude", [run("r1")]);
  expect(
    notes.next("etude", [
      run("r1", { agentExited: { agent: "kw-r1", label: "exited (1)", at: 9_000 } }),
    ]),
  ).toHaveLength(1);
});
