import { describe, expect, test } from "bun:test";
import type { Session } from "@kodel-ai/node-client";
import {
  closeWindow,
  dotOf,
  hashOf,
  historyOf,
  historyWithManagers,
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
      { kind: "onboarding" },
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

  test("ws_history_is_every_project_newest_first", () => {
    expect(historyOf(runs, { all: true }).map((i) => [i.project, i.session.id])).toEqual([
      ["etude", "b"],
      ["notes", "c"],
      ["etude", "a"],
    ]);
  });

  test("ws_history_of_one_project", () => {
    expect(historyOf(runs, { all: false, project: "notes" }).map((i) => i.session.id)).toEqual([
      "c",
    ]);
    expect(historyOf(runs, { all: false, project: "gone" })).toEqual([]);
  });

  test("ws_history_has_the_managers_of_the_node_by_time_and_not_under_a_project", () => {
    const manager = {
      id: "km-1",
      name: "km-1",
      mode: "sdk" as const,
      state: "running" as const,
      capabilities: {} as never,
      title: "What waits?",
      started_at: 1,
      last_at: 25,
    };
    const all = historyWithManagers(historyOf(runs, { all: true }), [manager], { all: true });
    expect(
      all.map((i) =>
        i.kind === "manager" ? i.manager.id : i.kind === "run" ? i.session.id : i.worker.wid,
      ),
    ).toEqual(["b", "km-1", "c", "a"]);
    const one = historyWithManagers(historyOf(runs, { all: false, project: "etude" }), [manager], {
      all: false,
      project: "etude",
    });
    expect(one.map((i) => i.kind)).toEqual(["run", "run"]);
    expect(historyWithManagers([], null, { all: true })).toEqual([]);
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
