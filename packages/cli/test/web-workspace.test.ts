import { describe, expect, test } from "bun:test";
import type { NodeReadiness, ReadinessState, Session } from "@kodel-ai/node-client";
import { readinessSummary } from "@kodel-ai/ui/readiness-model";
import {
  closeWindow,
  dotOf,
  hashOf,
  leftColumnOf,
  OPEN_WINDOWS,
  openWindow,
  projectOfRun,
  targetOf,
  taskHash,
  toggleWindow,
  type Win,
  type WsRoute,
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
    expect(targetOf("")).toEqual({ route: { kind: "home" } });
    expect(targetOf("#/pipelines")).toEqual({ route: { kind: "home" } });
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

  test("ws_left_column_has_managers_and_the_sessions_by_hand_by_project_not_runs", () => {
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
      sessions: [{ project: "notes", workers: [worker("w3", 30)] }],
    });
    expect(leftColumnOf(null, new Map(), { all: true })).toEqual({ managers: [], sessions: [] });
  });

  test("ws_a_run_is_found_in_its_project", () => {
    expect(projectOfRun(runs, "c")).toBe("notes");
    expect(projectOfRun(runs, "nope")).toBeUndefined();
  });

  test("ws_the_dot_says_what_the_session_asks", () => {
    const dots = (["waiting", "failed", "unreadable", "running", "done", "canceled"] as const).map(
      (s) => dotOf(run("x", 0, s)),
    );
    expect(dots).toEqual(["wait", "fail", "fail", "run", "done", "done"]);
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
