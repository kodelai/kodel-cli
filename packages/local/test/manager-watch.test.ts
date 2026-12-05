/**
 * `manager_watch` and `manager_inbox` on the shared event source (TASK-VAKC), over a host made of plain
 * objects and a clock the tests move: what the watch waits for, that its cursor is the monitor's and
 * outlives the server, that an answer that is full loses nothing, and that the inbox says of the agents
 * what a monitor over the same disk says. The real store is in `manager.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  emptyMonitorBase,
  encodeCursorBase,
  factId,
  MANAGER_LIMITS,
  type ManagerHost,
  MONITOR_LIMITS,
  type MonitorFact,
  monitorKey,
  monitorLine,
  type RunTaskLink,
  runEndedId,
  runStartedId,
  type SessionListEntry,
  type Task,
  type TaskSummary,
} from "@kodel-ai/pipeline-core";
import { invokeManagerTool, MANAGER_TOOLS } from "@kodel-ai/pipeline-core/mcp";
import {
  createEventSource,
  createManagerReads,
  type EventSource,
  type EventSourceDeps,
  type HintWatch,
  type ManagerReadsOptions,
  monitorDeps,
  sessionAgents,
} from "../src";
import {
  consumer,
  type FakeHost,
  type FakeRun,
  fakeHost,
  kinds,
  MIN,
  runAt,
  runOfName,
  statusOf,
  T0,
} from "./helpers/fake-events";

// biome-ignore lint/suspicious/noExplicitAny: the answers are read as loose JSON, each test names what it checks
type Loose = any;

const PROJECT = "project-one";
const iso = (ms: number) => new Date(ms).toISOString();
const link: RunTaskLink = {
  mode: "ask",
  prepare: async (typed) => ({ key: typed, restarting: false }),
  begin: async () => ({}),
  resolve: async (typed) => typed,
  attach: async () => ({}),
  end: async () => ({ what: "hinted" }),
};

/**
 * A clock that moves only when the test says, and the timers that wait on it: a sleep is pending
 * until the clock reaches it or its signal aborts, so a test sees every timer a server holds.
 */
function manualTime() {
  let at = T0;
  const pending: { due: number; done: () => void }[] = [];
  const plan: { at: number; run: () => void }[] = [];
  const slept: number[] = [];
  const time = {
    now: () => at,
    slept,
    pending: () => pending.length,
    at(ms: number, run: () => void) {
      plan.push({ at: at + ms, run });
      plan.sort((a, b) => a.at - b.at);
    },
    sleep(ms: number, signal?: AbortSignal): Promise<void> {
      slept.push(ms);
      return new Promise<void>((resolve) => {
        if (signal?.aborted === true) return resolve();
        const entry = {
          due: at + ms,
          done: () => {
            const index = pending.indexOf(entry);
            if (index >= 0) pending.splice(index, 1);
            resolve();
          },
        };
        pending.push(entry);
        signal?.addEventListener("abort", entry.done, { once: true });
      });
    },
    /** Move to the next thing that is due: a planned change, or the nearest timer. */
    step(): boolean {
      const next = Math.min(...pending.map((p) => p.due), plan[0]?.at ?? Number.POSITIVE_INFINITY);
      if (!Number.isFinite(next)) return false;
      at = Math.max(at, next);
      while (plan[0] !== undefined && plan[0].at <= at) plan.shift()?.run();
      for (const entry of [...pending]) if (entry.due <= at) entry.done();
      return true;
    },
    /** Let the clock run until the promise settles. */
    async run<T>(promise: Promise<T>): Promise<T> {
      let settled = false;
      promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      for (let turns = 0; turns < 5_000; turns++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (settled) return promise;
        time.step();
      }
      throw new Error("the call never ended");
    },
  };
  return time;
}

/** Sessions whose list a test sets; anything but the list fails the test. */
function fakeSessions() {
  const sessions = {
    entries: [] as SessionListEntry[],
    lists: 0,
    async list() {
      sessions.lists += 1;
      return sessions.entries;
    },
    status(): never {
      throw new Error("status() settles a record: a reader must not call it");
    },
    wait(): never {
      throw new Error("wait() settles a record: a reader must not call it");
    },
  };
  const port = sessionAgents({
    sessions,
    runOf: runOfName,
    statusOf,
    processes: { rows: () => [{ pid: 1, pgid: 1, state: "S", started: "x" }] },
  });
  return { sessions, port };
}

const sessionId = (startedAt: number, tail = "k3p9") =>
  `a_${startedAt.toString(36).padStart(9, "0")}_${tail}`;
