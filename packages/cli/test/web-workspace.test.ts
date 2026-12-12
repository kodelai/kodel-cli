import { describe, expect, test } from "bun:test";
import type { NodeReadiness, ReadinessState, Session } from "@kodel-ai/node-client";
import {
  back,
  CENTER_ROOM,
  closeRef,
  closeTab,
  EMPTY,
  fit,
  hereOf,
  type Layout,
  movePanel,
  openFromMain,
  openInside,
  PANEL_MIN,
  PANEL_WIDTH,
  panelsOf,
  ROW_MIN,
  resizeColumn,
  resizeRows,
  roomForPanel,
  shownAnywhere,
} from "@kodel-ai/ui/panels-model";
import {
  checkingText,
  type GroupSlot,
  gaveUpText,
  groupCheckingText,
  groupGaveUpText,
  READINESS_GIVE_UP_MS,
  readinessSummary,
  slotsOf,
  slotsSummary,
} from "@kodel-ai/ui/readiness-model";
import {
  dotOf,
  fileName,
  fileRefOf,
  fileWinId,
  hashOf,
  leftColumnOf,
  leftCurrentOf,
  projectOfRun,
  slugTaskProjects,
  systemCommentOf,
  targetOf,
  taskHash,
  taskRunsOf,
  type WsRoute,
  workTitle,
} from "@kodel-ai/ui/workspace-model";

const run = (id: string, since: number, status: Session["status"] = "running"): Session => ({
  id,
  title: id,
  pipeline: "dev",
  status,
  step: "impl",
  since,
  steps: [],
  log: [],
});

describe("ws the places of the workspace", () => {
  test("ws_every_place_reads_back_from_its_address", () => {
    const places: WsRoute[] = [
      { kind: "home" },
      { kind: "run", id: "r_0mx5swnx9_j0ck" },
      { kind: "run", id: "a/b c" },
      { kind: "step", id: "r1", index: 3 },
      { kind: "step", id: "r1", index: "journal" },
      { kind: "manager", id: "m1" },
      { kind: "work", project: "demo shop", run: "r/1" },
      { kind: "tasks" },
      { kind: "readiness" },
      { kind: "onboarding" },
      { kind: "node-add" },
      { kind: "task-new" },
      { kind: "task-new", project: "demo shop" },
    ];
    for (const place of places) expect(targetOf(hashOf(place))).toEqual({ route: place });
  });

  test("ws_addresses_of_the_narrow_screens_lead_to_the_same_things", () => {
    expect(targetOf("#/runs")).toEqual({ route: { kind: "home" } });
    // The node's settings, at its address and at the older one links still carry.
    expect(hashOf({ kind: "readiness" })).toBe("#/node");
    expect(targetOf("#/readiness")).toEqual({ route: { kind: "readiness" } });
    // ui_rules: each section of the settings has an address of its own.
    expect(targetOf("#/node/github")).toEqual({ route: { kind: "readiness", section: "github" } });
    expect(hashOf({ kind: "readiness", section: "github" })).toBe("#/node/github");
    expect(targetOf("#/settings/shop/sources")).toEqual({
      route: { kind: "settings", project: "shop", section: "sources" },
    });
    expect(hashOf({ kind: "settings", project: "shop", section: "sources" })).toBe(
      "#/settings/shop/sources",
    );
    expect(targetOf("#/settings/shop")).toEqual({ route: { kind: "settings", project: "shop" } });
    expect(targetOf("")).toEqual({ route: { kind: "home" } });
    expect(targetOf("#/task/TASK-E63M")).toEqual({ task: "TASK-E63M" });
    expect(targetOf("#/task/T-1?project=my%20app")).toEqual({ task: "T-1", project: "my app" });
    expect(targetOf(taskHash("a/b", "x y"))).toEqual({ task: "a/b", project: "x y" });
  });

  test("ws_a_broken_address_is_the_home", () => {
    expect(targetOf("#/run/%E0%A4%A")).toEqual({ route: { kind: "home" } });
  });
});

