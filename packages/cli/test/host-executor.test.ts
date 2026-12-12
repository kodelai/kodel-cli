/**
 * The host and the executor inside the node (phase 1 of their split): every start and stop of an agent goes through
 * the executor, a start by hand takes a place in the host's queue at once, the node writes the executor's load in its
 * record, and a start by hand is held to the executor's `max_agents` and the project's cap (it says `full`, `force`
 * goes past).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  NodeRecordHandle,
  ServeCycleResult,
  ServeDaemon,
  ServeRecordHandle,
} from "@kodel-ai/local";
import { HostQueue } from "@kodel-ai/pipeline-core";
import type { ExecutorEvent, RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { ServeTaskView } from "@kodel-ai/pipeline-core/serve";
import { liveHandSessions, type ManualLimits, runPlaces } from "../src/host-limits";
import { warningOf } from "../src/manual-start";
import { createNodeDaemon } from "../src/node/daemon";
import { InProcessExecutor } from "../src/node/executor";
import type { WorkerLauncher } from "../src/worker-launcher";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-host-executor-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A launcher that only notes what it was asked; `fail` makes the next start throw. */
function fakeLauncher() {
  const calls: string[] = [];
  const state = { fail: false };
  const launcher = {
    preflight: async () => ({ ok: true }),
    start: async (input: { runId: string }) => {
      calls.push(`start ${input.runId}`);
      if (state.fail) throw new Error("no claude");
      return { name: `kw-${input.runId}` };
    },
    resume: async (input: { runId: string }) => {
      calls.push(`resume ${input.runId}`);
      return { name: `kw-${input.runId}-d1` };
    },
    startSession: async (input: { wid: string }) => {
      calls.push(`session ${input.wid}`);
      return { id: "s1", name: `kx-${input.wid}` };
    },
    statuses: async () => new Map(),
    progress: async () => ({}),
    logs: async () => "",
    stop: async (runId: string) => {
      calls.push(`stop ${runId}`);
    },
    finish: async (runId: string) => {
      calls.push(`finish ${runId}`);
    },
    attachable: async (runId: string) => ({ ok: true as const, id: `kw-${runId}` }),
  } as unknown as WorkerLauncher;
  return { launcher, calls, state };
}

