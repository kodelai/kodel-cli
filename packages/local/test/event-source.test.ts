/**
 * The event source over a host made of plain objects (TASK-VAKC): what a look reads and what it may
 * not, the parts it cannot see, and the ids it carries for a reader that can. The real store is in
 * `event-source-runs.test.ts`; following a source is in `event-follow.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  factId,
  type JournalRecord,
  MONITOR_LIMITS,
  monitorKey,
  type RunTaskLink,
  type SessionListEntry,
  type Task,
  type TaskSummary,
} from "@kodel-ai/pipeline-core";
import {
  createEventSource,
  type EventAgentsPort,
  type EventLook,
  type EventSourceDeps,
  followEvents,
  monitorDeps,
  sessionAgents,
} from "../src";
import {
  consumer,
  type FakeRun,
  fakeClock,
  fakeHost,
  kinds,
  MIN,
  runAt,
  runOfName,
  statusOf,
  T0,
} from "./helpers/fake-events";

const iso = (ms: number) => new Date(ms).toISOString();
const PROJECT = "project-one";
const link: RunTaskLink = {
  mode: "ask",
  prepare: async (typed) => ({ key: typed, restarting: false }),
  begin: async () => ({}),
  resolve: async (typed) => typed,
  attach: async () => ({}),
  end: async () => ({ what: "hinted" }),
};

const summary = (key: string): TaskSummary => ({
  key,
  title: `the task ${key}`,
  status: "todo",
  state: "todo",
  needs_approval: true,
});
const task = (key: string, more: Partial<Task> = {}): Task => ({
  key,
  title: `the task ${key}`,
  status: "todo",
  state: "todo",
  runs: [],
  created_at: iso(T0),
  updated_at: iso(T0),
  created_by: "agent",
  ...more,
});

/** A tracker a test changes and breaks, which counts what it is asked. */
function fakeTracker() {
  const state = {
    waiting: [] as TaskSummary[],
    known: new Map<string, Task>(),
    down: undefined as string | undefined,
    lists: 0,
    gets: [] as string[],
  };
  const port: NonNullable<EventSourceDeps["tasks"]> = {
    async list() {
      state.lists += 1;
      if (state.down !== undefined) throw new Error(state.down);
      return { tasks: state.waiting, truncated: false, problems: [] };
    },
    async get(key) {
      state.gets.push(key);
      if (state.down !== undefined) throw new Error(state.down);
      return state.known.get(key);
    },
  };
  return Object.assign(state, { port });
}

/** Sessions whose list a test sets; anything but the list fails the test. */
function fakeSessions(visible = true) {
  const sessions = {
    entries: [] as SessionListEntry[],
    lists: 0,
    down: undefined as string | undefined,
    async list() {
      sessions.lists += 1;
      if (sessions.down !== undefined) throw new Error(sessions.down);
      return sessions.entries;
    },
    status(): never {
      throw new Error("status() settles a record: the event source must not call it");
    },
    wait(): never {
      throw new Error("wait() settles a record: the event source must not call it");
    },
    stop(): never {
      throw new Error("the event source must not stop a session");
    },
    start(): never {
      throw new Error("the event source must not start a session");
    },
  };
  const port: EventAgentsPort = sessionAgents({
    sessions,
    runOf: runOfName,
    statusOf,
    processes: { rows: () => (visible ? [{ pid: 1, pgid: 1, state: "S", started: "x" }] : []) },
  });
  return { sessions, port };
}

const session = (runId: string, id: string, state: "running" | "lost" | "exited") =>
  ({ id, name: `kw-${runId}`, mode: "pipes", status: { state } }) as SessionListEntry;