describe("ws the sessions of the left column", () => {
  const runs = new Map([
    ["etude", { sessions: [run("a", 10), run("b", 30, "waiting")] }],
    ["notes", { sessions: [run("c", 20, "done")] }],
  ]);

  test("ws_left_column_has_managers_and_the_sessions_by_hand_by_project", () => {
    const manager = (id: string, last_at: number) => ({
      id,
      name: id,
      mode: "sdk" as const,
      state: "running" as const,
      capabilities: {} as never,
      title: id,
      started_at: 1,
      last_at,
    });
    const worker = (wid: string, last_at: number) =>
      ({ ...manager(`kx-${wid}`, last_at), wid, title: wid, branch: "b", shared: false }) as never;
    const workers = new Map([
      ["etude", [worker("w1", 10), worker("w2", 40)]],
      ["notes", [worker("w3", 30)]],
      ["empty", []],
    ]);
    const all = leftColumnOf([manager("km-1", 5), manager("km-2", 50)], workers, { all: true });
    expect(all.managers.map((m) => m.id)).toEqual(["km-2", "km-1"]);
    expect(all.sessions.map((g) => [g.project, g.workers.map((w) => w.wid)])).toEqual([
      ["etude", ["w2", "w1"]],
      ["notes", ["w3"]],
    ]);
    // a project picked on the left: its sessions only, and no manager (they belong to no project)
    const one = leftColumnOf([manager("km-1", 5)], workers, { all: false, project: "notes" });
    expect(one).toEqual({
      managers: [],
      work: [],
      sessions: [{ project: "notes", workers: [worker("w3", 30)], folded: {} }],
    });
    expect(leftColumnOf(null, new Map(), { all: true })).toEqual({
      managers: [],
      work: [],
      sessions: [],
    });
  });

  test("run_feed_left_column_has_one_entry_a_task_its_latest_run", () => {
    const of = (id: string, status: Session["status"], taskKey?: string): Session => ({
      ...run(id, 0, status),
      ...(taskKey === undefined ? {} : { taskKey }),
    });
    const byProject = new Map([
      [
        "etude",
        {
          sessions: [
            of("r_000000001_aaaa", "canceled", "T-1"),
            of("r_000000003_aaaa", "waiting", "T-1"),
            of("r_000000002_aaaa", "failed", "T-1"),
            of("r_000000004_aaaa", "done", "T-2"),
            of("r_000000005_aaaa", "running"),
            // A task's run that still works is its current one, though an ended one came later.
            of("r_000000009_aaaa", "canceled", "T-3"),
            of("r_000000007_aaaa", "running", "T-3"),
          ],
        },
      ],
      ["notes", { sessions: [of("r_000000006_aaaa", "done", "N-1")] }],
    ]);
    const work = (filter: Parameters<typeof leftColumnOf>[2]) =>
      leftColumnOf(null, new Map(), filter, byProject).work.map((w) => `${w.project}:${w.run.id}`);
    // What runs or waits first, then the ended ones, the newest first; a task's earlier runs are in its feed.
    expect(work({ all: true })).toEqual([
      "etude:r_000000007_aaaa",
      "etude:r_000000005_aaaa",
      "etude:r_000000003_aaaa",
      "notes:r_000000006_aaaa",
      "etude:r_000000004_aaaa",
    ]);
    expect(work({ all: false, project: "notes" })).toEqual(["notes:r_000000006_aaaa"]);
  });

  test("run_feed_left_column_folds_the_sessions_of_one_task_into_its_newest", () => {
    const worker = (wid: string, last_at: number, task?: string) =>
      ({
        id: `kx-${wid}`,
        name: `kx-${wid}`,
        mode: "sdk",
        state: "exited",
        capabilities: {},
        wid,
        title: `Work on task ${task ?? "-"}`,
        branch: "b",
        shared: false,
        started_at: 1,
        last_at,
        ...(task === undefined ? {} : { task }),
      }) as never;
    const workers = new Map([
      [
        "etude",
        [
          worker("w1", 10, "T-1"),
          worker("w2", 60, "T-1"),
          worker("w3", 30, "T-1"),
          worker("w4", 20),
          worker("w5", 50, "T-2"),
        ],
      ],
    ]);
    const [group] = leftColumnOf(null, workers, { all: true }).sessions;
    expect(group?.workers.map((w) => w.wid)).toEqual(["w2", "w5", "w4"]);
    expect(group?.folded).toEqual({ w2: 2 });
  });

  test("ws_a_run_is_found_in_its_project", () => {
    expect(projectOfRun(runs, "c")).toBe("notes");
    expect(projectOfRun(runs, "nope")).toBeUndefined();
  });

  test("ws_the_dot_says_what_the_session_asks", () => {
    const dots = (["waiting", "failed", "unreadable", "running", "done", "canceled"] as const).map(
      (s) => dotOf(run("x", 0, s)),
    );
    // A canceled run is neutral: green is for a run that passed.
    expect(dots).toEqual(["wait", "fail", "fail", "run", "done", "off"]);
  });
});

