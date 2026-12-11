/**
 * Review 2026-12-11, component ui-workspace-settings: the gaps the review found in `packages/ui/src/workspace-model.ts`
 * (the work of the left column, the words of a run's state, the ids of the windows) and in `panels-model.ts` (closing
 * a panel or a tab, picking a tab, the switcher of a column, where a dragged panel lands). Pure models, no browser.
 */
import { describe, expect, test } from "bun:test";
import type { Session } from "@kodel-ai/node-client";
import {
  back,
  closePanel,
  closeRef,
  closeTab,
  dropAt,
  EMPTY,
  hereOf,
  type Layout,
  movePanel,
  openFromMain,
  openInside,
  type PanelBox,
  panelsOf,
  selectTab,
  shownIn,
  showPanel,
} from "@kodel-ai/ui/panels-model";
import {
  attachmentVersion,
  ENDED_WORK_LISTED,
  fileName,
  fileRefOf,
  fileWinId,
  olderVersionOf,
  runStateText,
  runStepOf,
  stepRefOf,
  stepWinId,
  targetOf,
  type WinRef,
  windowOf,
  workOf,
} from "@kodel-ai/ui/workspace-model";

/** A run id that sorts by its start, as the engine makes them (`r_<time in base 36>_…`). */
const rid = (n: number) => `r_${String(n).padStart(9, "0")}_aaaa`;

const run = (n: number, status: Session["status"], taskKey?: string): Session => ({
  id: rid(n),
  title: `run ${n}`,
  pipeline: "dev",
  status,
  step: "impl",
  since: n,
  steps: [],
  log: [],
  ...(taskKey === undefined ? {} : { taskKey }),
});

const ids = (work: { run: Session }[]) => work.map((w) => w.run.id);

describe("review_workOf the work of the left column", () => {
  test("review_workof_keeps_only_the_newest_ended_runs_and_every_live_one", () => {
    const sessions = [
      ...Array.from({ length: 12 }, (_, i) => run(i + 1, "done")),
      ...Array.from({ length: 12 }, (_, i) => run(100 + i, "running")),
    ];
    const work = workOf(new Map([["app", { sessions }]]), { all: true });
    const live = work.filter((w) => w.run.status === "running");
    const ended = work.filter((w) => w.run.status === "done");
    // A run that works is never cut, however many there are.
    expect(live).toHaveLength(12);
    expect(ended).toHaveLength(ENDED_WORK_LISTED);
    // The newest ended ones, newest first, below every live one.
    expect(ids(ended)).toEqual(Array.from({ length: 8 }, (_, i) => rid(12 - i)));
    expect(work.findIndex((w) => w.run.status === "done")).toBe(12);
  });

  test("review_workof_a_canceled_run_counts_as_ended_and_a_project_filter_leaves_the_others_out", () => {
    const runs = new Map([
      ["app", { sessions: [run(1, "canceled"), run(2, "waiting")] }],
      ["notes", { sessions: [run(3, "running")] }],
    ]);
    expect(ids(workOf(runs, { all: true }))).toEqual([rid(3), rid(2), rid(1)]);
    expect(ids(workOf(runs, { all: false, project: "app" }))).toEqual([rid(2), rid(1)]);
    expect(workOf(runs, { all: false, project: "gone" })).toEqual([]);
  });

  test("review_workof_two_projects_with_a_task_of_the_same_key_keep_one_entry_each", () => {
    const runs = new Map([
      ["app", { sessions: [run(1, "done", "T-1"), run(2, "done", "T-1")] }],
      ["notes", { sessions: [run(3, "done", "T-1")] }],
    ]);
    expect(workOf(runs, { all: true }).map((w) => `${w.project}:${w.run.id}`)).toEqual([
      `notes:${rid(3)}`,
      `app:${rid(2)}`,
    ]);
  });

  // Bug (review 2026-12-11): an older failed run of a task hides its newer done run (workspace-model.ts:262); enable with the fix
  test.skip("review_workof_a_newer_done_run_is_the_task_s_entry_over_an_older_failed_one", () => {
    const runs = new Map([["app", { sessions: [run(1, "failed", "T-1"), run(2, "done", "T-1")] }]]);
    expect(ids(workOf(runs, { all: true }))).toEqual([rid(2)]);
  });

  // Bug (review 2026-12-11): failed runs of no task are never limited in the left column (workspace-model.ts:294); enable with the fix
  test.skip("review_workof_failed_runs_of_no_task_are_limited_like_the_ended_ones", () => {
    const sessions = Array.from({ length: 30 }, (_, i) => run(i + 1, "failed"));
    const work = workOf(new Map([["app", { sessions }]]), { all: true });
    expect(work.length).toBeLessThanOrEqual(ENDED_WORK_LISTED);
  });
});