describe("vakc the event source", () => {
  test("vakc_source_sees_task_approval", async () => {
    const tracker = fakeTracker();
    const source = createEventSource({
      project: PROJECT,
      host: fakeHost([]).host,
      tasks: tracker.port,
    });
    const watch = consumer(source, "now");
    expect((await watch.look()).events).toEqual([]);

    // An agent made a task: it begins to wait for the person's approval.
    tracker.waiting = [summary("KDL-NEW")];
    tracker.known.set("KDL-NEW", task("KDL-NEW"));
    const made = (await watch.look()).events;
    expect(made).toEqual([
      expect.objectContaining({
        kind: "task_approval",
        id: factId("task_approval", monitorKey.task_approval("KDL-NEW", T0), monitorDeps),
        key: "KDL-NEW",
        command: "kodel task approve KDL-NEW",
        at: iso(T0),
      }),
    ]);
    expect((await watch.look()).events).toEqual([]);

    // Approved: nothing is said of a wait that ended.
    tracker.waiting = [];
    expect((await watch.look()).events).toEqual([]);

    // The agent changes it again: a new wait, a new id.
    tracker.waiting = [summary("KDL-NEW")];
    tracker.known.set("KDL-NEW", task("KDL-NEW", { agent_edited_at: iso(T0 + MIN) }));
    const edited = (await watch.look()).events;
    expect(kinds(edited)).toEqual(["task_approval"]);
    expect(edited[0]?.id).toBe(
      factId("task_approval", monitorKey.task_approval("KDL-NEW", T0 + MIN), monitorDeps),
    );
    expect(edited[0]?.id).not.toBe(made[0]?.id);
  });

  test("vakc_task_approval_has_one_id_while_its_record_cannot_be_read", async () => {
    // AC-27: the time of the agent's edit is the key, and it is in the record alone.
    const clock = fakeClock();
    const tracker = fakeTracker();
    const unreadable = new Set<string>();
    const port: NonNullable<EventSourceDeps["tasks"]> = {
      list: tracker.port.list,
      async get(key) {
        if (unreadable.has(key)) throw new Error(`EIO: ${key}.yaml`);
        return tracker.port.get(key);
      },
    };
    const make = () =>
      createEventSource({
        project: PROJECT,
        host: fakeHost([]).host,
        tasks: port,
        now: clock.now,
      });
    const source = make();
    const watch = consumer(source, "now");
    await watch.look();
    const id = factId("task_approval", monitorKey.task_approval("KDL-A", T0), monitorDeps);

    // The task begins to wait while its record cannot be read: no id is made up for it, and the
    // watch says that it does not vouch for the tracker.
    tracker.waiting = [summary("KDL-A")];
    tracker.known.set("KDL-A", task("KDL-A"));
    unreadable.add("KDL-A");
    clock.move(MIN);
    const blind = await watch.look();
    expect(blind.events).toEqual([]);
    expect(blind.look.parts.tracker).toEqual({ read: "partial", facts: [] });
    expect(blind.said).toEqual([
      { part: "tracker", detail: expect.stringContaining("KDL-A waits for approval") },
    ]);

    // Read: one event, with the id of the record's time.
    unreadable.clear();
    const read = await watch.look();
    expect(read.events).toEqual([expect.objectContaining({ kind: "task_approval", id })]);
    expect(read.events[0]?.at).toBe(iso(T0));

    // Unreadable again: the fact stays as it was, nothing is said twice, and no second id comes
    // when the record is read again.
    unreadable.add("KDL-A");
    const again = await watch.look();
    expect(again.events).toEqual([]);
    expect(again.said).toEqual([]);
    expect(again.look.parts.tracker.read).toBe("partial");
    expect(again.look.parts.tracker.facts.map((f) => [f.id, f.at])).toEqual([[id, iso(T0)]]);
    // A new process with the cursor, the record still unreadable: the id of the cursor is kept.
    const fresh = consumer(make(), watch.base());
    const carried = await fresh.look();
    expect(carried.events).toEqual([]);
    expect(carried.look.parts.tracker).toEqual({ read: "partial", facts: [] });
    unreadable.clear();
    expect((await fresh.look()).events).toEqual([]);
    expect((await watch.look()).events).toEqual([]);

    // A record that is not there has no time: the id is the same at every read and in every
    // process, and the time is the look that saw it first, not 1970.
    tracker.waiting = [summary("KDL-A"), summary("KDL-GONE")];
    const timeless = factId("task_approval", monitorKey.task_approval("KDL-GONE", 0), monitorDeps);
    const seenAt = clock.now();
    const gone = await watch.look();
    expect(gone.events).toEqual([
      expect.objectContaining({ kind: "task_approval", id: timeless, at: iso(seenAt) }),
    ]);
    expect(gone.look.parts.tracker.read).toBe("full");
    clock.move(MIN);
    const later = await watch.look();
    expect(later.events).toEqual([]);
    expect(later.look.parts.tracker.facts.find((f) => f.key === "KDL-GONE")).toMatchObject({
      id: timeless,
      at: iso(seenAt),
    });
    expect((await consumer(make(), watch.base()).look()).events).toEqual([]);
  });

  test("vakc_tasks_off_is_not_a_blind_part", async () => {
    const fake = fakeHost([{ id: runAt(T0), status: "running", gate: { node: "g", attempt: 1 } }]);
    const { port } = fakeSessions();
    const source = createEventSource({ project: PROJECT, host: fake.host, agents: port });
    const watch = consumer(source);
    const step = await watch.look();
    // No tracker is no tracker that failed: the part is read, empty, and nothing is said of it.
    expect(step.look.parts.tracker).toEqual({ read: "full", facts: [] });
    expect(step.look.off).toEqual([]);
    expect(step.said).toEqual([]);
    expect(kinds(step.events)).toContain("gate");
  });

  test("vakc_monitor_cannot_start_or_settle_anything", async () => {
    const clock = fakeClock();
    const runId = runAt(T0 - MIN);
    const fake = fakeHost([{ id: runId, status: "running" }]);
    const { sessions, port } = fakeSessions();
    const sleeps: number[] = [];
    let onSleep = () => {};
    const source = createEventSource({
      project: PROJECT,
      host: fake.host,
      agents: port,
      now: clock.now,
      sleep: async (ms) => {
        sleeps.push(ms);
        onSleep();
      },
    });
    const watch = consumer(source, "now");
    sessions.entries = [session(runId, "a_0mx0dhy00_k3p9", "running")];
    expect((await watch.look()).events).toEqual([]);
    expect(sleeps).toEqual([]);

    // The record has no status and its holder is not seen: it may be about to write one. Read again
    // a second later, it runs: nothing is said, and nothing was marked.
    sessions.entries = [session(runId, "a_0mx0dhy00_k3p9", "lost")];
    onSleep = () => {
      sessions.entries = [session(runId, "a_0mx0dhy00_k3p9", "running")];
    };
    const before = sessions.lists;
    expect((await watch.look()).events).toEqual([]);
    expect(sleeps).toEqual([MONITOR_LIMITS.confirmMs]);
    expect(sessions.lists).toBe(before + 2);

    // Still gone a second later: the agent is said gone, once, by the id of its session record.
    sessions.entries = [session(runId, "a_0mx0dhy00_k3p9", "lost")];
    onSleep = () => {};
    const gone = (await watch.look()).events;
    expect(gone).toEqual([
      expect.objectContaining({
        kind: "worker_gone",
        id: factId("worker_gone", monitorKey.worker_gone(runId, "a_0mx0dhy00_k3p9"), monitorDeps),
        run_id: runId,
        reason: "lost",
      }),
    ]);
    expect(sleeps).toEqual([MONITOR_LIMITS.confirmMs, MONITOR_LIMITS.confirmMs]);
    // Confirmed once: the next looks do not wait again.
    expect((await watch.look()).events).toEqual([]);
    expect(sleeps).toHaveLength(2);
  });

  test("vakc_a_new_death_under_the_same_name_is_a_new_id", async () => {
    // TC-55, the agent: it died, was started again under the same name and died again.
    const runId = runAt(T0 - MIN);
    const fake = fakeHost([{ id: runId, status: "running" }]);
    const { sessions, port } = fakeSessions();
    const source = createEventSource({
      project: PROJECT,
      host: fake.host,
      agents: port,
      sleep: async () => {},
    });
    const watch = consumer(source, "now");
    await watch.look();
    sessions.entries = [session(runId, "a_0mx0dhy00_k3p9", "exited")];
    const first = (await watch.look()).events;
    sessions.entries = [...sessions.entries, session(runId, "a_0mx0dhz00_p1q2", "running")];
    expect((await watch.look()).events).toEqual([]);
    sessions.entries = [
      session(runId, "a_0mx0dhy00_k3p9", "exited"),
      session(runId, "a_0mx0dhz00_p1q2", "exited"),
    ];
    const second = (await watch.look()).events;
    expect(kinds(first)).toEqual(["worker_gone"]);
    expect(kinds(second)).toEqual(["worker_gone"]);
    expect(second[0]?.id).not.toBe(first[0]?.id);
    expect(second[0]?.worker).toBe(first[0]?.worker);
  });

  test("vakc_a_failing_source_neither_lies_nor_stops_the_watch", async () => {
    const clock = fakeClock();
    const runId = runAt(T0 - MIN);
    const fake = fakeHost([{ id: runId, status: "running", gate: { node: "g", attempt: 1 } }]);
    const tracker = fakeTracker();
    tracker.waiting = [summary("KDL-A")];
    tracker.known.set("KDL-A", task("KDL-A"));
    const { sessions, port } = fakeSessions();
    const source = createEventSource({
      project: PROJECT,
      host: fake.host,
      tasks: tracker.port,
      agents: port,
      now: clock.now,
      sleep: async () => {},
    });
    const watch = consumer(source);
    const first = await watch.look();
    expect(kinds(first.events).sort()).toEqual(["gate", "run_started", "task_approval"]);
    expect(first.said).toEqual([]);

    // The tracker fails: what it said before is neither taken back nor said again, and the watch
    // says once that it does not see the tracker.
    tracker.down = "ECONNREFUSED tracker.example";
    const broken = await watch.look();
    expect(broken.events).toEqual([]);
    expect(broken.look.parts.tracker).toEqual({ read: "none", facts: [] });
    expect(broken.said).toEqual([{ part: "tracker", detail: "ECONNREFUSED tracker.example" }]);
    expect(watch.base().t).toEqual(first.look.parts.tracker.facts.map((f) => f.id.slice(3, 11)));
    expect((await watch.look()).said).toEqual([]);

    // Mended, with a new task besides: only the new one is an event.
    tracker.down = undefined;
    tracker.waiting = [summary("KDL-A"), summary("KDL-B")];
    tracker.known.set("KDL-B", task("KDL-B"));
    const mended = await watch.look();
    expect(mended.events.map((e) => e.key)).toEqual(["KDL-B"]);
    // Broken again: the line was said for this chain of cursors.
    tracker.down = "ECONNREFUSED again";
    const again = await watch.look();
    expect(again.events).toEqual([]);
    expect(again.said).toEqual([]);
    tracker.down = undefined;

    // The session records cannot be read: the agents are a part this look does not see.
    sessions.down = "EACCES: the session records";
    const blind = await watch.look();
    expect(blind.events).toEqual([]);
    expect(blind.look.parts.agents.read).toBe("none");
    expect(blind.said).toEqual([
      { part: "agents", detail: expect.stringContaining("EACCES: the session records") },
    ]);
    sessions.down = undefined;

    // The runs cannot be read: no event, no lie; after a minute of it the watch ends and says why,
    // with the cursor to go on from.
    fake.down = "EIO: the runs";
    const dark = await watch.look();
    expect(dark.look.runs.read).toBe(false);
    expect(dark.events).toEqual([]);
    expect(watch.base().n).toHaveLength(1);

    const batches: string[][] = [];
    const end = await followEvents(source, {
      base: watch.base(),
      signal: new AbortController().signal,
      now: clock.now,
      sleep: async (ms) => clock.move(ms),
      onBatch: (batch) => {
        batches.push(kinds(batch.events));
      },
    });
    expect(end.why).toBe("down");
    expect(end.detail).toContain("EIO: the runs");
    expect(batches).toEqual([]);
    expect(end.cursor).toMatch(/^m1\.[A-Za-z0-9_-]+$/);
    // The cursor still knows the run as open: its end is told once the runs can be read again.
    fake.down = undefined;
    (fake.runs[0] as FakeRun).status = "completed";
    const later = consumer(source, end.base);
    expect(kinds((await later.look()).events)).toEqual(["run_completed"]);
  });

  test("vakc_ids_a_reader_cannot_check_are_carried_over", async () => {
    const runId = runAt(T0 - MIN);
    const runs: FakeRun[] = [{ id: runId, status: "running" }];
    const tracker = fakeTracker();
    tracker.waiting = [summary("KDL-A")];
    tracker.known.set("KDL-A", task("KDL-A"));
    const seeing = fakeSessions(true);
    seeing.sessions.entries = [session(runId, "a_0mx0dhy00_k3p9", "lost")];
    const make = (agents: EventAgentsPort) =>
      createEventSource({
        project: PROJECT,
        host: fakeHost(runs).host,
        tasks: tracker.port,
        agents,
        now: () => T0,
        sleep: async () => {},
      });

    // A reader that sees processes: the agent is gone, a task waits.
    const first = consumer(make(seeing.port));
    const told = await first.look();
    expect(kinds(told.events).sort()).toEqual(["run_started", "task_approval", "worker_gone"]);
    const goneId = told.events.find((e) => e.kind === "worker_gone")?.id.slice(3, 11);
    const taskId = told.events.find((e) => e.kind === "task_approval")?.id.slice(3, 11);

    // A fresh process with that cursor whose tracker fails at its first look: the ids of the part
    // stay in its cursor, and nothing is said again once the tracker answers.
    tracker.down = "the tracker is down";
    const freshSource = make(seeing.port);
    const opened = freshSource.open(told.cursor);
    if (!opened.ok) throw new Error(opened.why);
    const fresh = consumer(freshSource, opened.base);
    const dark = await fresh.look();
    expect(dark.events).toEqual([]);
    expect(fresh.base().t).toEqual([taskId ?? ""]);
    tracker.down = undefined;
    expect((await fresh.look()).events).toEqual([]);

    // A reader in a sandbox cannot see whether the agent's process is gone: it says so once, gives
    // no event, and hands the cursor back with the id it could not check.
    const hidden = fakeSessions(false);
    hidden.sessions.entries = seeing.sessions.entries;
    const sandboxSource = make(hidden.port);
    const inSandbox = sandboxSource.open(dark.cursor);
    if (!inSandbox.ok) throw new Error(inSandbox.why);
    const sandbox = consumer(sandboxSource, inSandbox.base);
    const unseen = await sandbox.look();
    expect(unseen.events).toEqual([]);
    expect(unseen.look.parts.agents).toEqual({ read: "partial", facts: [] });
    expect(unseen.said.map((line) => line.part)).toEqual(["agents"]);
    expect(sandbox.base().g).toEqual([goneId ?? ""]);

    // Back with a reader that sees: the same agent is not said gone a second time.
    const backSource = make(seeing.port);
    const back = backSource.open(unseen.cursor);
    if (!back.ok) throw new Error(back.why);
    expect((await consumer(backSource, back.base).look()).events).toEqual([]);
  });

  test("vakc_finished_runs_grow_neither_the_cursor_nor_the_reads", async () => {
    const clock = fakeClock();
    const DAY = 24 * 60 * MIN;
    const history: FakeRun[] = Array.from({ length: 2000 }, (_, i) => ({
      id: runAt(T0 - 30 * DAY + i * MIN, "hist"),
      status: i % 7 === 0 ? ("failed" as const) : ("completed" as const),
      finishedAt: T0 - 30 * DAY + i * MIN + 1_000,
    }));
    const old: FakeRun = { id: runAt(T0 - 2 * DAY, "old1"), status: "running" };
    const fresh: FakeRun = { id: runAt(T0 - 3 * MIN, "new1"), status: "running" };
    const now: FakeRun[] = [
      old,
      fresh,
      { id: runAt(T0 - 2 * MIN, "done"), status: "completed", finishedAt: T0 - MIN },
    ];
    const open = (runs: FakeRun[], more: Partial<EventSourceDeps> = {}, tie?: RunTaskLink) => {
      const fake = fakeHost(runs, tie);
      const source = createEventSource({
        project: PROJECT,
        host: fake.host,
        now: clock.now,
        sleep: async () => {},
        ...more,
      });
      return { fake, source };
    };

    // Without a cursor every state is read once, as `kodel status` does.
    const first = open([...history, ...now]);
    const started = await consumer(first.source, "now").look();
    expect(first.fake.reads).toHaveLength(2003);
    // The history does not make the cursor longer.
    const bare = await consumer(open(now).source, "now").look();
    expect(started.cursor.length).toBe(bare.cursor.length);
    expect(started.cursor.length).toBeLessThan(120);

    // Tasks off: a fresh process with the cursor reads the runs the cursor knows as open and the
    // runs of its window, and nothing else. The agents are gathered from what this look read.
    clock.move(MIN);
    const { sessions, port } = fakeSessions();
    sessions.entries = [session(old.id, "a_0mx0dhy00_k3p9", "running")];
    const second = open([...history, ...now], { agents: port });
    const opened = second.source.open(started.cursor);
    if (!opened.ok) throw new Error(opened.why);
    const watch = consumer(second.source, opened.base);
    expect((await watch.look()).events).toEqual([]);
    expect(second.fake.reads.sort()).toEqual(now.map((run) => run.id).sort());
    expect(second.fake.lists).toBe(1);
    expect(sessions.lists).toBe(1);
    // The next look reads the open runs alone.
    second.fake.reads.length = 0;
    await watch.look();
    expect(second.fake.reads.sort()).toEqual([old.id, fresh.id].sort());
    expect(second.fake.lists).toBe(2);

    // Tasks on: every ended run is read once in the life of the process, then never again.
    const third = open([...history, ...now], {}, link);
    const tied = third.source.open(started.cursor);
    if (!tied.ok) throw new Error(tied.why);
    const linked = consumer(third.source, tied.base);
    expect((await linked.look()).events).toEqual([]);
    expect(third.fake.reads).toHaveLength(2003);
    third.fake.reads.length = 0;
    await linked.look();
    await linked.look({ runs: [fresh.id] });
    expect(third.fake.reads.sort()).toEqual([old.id, fresh.id, fresh.id].sort());
  });

  test("vakc_a_remote_tracker_is_asked_once_a_minute", async () => {
    const ask = async (trackerKind: string) => {
      const clock = fakeClock();
      const runs: FakeRun[] = [{ id: runAt(T0 - MIN), status: "running" }];
      const tracker = fakeTracker();
      const source = createEventSource({
        project: PROJECT,
        host: fakeHost(runs, link).host,
        tasks: tracker.port,
        trackerKind,
        now: clock.now,
      });
      const watch = consumer(source, "now");
      // Five minutes of safety looks.
      for (let i = 0; i <= 60; i++) {
        await watch.look();
        clock.move(MONITOR_LIMITS.safetyMs);
      }
      const idle = tracker.lists;
      // A run ended: the tracker is asked at once, for the task the run may have left open.
      (runs[0] as FakeRun).status = "completed";
      const ended = await watch.look();
      expect(kinds(ended.events)).toEqual(["run_completed"]);
      return { idle, afterEnd: tracker.lists - idle };
    };
    const remote = await ask("jira");
    expect(remote.idle).toBeLessThanOrEqual(6);
    expect(remote.idle).toBeGreaterThanOrEqual(5);
    expect(remote.afterEnd).toBe(1);
    // The tracker in the project's own files is read at every look.
    expect((await ask("local")).idle).toBe(61);
  });

  test("vakc_failed_run_of_an_open_task_stays_in_the_inbox", async () => {
    // TC-52, the source's half: the fact `run_failed` of the tracker part and the event of the run's end.
    const clock = fakeClock();
    const YEAR = 365 * 24 * 60 * MIN;
    const failed: FakeRun = {
      id: runAt(T0 - 5 * MIN, "fail"),
      status: "running",
      taskKey: "KDL-A",
    };
    const bare: FakeRun = { id: runAt(T0 - 4 * MIN, "bare"), status: "running" };
    // Failed a year ago for a task that is still open: it waits all the same.
    const old: FakeRun = {
      id: runAt(T0 - YEAR, "year"),
      status: "failed",
      taskKey: "KDL-OLD",
      finishedAt: T0 - YEAR + 1_000,
    };
    const runs: FakeRun[] = [failed, bare, old];
    const tracker = fakeTracker();
    const open = (key: string, more: Partial<Task> = {}) =>
      task(key, { created_by: undefined, state: "progress", status: "in progress", ...more });
    tracker.known.set("KDL-A", open("KDL-A"));
    tracker.known.set("KDL-OLD", open("KDL-OLD"));
    const source = createEventSource({
      project: PROJECT,
      host: fakeHost(runs, link).host,
      tasks: tracker.port,
      now: clock.now,
    });
    const failedId = factId("run_failed", monitorKey.run_failed(failed.id), monitorDeps);
    const inInbox = (look: EventLook) =>
      look.parts.tracker.facts.filter((f) => f.kind === "run_failed").map((f) => f.run_id);
    const next = async () => {
      clock.move(MONITOR_LIMITS.safetyMs);
      return watch.look();
    };

    const watch = consumer(source, "now");
    expect(inInbox((await watch.look()).look)).toEqual([old.id]);

    // The tracker is down when the runs fail: the end of each is told all the same, once.
    tracker.down = "the tracker is down";
    failed.status = "failed";
    failed.finishedAt = T0 + 1_000;
    bare.status = "failed";
    const ended = await next();
    expect(ended.events.map((e) => [e.kind, e.run_id]).sort()).toEqual(
      [
        ["run_failed", failed.id],
        ["run_failed", bare.id],
      ].sort(),
    );
    expect(ended.events.find((e) => e.run_id === failed.id)).toMatchObject({
      id: failedId,
      task_key: "KDL-A",
      command: `kodel report ${failed.id}`,
      at: iso(T0 + 1_000),
    });
    // Mended: the item is in the inbox with the id of the event, and it is no second event.
    tracker.down = undefined;
    const mended = await next();
    expect(mended.events).toEqual([]);
    expect(mended.look.parts.tracker.facts.find((f) => f.run_id === failed.id)).toMatchObject({
      kind: "run_failed",
      id: failedId,
      key: "KDL-A",
      title: "the task KDL-A",
      status: "in progress",
      command: `kodel report ${failed.id}`,
      note: expect.stringContaining("kodel task set KDL-A"),
    });
    // The failed run without a task is an event and never an item.
    expect(inInbox(mended.look).sort()).toEqual([failed.id, old.id].sort());

    // A newer run of the task in another checkout of the same store: the item goes.
    runs.push({ id: runAt(T0 + MIN, "othr"), status: "running", taskKey: "KDL-A", foreign: true });
    const taken = await next();
    expect(taken.events).toEqual([]);
    expect(inInbox(taken.look)).toEqual([old.id]);
    // A newer run only the task's own list knows.
    runs.pop();
    tracker.known.set("KDL-A", open("KDL-A", { runs: [failed.id, runAt(T0 + 2 * MIN, "list")] }));
    expect(inInbox((await next()).look)).toEqual([old.id]);
    // The task is closed: nothing waits. Opened again without a new run: the item is back with its id.
    tracker.known.set("KDL-A", open("KDL-A", { state: "done", status: "done" }));
    expect(inInbox((await next()).look)).toEqual([old.id]);
    tracker.known.set("KDL-A", open("KDL-A"));
    clock.move(MONITOR_LIMITS.trackerGapMs);
    const back = await next();
    expect(back.look.parts.tracker.facts.find((f) => f.run_id === failed.id)?.id).toBe(failedId);
    expect(back.events).toEqual([]);
  });

  test("vakc_sessions_and_processes_are_read_once_per_safety_look", async () => {
    // TC-33, the source's half: a look at one run reads neither the sessions nor the tracker.
    const runId = runAt(T0 - MIN);
    const journal: JournalRecord[] = [];
    const fake = fakeHost([{ id: runId, status: "running", journal }]);
    const { sessions, port } = fakeSessions();
    const tracker = fakeTracker();
    const source = createEventSource({
      project: PROJECT,
      host: fake.host,
      agents: port,
      tasks: tracker.port,
    });
    await source.look();
    expect([sessions.lists, tracker.lists]).toEqual([1, 1]);
    for (let i = 0; i < 50; i++) await source.look({ runs: [runId] });
    expect([sessions.lists, tracker.lists]).toEqual([1, 1]);
    await source.look();
    expect([sessions.lists, tracker.lists]).toEqual([2, 2]);
  });
});