describe("ws the panels right of the centre", () => {
  const task = (id: string, project = "etude") => ({ kind: "task" as const, id, project });
  const runOf = (id: string, project = "etude") => ({ kind: "run" as const, id, project });
  const file = (f: { run: string; path: string; since?: { node: string; attempt: number } }) => ({
    kind: "file" as const,
    id: fileWinId(f),
    project: "etude",
  });
  /** Columns as `[task:A | run:r1, …]`: each column's panels, each panel what it shows and its tab count. */
  const shape = (l: Layout) =>
    l.cols.map((c) =>
      c.panels
        .map((p) => {
          const here = hereOf(p);
          return `${here.kind}:${here.id}${p.tabs.length > 1 ? `+${p.tabs.length - 1}` : ""}`;
        })
        .join(" | "),
    );
  const wide = 1600 - 256 - 340;

  test("ui_rules_another_task_replaces_the_task_in_its_panel", () => {
    let l = openFromMain(EMPTY, task("A"), {}, wide);
    l = openFromMain(l, task("B"), {}, wide);
    expect(shape(l)).toEqual(["task:B"]);
    // Tasks of two projects with one key are two tasks.
    l = openFromMain(l, task("B", "other"), { shift: true }, wide);
    expect(panelsOf(l)[0]?.tabs).toHaveLength(2);
  });

  test("ui_rules_shift_opens_a_task_in_a_new_tab_and_a_tab_opens_once", () => {
    let l = openFromMain(EMPTY, task("A"), {}, wide);
    l = openFromMain(l, task("B"), { shift: true }, wide);
    expect(shape(l)).toEqual(["task:B+1"]);
    l = openFromMain(l, task("A"), {}, wide);
    expect(shape(l)).toEqual(["task:A+1"]);
    l = closeTab(l, panelsOf(l)[0]?.id ?? 0, 0);
    expect(shape(l)).toEqual(["task:B"]);
    l = closeTab(l, panelsOf(l)[0]?.id ?? 0, 0);
    expect(l.cols).toEqual([]);
  });

  test("ui_rules_a_run_from_the_centre_opens_its_own_panel_right_of_the_task", () => {
    let l = openFromMain(EMPTY, runOf("r1"), {}, wide);
    l = openFromMain(l, task("A"), {}, wide);
    // The task panel is the first column, beside the centre.
    expect(shape(l)).toEqual(["task:A", "run:r1"]);
    l = openFromMain(l, runOf("r2"), {}, wide);
    expect(shape(l)).toEqual(["task:A", "run:r2"]);
    expect(l.cols.every((c) => c.w >= PANEL_MIN && c.w <= PANEL_WIDTH)).toBe(true);
  });

  test("ui_rules_a_click_inside_a_panel_goes_deeper_and_back_returns", () => {
    let l = openFromMain(EMPTY, task("A"), {}, wide);
    const id = panelsOf(l)[0]?.id ?? 0;
    l = openInside(l, id, runOf("r1"), {}, wide);
    l = openInside(l, id, file({ run: "r1", path: "src/a.ts" }), {}, wide);
    expect(shape(l)).toEqual([`file:${fileWinId({ run: "r1", path: "src/a.ts" })}`]);
    expect(shownAnywhere(l, runOf("r1"))).toBe(false);
    l = back(l, id);
    expect(shape(l)).toEqual(["run:r1"]);
    l = back(back(l, id), id);
    expect(shape(l)).toEqual(["task:A"]);
  });

  test("ui_rules_cmd_inside_a_panel_opens_a_new_panel_after_it", () => {
    let l = openFromMain(EMPTY, task("A"), {}, wide);
    l = openFromMain(l, runOf("r9"), {}, wide);
    const id = panelsOf(l)[0]?.id ?? 0;
    l = openInside(l, id, runOf("r1"), { cmd: true }, wide);
    // No room for a third column: it goes under the panel it was opened from.
    expect(shape(l)).toEqual(["task:A | run:r1", "run:r9"]);
    // A panel opened with ⌘ is free: a run from the centre still goes to the run panel.
    l = openFromMain(l, runOf("r2"), {}, wide);
    expect(shape(l)).toEqual(["task:A | run:r1", "run:r2"]);
  });

  test("ui_rules_panels_stack_when_the_width_runs_out_and_a_column_of_three_switches", () => {
    const narrow = 1280 - 256 - 340;
    let l = openFromMain(EMPTY, task("A"), {}, narrow);
    l = openFromMain(l, runOf("r1"), {}, narrow);
    expect(shape(l)).toEqual(["task:A | run:r1"]);
    l = openInside(l, panelsOf(l)[0]?.id ?? 0, runOf("r2"), { cmd: true }, narrow);
    expect(l.cols).toHaveLength(1);
    expect(l.cols[0]?.panels).toHaveLength(3);
    // The switcher shows the panel that opened last.
    expect(l.cols[0]?.shown).toBe(panelsOf(l).find((p) => hereOf(p).id === "r2")?.id);
  });

  test("ui_rules_a_narrower_window_shrinks_the_columns_then_stacks_them", () => {
    let l = openFromMain(EMPTY, task("A"), {}, wide);
    l = openFromMain(l, runOf("r1"), {}, wide);
    const used = (x: Layout) => x.cols.reduce((n, c) => n + c.w, 0);
    l = fit(l, 700);
    expect(l.cols).toHaveLength(2);
    expect(used(l)).toBeLessThanOrEqual(700);
    expect(l.cols.every((c) => c.w >= PANEL_MIN)).toBe(true);
    l = fit(l, 500);
    expect(shape(l)).toEqual(["task:A | run:r1"]);
    // It never splits again by itself.
    expect(fit(l, 2000)).toBe(l);
  });

  test("ui_rules_resizing_trades_width_with_the_neighbour_and_height_within_the_column", () => {
    let l = openFromMain(EMPTY, task("A"), {}, wide);
    l = openFromMain(l, runOf("r1"), {}, wide);
    const [a, b] = l.cols.map((c) => c.w);
    l = resizeColumn(l, 1, (b ?? 0) + 50, wide);
    expect(l.cols.map((c) => c.w)).toEqual([(a ?? 0) - 50, (b ?? 0) + 50]);
    l = resizeColumn(l, 1, 10_000, wide);
    expect(l.cols[0]?.w).toBe(PANEL_MIN);
    // The first column trades with the centre, never past its room.
    l = resizeColumn(l, 0, 10_000, wide);
    expect(l.cols.reduce((n, c) => n + c.w, 0)).toBe(wide);
    l = fit(l, 500);
    l = resizeRows(l, 0, 1, 50, 800);
    const [top, bottom] = l.cols[0]?.panels.map((p) => p.h) ?? [];
    expect((top ?? 0) / ((top ?? 0) + (bottom ?? 0))).toBeCloseTo(ROW_MIN / 800);
  });

  test("ui_rules_a_dragged_panel_lands_as_a_column_or_above_or_below_another", () => {
    let l = openFromMain(EMPTY, task("A"), {}, wide);
    l = openFromMain(l, runOf("r1"), {}, wide);
    const [t, r] = panelsOf(l).map((p) => p.id);
    l = movePanel(l, r ?? 0, { kind: "stack", panel: t ?? 0, above: false }, wide);
    expect(shape(l)).toEqual(["task:A | run:r1"]);
    l = movePanel(l, r ?? 0, { kind: "stack", panel: t ?? 0, above: true }, wide);
    expect(shape(l)).toEqual(["run:r1 | task:A"]);
    // Out of the stack into a column of its own, left of the task.
    l = movePanel(l, r ?? 0, { kind: "col", at: 0 }, wide);
    expect(shape(l)).toEqual(["run:r1", "task:A"]);
    expect(l.cols[0]?.w).toBeGreaterThanOrEqual(PANEL_MIN);
  });

  test("ui_rules_the_run_button_closes_what_shows_the_run", () => {
    let l = openFromMain(EMPTY, task("A"), {}, wide);
    l = openInside(l, panelsOf(l)[0]?.id ?? 0, runOf("r1"), {}, wide);
    expect(shownAnywhere(l, runOf("r1"))).toBe(true);
    l = closeRef(l, runOf("r1"));
    expect(shape(l)).toEqual(["task:A"]);
    l = openFromMain(l, runOf("r2"), {}, wide);
    l = closeRef(l, runOf("r2"));
    expect(shape(l)).toEqual(["task:A"]);
  });

  test("run_feed_a_file_window_is_one_per_file_and_window_of_changes", () => {
    const plan = { run: "r1", path: "docs/plans/a b.md", since: { node: "plan:gate", attempt: 2 } };
    expect(fileRefOf(fileWinId(plan))).toEqual(plan);
    expect(fileRefOf(fileWinId({ run: "r1", path: "/attachment:plan.md@3" }))).toEqual({
      run: "r1",
      path: "/attachment:plan.md@3",
    });
    expect(fileRefOf("r1")).toBeUndefined();
    let l = openFromMain(EMPTY, file(plan), {}, wide);
    l = openFromMain(l, file(plan), {}, wide);
    expect(panelsOf(l)).toHaveLength(1);
    expect(fileName(plan.path)).toBe("a b.md");
    expect(fileName("/attachment:plan.md@3")).toBe("plan.md");
  });

  test("run_feed_the_feed_opens_its_run_panel_only_where_the_centre_keeps_room", () => {
    expect(roomForPanel(EMPTY, CENTER_ROOM + PANEL_MIN)).toBe(true);
    expect(roomForPanel(EMPTY, CENTER_ROOM + PANEL_MIN - 1)).toBe(false);
    // There are panels already: the run panel takes it.
    expect(roomForPanel(openFromMain(EMPTY, task("T-1"), {}, wide), 600)).toBe(true);
  });
});