const session = (
  runId: string,
  id: string,
  state: "running" | "lost" | "exited",
  lastOutputAt?: number,
) =>
  ({
    id,
    name: `kw-${runId}`,
    mode: "pipes",
    status: { state, ...(lastOutputAt === undefined ? {} : { lastOutputAt }) },
  }) as SessionListEntry;

function fakeTracker() {
  const state = { waiting: [] as TaskSummary[], known: new Map<string, Task>(), lists: 0 };
  const port: NonNullable<EventSourceDeps["tasks"]> = {
    list: async () => {
      state.lists += 1;
      return { tasks: state.waiting, truncated: false, problems: [] };
    },
    get: async (key) => state.known.get(key),
  };
  return Object.assign(state, { port });
}
const task = (key: string, more: Partial<Task> = {}): Task => ({
  key,
  title: `the task ${key}`,
  status: "in progress",
  state: "progress",
  runs: [],
  created_at: iso(T0),
  updated_at: iso(T0),
  ...more,
});

/** A project on a fake disk, and servers and monitors over it: each makes its own source. */
function project(runs: FakeRun[], more: Partial<EventSourceDeps> = {}, taskLink?: RunTaskLink) {
  const time = manualTime();
  const fake: FakeHost = fakeHost(runs, taskLink);
  const watchers = { opened: 0, closed: 0, open: () => watchers.opened - watchers.closed };
  const watch: HintWatch = () => {
    watchers.opened += 1;
    return {
      close() {
        watchers.closed += 1;
      },
    };
  };
  const source = (): EventSource =>
    createEventSource({
      project: PROJECT,
      host: fake.host,
      now: time.now,
      sleep: (ms) => time.sleep(ms),
      watch: { runsRoot: "/p/runs", platform: "darwin", bun: false, watch },
      ...more,
    });
  const host = {
    ...fake.host,
    historyRun: async () => undefined,
    historyRedact: (text: string) => text,
  } as unknown as ManagerReadsOptions["host"];
  const server = (): ManagerHost =>
    createManagerReads({
      host,
      ...(more.tasks === undefined ? {} : { tasks: more.tasks }),
      source: async () => source(),
      clock: time.now,
      sleep: time.sleep,
    });
  const call = (
    reads: ManagerHost,
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ) =>
    time.run(
      invokeManagerTool(reads, name, args, MANAGER_TOOLS, signal) as Promise<Record<string, Loose>>,
    );
  return { time, fake, watchers, source, server, call };
}

const gateId = (runId: string, node: string, attempt: number) =>
  factId("gate", monitorKey.gate(runId, node, attempt), monitorDeps);
const ids = (events: readonly { id: string }[]) => events.map((event) => event.id);

