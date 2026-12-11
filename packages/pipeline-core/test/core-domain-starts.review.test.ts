/**
 * What the node starts on its own: the host's queue of places (`HostQueue`), the autostart of a task source where the
 * plan and the task service read it, and a hold of the queue, which stops the starts and nothing else.
 */
import { describe, expect, test } from "bun:test";
import { type JournalRecord, TASK_CONTRACT, type TaskAdapter } from "../src";
import { HostQueue, SLOT_REPORT_LOOKS } from "../src/schedule/slots";
import {
  decisionOf,
  planServe,
  type ServeAction,
  type ServeInput,
  type ServeRunView,
  type ServeTaskView,
} from "../src/serve";
import { TaskService } from "../src/task-service";

describe("review the host's queue never goes over the executor's limit", () => {
  test("review_host_queue_a_project_report_counts_others_pending_places", () => {
    const queue = new HostQueue(() => 2);
    expect(queue.report("a", { working: 0, wanted: 2 }).granted).toBe(2);
    // The places handed to `a` are taken until `a` reports them as working.
    expect(queue.report("b", { working: 0, wanted: 2 }).granted).toBe(0);
    expect(queue.load().working).toBe(2);
  });

  test("review_host_queue_a_project_cap_counts_its_working_agents", () => {
    const queue = new HostQueue(() => 10);
    const grant = queue.report("a", { working: 2, wanted: 5, cap: 3 });
    expect(grant).toMatchObject({ granted: 1, max: 3, short: "cap" });
  });

  test("review_host_queue_waits_for_every_expected_project_then_gives_places", () => {
    const queue = new HostQueue(() => 2);
    queue.expect(["a", "b"]);
    expect(queue.report("a", { working: 0, wanted: 2 })).toMatchObject({
      granted: 0,
      short: "turn",
    });
    // Once both reported, places go by turns: `b` reported last and gets one, `a` the other.
    expect(queue.report("b", { working: 0, wanted: 2 }).granted).toBe(1);
    expect(queue.report("a", { working: 0, wanted: 2 }).granted).toBe(1);
    expect(queue.load().working).toBe(2);
  });

  test("review_host_queue_a_silent_expected_project_holds_nobody_back_for_long", () => {
    // Up to SLOT_REPORT_LOOKS looks the queue still waits for the silent project...
    const early = new HostQueue(() => 1);
    early.expect(["a", "silent"]);
    for (let i = 0; i < SLOT_REPORT_LOOKS; i += 1) early.look();
    expect(early.report("a", { working: 0, wanted: 1 })).toMatchObject({
      granted: 0,
      short: "turn",
    });
    // ...one look more and it stops holding the others back.
    const queue = new HostQueue(() => 1);
    queue.expect(["a", "silent"]);
    for (let i = 0; i <= SLOT_REPORT_LOOKS; i += 1) queue.look();
    expect(queue.report("a", { working: 0, wanted: 1 }).granted).toBe(1);
  });

  test("review_host_queue_negative_wants_give_nothing", () => {
    const queue = new HostQueue(() => 3);
    expect(queue.report("a", { working: 0, wanted: -4 })).toMatchObject({ granted: 0, max: 0 });
  });

  // Bug (review 2026-12-11): a second report before the granted agents count as working erases the pending places, so the limit is exceeded; enable with the fix
  test.skip("review_host_queue_a_repeated_report_does_not_hand_out_the_same_places_twice", () => {
    const queue = new HostQueue(() => 2);
    expect(queue.report("a", { working: 0, wanted: 2 }).granted).toBe(2);
    // The two agents are still starting: the next cycle reports none working yet.
    expect(queue.report("a", { working: 0, wanted: 2 }).granted).toBe(0);
  });

  // Bug (review 2026-12-11): a project's report erases a start by hand (`claim`) not yet in its `working`, and another project takes that place; enable with the fix
  test.skip("review_host_queue_a_claim_survives_the_claiming_project_report", () => {
    const queue = new HostQueue(() => 1);
    queue.claim("b");
    queue.report("b", { working: 0, wanted: 0 });
    expect(queue.report("a", { working: 0, wanted: 1 }).granted).toBe(0);
  });
});

const task = (key: string, over: Partial<ServeTaskView> = {}): ServeTaskView => ({
  key,
  title: key,
  status: "todo",
  state: "todo",
  started_runs: 0,
  ...over,
});

const input = (over: Partial<ServeInput> = {}): ServeInput => ({
  now: 10_000_000,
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
  tasks: { list: [], complete: true, priorities: ["high", "normal", "low"] },
  environment: { ok: true },
  ...over,
});