describe("the task window", () => {
  test("run_feed_the_task_window_opens_the_latest_run_and_folds_the_earlier_ones", () => {
    const sessions = [run("r1", 1, "canceled"), run("r2", 2, "failed"), run("r3", 3, "canceled")];
    const got = taskRunsOf(["r1", "r2", "r3", "r4"], sessions);
    expect(got.latest).toBe("r4");
    expect(got.earlier).toEqual(["r3", "r2", "r1"]);
    expect(got.ended).toBe("canceled, failed");
    expect(taskRunsOf([], sessions)).toEqual({ latest: undefined, earlier: [], ended: "" });
    expect(taskRunsOf(["r1", "r9"], [run("r1", 1, "done")]).ended).toBe("completed");
  });

  test("run_feed_comments_kodel_wrote_for_a_run_are_system_lines_not_someone", () => {
    expect(systemCommentOf({ text: "started by run r_0mx" })).toBe("Run started");
    expect(systemCommentOf({ text: "restarted by run r_0mx" })).toBe("Run restarted");
    expect(systemCommentOf({ text: "run r_0mx canceled" })).toBe("Run canceled");
    expect(systemCommentOf({ text: "done: run r_0mx completed" })).toBe("Run completed, task done");
    // A person's words, even the same ones, stay theirs.
    expect(systemCommentOf({ text: "run r_0mx canceled", by: "anna" })).toBeUndefined();
    expect(systemCommentOf({ text: "Looks good, ship it" })).toBeUndefined();
  });
});