describe("review_run_state the words of a run's state", () => {
  test("review_run_step_of_a_waiting_run_is_its_decision_not_the_engine_s_word", () => {
    const waiting = (over: Partial<Session>): Session => ({ ...run(1, "waiting"), ...over });
    const gate = {
      kind: "gate" as const,
      node: "plan",
      attempt: 1,
      prompt: "ok?",
      command: "kodel gate",
    };
    expect(runStepOf(waiting({ step: "approve", decisions: [gate] }))).toBe("plan");
    expect(runStepOf(waiting({ step: "approve", headline: "Gate «review» waits" }))).toBe("review");
    // The engine's words for what waits are no step.
    for (const word of ["approve", "paused", "pipeline edit", "hand edit"]) {
      expect(runStepOf(waiting({ step: word }))).toBeUndefined();
    }
    expect(runStepOf(waiting({ step: "impl" }))).toBe("impl");
    expect(runStepOf(waiting({ step: "" }))).toBeUndefined();
    expect(runStepOf({ ...run(1, "failed"), step: "" })).toBeUndefined();
    expect(runStepOf({ ...run(1, "failed"), step: "test" })).toBe("test");
  });

  test("review_run_state_text_names_what_waits_and_how_it_ended", () => {
    const waiting = (over: Partial<Session>): Session => ({
      ...run(1, "waiting"),
      step: "approve",
      ...over,
    });
    expect(runStateText(waiting({ headline: "«plan»" }))).toBe("waiting for you · plan");
    expect(runStateText(waiting({}))).toBe("waiting for you");
    expect(runStateText(waiting({ need: "paused", step: "paused", headline: "«impl»" }))).toBe(
      "paused · impl",
    );
    expect(runStateText(waiting({ need: "pipeline_edit" }))).toBe("pipeline change");
    expect(runStateText(waiting({ need: "hand_edit" }))).toBe("edited by hand");
    expect(runStateText({ ...run(1, "failed"), step: "test" })).toBe("failed · test");
    expect(runStateText(run(1, "unreadable"))).toBe("can't be read");
    expect(runStateText({ ...run(1, "running"), step: "impl" })).toBe("impl");
    expect(runStateText(run(1, "canceled"))).toBe("canceled");
    expect(runStateText(run(1, "done"))).toBe("done");
  });
});