const of = <K extends ServeAction["kind"]>(actions: ServeAction[], kind: K) =>
  actions.filter((a): a is Extract<ServeAction, { kind: K }> => a.kind === kind);
const started = (i: ServeInput): string[] =>
  of(planServe(i).actions, "start").map((a) => a.taskKey);

/** A run whose person decided at its gate after its worker exited there: the plan resumes it. */
const decided = (runId: string): ServeRunView => {
  const journal = [
    { event: "run_started" },
    { event: "node_entered", node: "plan" },
    { event: "gate_waiting", node: "g" },
    { event: "gate_decided", node: "g", decision: "approved", ts: 5_000 },
  ].map((l, i) => ({
    v: 2,
    seq: i + 1,
    ts: 1_000 + (i + 1) * 1_000,
    ...l,
  })) as unknown as JournalRecord[];
  return {
    runId,
    status: "running",
    canNote: true,
    waitsForPerson: false,
    noted: [],
    taskKey: `T-${runId}`,
    marks: decisionOf(journal),
    worker: {
      id: `a_${runId}`,
      name: `kw-${runId}`,
      state: "exited",
      label: "exited (0)",
      started: 0,
      since: 4_500,
      sessionId: "s-1",
      resumed: [],
      resumes: 0,
    },
  };
};

describe("review a hold stops only the starts", () => {
  test("review_hold_keeps_the_queue_and_the_resumes_and_starts_nothing", () => {
    const tasks = { list: [task("T-1"), task("T-2")], complete: true, priorities: ["normal"] };
    const free = planServe(input({ runs: [decided("r_old")], tasks }));
    expect(of(free.actions, "resume").map((a) => a.runId)).toEqual(["r_old"]);
    expect(of(free.actions, "start").map((a) => a.taskKey)).toEqual(["T-1", "T-2"]);

    const held = planServe(
      input({ runs: [decided("r_old")], tasks, hold: "the person paused the queue" }),
    );
    expect(of(held.actions, "start")).toEqual([]);
    // A decision the person already made still goes on: the hold is about new work.
    expect(of(held.actions, "resume").map((a) => a.runId)).toEqual(["r_old"]);
    // The queue is still worked out, so the window shows what would start.
    expect(held.queues.starts.map((q) => q.key)).toEqual(["T-1", "T-2"]);
  });
});

/** A source of a kind that answers nothing: the service's policies are read without calling it. */
const adapter = (kind: string): TaskAdapter => {
  const refuse = async (): Promise<never> => {
    throw new Error("not called");
  };
  return {
    contract: TASK_CONTRACT,
    kind,
    capabilities: {
      subtasks: false,
      runs: "none",
      comment: "none",
      fields: false,
      priority: false,
      types: false,
    },
    resolveKey: refuse,
    schema: refuse,
    create: refuse,
    get: refuse,
    list: refuse,
    update: refuse,
  };
};

describe("review autostart of a source", () => {
  test("review_autostart_condition_reads_the_source_of_each_task", () => {
    const list = [
      task("GH-1", { source: "github", labels: ["Kodel"] }),
      task("GH-2", { source: "github", labels: ["other"] }),
      task("KDL-1", { source: "local" }),
    ];
    const policy = { github: { labels: ["kodel"], match: "any" as const }, local: "off" as const };
    expect(
      started(input({ tasks: { list, complete: true, priorities: [] }, autostart: policy })),
    ).toEqual(["GH-1"]);
  });

  // Bug (review 2026-12-11): a source missing from the node's autostart map starts every task ("all") instead of its default; enable with the fix
  test.skip("review_autostart_a_tracker_missing_from_the_map_starts_nothing", () => {
    const list = [task("GH-1", { source: "github" }), task("KDL-1", { source: "local" })];
    expect(
      started(
        input({ tasks: { list, complete: true, priorities: [] }, autostart: { local: "all" } }),
      ),
    ).toEqual(["KDL-1"]);
  });

  // Bug (review 2026-12-11): TaskService answers "all" for a tracker source with no autostart instead of defaultAutostart(kind); enable with the fix
  test.skip("review_autostart_task_service_defaults_a_tracker_to_off", () => {
    const service = new TaskService([
      { name: "local", adapter: adapter("local") },
      { name: "github", adapter: adapter("plugin:github") },
    ]);
    expect(service.autostartOf("github")).toBe("off");
    expect(service.sourceInfo().find((s) => s.name === "github")?.autostart).toBe("off");
  });

  test("review_autostart_task_service_keeps_a_policy_it_was_given", () => {
    const service = new TaskService([
      { name: "local", adapter: adapter("local"), autostart: "off" },
    ]);
    expect(service.autostartOf("local")).toBe("off");
    expect(service.autostartOf("nope")).toBeUndefined();
  });
});