describe("ph1exec the executor in the node's process", () => {
  test("ph1exec_every_start_and_stop_goes_through_the_executor", async () => {
    const queue = new HostQueue(() => 4);
    const executor = new InProcessExecutor({
      maxAgents: () => 4,
      engines: async () => ["claude"],
      queue,
      now: () => 7,
    });
    const events: ExecutorEvent[] = [];
    const unwatch = executor.events((event) => events.push(event));
    const { launcher, calls, state } = fakeLauncher();
    const facade = executor.launcherFor("app", launcher);

    // The daemon's start holds the place the queue gave it: no claim of its own.
    await facade.start({ runId: "r1", workdir: dir, title: "A" });
    expect(queue.load().working).toBe(0);
    // A person's start (it says who) and a session started by hand take a place at once.
    await facade.start({
      runId: "r2",
      workdir: dir,
      title: "B",
      startedBy: { by: "person", via: "web" },
    });
    await facade.startSession?.({ wid: "w12345678" } as never);
    expect(queue.load().projects).toEqual({ app: 2 });
    await facade.resume({ runId: "r1", workdir: dir, sessionId: "s", decision: {} as never });
    await facade.stop("r2", "web");
    await facade.finish("r1");
    expect(await facade.attachable("r1")).toEqual({ ok: true, id: "kw-r1" });
    expect(calls).toEqual([
      "start r1",
      "start r2",
      "session w12345678",
      "resume r1",
      "stop r2",
      "finish r1",
    ]);
    expect(events.map((e) => [e.kind, "agent" in e ? e.agent : e.runId])).toEqual([
      ["started", "kw-r1"],
      ["started", "kw-r2"],
      ["started", "kx-w12345678"],
      ["started", "kw-r1-d1"],
      ["stopped", "r2"],
      ["finished", "r1"],
    ]);

    // A start that fails is said, and the error is the launcher's.
    state.fail = true;
    await expect(facade.start({ runId: "r3", workdir: dir, title: "C" })).rejects.toThrow(
      "no claude",
    );
    expect(events.at(-1)).toMatchObject({ kind: "start_failed", runId: "r3" });
    unwatch();
    expect(await executor.capacity()).toEqual({ max_agents: 4, engines: ["claude"] });
    // A project the executor does not run agents of is refused, never started elsewhere.
    executor.unregister("app");
    await expect(
      executor.start({ kind: "run", project: "app", runId: "r4", workdir: dir, title: "D" }),
    ).rejects.toThrow("does not run agents of app");
  });

  test("ph1exec_the_node_writes_the_executor_load_and_forgets_a_project_taken_away", async () => {
    const queue = new HostQueue(() => 3);
    const records: { agents?: unknown; projects?: { id: string; working?: number }[] }[] = [];
    const registry: { entries: RegistryEntry[] } = {
      entries: [
        { id: "a", uuid: "0190a1b2-c3d4-7e5f-8a6b-00000000000a", path: "/code/a" },
        { id: "b", uuid: "0190a1b2-c3d4-7e5f-8a6b-00000000000b", path: "/code/b" },
      ],
    };
    const reported: string[] = [];
    const node = createNodeDaemon({
      platform: "darwin",
      now: () => 1_000,
      sleep: async () => undefined,
      readRegistry: async () => ({ projects: registry.entries, autostart: true }),
      exists: async () => true,
      stamp: async () => "s",
      queue,
      open: async (entry) => ({
        serveWith: () =>
          ({
            plan: async () => ({ config: "error", reason: "-" }),
            cycle: async (): Promise<ServeCycleResult> => {
              // b's config does not load: its cycle is idle and reports nothing.
              if (entry.id === "b") return { kind: "idle", reason: "the config does not load" };
              queue.report(entry.id, { working: 2, wanted: 0 });
              return { kind: "active" };
            },
            run: async () => ({ exit: 0 }),
            memory: () => ({
              attempts: {},
              mine: [],
              dead_in_a_row: 0,
              logged: [],
              unlaunched: [],
            }),
          }) as ServeDaemon,
        close: async () => undefined,
        // A project whose cycle is idle still tells what a person started there.
        report: async () => {
          reported.push(entry.id);
          queue.report(entry.id, { working: 1, wanted: 0 });
        },
      }),
      acquireServe: async () =>
        ({ release: async () => undefined }) as unknown as ServeRecordHandle,
      record: {
        write: async (update: (typeof records)[number]) => {
          records.push(update);
          return { ok: true };
        },
      } as unknown as NodeRecordHandle,
      log: () => undefined,
      audit: () => undefined,
    });
    await node.tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await node.tick();
    expect(reported).toContain("b");
    const last = records.at(-1);
    expect(last?.agents).toEqual({ max_agents: 3, working: 3 });
    expect(last?.projects?.map((p) => [p.id, p.working])).toEqual([
      ["a", 2],
      ["b", 1],
    ]);
    // Taken out of the registry: its places are free.
    registry.entries = [{ id: "a", uuid: "0190a1b2-c3d4-7e5f-8a6b-00000000000a", path: "/code/a" }];
    await node.tick();
    expect(queue.load().projects.b).toBeUndefined();
    await node.stop();
  });
});

describe("v13 the node drives its background runs", () => {
  test("v13_the_nodes_executor_starts_the_agent_of_a_run_for_the_host_to_drive", async () => {
    const executor = new InProcessExecutor({
      maxAgents: () => 4,
      engines: async () => ["claude"],
      hostDrives: true,
      now: () => 7,
    });
    const events: ExecutorEvent[] = [];
    executor.events((event) => events.push(event));
    const { launcher } = fakeLauncher();
    const starts: unknown[] = [];
    const sent: string[] = [];
    const watched = {
      ...launcher,
      start: async (input: { runId: string }) => {
        starts.push(input);
        return { name: `kw-${input.runId}` };
      },
      resume: async (input: { runId: string }) => {
        starts.push(input);
        return { name: `kw-${input.runId}-d1` };
      },
      turn: async (_runId: string, text: string) => {
        sent.push(text);
        return true;
      },
    } as unknown as WorkerLauncher;
    const facade = executor.launcherFor("app", watched);
    await facade.start({ runId: "r_1", workdir: "/w", title: "t" });
    await executor.start({
      kind: "resume",
      project: "app",
      runId: "r_1",
      workdir: "/w",
      sessionId: "s",
      decision: { seq: 3, ts: 1, kind: "gate", node: "g", outcome: "approved" },
    });
    expect(starts).toEqual([
      expect.objectContaining({ runId: "r_1", driver: "host" }),
      expect.objectContaining({ runId: "r_1", driver: "host" }),
    ]);
    expect(await facade.turn?.("r_1", "step b")).toBe(true);
    expect(sent).toEqual(["step b"]);
    expect(events.at(-1)).toEqual({ kind: "turn", project: "app", runId: "r_1", at: 7 });
  });

  test("v13_an_executor_apart_from_a_node_leaves_the_run_to_its_agent", async () => {
    const executor = new InProcessExecutor({ maxAgents: () => 4, engines: async () => [] });
    const starts: unknown[] = [];
    const { launcher } = fakeLauncher();
    const facade = executor.launcherFor("app", {
      ...launcher,
      start: async (input: { runId: string }) => {
        starts.push(input);
        return { name: "kw" };
      },
    } as unknown as WorkerLauncher);
    await facade.start({ runId: "r_1", workdir: "/w", title: "t" });
    expect(starts).toEqual([{ runId: "r_1", workdir: "/w", title: "t" }]);
  });

  test("v13_the_node_drives_every_project_at_each_look_whether_its_queue_is_paused_or_not", async () => {
    const driven: string[] = [];
    const node = createNodeDaemon({
      platform: "darwin",
      now: () => 1_000,
      sleep: async () => undefined,
      readRegistry: async () => ({
        autostart: true,
        projects: [
          { id: "on", uuid: "0190a1b2-c3d4-7e5f-8a6b-00000000000a", path: "/code/on" },
          {
            id: "off",
            uuid: "0190a1b2-c3d4-7e5f-8a6b-00000000000b",
            path: "/code/off",
            paused: { by: "laptop", at: 1 },
          },
        ],
      }),
      exists: async () => true,
      stamp: async () => "s",
      open: async (entry) => ({
        serveWith: () =>
          ({
            cycle: async (): Promise<ServeCycleResult> => ({ kind: "active" }),
            memory: () => ({
              attempts: {},
              mine: [],
              dead_in_a_row: 0,
              logged: [],
              unlaunched: [],
            }),
          }) as unknown as ServeDaemon,
        close: async () => undefined,
        drive: async () => {
          driven.push(entry.id);
        },
      }),
      acquireServe: async () =>
        ({ release: async () => undefined }) as unknown as ServeRecordHandle,
      record: { write: async () => ({ ok: true }) } as unknown as NodeRecordHandle,
      log: () => undefined,
      audit: () => undefined,
    });
    await node.tick();
    await node.tick();
    expect(driven.filter((id) => id === "on")).toHaveLength(2);
    expect(driven.filter((id) => id === "off")).toHaveLength(2);
    await node.stop();
  });
});