describe("the readiness screen", () => {
  const view = (states: ReadinessState[]): NodeReadiness => ({
    ready: !states.includes("problem"),
    checked_at: 0,
    groups: [
      {
        title: "Engines",
        items: states.map((state, i) => ({ id: `i${i}`, label: `i${i}`, state })),
      },
    ],
  });

  test("server_node_readiness_summary_counts_problems_and_what_is_not_known", () => {
    expect(readinessSummary(view(["ok", "off"]))).toEqual({ ready: true, text: "Ready" });
    expect(readinessSummary(view(["ok", "unknown", "unknown"]))).toEqual({
      ready: true,
      text: "Ready · 2 not known",
    });
    expect(readinessSummary(view(["problem", "unknown"]))).toEqual({
      ready: false,
      text: "1 problem to fix",
    });
    expect(readinessSummary(view(["problem", "problem"])).text).toBe("2 problems to fix");
  });
});

describe("the work of the left column", () => {
  test("e2e_left_4_a_tracker_task_run_is_listed_by_its_tasks_title", () => {
    const gh = {
      project: "shop",
      run: { ...run("r1", 1), title: "percent-coupons-lose-a-cent-on-multi-lin", taskKey: "GH-2" },
    };
    const local = {
      project: "shop",
      run: { ...run("r2", 2), title: "Fix the login", taskKey: "TASK-1" },
    };
    expect(slugTaskProjects([gh, local])).toEqual(["shop"]);
    expect(slugTaskProjects([local])).toEqual([]);
    const tasks = new Map([
      ["shop", [{ key: "GH-2", title: "Percent coupons lose a cent on multi-line orders" }]],
    ]);
    expect(workTitle(gh, tasks)).toBe("Percent coupons lose a cent on multi-line orders");
    expect(workTitle(local, tasks)).toBe("Fix the login");
    // Tasks not read yet: the run's own title.
    expect(workTitle(gh, new Map())).toBe("percent-coupons-lose-a-cent-on-multi-lin");
  });
});

