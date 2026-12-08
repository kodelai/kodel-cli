import { describe, expect, test } from "bun:test";
import type { NodeReadiness, ReadinessState, Session } from "@kodel-ai/node-client";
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
  CENTER_ROOM,
  closeWindow,
  dotOf,
  fileName,
  fileRefOf,
  fileWinId,
  flipWindow,
  hashOf,
  leftColumnOf,
  leftCurrentOf,
  OPEN_WINDOWS,
  openWindow,
  projectOfRun,
  roomForWindow,
  slugTaskProjects,
  systemCommentOf,
  targetOf,
  taskHash,
  taskRunsOf,
  toggleWindow,
  type Win,
  type WsRoute,
  windowState,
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

describe("ws the windows of the right column", () => {
  const task = (id: string) => ({ kind: "task" as const, id });
  const ids = (wins: Win[]) => wins.map((w) => `${w.id}${w.folded ? "-" : ""}`);

  test("ws_a_window_opens_on_top_and_never_twice", () => {
    let wins = openWindow([], task("A"));
    wins = openWindow(wins, task("B"));
    expect(ids(wins)).toEqual(["B", "A"]);
    wins = openWindow(wins, task("A"));
    expect(ids(wins)).toEqual(["A", "B"]);
  });

  test("ws_tasks_of_two_projects_with_one_key_are_two_windows", () => {
    let wins = openWindow([], { kind: "task", id: "T-1", project: "a" });
    wins = openWindow(wins, { kind: "task", id: "T-1", project: "b" });
    expect(wins.map((w) => w.project)).toEqual(["b", "a"]);
    wins = closeWindow(wins, { kind: "task", id: "T-1", project: "a" });
    expect(wins.map((w) => w.project)).toEqual(["b"]);
  });

  test("ws_older_windows_fold_past_the_open_limit", () => {
    let wins: Win[] = [];
    for (const id of ["1", "2", "3", "4", "5"]) wins = openWindow(wins, task(id));
    expect(OPEN_WINDOWS).toBe(4);
    expect(ids(wins)).toEqual(["5", "4", "3", "2", "1-"]);
  });

  test("ws_fold_unfold_and_close", () => {
    let wins = openWindow(openWindow([], task("A")), task("B"));
    wins = toggleWindow(wins, task("A"));
    expect(ids(wins)).toEqual(["B", "A-"]);
    wins = toggleWindow(wins, task("A"));
    expect(ids(wins)).toEqual(["A", "B"]);
    wins = closeWindow(wins, task("A"));
    expect(ids(wins)).toEqual(["B"]);
    expect(ids(toggleWindow(wins, task("nope")))).toEqual(["B"]);
  });

  const runWin = (id: string, project = "etude") => ({ kind: "run" as const, id, project });

  test("run_feed_a_run_and_a_task_are_windows_of_one_column_and_a_run_opens_once", () => {
    let wins = openWindow([], task("T-1"));
    wins = openWindow(wins, runWin("r1"));
    expect(wins.map((w) => `${w.kind}:${w.id}`)).toEqual(["run:r1", "task:T-1"]);
    wins = openWindow(wins, runWin("r1"));
    expect(wins.filter((w) => w.kind === "run")).toHaveLength(1);
    // A task and a run of the same id are two windows.
    wins = openWindow(wins, { kind: "task", id: "r1", project: "etude" });
    expect(wins).toHaveLength(3);
  });

  test("run_feed_the_run_button_opens_folds_and_closes_the_last_window", () => {
    let wins = flipWindow([], runWin("r1"));
    expect(windowState(wins, runWin("r1"))).toBe("open");
    // The only window closes, so the feed takes the width back.
    wins = flipWindow(wins, runWin("r1"));
    expect(wins).toEqual([]);
    // Beside another window it folds to its bar, and opens again.
    wins = flipWindow(openWindow([], task("T-1")), runWin("r1"));
    wins = flipWindow(wins, runWin("r1"));
    expect(windowState(wins, runWin("r1"))).toBe("folded");
    wins = flipWindow(wins, runWin("r1"));
    expect(windowState(wins, runWin("r1"))).toBe("open");
    expect(windowState(wins, runWin("r1", "other"))).toBe("closed");
  });

  test("run_feed_a_file_window_is_one_per_file_and_window_of_changes", () => {
    const plan = { run: "r1", path: "docs/plans/a b.md", since: { node: "plan:gate", attempt: 2 } };
    const id = fileWinId(plan);
    expect(fileRefOf(id)).toEqual(plan);
    expect(fileRefOf(fileWinId({ run: "r1", path: "/attachment:plan.md@3" }))).toEqual({
      run: "r1",
      path: "/attachment:plan.md@3",
    });
    expect(fileRefOf("r1")).toBeUndefined();
    const file = (f: typeof plan | { run: string; path: string }) => ({
      kind: "file" as const,
      id: fileWinId(f),
      project: "etude",
    });
    let wins = openWindow([], runWin("r1"));
    wins = openWindow(wins, file(plan));
    // The same file again comes to the top instead of opening twice; over another window of changes it is another.
    wins = openWindow(wins, task("T-1"));
    wins = openWindow(wins, file(plan));
    expect(wins.map((w) => w.kind)).toEqual(["file", "task", "run"]);
    wins = openWindow(wins, file({ run: "r1", path: plan.path }));
    expect(wins.filter((w) => w.kind === "file")).toHaveLength(2);
    expect(fileName(plan.path)).toBe("a b.md");
    expect(fileName("/attachment:plan.md@3")).toBe("plan.md");
  });

  test("run_feed_the_feed_opens_its_run_window_only_where_the_centre_keeps_room", () => {
    const widths = { left: 256, right: 380 };
    expect(roomForWindow([], 256 + 380 + CENTER_ROOM, widths)).toBe(true);
    expect(roomForWindow([], 256 + 380 + CENTER_ROOM - 1, widths)).toBe(false);
    // The column is there already: the window stacks with the others.
    expect(roomForWindow(openWindow([], task("T-1")), 800, widths)).toBe(true);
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