describe("ph1exec a start by hand and the limits at the host", () => {
  const task: ServeTaskView = {
    key: "TASK-A",
    title: "A",
    status: "todo",
    state: "todo",
    started_runs: 0,
  };
  const limits = (over: Partial<ManualLimits> = {}): ManualLimits => ({
    project: { max_runs: 3, max_parallel: 8 },
    sessions: 0,
    executor: { max_agents: 4, others: 0 },
    ...over,
  });

  test("ph1exec_the_executor_and_the_cap_bound_the_places_of_a_start_by_hand", () => {
    // The executor's free places, less what other projects and this one's sessions hold.
    expect(runPlaces(limits({ executor: { max_agents: 4, others: 3 } }))).toEqual({
      max: 1,
      bound: "max_agents",
    });
    expect(runPlaces(limits({ sessions: 1, executor: { max_agents: 4, others: 1 } }))).toEqual({
      max: 2,
      bound: "max_agents",
    });
    // The project's cap counts its sessions too.
    expect(
      runPlaces(limits({ project: { max: 2, max_runs: 3, max_parallel: 8 }, sessions: 1 })),
    ).toEqual({ max: 1, bound: "cap" });
  });

  test("ph1exec_full_names_the_limit_as_the_person_finds_it", () => {
    const counts = { runs: 1, max_runs: 3, workers: 1, max_workers: 1 };
    const full = { why: "full" as const, limit: "max_workers" as const, counts };
    expect(warningOf(task, full, limits({ executor: { max_agents: 4, others: 3 } })).reason).toBe(
      "the executor is full: 4 of max_agents 4 agents are at work over every project",
    );
    expect(
      warningOf(
        task,
        full,
        limits({ project: { max: 2, max_runs: 3, max_parallel: 8 }, sessions: 1 }),
      ).reason,
    ).toBe("the project's agents.max is reached: 2 of 2 of its agents are at work");
    expect(
      warningOf(task, { why: "full", limit: "max_runs", counts: { ...counts, runs: 3 } }, limits())
        .reason,
    ).toBe("the project's agents.max_runs is reached: 3 of 3 runs with an agent are open");
  });

  test("ph1exec_a_live_session_started_by_hand_holds_a_place", () => {
    const entry = (state: string, worker = true, problem?: "CANNOT_READ") =>
      ({
        id: state,
        status: { state },
        ...(worker ? { worker: { wid: "w1" } } : {}),
        ...(problem === undefined ? {} : { problem }),
      }) as never;
    expect(
      liveHandSessions([
        entry("running"),
        entry("starting"),
        entry("exited"),
        entry("running", false),
        entry("running", true, "CANNOT_READ"),
      ]),
    ).toBe(2);
  });
});