describe("vakc manager_watch on the event source", () => {
  test("vakc_manager_watch_waits_for_what_needs_the_person", async () => {
    const going: FakeRun = { id: runAt(T0 - 5 * MIN, "goes"), status: "running" };
    const done: FakeRun = { id: runAt(T0 - 9 * MIN, "done"), status: "completed" };
    const { time, fake, server, call } = project([going, done]);
    const reads = server();

    // Without a cursor the watch starts now: what is there is known, and nothing is waited for.
    const first = await call(reads, "manager_watch", {});
    expect(first).toMatchObject({ ok: true, events: [], timed_out: true });
    expect(first.cursor).toMatch(/^m1\.[A-Za-z0-9_-]+$/);
    expect(time.slept).toEqual([]);
    // wait_s: 0 with a cursor answers after one look.
    const still = await call(reads, "manager_watch", { cursor: first.cursor, wait_s: 0 });
    expect(still).toMatchObject({ ok: true, events: [], timed_out: true });
    expect(time.slept).toEqual([]);

    // A gate opens during the wait: one event, the inbox entry with its id, without its long fields.
    time.at(7_000, () => {
      going.gate = { node: "approve", attempt: 2 };
    });
    const started = time.now();
    const woke = await call(reads, "manager_watch", { cursor: still.cursor, wait_s: 30 });
    expect(woke.timed_out).toBe(false);
    expect(woke.events).toEqual([
      {
        kind: "gate",
        id: gateId(going.id, "approve", 2),
        run_id: going.id,
        pipeline: "dev",
        slug: "slug-goes",
        node_slug: "approve",
        attempt: 2,
        command: `kodel gate approve|reject ${going.id}`,
        at: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      },
    ]);
    // Seen at the safety look after it opened, not at the end of the wait.
    expect(time.now() - started).toBe(2 * MONITOR_LIMITS.safetyMs);
    const inbox = await call(reads, "manager_inbox");
    expect(inbox.waiting).toEqual([
      expect.objectContaining({ kind: "gate", id: gateId(going.id, "approve", 2), prompt: "ok?" }),
    ]);

    // The run goes on to another step: nothing waits, so nothing is said (D-18).
    time.at(3_000, () => {
      going.gate = undefined;
    });
    const moved = await call(reads, "manager_watch", { cursor: woke.cursor, wait_s: 20 });
    expect(moved).toMatchObject({ ok: true, events: [], timed_out: true });

    // A cursor of the old kind, and one that is none: refused, with what to do.
    for (const cursor of ["w000000000000-1", "m1.not-a-cursor", "garbage"]) {
      const refused = await call(reads, "manager_watch", { cursor });
      expect(refused, cursor).toMatchObject({ ok: false, code: "INVALID_CURSOR" });
      expect(refused.message).toContain("call manager_watch again without it");
    }
    // The schema lets a cursor of the longest kind through, and nothing longer.
    const long = `m1.${"A".repeat(MONITOR_LIMITS.cursorChars - 3)}`;
    expect(await call(reads, "manager_watch", { cursor: long })).toMatchObject({
      ok: false,
      code: "INVALID_CURSOR",
    });
    expect(await call(reads, "manager_watch", { cursor: `${long}A` })).toMatchObject({
      ok: false,
      code: "INVALID_ARGUMENTS",
    });

    // The client cancels the call: it ends at once, with a cursor to go on from.
    const abort = new AbortController();
    time.at(6_000, () => abort.abort());
    const cancelled = await call(
      reads,
      "manager_watch",
      { cursor: moved.cursor, wait_s: 45 },
      abort.signal,
    );
    expect(cancelled).toMatchObject({ ok: true, events: [], cancelled: true, timed_out: false });
    expect(cancelled.cursor).toMatch(/^m1\./);
    expect(time.pending()).toBe(0);

    // The run that had ended was read once, by the first look of the server, and never again.
    expect(fake.reads.filter((id) => id === done.id)).toHaveLength(1);
  });

  test("vakc_manager_watch_keeps_its_cursor_across_a_server_restart", async () => {
    const going: FakeRun = { id: runAt(T0 - 5 * MIN, "goes"), status: "running" };
    const { time, fake, server, call } = project([going]);
    const cursor = (await call(server(), "manager_watch", {})).cursor as string;

    // The server is gone; a gate opens and a run starts while nobody watches.
    going.gate = { node: "approve", attempt: 1 };
    time.at(60_000, () => {
      fake.runs.push({ id: runAt(time.now(), "newr"), status: "running" });
    });
    time.step();

    // Another server takes the cursor: what happened since is told, once.
    const second = server();
    const told = await call(second, "manager_watch", { cursor, wait_s: 0 });
    expect(told.ok).toBe(true);
    expect(kinds(told.events as MonitorFact[]).sort()).toEqual(["gate", "run_started"]);
    expect(await call(second, "manager_watch", { cursor: told.cursor })).toMatchObject({
      ok: true,
      events: [],
    });
    // And a third, with the cursor of the second, has nothing to say.
    expect(await call(server(), "manager_watch", { cursor: told.cursor })).toMatchObject({
      ok: true,
      events: [],
      timed_out: true,
    });
  });

  test("vakc_manager_watch_holds_nothing_between_calls", async () => {
    const going: FakeRun = { id: runAt(T0 - 5 * MIN, "goes"), status: "running" };
    const { time, fake, watchers, server, call } = project([going]);
    const reads = server();
    const cursor = (await call(reads, "manager_watch", {})).cursor as string;
    // A call that answered left no timer and no watcher, and nothing reads until the next call.
    expect(time.pending()).toBe(0);
    expect(watchers.open()).toBe(0);
    const lists = fake.lists;
    time.at(30_000, () => {});
    time.step();
    expect(fake.lists).toBe(lists);

    // Two waits at once: each has its own timer and its own watcher.
    const short = invokeManagerTool(reads, "manager_watch", { cursor, wait_s: 2 });
    const long = invokeManagerTool(reads, "manager_watch", { cursor, wait_s: 40 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(watchers.open()).toBe(2);
    expect(time.pending()).toBe(2);
    // Another call is answered while they wait.
    expect(await call(reads, "manager_inbox")).toMatchObject({ ok: true, waiting: [] });
    expect(watchers.open()).toBe(2);

    // The short one ends: the watcher and the timer of the long one stay.
    expect(await time.run(short)).toMatchObject({ ok: true, events: [], timed_out: true });
    expect(watchers.open()).toBe(1);
    expect(time.pending()).toBe(1);
    time.at(4_000, () => {
      going.gate = { node: "approve", attempt: 1 };
    });
    const woke = (await time.run(long)) as Record<string, Loose>;
    expect(ids(woke.events)).toEqual([gateId(going.id, "approve", 1)]);
    // The gate is told to the other chain of cursors as well: each call has its own answer.
    const other = await call(reads, "manager_watch", { cursor, wait_s: 0 });
    expect(ids(other.events)).toEqual([gateId(going.id, "approve", 1)]);
    expect(watchers.open()).toBe(0);
    expect(time.pending()).toBe(0);
  });

  test("vakc_each_consumer_has_its_own_source_and_one_cursor", async () => {
    // TC-43: a monitor and a server over one disk, each with its own source.
    const going: FakeRun = { id: runAt(T0 - 5 * MIN, "goes"), status: "running" };
    const { source, server, call } = project([going]);
    const reads = server();
    const start = (await call(reads, "manager_watch", {})).cursor as string;
    going.gate = { node: "approve", attempt: 1 };

    // The monitor takes the server's cursor and tells the same event with the same id.
    const monitor = source();
    const opened = monitor.open(start);
    if (!opened.ok) throw new Error(opened.why);
    const lines = await consumer(monitor, opened.base).look();
    const told = await call(reads, "manager_watch", { cursor: start });
    expect(ids(told.events)).toEqual(ids(lines.events));
    expect(ids(lines.events)).toEqual([gateId(going.id, "approve", 1)]);
    // And the server takes the monitor's: there is nothing more to tell.
    expect(await call(reads, "manager_watch", { cursor: lines.cursor })).toMatchObject({
      ok: true,
      events: [],
    });
    expect(await call(server(), "manager_watch", { cursor: lines.cursor })).toMatchObject({
      ok: true,
      events: [],
    });
  });

  test("vakc_manager_watch_reports_run_events_without_flags", async () => {
    // TC-64: the run events come with no argument that asks for them.
    const watchTool = MANAGER_TOOLS.find((tool) => tool.name === "manager_watch");
    expect(Object.keys(watchTool?.shape ?? {}).sort()).toEqual(["cursor", "wait_s"]);

    const { time, fake, source, server, call } = project([]);
    const reads = server();
    let cursor = (await call(reads, "manager_watch", {})).cursor as string;
    const next = async (wait_s = 0) => {
      const answer = await call(reads, "manager_watch", { cursor, wait_s });
      cursor = answer.cursor as string;
      return answer.events as MonitorFact[];
    };

    const one: FakeRun = { id: runAt(T0 + 1_000, "onee"), status: "running", taskKey: "KDL-1" };
    const two: FakeRun = { id: runAt(T0 + 2_000, "twoo"), status: "running" };
    time.at(3_000, () => {
      fake.runs.push(one, two);
    });
    const started = await next(20);
    expect(started.map((e) => [e.kind, e.id])).toEqual([
      ["run_started", runStartedId(one.id, monitorDeps)],
      ["run_started", runStartedId(two.id, monitorDeps)],
    ]);
    expect(started[0]).toMatchObject({ run_id: one.id, pipeline: "dev", task_key: "KDL-1" });

    // A monitor that knew the runs as open hands its cursor to the server: each end is told once.
    const monitor = consumer(source(), "now");
    const known = (await monitor.look()).cursor;
    one.status = "completed";
    one.finishedAt = time.now();
    two.status = "failed";
    two.finishedAt = time.now() + 1;
    const lines = (await monitor.look()).events;
    const ended = await call(reads, "manager_watch", { cursor: known });
    expect(ended.events.map((e: MonitorFact) => [e.kind, e.id])).toEqual([
      ["run_completed", runEndedId(one.id, "completed", monitorDeps)],
      ["run_failed", runEndedId(two.id, "failed", monitorDeps)],
    ]);
    // The ids are the ones in the monitor's lines over the same disk.
    expect(
      lines.map((e) =>
        monitorLine(e, (t) => t)
          .split(" ")
          .at(-1),
      ),
    ).toEqual(ended.events.map((e: MonitorFact) => `id=${e.id}`));
    expect(ended.events[1]).toMatchObject({ command: `kodel report ${two.id}` });
    expect((await call(reads, "manager_watch", { cursor: ended.cursor })).events).toEqual([]);
    // The server's own chain of cursors is told the ends as well, once.
    expect(kinds(await next())).toEqual(["run_completed", "run_failed"]);
    expect(await next()).toEqual([]);
  });

  test("vakc_manager_watch_loses_nothing_that_did_not_fit", async () => {
    // TC-66: 150 runs started and completed while nobody watched: 300 events, more than an answer holds.
    const { time, fake, server, call } = project([]);
    const reads = server();
    let cursor = (await call(reads, "manager_watch", {})).cursor as string;
    for (let i = 0; i < 150; i++) {
      fake.runs.push({
        id: runAt(T0 + 1_000 + i, `r${String(i).padStart(3, "0")}`),
        status: "completed",
        finishedAt: T0 + 2_000 + i,
      });
    }
    time.at(5_000, () => {});
    time.step();

    const seen: string[] = [];
    const sizes: number[] = [];
    for (let calls = 0; calls < 10; calls++) {
      const answer = await call(reads, "manager_watch", { cursor, wait_s: 0 });
      expect(answer.ok).toBe(true);
      const events = answer.events as MonitorFact[];
      if (events.length === 0) break;
      expect(events.length).toBeLessThanOrEqual(MANAGER_LIMITS.events);
      expect(answer.events_omitted ?? 0).toBe(300 - seen.length - events.length);
      sizes.push(events.length);
      seen.push(...events.map((e) => `${e.kind} ${e.id}`));
      cursor = answer.cursor as string;
    }
    expect(sizes).toEqual([100, 100, 100]);
    // Every start and every end exactly once.
    expect(new Set(seen).size).toBe(300);
    expect(seen.filter((e) => e.startsWith("run_started "))).toHaveLength(150);
    expect(seen.filter((e) => e.startsWith("run_completed "))).toHaveLength(150);
    // Another server with the last cursor has nothing to add.
    expect((await call(server(), "manager_watch", { cursor })).events).toEqual([]);
  });

  test("vakc_a_failing_source_neither_lies_nor_stops_the_watch", async () => {
    // TC-24, the server's half: runs that cannot be read are an error at once, not a wait.
    const { time, fake, server, call } = project([{ id: runAt(T0 - MIN), status: "running" }]);
    const reads = server();
    const cursor = (await call(reads, "manager_watch", {})).cursor as string;
    fake.down = "EIO: the runs";
    for (const args of [{ cursor, wait_s: 45 }, { wait_s: 45 }, {}]) {
      const answer = await call(reads, "manager_watch", args);
      expect(answer).toMatchObject({ ok: false, code: "HISTORY_UNAVAILABLE" });
      expect(answer.message).toContain("EIO: the runs");
    }
    expect(await call(reads, "manager_inbox")).toMatchObject({
      ok: false,
      code: "HISTORY_UNAVAILABLE",
    });
    expect(time.slept).toEqual([]);
    expect(time.pending()).toBe(0);
    // Readable again: the cursor from before still works.
    fake.down = undefined;
    expect(await call(reads, "manager_watch", { cursor })).toMatchObject({ ok: true, events: [] });
  });
});

describe("vakc the inbox on the event source", () => {
  test("vakc_inbox_and_monitor_agree_on_agent_problems", async () => {
    // TC-40: no daemon wrote anything; the session records and the times on the disk say it all.
    const gone: FakeRun = { id: runAt(T0 - 50 * MIN, "gone"), status: "running" };
    const quiet: FakeRun = { id: runAt(T0 - 45 * MIN, "quie"), status: "running" };
    const fine: FakeRun = { id: runAt(T0 - 40 * MIN, "fine"), status: "running" };
    const { sessions, port } = fakeSessions();
    const goneSession = sessionId(T0 - 50 * MIN);
    const quietSession = sessionId(T0 - 45 * MIN, "q1q1");
    sessions.entries = [
      session(gone.id, goneSession, "exited"),
      session(quiet.id, quietSession, "running", T0 - 31 * MIN),
      session(fine.id, sessionId(T0 - 40 * MIN, "f1f1"), "running", T0 - MIN),
    ];
    const { time, source, server, call } = project([gone, quiet, fine], {
      agents: port,
      stalledAfterS: 1_800,
    });

    // The first call of a fresh server: nothing is unconfirmed, so it does not wait.
    const inbox = await call(server(), "manager_inbox");
    expect(time.slept).toEqual([]);
    expect(inbox.off).toEqual({
      tasks: "tasks are off in this project, or the tracker cannot be opened",
    });
    const look = await source().look();
    const agents = look.parts.agents.facts;
    expect(kinds(agents).sort()).toEqual(["worker_gone", "worker_stalled"]);
    expect(ids(inbox.waiting).sort()).toEqual(ids(agents).sort());
    // The fields `worker_gone` always had, and the ids the contract fixes.
    expect(inbox.waiting.find((i: Loose) => i.kind === "worker_gone")).toEqual({
      kind: "worker_gone",
      id: factId("worker_gone", monitorKey.worker_gone(gone.id, goneSession), monitorDeps),
      run_id: gone.id,
      pipeline: "dev",
      node_slug: "work",
      attempt: 1,
      worker: `kw-${gone.id}`,
      reason: "exited",
      command: "kodel agent ls",
      note: expect.stringContaining("the run is open and has no agent"),
    });
    expect(inbox.waiting.find((i: Loose) => i.kind === "worker_stalled")).toMatchObject({
      id: factId(
        "worker_stalled",
        monitorKey.worker_stalled(quiet.id, quietSession, T0 - 31 * MIN),
        monitorDeps,
      ),
      run_id: quiet.id,
      worker: `kw-${quiet.id}`,
      quiet_s: 31 * 60,
      command: `kodel agent stop ${quietSession}`,
    });
  });

  test("vakc_monitor_cannot_start_or_settle_anything", async () => {
    // TC-23, the inbox's half: a record with no status is read again a second later, by its list alone.
    const run: FakeRun = { id: runAt(T0 - 5 * MIN), status: "running" };
    const { sessions, port } = fakeSessions();
    const lost = sessionId(T0 - 5 * MIN);
    const { time, server, call } = project([run], { agents: port });

    // Its holder writes the status within the second: the agent runs, and nothing is listed.
    sessions.entries = [session(run.id, lost, "lost")];
    time.at(500, () => {
      sessions.entries = [session(run.id, lost, "running")];
    });
    const started = time.now();
    expect((await call(server(), "manager_inbox")).waiting).toEqual([]);
    expect(time.slept).toEqual([MONITOR_LIMITS.confirmMs]);
    expect(sessions.lists).toBe(2);
    expect(time.now() - started).toBeLessThanOrEqual(1_500);

    // Still without one a second later: the first call of a fresh server lists the agent as gone.
    sessions.entries = [session(run.id, lost, "lost")];
    time.slept.length = 0;
    const again = time.now();
    const fresh = server();
    const inbox = await call(fresh, "manager_inbox");
    expect(inbox.waiting).toEqual([
      expect.objectContaining({
        kind: "worker_gone",
        id: factId("worker_gone", monitorKey.worker_gone(run.id, lost), monitorDeps),
        reason: "lost",
      }),
    ]);
    expect(time.slept).toEqual([MONITOR_LIMITS.confirmMs]);
    expect(time.now() - again).toBeLessThanOrEqual(1_500);
    // Confirmed: the next call does not wait.
    await call(fresh, "manager_inbox");
    expect(time.slept).toHaveLength(1);
  });

  test("vakc_stall_is_seen_by_short_lived_readers", async () => {
    // TC-21, the server's half: the times on the disk say it, whatever the age of the server.
    const run: FakeRun = { id: runAt(T0 - 60 * MIN), status: "running" };
    const { sessions, port } = fakeSessions();
    const id = sessionId(T0 - 60 * MIN);
    sessions.entries = [session(run.id, id, "running", T0 - 21 * MIN)];
    const { time, server, call } = project([run], { agents: port, stalledAfterS: 1_800 });
    // Quiet for 21 minutes: nothing yet.
    const cursor = (await call(server(), "manager_watch", {})).cursor as string;
    expect((await call(server(), "manager_inbox")).waiting).toEqual([]);

    time.at(10 * MIN, () => {});
    time.step();
    const stalled = factId(
      "worker_stalled",
      monitorKey.worker_stalled(run.id, id, T0 - 21 * MIN),
      monitorDeps,
    );
    // A server started just now sees 31 minutes of quiet, in its watch and in its inbox, with one id.
    const woke = await call(server(), "manager_watch", { cursor });
    expect(woke.events).toEqual([
      expect.objectContaining({ kind: "worker_stalled", id: stalled, quiet_s: 31 * 60 }),
    ]);
    expect((await call(server(), "manager_inbox")).waiting).toEqual([
      expect.objectContaining({ kind: "worker_stalled", id: stalled }),
    ]);
    // The agent wrote and fell quiet again: a new wait, a new id.
    sessions.entries = [session(run.id, id, "running", time.now())];
    expect((await call(server(), "manager_watch", { cursor: woke.cursor })).events).toEqual([]);
    time.at(31 * MIN, () => {});
    time.step();
    const again = await call(server(), "manager_watch", { cursor: woke.cursor });
    expect(kinds(again.events as MonitorFact[])).toEqual(["worker_stalled"]);
    expect(again.events[0].id).not.toBe(stalled);
  });

  test("vakc_failed_run_of_an_open_task_stays_in_the_inbox", async () => {
    // TC-52, the inbox's half.
    const YEAR = 365 * 24 * 60 * MIN;
    const failed: FakeRun = {
      id: runAt(T0 - 5 * MIN, "fail"),
      status: "running",
      taskKey: "KDL-A",
    };
    const bare: FakeRun = { id: runAt(T0 - 4 * MIN, "bare"), status: "running" };
    const old: FakeRun = {
      id: runAt(T0 - YEAR, "year"),
      status: "failed",
      taskKey: "KDL-OLD",
      finishedAt: T0 - YEAR + 1_000,
    };
    const tracker = fakeTracker();
    tracker.known.set("KDL-A", task("KDL-A"));
    tracker.known.set("KDL-OLD", task("KDL-OLD"));
    const { fake, server, call } = project([failed, bare, old], { tasks: tracker.port }, link);
    const reads = server();
    const failedRuns = async () =>
      ((await call(reads, "manager_inbox")).waiting as Loose[])
        .filter((item) => item.kind === "run_failed")
        .map((item) => item.run_id);

    // Failed a year ago for a task that is still open: it waits all the same.
    expect(await failedRuns()).toEqual([old.id]);
    const cursor = (await call(reads, "manager_watch", {})).cursor as string;
    failed.status = "failed";
    failed.finishedAt = T0 + 1_000;
    bare.status = "failed";
    const failedId = factId("run_failed", monitorKey.run_failed(failed.id), monitorDeps);

    // Both ends are events; only the run with a task is an inbox entry, with the id of its event.
    const told = await call(reads, "manager_watch", { cursor });
    expect(told.events.map((e: Loose) => [e.kind, e.run_id]).sort()).toEqual(
      [
        ["run_failed", bare.id],
        ["run_failed", failed.id],
      ].sort(),
    );
    const inbox = (await call(reads, "manager_inbox")).waiting as Loose[];
    expect(inbox.filter((item) => item.kind.startsWith("run_")).map((i) => i.run_id)).toEqual([
      old.id,
      failed.id,
    ]);
    expect(inbox.find((item) => item.run_id === failed.id)).toEqual({
      kind: "run_failed",
      id: failedId,
      run_id: failed.id,
      pipeline: "dev",
      slug: "slug-fail",
      task_key: "KDL-A",
      key: "KDL-A",
      title: "the task KDL-A",
      status: "in progress",
      command: `kodel report ${failed.id}`,
      note: expect.stringContaining("kodel task set KDL-A"),
    });
    expect(told.events.find((e: Loose) => e.run_id === failed.id).id).toBe(failedId);

    // A newer run of the task, in another checkout of the same store: nothing waits any more.
    fake.runs.push({
      id: runAt(T0 + MIN, "othr"),
      status: "running",
      taskKey: "KDL-A",
      foreign: true,
    });
    expect(await failedRuns()).toEqual([old.id]);
    fake.runs.pop();
    expect(await failedRuns()).toEqual([old.id, failed.id]);
    // A newer run only the task's own list knows.
    tracker.known.set("KDL-A", task("KDL-A", { runs: [failed.id, runAt(T0 + 2 * MIN, "list")] }));
    expect(await failedRuns()).toEqual([old.id]);
    // Closed: gone. Opened again without a new run: back, with the id it had.
    tracker.known.set("KDL-A", task("KDL-A", { state: "done", status: "done" }));
    expect(await failedRuns()).toEqual([old.id]);
    tracker.known.set("KDL-A", task("KDL-A"));
    const back = (await call(reads, "manager_inbox")).waiting as Loose[];
    expect(back.find((item) => item.run_id === failed.id)?.id).toBe(failedId);
    // A run that started, completed or was cancelled is never an entry.
    expect(
      back.every((item) => !["run_started", "run_completed", "run_canceled"].includes(item.kind)),
    ).toBe(true);
  });

  test("vakc_an_event_is_the_inbox_item", async () => {
    // TC-51: over one disk, each event is the inbox entry of the same id, less its long fields, with `at`.
    const gated: FakeRun = {
      id: runAt(T0 - 9 * MIN, "gate"),
      status: "running",
      gate: { node: "approve", attempt: 3 },
      taskKey: "KDL-G",
    };
    const dead: FakeRun = { id: runAt(T0 - 50 * MIN, "dead"), status: "running" };
    const quiet: FakeRun = { id: runAt(T0 - 45 * MIN, "quie"), status: "running" };
    const failed: FakeRun = {
      id: runAt(T0 - 8 * MIN, "fail"),
      status: "failed",
      taskKey: "KDL-F",
      finishedAt: T0 - 7 * MIN,
    };
    const broken: FakeRun = {
      id: runAt(T0 - 7 * MIN, "brok"),
      status: "running",
      broken: { code: "UNSUPPORTED_FORMAT", message: "written by a newer kodel, upgrade kodel" },
    };
    const tracker = fakeTracker();
    tracker.known.set("KDL-G", task("KDL-G"));
    tracker.known.set("KDL-F", task("KDL-F"));
    tracker.known.set("KDL-NEW", task("KDL-NEW", { created_by: "agent" } as Partial<Task>));
    tracker.waiting = [
      {
        key: "KDL-NEW",
        title: "made by an agent",
        status: "todo",
        state: "todo",
        needs_approval: true,
      },
    ];
    const { sessions, port } = fakeSessions();
    sessions.entries = [
      session(dead.id, sessionId(T0 - 50 * MIN), "exited"),
      session(quiet.id, sessionId(T0 - 45 * MIN, "q1q1"), "running", T0 - 31 * MIN),
    ];
    const { time, server, call } = project(
      [gated, dead, quiet, failed, broken],
      { tasks: tracker.port, agents: port, stalledAfterS: 1_800 },
      link,
    );
    const reads = server();
    // A cursor that was given nothing: everything that waits is new to it.
    const nothing = encodeCursorBase(
      emptyMonitorBase(PROJECT, time.now(), monitorDeps),
      monitorDeps,
    );
    const watch = await call(reads, "manager_watch", { cursor: nothing });
    const inbox = await call(reads, "manager_inbox");
    expect(watch.ok && inbox.ok).toBe(true);
    const events = new Map<string, Loose>((watch.events as Loose[]).map((e) => [e.id, e]));
    const items = inbox.waiting as Loose[];
    expect(kinds(items).sort()).toEqual([
      "gate",
      "run_failed",
      "task_approval",
      "unreadable",
      "worker_gone",
      "worker_stalled",
    ]);
    for (const item of items) {
      expect(item.id, item.kind).toMatch(/^ev_[0-9a-f]{12}$/);
      const event = events.get(item.id);
      expect(event, item.kind).toBeDefined();
      const { at, ...rest } = event;
      expect(at, item.kind).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      const { prompt: _p, changes: _c, redo: _r, refused: _f, ...short } = item;
      expect(rest, item.kind).toEqual(short);
      expect(item.at, item.kind).toBeUndefined();
    }
    // An entry of a run names its task.
    expect(items.find((item) => item.kind === "gate")).toMatchObject({
      task_key: "KDL-G",
      title: "the task KDL-G",
      prompt: "ok?",
    });
    // What is an event and no entry: only the runs that started (the failed one is both).
    const entries = new Set(items.map((item) => item.id));
    expect(
      kinds((watch.events as MonitorFact[]).filter((e) => !entries.has(e.id))).every(
        (kind) => kind === "run_started",
      ),
    ).toBe(true);
  });

  test("vakc_a_remote_tracker_is_asked_once_a_minute", async () => {
    // TC-68, the server's half: a watch spares a tracker that is not the project's files; the inbox,
    // which a person reads now, asks it at every call.
    const tracker = fakeTracker();
    const { server, call } = project(
      [{ id: runAt(T0 - 5 * MIN), status: "running" }],
      { tasks: tracker.port, trackerKind: "remote" },
      link,
    );
    const reads = server();
    const cursor = (await call(reads, "manager_watch", {})).cursor as string;
    expect(tracker.lists).toBe(1);
    // Thirty seconds of a watch: six looks, and the tracker is not asked again.
    await call(reads, "manager_watch", { cursor, wait_s: 30 });
    expect(tracker.lists).toBe(1);
    for (let calls = 1; calls <= 3; calls++) {
      await call(reads, "manager_inbox");
      expect(tracker.lists).toBe(1 + calls);
    }
  });

  test("vakc_event_id_is_stable", async () => {
    // TC-50, the server's half: one id in the monitor's line, the watch's event and the inbox entry.
    const run: FakeRun = { id: runAt(T0 - 5 * MIN), status: "running" };
    const { source, server, call } = project([run]);
    const cursor = (await call(server(), "manager_watch", {})).cursor as string;
    const monitor = consumer(source(), "now");
    await monitor.look();
    run.gate = { node: "approve", attempt: 4 };

    const [line] = (await monitor.look()).events;
    if (line === undefined) throw new Error("the monitor saw no event");
    const id = gateId(run.id, "approve", 4);
    expect(monitorLine(line, (text) => text).endsWith(` id=${id}`)).toBe(true);
    expect(ids((await call(server(), "manager_watch", { cursor })).events)).toEqual([id]);
    expect(ids((await call(server(), "manager_inbox")).waiting)).toEqual([id]);
    // After a refused cursor the watch starts without one, and the inbox still names the wait by that id.
    const fresh = server();
    expect(await call(fresh, "manager_watch", { cursor: "w1-2" })).toMatchObject({ ok: false });
    expect((await call(fresh, "manager_watch", {})).events).toEqual([]);
    expect(ids((await call(fresh, "manager_inbox")).waiting)).toEqual([id]);
  });
});