describe("the open row of the left column", () => {
  test("e2e_left_11_no_row_is_open_on_a_projects_settings", () => {
    expect(leftCurrentOf({ kind: "settings", project: "shop" })).toBeUndefined();
    expect(leftCurrentOf({ kind: "readiness" })).toBeUndefined();
    expect(leftCurrentOf({ kind: "manager", id: "m1" })).toBe("m1");
    expect(leftCurrentOf({ kind: "worker", project: "shop", wid: "w1" })).toBe("shop/w1");
  });

  test("e2e_left_11_the_open_row_is_drawn_apart_from_the_hovered_one", async () => {
    const css = await Bun.file(new URL("../../ui/src/app.css", import.meta.url)).text();
    expect(css).not.toMatch(/\.ws-sess:hover,\s*\.ws-sess\[aria-current="true"\]/);
    expect(css).toMatch(/\.ws-sess\[aria-current="true"\] \{[^}]*box-shadow/);
  });
});

describe("the node's readiness while it is checked", () => {
  test("e2e_left_10_the_wait_is_counted_and_has_an_end_with_a_reason", () => {
    expect(checkingText(500)).toBe("Checking the engines, git and the projects on the node…");
    expect(checkingText(7_400)).toContain("7 s.");
    expect(checkingText(20_000)).toContain("slow to answer");
    expect(READINESS_GIVE_UP_MS).toBeLessThan(60_000);
    expect(gaveUpText(45_000)).toContain("in 45 s");
    expect(gaveUpText()).toContain("kodel daemon check");
  });
});

describe("the node's readiness group by group", () => {
  test("e2e_left_10_groups_show_as_they_come_in_each_with_its_own_wait_and_end", () => {
    const engines = {
      title: "Engines",
      items: [{ id: "engine:claude", label: "claude", state: "ok" as const }],
    };
    const app = {
      title: "app",
      project: "app",
      items: [{ id: "repo:app", label: "git", state: "problem" as const }],
    };
    const checking: GroupSlot = { key: "app", title: "app", state: "checking", from: 0 };
    expect(slotsSummary(slotsOf([engines], [checking]))).toEqual({
      ready: false,
      text: "Checking · 1 of 2 in",
    });
    expect(
      slotsSummary(slotsOf([engines], [{ key: "app", title: "app", state: "done", group: app }])),
    ).toEqual({
      ready: false,
      text: "1 problem to fix",
    });
    const failed: GroupSlot = {
      key: "app",
      title: "app",
      state: "failed",
      message: groupGaveUpText("Project app"),
    };
    expect(slotsSummary(slotsOf([engines], [failed]))?.text).toBe("1 not answered");
    expect(groupGaveUpText("Project app")).toContain("did not answer in 45 s");
    expect(groupCheckingText(1_000)).toBe("Checking…");
    expect(groupCheckingText(20_000)).toBe("Checking… 20 s: git or an engine is slow to answer");
  });
});