describe("review_window_ids the ids of the windows and what an address opens", () => {
  test("review_a_file_window_id_refuses_what_is_not_one", () => {
    const ref = { run: "r1", path: "src/a.ts", since: { node: "impl:x", attempt: 2 } };
    // A node slug with a colon still reads back: the attempt is after the last one.
    expect(fileRefOf(fileWinId(ref))).toEqual(ref);
    expect(fileRefOf(fileWinId({ run: "r1", path: "a" }))).toEqual({ run: "r1", path: "a" });
    expect(fileRefOf("")).toBeUndefined();
    expect(fileRefOf("r1")).toBeUndefined();
    expect(fileRefOf(["r1", "", ""].join("\u001f"))).toBeUndefined();
    expect(fileRefOf(["r1", "a", "", "x"].join("\u001f"))).toBeUndefined();
    expect(fileRefOf(["r1", "a", "impl:two"].join("\u001f"))).toBeUndefined();
    expect(fileRefOf(["r1", "a", ":2"].join("\u001f"))).toBeUndefined();
    expect(fileRefOf(["r1", "a", "impl"].join("\u001f"))).toBeUndefined();
  });

  test("review_a_step_window_id_reads_back_and_refuses_what_is_not_one", () => {
    expect(stepRefOf(stepWinId("dev", "plan"))).toEqual({ pipeline: "dev", slug: "plan" });
    expect(stepRefOf("dev")).toBeUndefined();
    expect(stepRefOf(["dev", ""].join("\u001f"))).toBeUndefined();
    expect(stepRefOf(["dev", "plan", "x"].join("\u001f"))).toBeUndefined();
  });

  test("review_an_attachment_shown_at_an_older_version_points_at_the_latest", () => {
    expect(attachmentVersion("/attachment:plan.md@3")).toBe(3);
    expect(attachmentVersion("/attachment:plan.md")).toBeUndefined();
    expect(attachmentVersion("src/plan.md@3")).toBeUndefined();
    expect(fileName("/attachment:docs/plan.md@3")).toBe("plan.md");
    expect(fileName("src/a/b.ts")).toBe("b.ts");
    const artifacts = [{ name: "plan.md", fileId: "/attachment:plan.md@5" }, { name: "shot.png" }];
    expect(olderVersionOf("/attachment:plan.md@2", artifacts)).toEqual({
      shown: 2,
      latest: 5,
      latestPath: "/attachment:plan.md@5",
    });
    expect(olderVersionOf("/attachment:plan.md@5", artifacts)).toBeUndefined();
    expect(olderVersionOf("/attachment:plan.md@7", artifacts)).toBeUndefined();
    expect(olderVersionOf("/attachment:shot.png@1", artifacts)).toBeUndefined();
    expect(olderVersionOf("src/plan.md", artifacts)).toBeUndefined();
  });

  test("review_an_address_opens_a_window_only_for_a_task_or_a_run_panel", () => {
    expect(windowOf(targetOf("#/task/T-1?project=app"))).toEqual({
      kind: "task",
      id: "T-1",
      project: "app",
    });
    expect(windowOf(targetOf("#/task/T-1"))).toEqual({ kind: "task", id: "T-1" });
    expect(windowOf(targetOf("#/work/app/r1/run"))).toEqual({
      kind: "run",
      id: "r1",
      project: "app",
    });
    expect(windowOf(targetOf("#/work/app/r1"))).toBeUndefined();
    // A project that does not decode is no task window of some other project.
    expect(targetOf("#/task/T-1?project=%E0%A4%A")).toEqual({ route: { kind: "home" } });
    expect(windowOf(targetOf("#/task/%E0%A4%A"))).toBeUndefined();
  });
});

const task = (id: string): WinRef => ({ kind: "task", id, project: "app" });
const runRef = (id: string): WinRef => ({ kind: "run", id, project: "app" });
const file = (id: string): WinRef => ({ kind: "file", id });

/** A task panel with three tabs, the last shown. */
function threeTabs(): Layout {
  let l = openFromMain(EMPTY, task("A"), {}, 2000);
  l = openFromMain(l, task("B"), { shift: true }, 2000);
  return openFromMain(l, task("C"), { shift: true }, 2000);
}

/** One column of a task panel and a run panel stacked under it (no room for a second column). */
function stacked(): Layout {
  const l = openFromMain(EMPTY, task("A"), {}, 700);
  return openFromMain(l, runRef("r1"), {}, 700);
}

