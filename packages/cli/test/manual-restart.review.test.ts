/**
 * Review 2026-12-11 (cli-agents): the refusals of a person's restart of a run's agent that no other test reaches
 * (`manual-restart.ts`): another checkout's run, an unreadable state or record, a run that cannot be opened, a host
 * that cannot list its pipelines, a name taken meanwhile, a build without restart, and an error that is not a lock.
 */
import { describe, expect, test } from "bun:test";
import { type JournalRecord, type NextStep, SessionError } from "@kodel-ai/pipeline-core";
import {
  type ManualRestartDeps,
  type ManualRestartHost,
  restartRunAgent,
} from "../src/manual-restart";
import type { WorkerStatus } from "../src/worker-launcher";
import { FakeLauncher } from "./fake-launcher";

const RUN = "r_0mwwhh8jl_8hsz";

const exited = (over: Partial<WorkerStatus> = {}): WorkerStatus => ({
  id: "a_000000001_fake",
  name: `kw-${RUN}`,
  state: "exited",
  label: "exited (1)",
  exitCode: 1,
  started: 1_000,
  since: 1_100,
  resumed: [],
  resumes: 0,
  mode: "sdk",
  staysAtWait: true,
  engine: "claude",
  ...over,
});

const started: JournalRecord = {
  v: 3,
  id: "00000000-0000-7000-8000-000000000000",
  epoch: 1,
  seq: 1,
  ts: 900,
  event: "run_started",
};

interface Over {
  state?: { status: string } | undefined;
  foreign?: string;
  opens?: boolean;
  list?: () => Promise<{ pipelines: { name: string }[] }>;
  location?: { path: string } | undefined;
}

function hostOf(over: Over = {}): ManualRestartHost & { opened: number } {
  const host: ManualRestartHost & { opened: number } = {
    opened: 0,
    async runSummaries() {
      return [
        {
          meta: { runId: RUN, task: "First line of the task\nsecond line" },
          state: "state" in over ? over.state : { status: "running" },
        },
      ];
    },
    async open() {
      host.opened += 1;
      if (over.opens === false) return undefined;
      return {
        inspect: async () => ({ node: {} }) as unknown as NextStep,
        journal: async () => [started],
        location: async () => ("location" in over ? over.location : { path: "/proj/wt" }),
        inProject: async (path: string) => path,
      };
    },
    list: over.list ?? (async () => ({ pipelines: [{ name: "dev" }] })),
    async withWorkerStartLock<T>(fn: () => Promise<T>) {
      return fn();
    },
  };
  if (over.foreign !== undefined) {
    const root = over.foreign;
    host.foreignRootOf = () => root;
  }
  return host;
}

function deps(host: ManualRestartHost, launcher = new FakeLauncher()): ManualRestartDeps {
  if (!launcher.statusMap.has(RUN)) launcher.statusMap.set(RUN, exited());
  return { host, launcher, dialog: false, root: "/proj" };
}

