/**
 * The queue at the host (phase 1 of the host/executor split): the executor's `max_agents`, a project's cap, the free
 * places by turns between projects, the starts by hand, and the two points (admission and work source).
 */
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import {
  DEFAULT_AGENT_LIMITS,
  DEFAULT_MAX_AGENTS,
  maxAgentsOf,
  parseProjectSettings,
  parseRegistry,
  projectSettingsText,
  registryText,
} from "../src/node";
import { allotSlots, HostQueue } from "../src/schedule/slots";
import {
  type AdmissionPoint,
  matchesRule,
  personApproval,
  planServe,
  type ServeInput,
  type ServeTaskView,
} from "../src/serve";

describe("ph1exec the places of the executor, by turns", () => {
  test("ph1exec_free_places_go_one_at_a_time_by_turns", () => {
    const demands = [
      { project: "a", wanted: 5 },
      { project: "b", wanted: 1 },
      { project: "c", wanted: 2 },
    ];
    expect(Object.fromEntries(allotSlots({ free: 4, demands }))).toEqual({ a: 2, b: 1, c: 1 });
    // The turn starts after the project served last.
    expect(Object.fromEntries(allotSlots({ free: 1, demands, after: "a" }))).toEqual({
      a: 0,
      b: 1,
      c: 0,
    });
    expect(Object.fromEntries(allotSlots({ free: 2, demands, after: "c" }))).toEqual({
      a: 1,
      b: 1,
      c: 0,
    });
    // No more than wanted, and nothing from nothing.
    expect(Object.fromEntries(allotSlots({ free: 10, demands }))).toEqual({ a: 5, b: 1, c: 2 });
    expect(Object.fromEntries(allotSlots({ free: 0, demands }))).toEqual({ a: 0, b: 0, c: 0 });
  });

  test("ph1exec_the_executor_limit_holds_over_every_project", () => {
    const queue = new HostQueue(() => 3);
    expect(queue.report("a", { working: 2, wanted: 5 })).toMatchObject({ granted: 1, max: 3 });
    // The place given to a counts until a's `working` grows by it.
    expect(queue.report("b", { working: 0, wanted: 2 })).toMatchObject({
      granted: 0,
      short: "max_agents",
    });
    expect(queue.load()).toEqual({ max_agents: 3, working: 3, projects: { a: 3, b: 0 } });
    // a's agent reached a gate while the place it was given may still be starting: that place stays a's, so one
    // place is free, and it is b's turn.
    expect(queue.report("a", { working: 1, wanted: 5 })).toMatchObject({
      granted: 0,
      short: "turn",
    });
    expect(queue.report("b", { working: 0, wanted: 2 })).toMatchObject({ granted: 1, max: 1 });
    // a's agent started: a's `working` grows by it and the place is counted once.
    expect(queue.report("a", { working: 2, wanted: 5 })).toMatchObject({
      granted: 0,
      short: "max_agents",
    });
    expect(queue.load()).toEqual({ max_agents: 3, working: 3, projects: { a: 2, b: 1 } });
  });

  test("ph1exec_a_place_given_and_never_started_is_free_after_a_few_looks", () => {
    const queue = new HostQueue(() => 1);
    expect(queue.report("a", { working: 0, wanted: 1 }).granted).toBe(1);
    // The start failed: a reports nothing at work, and the place stays taken for a few looks...
    queue.look();
    expect(queue.report("a", { working: 0, wanted: 1 }).granted).toBe(0);
    expect(queue.report("b", { working: 0, wanted: 1 }).granted).toBe(0);
    // ...then it is free again.
    for (let i = 0; i < 3; i += 1) queue.look();
    expect(queue.report("b", { working: 0, wanted: 1 }).granted).toBe(1);
  });

  test("ph1exec_one_project_cannot_take_every_place", () => {
    // Two projects the host serves, four places. The first report gives nothing while the other's wants are not
    // known; from then on the places go by turns, whichever reports first.
    const queue = new HostQueue(() => 4);
    queue.expect(["big", "small"]);
    queue.look();
    expect(queue.report("big", { working: 0, wanted: 10 })).toMatchObject({ granted: 0 });
    expect(queue.report("small", { working: 0, wanted: 2 }).granted).toBe(2);
    queue.look();
    expect(queue.report("big", { working: 0, wanted: 10 }).granted).toBe(2);
    expect(queue.load().working).toBe(4);
    // A project that never reports holds the others back for a few looks only.
    const lone = new HostQueue(() => 4);
    lone.expect(["a", "silent"]);
    lone.look();
    expect(lone.report("a", { working: 0, wanted: 1 }).granted).toBe(0);
    for (let i = 0; i < 3; i += 1) lone.look();
    expect(lone.report("a", { working: 0, wanted: 1 }).granted).toBe(1);
  });

  test("ph1exec_a_project_cap_holds_under_the_executor_limit", () => {
    const queue = new HostQueue(() => 10);
    expect(queue.report("web", { working: 2, wanted: 5, cap: 3 })).toMatchObject({
      granted: 1,
      max: 3,
      short: "cap",
    });
    // Over its cap (a person's start, a lowered cap): nothing more, and nothing is taken away.
    expect(queue.report("web", { working: 4, wanted: 1, cap: 3 })).toMatchObject({
      granted: 0,
      max: 4,
    });
  });

  test("ph1exec_a_start_by_hand_takes_a_place_and_never_waits", () => {
    const queue = new HostQueue(() => 2);
    expect(queue.report("a", { working: 1, wanted: 0 }).granted).toBe(0);
    // A person's start goes ahead whatever the queue says; it is counted at once, past the limit too.
    queue.claim("b");
    queue.claim("b");
    expect(queue.othersWorking("a")).toBe(2);
    expect(queue.load().working).toBe(3);
    expect(queue.report("a", { working: 1, wanted: 1 }).granted).toBe(0);
  });

  test("ph1exec_a_project_that_stops_reporting_frees_its_places", () => {
    const queue = new HostQueue(() => 2);
    queue.report("hung", { working: 2, wanted: 0 });
    expect(queue.report("b", { working: 0, wanted: 1 }).granted).toBe(0);
    for (let i = 0; i < 4; i += 1) queue.look();
    expect(queue.report("b", { working: 0, wanted: 1 }).granted).toBe(1);
    queue.report("gone", { working: 1, wanted: 0 });
    queue.forget("gone");
    expect(queue.load().projects.gone).toBeUndefined();
  });
});