describe("review_panels closing, picking and dragging", () => {
  test("review_panels_no_change_touches_the_layout_it_was_given", () => {
    const l = stacked();
    const before = structuredClone(l);
    const [first, second] = panelsOf(l);
    if (first === undefined || second === undefined) throw new Error("two panels expected");
    closePanel(l, first.id);
    closeTab(l, first.id, 0);
    selectTab(l, first.id, 0);
    showPanel(l, first.id);
    back(l, first.id);
    openInside(l, first.id, file("f"), {}, 700);
    movePanel(l, second.id, { kind: "col", at: 0 }, 2000);
    expect(l).toEqual(before);
  });

  test("review_panels_closing_the_last_panel_of_a_column_removes_the_column", () => {
    const l = stacked();
    expect(l.cols).toHaveLength(1);
    const [first, second] = panelsOf(l);
    if (first === undefined || second === undefined) throw new Error("two panels expected");
    const one = closePanel(l, second.id);
    expect(one.cols).toHaveLength(1);
    expect(panelsOf(one).map((p) => p.id)).toEqual([first.id]);
    expect(closePanel(one, first.id).cols).toEqual([]);
    // An unknown panel changes nothing.
    expect(closePanel(l, 999)).toEqual(l);
  });

  test("review_panels_closing_a_tab_keeps_the_shown_one_or_its_neighbour", () => {
    const l = threeTabs();
    const p = panelsOf(l)[0];
    if (p === undefined) throw new Error("a panel expected");
    expect(p.on).toBe(2);
    // A tab before the shown one: the shown one stays shown.
    const before = closeTab(l, p.id, 0);
    const bp = panelsOf(before)[0];
    expect(bp?.on).toBe(1);
    expect(bp && hereOf(bp)).toEqual(task("C"));
    // The shown last tab: its left neighbour is shown.
    const last = closeTab(l, p.id, 2);
    const lp = panelsOf(last)[0];
    expect(lp?.on).toBe(1);
    expect(lp && hereOf(lp)).toEqual(task("B"));
    // A tab after the shown one: the shown one stays.
    const first = selectTab(l, p.id, 0);
    const after = closeTab(first, p.id, 1);
    const ap = panelsOf(after)[0];
    expect(ap?.on).toBe(0);
    expect(ap && hereOf(ap)).toEqual(task("A"));
    // The one tab left closes its panel.
    const alone = openFromMain(EMPTY, task("A"), {}, 2000);
    const ap2 = panelsOf(alone)[0];
    if (ap2 === undefined) throw new Error("a panel expected");
    expect(closeTab(alone, ap2.id, 0).cols).toEqual([]);
    expect(closeTab(l, 999, 0)).toBe(l);
  });

  test("review_panels_picking_a_tab_out_of_range_changes_nothing", () => {
    const l = threeTabs();
    const p = panelsOf(l)[0];
    if (p === undefined) throw new Error("a panel expected");
    expect(panelsOf(selectTab(l, p.id, 1))[0]?.on).toBe(1);
    for (const bad of [-1, 3, 99]) expect(panelsOf(selectTab(l, p.id, bad))[0]?.on).toBe(2);
    expect(selectTab(l, 999, 0)).toEqual(l);
  });

  test("review_panels_the_switcher_shows_the_panel_picked_and_falls_back_to_the_last", () => {
    const l = stacked();
    const [first, second] = panelsOf(l);
    const col = l.cols[0];
    if (first === undefined || second === undefined || col === undefined) {
      throw new Error("two stacked panels expected");
    }
    // The panel opened last is shown.
    expect(shownIn(col)?.id).toBe(second.id);
    const picked = showPanel(l, first.id);
    expect(picked.cols[0]?.shown).toBe(first.id);
    expect(picked.cols[0] && shownIn(picked.cols[0])?.id).toBe(first.id);
    // The shown panel closed: the column shows its last one.
    const closed = closePanel(picked, first.id);
    expect(closed.cols[0] && shownIn(closed.cols[0])?.id).toBe(second.id);
    expect(shownIn({ w: 320, panels: [] })).toBeUndefined();
    expect(showPanel(l, 999)).toEqual(l);
  });

  test("review_panels_inside_a_panel_that_is_gone_a_click_opens_from_the_main_view", () => {
    const l = openFromMain(EMPTY, task("A"), {}, 2000);
    const p = panelsOf(l)[0];
    if (p === undefined) throw new Error("a panel expected");
    // The same thing twice is one step on the trail; ‹ at the root stays there.
    const deeper = openInside(openInside(l, p.id, file("f"), {}, 2000), p.id, file("f"), {}, 2000);
    expect(deeper.cols[0]?.panels[0]?.tabs[0]?.trail).toEqual([task("A"), file("f")]);
    expect(back(back(back(deeper, p.id), p.id), p.id).cols[0]?.panels[0]?.tabs[0]?.trail).toEqual([
      task("A"),
    ]);
    const gone = openInside(l, 999, runRef("r1"), {}, 2000);
    expect(panelsOf(gone).map((x) => x.role)).toEqual(["task", "run"]);
    // closeRef on what nothing shows changes nothing.
    expect(closeRef(l, runRef("nope"))).toEqual(l);
  });

  test("review_panels_a_panel_dropped_on_itself_or_one_unknown_stays", () => {
    const l = stacked();
    const p = panelsOf(l)[0];
    if (p === undefined) throw new Error("a panel expected");
    expect(movePanel(l, p.id, { kind: "stack", panel: p.id, above: true }, 2000)).toBe(l);
    expect(movePanel(l, 999, { kind: "col", at: 0 }, 2000)).toBe(l);
  });
});