describe("review: the refusals of a person's restart", () => {
  test("review_restart_of_another_checkouts_run_is_refused_before_it_is_opened", async () => {
    const host = hostOf({ foreign: "/elsewhere" });
    const launcher = new FakeLauncher();
    const answer = await restartRunAgent(deps(host, launcher), { runId: RUN, via: "web" });
    expect(answer).toMatchObject({ status: "refused", why: "foreign_checkout" });
    expect(host.opened).toBe(0);
    expect(launcher.restarts).toEqual([]);
  });

  test("review_restart_with_an_unreadable_state_or_a_run_that_cannot_be_opened_is_refused", async () => {
    const unreadable = await restartRunAgent(deps(hostOf({ state: undefined })), {
      runId: RUN,
      via: "web",
    });
    expect(unreadable).toMatchObject({ status: "refused", why: "unknown_run" });
    if (unreadable.status !== "refused") throw new Error("not refused");
    expect(unreadable.reason).toContain("cannot be read");
    const closed = await restartRunAgent(deps(hostOf({ opens: false })), {
      runId: RUN,
      via: "web",
    });
    expect(closed).toMatchObject({ status: "refused", why: "unknown_run" });
    if (closed.status !== "refused") throw new Error("not refused");
    expect(closed.reason).toContain("cannot be opened");
  });

  test("review_restart_with_an_unreadable_agent_record_or_a_live_child_is_refused", async () => {
    const unknown = new FakeLauncher();
    unknown.statusMap.set(RUN, exited({ state: "unknown", label: "unknown" }));
    expect(
      await restartRunAgent(deps(hostOf(), unknown), { runId: RUN, via: "web" }),
    ).toMatchObject({ why: "agent_unreadable" });
    // The record says exited, but the engine's child is still alive: not restarted over it.
    const child = new FakeLauncher();
    child.statusMap.set(RUN, exited({ childAlive: true }));
    expect(await restartRunAgent(deps(hostOf(), child), { runId: RUN, via: "web" })).toMatchObject({
      why: "alive",
    });
    const starting = new FakeLauncher();
    starting.statusMap.set(RUN, exited({ state: "starting", label: "starting" }));
    expect(
      await restartRunAgent(deps(hostOf(), starting), { runId: RUN, via: "web" }),
    ).toMatchObject({ why: "alive" });
    for (const l of [unknown, child, starting]) expect(l.restarts).toEqual([]);
  });

  test("review_restart_when_the_pipelines_cannot_be_listed_is_not_ready_and_asks_no_preflight", async () => {
    const launcher = new FakeLauncher();
    const host = hostOf({
      list: async () => {
        throw new Error("the pipeline file dev.yaml cannot be read");
      },
    });
    const answer = await restartRunAgent(deps(host, launcher), { runId: RUN, via: "web" });
    expect(answer).toEqual({
      status: "refused",
      why: "not_ready",
      reason: "the pipeline file dev.yaml cannot be read",
    });
    expect(launcher.preflights).toEqual([]);
    expect(launcher.restarts).toEqual([]);
  });

  test("review_restart_whose_name_was_taken_meanwhile_is_alive_not_a_failure", async () => {
    const launcher = new FakeLauncher();
    launcher.failRestart = new SessionError("NAME_TAKEN", "the name is taken");
    const answer = await restartRunAgent(deps(hostOf(), launcher), { runId: RUN, via: "local" });
    expect(answer).toMatchObject({ status: "refused", why: "alive" });
    if (answer.status !== "refused") throw new Error("not refused");
    expect(answer.reason).toContain("started again by someone else");
  });

  test("review_restart_without_a_worktree_works_in_the_project_root_under_the_tasks_first_line", async () => {
    const launcher = new FakeLauncher();
    const answer = await restartRunAgent(deps(hostOf({ location: undefined }), launcher), {
      runId: RUN,
      via: "local",
    });
    expect(answer).toEqual({ status: "restarted", agent: `kw-${RUN}`, run_id: RUN });
    expect(launcher.restarts).toEqual([
      {
        runId: RUN,
        workdir: "/proj",
        title: "First line of the task",
        startedBy: { by: "person", via: "local" },
      },
    ]);
  });

  test("review_a_build_whose_launcher_cannot_restart_is_not_ready", async () => {
    const launcher = new FakeLauncher();
    launcher.statusMap.set(RUN, exited());
    const without = {
      preflight: launcher.preflight.bind(launcher),
      statuses: launcher.statuses.bind(launcher),
    };
    const answer = await restartRunAgent(
      { host: hostOf(), launcher: without, dialog: false, root: "/proj" },
      { runId: RUN, via: "web" },
    );
    expect(answer).toMatchObject({ status: "refused", why: "not_ready" });
  });

  test("review_an_error_of_the_lock_that_is_not_busy_is_thrown_not_answered", async () => {
    const host = hostOf();
    host.withWorkerStartLock = async () => {
      throw new Error("the lock file is not a lock");
    };
    await expect(restartRunAgent(deps(host), { runId: RUN, via: "web" })).rejects.toThrow(
      "the lock file is not a lock",
    );
  });
});