describe("ph1exec the limits live at the host", () => {
  test("ph1exec_project_settings_keep_the_agent_limits", () => {
    expect(parseProjectSettings(undefined).agents).toEqual(DEFAULT_AGENT_LIMITS);
    const read = parseProjectSettings({
      version: 3,
      agents: { max: 3, max_runs: 4, max_parallel: 2 },
    });
    expect(read.agents).toEqual({ max: 3, max_runs: 4, max_parallel: 2 });
    expect(parseProjectSettings(parse(projectSettingsText(read))).agents).toEqual(read.agents);
    // Defaults are not written.
    expect(projectSettingsText(parseProjectSettings({ version: 3 }))).not.toContain("agents");
    for (const agents of [{ max: 0 }, { max_runs: 65 }, { max_parallel: 1.5 }, { cap: 2 }]) {
      expect(() => parseProjectSettings({ version: 3, agents })).toThrow(/agents/);
    }
  });

  test("ph1exec_registry_keeps_the_executor_limit", () => {
    const none = parseRegistry({ version: 3, projects: [] });
    expect(maxAgentsOf(none)).toBe(DEFAULT_MAX_AGENTS);
    expect(registryText(none)).not.toContain("executor");
    const set = parseRegistry({ version: 3, executor: { max_agents: 8 }, projects: [] });
    expect(maxAgentsOf(set)).toBe(8);
    expect(maxAgentsOf(parseRegistry(JSON.parse(JSON.stringify(set))))).toBe(8);
    expect(registryText(set)).toContain("max_agents: 8");
    expect(() => parseRegistry({ version: 3, executor: { max_agents: 0 }, projects: [] })).toThrow(
      /executor\.max_agents/,
    );
    expect(() => parseRegistry({ version: 3, executor: { slots: 2 }, projects: [] })).toThrow(
      /executor\.slots/,
    );
  });
});

describe("ph1exec the admission point", () => {
  const task = (over: Partial<ServeTaskView> = {}): ServeTaskView => ({
    key: "TASK-A",
    title: "A",
    status: "todo",
    state: "todo",
    started_runs: 0,
    ...over,
  });

  test("ph1exec_today_the_person_approves", () => {
    expect(personApproval.admits(task(), "required")).toBe(true);
    expect(personApproval.admits(task({ needs_approval: true }), "required")).toBe(false);
    expect(personApproval.admits(task({ needs_approval: true }), undefined)).toBe(false);
    expect(personApproval.admits(task({ needs_approval: true }), "any")).toBe(true);
  });

  test("ph1exec_another_admission_stands_in_without_the_plan_changing", () => {
    const nobody: AdmissionPoint = { name: "nobody", admits: () => false };
    expect(matchesRule(task(), { approval: "required" })).toBe(true);
    expect(matchesRule(task(), { approval: "required" }, nobody)).toBe(false);
    const input: ServeInput = {
      now: 1_000_000,
      rules: {
        max_workers: 4,
        max_runs: 4,
        stalled_after_s: 1800,
        start: [{ pipeline: "dev", match: { approval: "required" } }],
      },
      runs: [],
      memory: { attempts: {}, mine: [], dead_in_a_row: 0, logged: [], unlaunched: [] },
      unreadable: [],
      quietFrom: 0,
      tasks: { list: [task()], complete: true, priorities: [] },
      environment: { ok: true },
    };
    expect(planServe(input).actions.filter((a) => a.kind === "start")).toHaveLength(1);
    expect(
      planServe({ ...input, admission: nobody }).actions.filter((a) => a.kind === "start"),
    ).toHaveLength(0);
  });
});