describe("review_dropat where a dragged panel lands", () => {
  const box = (panel: number, col: number, left: number, width = 400): PanelBox => ({
    panel,
    col,
    left,
    top: 0,
    width,
    height: 600,
  });
  const boxes = [box(1, 0, 500), box(2, 1, 900)];
  const center = { left: 0, top: 0, width: 500, height: 600 };

  test("review_dropat_the_outer_sides_make_a_column_and_the_halves_a_stack", () => {
    // The left quarter of panel 2 (at most 90 px): a column before it.
    expect(dropAt(910, 100, boxes, center, 1)).toEqual({
      drop: { kind: "col", at: 1 },
      mark: { left: 900, top: 0, width: 90, height: 600 },
    });
    // Its right side: a column after it.
    expect(dropAt(1290, 100, boxes, center, 1)?.drop).toEqual({ kind: "col", at: 2 });
    // Its top and bottom halves: above or below it.
    expect(dropAt(1100, 100, boxes, center, 1)).toEqual({
      drop: { kind: "stack", panel: 2, above: true },
      mark: { left: 900, top: 0, width: 400, height: 300 },
    });
    expect(dropAt(1100, 500, boxes, center, 1)).toEqual({
      drop: { kind: "stack", panel: 2, above: false },
      mark: { left: 900, top: 300, width: 400, height: 300 },
    });
    // A narrow panel's side is a quarter of it.
    expect(dropAt(1010, 100, [box(3, 0, 1000, 200)], undefined, 1)).toEqual({
      drop: { kind: "col", at: 0 },
      mark: { left: 1000, top: 0, width: 50, height: 600 },
    });
  });

  test("review_dropat_the_dragged_panel_s_own_middle_and_the_open_centre_take_nothing", () => {
    expect(dropAt(700, 100, boxes, center, 1)).toBeUndefined();
    // Its own sides still make a column.
    expect(dropAt(510, 100, boxes, center, 1)?.drop).toEqual({ kind: "col", at: 0 });
    // The last 60 px of the centre make the first column; the rest of it nothing.
    expect(dropAt(470, 100, [], center, 1)).toEqual({
      drop: { kind: "col", at: 0 },
      mark: { left: 440, top: 0, width: 60, height: 600 },
    });
    expect(dropAt(200, 100, [], center, 1)).toBeUndefined();
    expect(dropAt(470, 700, [], center, 1)).toBeUndefined();
    expect(dropAt(470, 100, [], undefined, 1)).toBeUndefined();
    expect(dropAt(2000, 100, boxes, center, 1)).toBeUndefined();
  });
});
