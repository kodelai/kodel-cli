import { describe, expect, test } from "bun:test";
import {
  decide,
  draftTitle,
  type JournalRecord,
  parsePipeline,
  type RunEvent,
  type RunState,
  runTaskDraft,
  sessionTaskDraft,
  summarizeRun,
} from "../src";

// TASK-FGVA: a run made without a task is tied to one afterwards.

const spec = parsePipeline(
  ["name: p", "nodes:", "  - slug: a", "    kind: agent", "    prompt: x", "edges: []", ""].join(
    "\n",
  ),
);

function run(...events: RunEvent[]) {
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  const results: ReturnType<typeof decide>[] = [];
  for (const [i, event] of events.entries()) {
    const result = decide(spec, state, event, 1_000 + i);
    results.push(result);
    if (!result.ok) continue;
    state = result.state;
    journal.push(...result.journal);
  }
  return { state, journal, results };
}

const START: RunEvent = { type: "start", runId: "r1", task: "fix the login", specHash: "h" };
const link = (task: string, by: "person" | "agent" = "person"): RunEvent => ({
  type: "task_linked",
  task,
  by,
});

describe("TASK-FGVA: the task_linked event", () => {
  test("task_fgva_the_link_sets_the_key_and_writes_one_record", () => {
    const { state, journal, results } = run(START, link("KDL-1"));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(state?.taskKey).toBe("KDL-1");
    const record = journal.find((r) => r.event === "task_linked");
    expect(record).toMatchObject({ task: "KDL-1", by: "person", ts: 1_001 });
    expect(journal.find((r) => r.event === "run_started")?.task_key).toBeUndefined();
    expect(summarizeRun(state as RunState, journal).tracker_task).toEqual({
      key: "KDL-1",
      restarted: false,
    });
  });

  test("task_fgva_the_same_key_is_a_repeat_and_another_is_refused", () => {
    const { results, journal } = run(START, link("KDL-1"), link("KDL-1"), link("KDL-2", "agent"));
    const [, , same, other] = results;
    expect(same?.ok && same.noop).toBe(true);
    expect(other?.ok).toBe(false);
    if (other !== undefined && !other.ok) {
      expect(other.error.code).toBe("INVALID_ARGUMENTS");
      expect(other.error.message).toContain("KDL-1");
    }
    expect(journal.filter((r) => r.event === "task_linked")).toHaveLength(1);
  });

  test("task_fgva_a_run_started_for_a_task_takes_no_other_and_a_finished_run_takes_one", () => {
    const tied = run({ ...START, taskKey: "KDL-1" } as RunEvent, link("KDL-2"));
    expect(tied.results[1]?.ok).toBe(false);
    const canceled = run(START, { type: "cancel", reason: "not needed" }, link("KDL-3", "agent"));
    expect(canceled.state?.status).toBe("canceled");
    expect(canceled.state?.taskKey).toBe("KDL-3");
    expect(canceled.journal.at(-1)).toMatchObject({ event: "task_linked", by: "agent" });
  });

  test("task_fgva_an_empty_key_is_refused", () => {
    expect(run(START, link("  ")).results[1]?.ok).toBe(false);
  });

  test("task_fgva_a_key_that_is_not_one_word_is_refused", () => {
    for (const key of ["KDL-1\nforged: line", "KDL 1", "K\u0007", "K".repeat(65)]) {
      const { results, state } = run(START, link(key));
      expect(results[1]?.ok).toBe(false);
      expect(state?.taskKey).toBeUndefined();
    }
  });
});

describe("review 2026-12-11: a repository added to a run's workspace", () => {
  const added = (base_branch?: string): RunEvent => ({
    type: "repo_added",
    name: "api",
    ...(base_branch === undefined ? {} : { base_branch }),
  });

  test("review_repo_added_journals_a_branch_git_allows", () => {
    const { journal } = run(START, added("release/1"), added());
    expect(journal.filter((r) => r.event === "repo_added")).toEqual([
      expect.objectContaining({ name: "api", base_branch: "release/1" }),
      expect.objectContaining({ name: "api" }),
    ]);
  });

  test("review_repo_added_with_a_branch_git_refuses_is_not_journaled", () => {
    for (const branch of ["--upload-pack=x", "a..b", "main\nforged", "x".repeat(201), ""]) {
      const { journal } = run(START, added(branch));
      expect(journal.filter((r) => r.event === "repo_added")).toEqual([]);
    }
  });
});

describe("TASK-FGVA: the draft of a task made from the history", () => {
  test("task_fgva_a_run_draft_has_the_goal_the_files_and_the_outcome", () => {
    const journal = [
      { event: "agent_completed", summary: "first try" },
      { event: "agent_completed", summary: "fixed the timeout\nand added a test" },
    ] as unknown as JournalRecord[];
    const files = Array.from({ length: 33 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
    const draft = runTaskDraft({
      runId: "r_x",
      task: "Fix the login timeout\nIt fails after 30 s.",
      status: "failed",
      reason: "check failed",
      journal,
      files,
    });
    expect(draft.title).toBe("Fix the login timeout");
    expect(draft.body).toContain("Goal:\nFix the login timeout\nIt fails after 30 s.");
    expect(draft.body).toContain("- src/f00.ts");
    expect(draft.body).not.toContain("src/f30.ts");
    expect(draft.body).toContain("- and 3 more");
    expect(draft.body).toContain("Outcome: run r_x failed: check failed.");
    expect(draft.body).toContain("The agent's last word: fixed the timeout and added a test");
  });

  test("task_fgva_a_long_title_is_cut_at_a_word_and_an_empty_one_falls_back", () => {
    const long = `${"word ".repeat(40)}end`;
    const title = draftTitle(long, "x");
    expect(title.length).toBeLessThanOrEqual(120);
    expect(title.endsWith("…")).toBe(true);
    expect(title).not.toContain("wor…");
    expect(draftTitle("  \n ", "Work of run r_x")).toBe("Work of run r_x");
  });

  test("task_fgva_a_session_draft_has_what_the_person_asked", () => {
    const draft = sessionTaskDraft({
      name: "kx-w1",
      title: "Fix the login",
      branch: "kodel/w1",
      messages: ["fix the login", "", "and add a test"],
      files: [],
    });
    expect(draft.title).toBe("Fix the login");
    expect(draft.body).toBe(
      [
        "Goal:",
        "fix the login",
        "",
        "Then asked:",
        "- and add a test",
        "",
        "Worked by hand in session kx-w1 on branch kodel/w1.",
      ].join("\n"),
    );
  });
});
