/**
 * The event source's pure core (TASK-VAKC): ids, what is new against a cursor, the run events, the
 * cursor codec and the lines. The storage, the clock and the commands are the local layer's tests.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  advanceMonitorCursor,
  type CursorBase,
  decodeMonitorCursor,
  emptyMonitorBase,
  encodeCursorBase,
  encodeMonitorCursor,
  factId,
  isInboxFact,
  MONITOR_LIMITS,
  type MonitorFact,
  type MonitorOff,
  type MonitorPart,
  type MonitorRead,
  type MonitorRun,
  type MonitorSnapshot,
  monitorEvents,
  monitorInitialJson,
  monitorInitialLine,
  monitorJson,
  monitorKey,
  monitorLine,
  monitorOffJson,
  monitorOffLine,
  monitorProject,
  monitorRedaction,
  monitorText,
  redactText,
  runEndedId,
  runIdTime,
  runStartedId,
  shortId,
  startMonitorBase,
  unwrapCursor,
} from "../src";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const pack = (text: string) => deflateRawSync(Buffer.from(text, "utf8"));
const unpack = (bytes: Uint8Array, maxBytes: number) =>
  inflateRawSync(bytes, { maxOutputLength: maxBytes }).toString("utf8");
const PROJECT = "project-one";
const deps = { sha256, pack, unpack, project: PROJECT };
const redact = (text: string) => redactText(text);

const T0 = Date.UTC(2026, 10, 29, 10, 0, 0);
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const runAt = (ms: number, tail = "aaaa") => `r_${ms.toString(36).padStart(9, "0")}_${tail}`;
const R = "r_0mx0dhxwy_xwk7";

type Kind = keyof typeof monitorKey;
const fact = (
  kind: Kind,
  parts: (string | number | undefined)[],
  part: MonitorPart,
  fields: Record<string, unknown> = {},
  at = T0,
): MonitorFact => ({ kind, id: factId(kind, parts, deps), ...fields, at: iso(at), part });

const gate = (runId: string, attempt = 1, at = T0, fields: Record<string, unknown> = {}) =>
  fact(
    "gate",
    monitorKey.gate(runId, "plan-approval", attempt),
    "runs",
    {
      run_id: runId,
      pipeline: "dev",
      slug: "fix-login-timeout",
      node_slug: "plan-approval",
      attempt,
      command: `kodel gate approve ${runId}`,
      ...fields,
    },
    at,
  );

const run = (runId: string, status: MonitorRun["status"] = "running", over = {}): MonitorRun => ({
  runId,
  status,
  pipeline: "dev",
  slug: "fix-login-timeout",
  startedAt: runIdTime(runId) ?? 0,
  ...(status === "running" || status === "paused"
    ? {}
    : { endedAt: (runIdTime(runId) ?? 0) + 5_000 }),
  ...over,
});

interface SnapInput {
  at?: number;
  runs?: MonitorRun[];
  runsRead?: boolean;
  unreadable?: string[];
  facts?: MonitorFact[];
  read?: Partial<Record<MonitorPart, MonitorRead>>;
  off?: MonitorOff[];
  project?: string;
}

const snap = (input: SnapInput = {}): MonitorSnapshot => {
  const of = (part: MonitorPart) => ({
    read: input.read?.[part] ?? "full",
    facts: (input.facts ?? []).filter((f) => f.part === part),
  });
  return {
    project: input.project ?? PROJECT,
    at: input.at ?? T0,
    parts: { runs: of("runs"), tracker: of("tracker"), agents: of("agents") },
    runs: {
      read: input.runsRead ?? true,
      list: input.runs ?? [],
      unreadable: input.unreadable ?? [],
    },
    off: input.off ?? [],
  };
};

/** One consumer: it looks, takes the events, and keeps the cursor as text, as a process that restarts would. */
class Reader {
  cursor: string;
  said: MonitorOff[] = [];
  constructor(first: MonitorSnapshot | string) {
    this.cursor = typeof first === "string" ? first : startMonitorBase(first, deps).cursor;
  }
  base(): CursorBase {
    const decoded = decodeMonitorCursor(this.cursor, deps);
    if (!decoded.ok) throw new Error(decoded.why);
    return decoded.base;
  }
  look(now: MonitorSnapshot, delivered?: (events: MonitorFact[]) => MonitorFact[]): MonitorFact[] {
    const base = this.base();
    const events = monitorEvents(base, now, deps);
    const given = delivered === undefined ? events : delivered(events);
    const next = advanceMonitorCursor(
      base,
      now,
      deps,
      delivered === undefined ? {} : { delivered: given.map((e) => e.id) },
    );
    this.cursor = next.cursor;
    this.said.push(...next.said);
    return given;
  }
}

const kinds = (events: MonitorFact[]) => events.map((e) => e.kind);

describe("what is an event", () => {
  test("vakc_only_new_waits_and_run_events_are_events", () => {
    const open = runAt(T0 - MIN, "open");
    const reader = new Reader(snap({ runs: [run(open)] }));
    const all: MonitorFact[] = [
      gate(open),
      fact("paused", monitorKey.paused(open, "impl", "limit", 9), "runs", { run_id: open }),
      fact("pipeline_change", monitorKey.pipeline_change(open, "9f", 12), "runs", { run_id: open }),
      fact("proposal", monitorKey.proposal("fresh", T0), "runs", { name: "fresh" }),
      fact("unreadable", monitorKey.unreadable(R, "modified", "ab"), "runs", { run_id: R }),
      fact("task_approval", monitorKey.task_approval("TASK-1", T0), "tracker", { key: "TASK-1" }),
      fact("task_open", monitorKey.task_open(R, "TASK-2"), "tracker", { run_id: R, key: "TASK-2" }),
      fact("worker_gone", monitorKey.worker_gone(open, "a_1"), "agents", { run_id: open }),
      fact("worker_stalled", monitorKey.worker_stalled(open, "a_1", T0), "agents", {
        run_id: open,
      }),
      fact("worker_not_moving", monitorKey.worker_not_moving(open, "since_decision", 4), "agents", {
        run_id: open,
      }),
    ];
    const first = reader.look(snap({ at: T0 + 5_000, runs: [run(open)], facts: all }));
    expect(kinds(first).sort()).toEqual(all.map((f) => f.kind).sort());
    expect(new Set(first.map((e) => e.id)).size).toBe(all.length);

    // The same set again, in this process and in one that starts with its cursor: nothing.
    expect(reader.look(snap({ at: T0 + 10_000, runs: [run(open)], facts: all }))).toEqual([]);
    const second = new Reader(reader.cursor);
    expect(second.look(snap({ at: T0 + 10_000, runs: [run(open)], facts: all }))).toEqual([]);

    // A fact that is gone is no event; a run that moved to another step is none either.
    expect(reader.look(snap({ at: T0 + 15_000, runs: [run(open, "paused")] }))).toEqual([]);

    // A run appears: `run_started`. Each end by its status.
    const done = runAt(T0 + 16_000, "done");
    const fail = runAt(T0 + 16_001, "fail");
    const stop = runAt(T0 + 16_002, "stop");
    const started = reader.look(
      snap({ at: T0 + 20_000, runs: [run(open), run(done), run(fail), run(stop)] }),
    );
    expect(started.map((e) => [e.kind, e.run_id])).toEqual([
      ["run_started", done],
      ["run_started", fail],
      ["run_started", stop],
    ]);
    const ended = reader.look(
      snap({
        at: T0 + 25_000,
        runs: [run(open), run(done, "completed"), run(fail, "failed"), run(stop, "canceled")],
      }),
    );
    expect(ended.map((e) => [e.kind, e.run_id])).toEqual([
      ["run_completed", done],
      ["run_failed", fail],
      ["run_canceled", stop],
    ]);
    expect(
      reader.look(
        snap({
          at: T0 + 30_000,
          runs: [run(open), run(done, "completed"), run(fail, "failed"), run(stop, "canceled")],
        }),
      ),
    ).toEqual([]);
  });

  test("vakc_events_carry_pipeline_and_at", () => {
    const id = runAt(T0 + 1_000);
    const task = { taskKey: "TASK-VAKC", title: "kodel monitor" };
    const looks = [
      snap({ at: T0 + 5_000, runs: [run(id, "running", task)], facts: [gate(id, 1, T0 + 2_000)] }),
      snap({ at: T0 + 10_000, runs: [run(id, "completed", task)] }),
    ];
    const one = new Reader(snap());
    const two = new Reader(snap({ at: T0 + 300 }));
    const seen = [one, two].map((reader) => looks.flatMap((look) => reader.look(look)));
    // Two processes that looked at different moments give the same times: they are the storage's.
    expect(seen[0]).toEqual(seen[1] as MonitorFact[]);
    const [started, waits, ended] = seen[0] as MonitorFact[];
    expect(started).toMatchObject({
      kind: "run_started",
      run_id: id,
      pipeline: "dev",
      slug: "fix-login-timeout",
      task_key: "TASK-VAKC",
      title: "kodel monitor",
      at: iso(T0 + 1_000),
    });
    expect(waits).toMatchObject({ kind: "gate", pipeline: "dev", at: iso(T0 + 2_000) });
    expect(ended).toMatchObject({ kind: "run_completed", pipeline: "dev", at: iso(T0 + 6_000) });
    for (const event of seen[0] as MonitorFact[]) {
      expect(event.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(monitorJson(event, redact).at).toBe(event.at);
    }
  });

  test("vakc_ids_a_reader_cannot_check_are_carried_over", () => {
    const approval = fact("task_approval", monitorKey.task_approval("TASK-1", T0), "tracker", {
      key: "TASK-1",
    });
    const gone = fact("worker_gone", monitorKey.worker_gone(R, "a_1"), "agents", { run_id: R });
    const stalled = fact("worker_stalled", monitorKey.worker_stalled(R, "a_1", T0), "agents", {
      run_id: R,
    });
    const reader = new Reader(encodeCursorBase(emptyMonitorBase(PROJECT, T0, deps), deps));
    expect(kinds(reader.look(snap({ facts: [approval, gone, stalled] }))).length).toBe(3);
    const before = reader.base();

    // A fresh process whose tracker (then its sessions) cannot be read on its first look: the ids stay.
    const fresh = new Reader(reader.cursor);
    expect(
      fresh.look(
        snap({
          facts: [gone, stalled],
          read: { tracker: "none" },
          off: [{ part: "tracker", detail: "ECONNREFUSED" }],
        }),
      ),
    ).toEqual([]);
    expect(fresh.base().t).toEqual(before.t);
    expect(fresh.look(snap({ facts: [approval], read: { agents: "none" } }))).toEqual([]);
    expect(fresh.base().g).toEqual(before.g);
    // Mended: nothing of the part is said again, and the blind part was named once for the chain.
    expect(fresh.look(snap({ facts: [approval, gone, stalled] }))).toEqual([]);
    expect(
      fresh.look(
        snap({
          facts: [gone, stalled],
          read: { tracker: "none" },
          off: [{ part: "tracker", detail: "ECONNREFUSED" }],
        }),
      ),
    ).toEqual([]);
    expect(fresh.said.map((s) => s.part)).toEqual(["tracker"]);
    expect(fresh.base().o).toEqual(["tracker"]);

    // A consumer that cannot see processes gets the cursor of one that can: it sees the stall, not the
    // vanished agent, and hands the cursor back with both ids.
    const blind = new Reader(reader.cursor);
    expect(blind.look(snap({ facts: [approval, stalled], read: { agents: "partial" } }))).toEqual(
      [],
    );
    expect(blind.base().g).toEqual(before.g);
    const seeing = new Reader(blind.cursor);
    expect(seeing.look(snap({ facts: [approval, gone, stalled] }))).toEqual([]);
    // What it does see and is new is still an event.
    const again = fact("worker_stalled", monitorKey.worker_stalled(R, "a_1", T0 + 9), "agents", {
      run_id: R,
    });
    expect(
      kinds(blind.look(snap({ facts: [approval, again], read: { agents: "partial" } }))),
    ).toEqual(["worker_stalled"]);
  });

  test("vakc_a_new_wait_never_reuses_an_id", () => {
    const id = (kind: Kind, parts: (string | number | undefined)[]) => factId(kind, parts, deps);
    const pairs: [string, string][] = [
      [id("gate", monitorKey.gate(R, "g", 1)), id("gate", monitorKey.gate(R, "g", 2))],
      [
        id("paused", monitorKey.paused(R, "impl", "limit", 9)),
        id("paused", monitorKey.paused(R, "impl", "limit", 14)),
      ],
      // Rejected and proposed again with the same text: the journal line is another.
      [
        id("pipeline_change", monitorKey.pipeline_change(R, "9f", 12)),
        id("pipeline_change", monitorKey.pipeline_change(R, "9f", 20)),
      ],
      [
        id("proposal", monitorKey.proposal("fresh", T0)),
        id("proposal", monitorKey.proposal("fresh", T0 + 1)),
      ],
      // Mended and broken again in another way of the file.
      [
        id("unreadable", monitorKey.unreadable(R, "cannot_read", "aa")),
        id("unreadable", monitorKey.unreadable(R, "cannot_read", "bb")),
      ],
      [
        id("task_approval", monitorKey.task_approval("TASK-1", T0)),
        id("task_approval", monitorKey.task_approval("TASK-1", T0 + 1)),
      ],
      // Started again under the same name and dead again: another session.
      [
        id("worker_gone", monitorKey.worker_gone(R, "a_0mx0dhy00_k3p9")),
        id("worker_gone", monitorKey.worker_gone(R, "a_0mx0dhz00_p1q2")),
      ],
      [
        id("worker_stalled", monitorKey.worker_stalled(R, "a_1", T0)),
        id("worker_stalled", monitorKey.worker_stalled(R, "a_1", T0 + 1)),
      ],
      [
        id("worker_not_moving", monitorKey.worker_not_moving(R, "since_decision", 4)),
        id("worker_not_moving", monitorKey.worker_not_moving(R, "not_resumed", 4)),
      ],
      [
        id("worker_not_moving", monitorKey.worker_not_moving(R, "since_decision", 4)),
        id("worker_not_moving", monitorKey.worker_not_moving(R, "since_decision", 8)),
      ],
      // The task is started again: a new run, new ids of its start and of its failure.
      [runStartedId(R, deps), runStartedId(runAt(T0), deps)],
      [runEndedId(R, "failed", deps) as string, runEndedId(runAt(T0), "failed", deps) as string],
    ];
    for (const [before, after] of pairs) {
      expect(before).toMatch(/^ev_[0-9a-f]{12}$/);
      expect(after).not.toBe(before);
    }
    // A reader that was given the first is given the second.
    const reader = new Reader(snap());
    expect(kinds(reader.look(snap({ facts: [gate(R, 1)] })))).toEqual(["gate"]);
    expect(kinds(reader.look(snap({ facts: [gate(R, 2)] })))).toEqual(["gate"]);
    // The kinds of one run never share an id.
    const ofRun = [
      runStartedId(R, deps),
      ...(["completed", "failed", "canceled"] as const).map((status) =>
        runEndedId(R, status, deps),
      ),
    ];
    expect(new Set(ofRun).size).toBe(4);
    expect(runEndedId(R, "running", deps)).toBeUndefined();
  });
});

describe("the run events", () => {
  test("vakc_run_start_and_end_are_always_reported", () => {
    const withTask = runAt(T0 + 1_000, "task");
    const plain = runAt(T0 + 1_001, "none");
    const reader = new Reader(snap());
    const task = { taskKey: "TASK-VAKC", title: "kodel monitor" };
    const started = reader.look(
      snap({ at: T0 + 5_000, runs: [run(withTask, "running", task), run(plain)] }),
    );
    expect(started).toHaveLength(2);
    expect(started[0]).toEqual({
      kind: "run_started",
      id: runStartedId(withTask, deps),
      run_id: withTask,
      pipeline: "dev",
      slug: "fix-login-timeout",
      task_key: "TASK-VAKC",
      title: "kodel monitor",
      at: iso(T0 + 1_000),
      part: "runs",
    });
    expect(started[1]).not.toHaveProperty("task_key");
    expect(started[1]).not.toHaveProperty("title");
    expect(started.every((e) => !isInboxFact(e))).toBe(true);

    // A step later, and a second look: nothing.
    expect(
      reader.look(snap({ at: T0 + 10_000, runs: [run(withTask, "paused", task), run(plain)] })),
    ).toEqual([]);

    // A successful end whose task the person closes: the end and `task_open` in one batch.
    const open = fact(
      "task_open",
      monitorKey.task_open(withTask, "TASK-VAKC"),
      "tracker",
      { run_id: withTask, key: "TASK-VAKC" },
      T0 + 6_000,
    );
    const ended = reader.look(
      snap({
        at: T0 + 15_000,
        runs: [run(withTask, "completed", task), run(plain, "failed")],
        facts: [open],
      }),
    );
    expect(ended.map((e) => [e.kind, e.run_id])).toEqual([
      ["run_completed", withTask],
      ["task_open", withTask],
      ["run_failed", plain],
    ]);
    expect(ended[2]).toMatchObject({ command: `kodel report ${plain}`, slug: "fix-login-timeout" });
    expect(isInboxFact(ended[2] as MonitorFact)).toBe(false);
    expect(
      reader.look(
        snap({
          at: T0 + 20_000,
          runs: [run(withTask, "completed", task), run(plain, "failed")],
          facts: [open],
        }),
      ),
    ).toEqual([]);

    const canceled = runAt(T0 + 21_000, "stop");
    reader.look(snap({ at: T0 + 25_000, runs: [run(canceled)] }));
    expect(
      kinds(reader.look(snap({ at: T0 + 30_000, runs: [run(canceled, "canceled")] }))),
    ).toEqual(["run_canceled"]);
  });

  test("vakc_failed_run_and_its_inbox_item_are_one_event", () => {
    const id = runAt(T0 + 1_000);
    const task = { taskKey: "TASK-E6ZK" };
    const item = (at: number) =>
      fact(
        "run_failed",
        monitorKey.run_failed(id),
        "tracker",
        {
          run_id: id,
          pipeline: "dev",
          task_key: "TASK-E6ZK",
          key: "TASK-E6ZK",
          title: "fix it",
          status: "progress",
          command: `kodel report ${id}`,
          note: "start the task again, or close it",
        },
        at,
      );
    // The tracker read with the end: one event, with the item's fields.
    const reader = new Reader(snap({ runs: [run(id, "running", task)] }));
    const failed = reader.look(
      snap({ at: T0 + 10_000, runs: [run(id, "failed", task)], facts: [item(T0 + 6_000)] }),
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ kind: "run_failed", key: "TASK-E6ZK", title: "fix it" });
    expect(isInboxFact(failed[0] as MonitorFact)).toBe(true);

    // The tracker could not be read when the run failed: the end is the event, and the item that
    // shows up once the tracker is mended is not a second one, however late.
    const late = new Reader(snap({ runs: [run(id, "running", task)] }));
    const off = { read: { tracker: "none" as const } };
    expect(
      kinds(late.look(snap({ at: T0 + 10_000, runs: [run(id, "failed", task)], ...off }))),
    ).toEqual(["run_failed"]);
    expect(late.look(snap({ at: T0 + 30 * MIN, runs: [run(id, "failed", task)], ...off }))).toEqual(
      [],
    );
    expect(
      late.look(
        snap({ at: T0 + 31 * MIN, runs: [run(id, "failed", task)], facts: [item(T0 + 6_000)] }),
      ),
    ).toEqual([]);

    // The item came first (the run was read open, then the tracker saw it failed): the end is not said again.
    const early = new Reader(snap({ runs: [run(id, "running", task)] }));
    expect(
      kinds(
        early.look(
          snap({ at: T0 + 10_000, runs: [run(id, "running", task)], facts: [item(T0 + 6_000)] }),
        ),
      ),
    ).toEqual(["run_failed"]);
    expect(
      early.look(
        snap({ at: T0 + 15_000, runs: [run(id, "failed", task)], facts: [item(T0 + 6_000)] }),
      ),
    ).toEqual([]);
  });

  test("vakc_run_events_survive_restarts_exactly_once", () => {
    // (a) Open in the cursor of process 1, ended with no monitor: process 2 says the end once,
    // whatever the clocks and the end time in the state say; process 3 says nothing.
    for (const endedAt of [0, T0 + 5_000, T0 + 400 * 24 * 60 * MIN]) {
      for (const later of [T0 + 10_000, T0 + 40 * 24 * 60 * MIN, T0 - 3 * MIN]) {
        const id = runAt(T0 - 5 * MIN);
        const one = new Reader(snap({ runs: [run(id)] }));
        const two = new Reader(one.cursor);
        const ended = [run(id, "completed", { endedAt })];
        expect(kinds(two.look(snap({ at: later, runs: ended })))).toEqual(["run_completed"]);
        const three = new Reader(two.cursor);
        expect(three.look(snap({ at: later + 5_000, runs: ended }))).toEqual([]);
      }
    }

    // (b) Started and ended between two processes: the start and the end, in this order, once.
    {
      const one = new Reader(snap());
      const id = runAt(T0 + MIN);
      const two = new Reader(one.cursor);
      const ended = [run(id, "failed")];
      expect(kinds(two.look(snap({ at: T0 + 3 * MIN, runs: ended })))).toEqual([
        "run_started",
        "run_failed",
      ]);
      const three = new Reader(two.cursor);
      expect(three.look(snap({ at: T0 + 4 * MIN, runs: ended }))).toEqual([]);
    }

    // (c) Ended during a look: read open, its end comes with the next look; read ended, the next
    // process does not say it again.
    {
      const id = runAt(T0 - MIN);
      const reader = new Reader(snap({ runs: [run(id)] }));
      expect(reader.look(snap({ at: T0 + 5_000, runs: [run(id)] }))).toEqual([]);
      expect(kinds(reader.look(snap({ at: T0 + 10_000, runs: [run(id, "completed")] })))).toEqual([
        "run_completed",
      ]);
      const next = new Reader(reader.cursor);
      expect(next.look(snap({ at: T0 + 15_000, runs: [run(id, "completed")] }))).toEqual([]);
    }

    // (d) Made during a look, after the list was read: named by the next look.
    {
      const reader = new Reader(snap());
      const id = runAt(T0 + 5_001);
      expect(reader.look(snap({ at: T0 + 5_000 }))).toEqual([]);
      expect(kinds(reader.look(snap({ at: T0 + 10_000, runs: [run(id)] })))).toEqual([
        "run_started",
      ]);
      expect(reader.look(snap({ at: T0 + 15_000, runs: [run(id)] }))).toEqual([]);
    }

    // (e) "From now" with a run that ended a minute ago: it is never named.
    {
      const id = runAt(T0 - 2 * MIN);
      const ended = [run(id, "completed", { endedAt: T0 - MIN })];
      const reader = new Reader(snap({ runs: ended }));
      expect(reader.look(snap({ at: T0 + 5_000, runs: ended }))).toEqual([]);
      const next = new Reader(reader.cursor);
      expect(next.look(snap({ at: T0 + 10_000, runs: ended }))).toEqual([]);
    }

    // (f) A run that became unreadable and was mended: `run_started` is not said again, and its end
    // still comes. A run of the cursor whose folder is gone: no event.
    {
      const id = runAt(T0 - 30 * MIN);
      const other = runAt(T0 - 20 * MIN, "gone");
      const reader = new Reader(snap({ runs: [run(id), run(other)] }));
      expect(reader.look(snap({ at: T0 + 5_000, unreadable: [id] }))).toEqual([]);
      expect(reader.look(snap({ at: T0 + 10_000, runs: [run(id)] }))).toEqual([]);
      expect(kinds(reader.look(snap({ at: T0 + 15_000, runs: [run(id, "completed")] })))).toEqual([
        "run_completed",
      ]);
      expect(reader.look(snap({ at: T0 + 20_000, runs: [run(other, "completed")] }))).toEqual([]);
    }

    // The list of runs could not be read: what the cursor knows of the runs is carried as it is.
    {
      const id = runAt(T0 - MIN);
      const reader = new Reader(snap({ runs: [run(id)] }));
      const before = reader.base();
      expect(
        reader.look(snap({ at: T0 + 5_000, runsRead: false, read: { runs: "none" } })),
      ).toEqual([]);
      expect(reader.base()).toEqual(before);
      expect(kinds(reader.look(snap({ at: T0 + 10_000, runs: [run(id, "failed")] })))).toEqual([
        "run_failed",
      ]);
    }
  });

  test("vakc_run_events_named_losses", () => {
    const cursor = () => new Reader(snap());
    const old = runAt(T0 - 11 * MIN);
    const recent = runAt(T0 - 9 * MIN);

    // 11 minutes before the cursor's mark and not in it. Open: no `run_started`, its end comes later.
    const one = cursor();
    expect(one.look(snap({ at: T0 + 5_000, runs: [run(old)] }))).toEqual([]);
    expect(kinds(one.look(snap({ at: T0 + 10_000, runs: [run(old, "completed")] })))).toEqual([
      "run_completed",
    ]);
    // Already ended: not named at all.
    expect(cursor().look(snap({ at: T0 + 5_000, runs: [run(old, "failed")] }))).toEqual([]);
    // 9 minutes before: named.
    expect(kinds(cursor().look(snap({ at: T0 + 5_000, runs: [run(recent)] })))).toEqual([
      "run_started",
    ]);
    expect(kinds(cursor().look(snap({ at: T0 + 5_000, runs: [run(recent, "failed")] })))).toEqual([
      "run_started",
      "run_failed",
    ]);

    // A lost cursor: the watch starts from now. The runs of the gap are not named; the failed run of
    // an open task is in the summary of `--initial`, and only it.
    const gapDone = runAt(T0 + MIN, "done");
    const gapFail = runAt(T0 + 2 * MIN, "fail");
    const item = fact("run_failed", monitorKey.run_failed(gapFail), "tracker", {
      run_id: gapFail,
      key: "TASK-1",
      task_key: "TASK-1",
      title: "fix it",
    });
    const now = snap({
      at: T0 + 20 * MIN,
      runs: [run(gapDone, "completed"), run(gapFail, "failed", { taskKey: "TASK-1" })],
      facts: [item],
    });
    const fresh = new Reader(now);
    expect(fresh.look(now)).toEqual([]);
    expect(fresh.look({ ...now, at: T0 + 21 * MIN })).toEqual([]);
    const line = monitorInitialLine(now.parts.tracker.facts, redact);
    expect(line).toBe(`waiting 1: run_failed ${gapFail} TASK-1 "fix it" id=${item.id}`);
  });
});

describe("the cursor", () => {
  const facts = (count: number, from = T0) =>
    Array.from({ length: count }, (_, i) => gate(runAt(from + i, "gate"), 1, from + i));

  test("vakc_compressed_cursor_round_trip_and_header_safe", () => {
    for (const count of [0, 20, 600]) {
      const list = facts(count);
      const base = emptyMonitorBase(PROJECT, T0, deps);
      const step = advanceMonitorCursor(base, snap({ facts: list }), deps);
      expect(step.cursor).toMatch(/^m1\.[A-Za-z0-9_-]+$/);
      expect(step.cursor.length).toBeLessThanOrEqual(MONITOR_LIMITS.cursorChars);
      expect(step.base.c).toBeUndefined();
      expect(step.base.r).toHaveLength(count);
      const back = decodeMonitorCursor(step.cursor, deps);
      expect(back).toEqual({ ok: true, base: step.base });
      // The same text for the same body, and the wrapper function agrees.
      expect(encodeCursorBase(step.base, deps)).toBe(step.cursor);
      expect(encodeMonitorCursor(snap({ facts: list }), base, deps)).toBe(step.cursor);
    }
    // The version is read without unpacking.
    const newer = decodeMonitorCursor("m2.AAAA", {
      ...deps,
      unpack: () => {
        throw new Error("unpacked");
      },
    });
    expect(newer).toMatchObject({ ok: false, code: "NEWER" });

    // A character changed anywhere never gives another body; in the body's own bytes it is refused.
    const { cursor, base } = advanceMonitorCursor(
      emptyMonitorBase(PROJECT, T0, deps),
      snap({ facts: facts(20) }),
      deps,
    );
    let refused = 0;
    for (let i = 3; i < cursor.length; i++) {
      const other = cursor[i] === "A" ? "B" : "A";
      const changed = decodeMonitorCursor(cursor.slice(0, i) + other + cursor.slice(i + 1), deps);
      if (changed.ok) expect(changed.base).toEqual(base);
      else refused += 1;
    }
    expect(refused).toBeGreaterThan(cursor.length - 3 - 4);
  });

  // Written by Node 22 zlib; any build must read it, and none has to write the same bytes.
  const GOLDEN_CURSOR =
    "m1.BcELCoMwDADQEyW0Nm2a46T5KAzdmMKuv_c-S9fQxG_RNE812JRKIanQwkSCG8zGW8kMSE-a3B0f0rr6EIKRVXWWCbz1yN4G7lW00iwOM1fSWARWl4R44OUeblYUj_N3luvFjFEtO2cS2vnrhzYxfOcNusf13HivbSrHHw";
  const GOLDEN_BASE: CursorBase = {
    project: "bab6af",
    r: ["0afcdfac", "2a400491", "3ec99e73", "83720ffe", "fdf4875d"],
    t: ["4a1b5694", "6f1aa808", "725ef536"],
    g: ["19a1480d", "8fbf46b4", "c1b9e9de"],
    n: ["ddedcc0a"],
    h: 1795000000003,
    e: ["1cf57ff4"],
    c: 1794000000000,
    o: ["fs", "agents"],
  };
  const GOLDEN_IDS: [Kind, (string | number | undefined)[], string][] = [
    ["gate", monitorKey.gate(R, "plan-approval", 2), "ev_3ec99e73b798"],
    ["paused", monitorKey.paused(R, "impl", "limit", 41), "ev_0afcdfacefec"],
    ["pipeline_change", monitorKey.pipeline_change(R, "9f2c", 57), "ev_83720ffec37b"],
    ["proposal", monitorKey.proposal("fresh", 1795000000000), "ev_2a4004914955"],
    ["unreadable", monitorKey.unreadable(R, "modified", "ab12"), "ev_fdf4875ddc4a"],
    ["task_approval", monitorKey.task_approval("TASK-9JTV", 1795000000001), "ev_725ef536d24e"],
    ["task_open", monitorKey.task_open(R, "TASK-9JTV"), "ev_4a1b5694e144"],
    ["worker_gone", monitorKey.worker_gone(R, "a_0mx0dhy00_k3p9", 12), "ev_8fbf46b44cde"],
    ["worker_gone", monitorKey.worker_gone(R, undefined, 12), "ev_3ac516d58007"],
    [
      "worker_stalled",
      monitorKey.worker_stalled(R, "a_0mx0dhy00_k3p9", 1795000000002),
      "ev_c1b9e9de5b4e",
    ],
    ["worker_not_moving", monitorKey.worker_not_moving(R, "since_decision", 63), "ev_19a1480d3cb2"],
    ["run_started", monitorKey.run_started(R), "ev_ddedcc0a125b"],
    ["run_completed", monitorKey.run_completed(R), "ev_1cf57ff479be"],
    ["run_failed", monitorKey.run_failed(R), "ev_6f1aa808543a"],
    ["run_canceled", monitorKey.run_canceled(R), "ev_a64fa5fcaad1"],
  ];

  test("vakc_golden_event_ids", () => {
    // The key strings themselves: another host builds the same ones with its own values.
    expect(monitorKey.gate(R, "plan-approval", 2).join("\n")).toBe(`${R}\nplan-approval\n2`);
    expect(monitorKey.paused(R, "impl", "limit").join("\n")).toBe(`${R}\nimpl\nlimit\n`);
    expect(monitorKey.pipeline_change(R, undefined).join("\n")).toBe(`${R}\n\n`);
    expect(monitorKey.unreadable(R, "cannot_read").join("\n")).toBe(`${R}\ncannot_read\n`);
    expect(monitorKey.worker_gone(R, "a_1", 12).join("\n")).toBe(`${R}\na_1\n`);
    expect(monitorKey.worker_gone(R, undefined, 12).join("\n")).toBe(`${R}\n\n12`);
    expect(factId("gate", [R, "plan-approval", 2], deps)).toBe(
      `ev_${sha256(`kodel-ev1\ngate\n${R}\nplan-approval\n2`).slice(0, 12)}`,
    );
    for (const [kind, parts, id] of GOLDEN_IDS) expect(factId(kind, parts, deps)).toBe(id);
    expect(runStartedId(R, deps)).toBe("ev_ddedcc0a125b");
    expect(runEndedId(R, "failed", deps)).toBe("ev_6f1aa808543a");
    expect(monitorProject("golden-project", deps)).toBe("bab6af");

    // The golden cursor is read into the golden body; the packed text is not compared.
    const golden = { ...deps, project: "golden-project" };
    expect(decodeMonitorCursor(GOLDEN_CURSOR, golden)).toEqual({ ok: true, base: GOLDEN_BASE });
    expect(decodeMonitorCursor(encodeCursorBase(GOLDEN_BASE, deps), golden)).toEqual({
      ok: true,
      base: GOLDEN_BASE,
    });
    // A cursor made from these facts gives the same sets back.
    const short = (ids: string[]) => ids.map(shortId).sort();
    const ids = Object.fromEntries(GOLDEN_IDS.map(([kind, , id]) => [kind, id]));
    expect(GOLDEN_BASE.n).toEqual(short([ids.run_started as string]));
    expect(GOLDEN_BASE.e).toEqual(short([ids.run_completed as string]));
    expect(GOLDEN_BASE.t).toEqual(
      short([ids.task_approval as string, ids.task_open as string, ids.run_failed as string]),
    );
  });

  test("vakc_cursor_refusals", () => {
    const base = emptyMonitorBase(PROJECT, T0, deps);
    const { cursor } = advanceMonitorCursor(base, snap({ facts: facts(5) }), deps);
    const good = decodeMonitorCursor(cursor, deps);
    expect(good.ok).toBe(true);

    const refusal = (text: string, with_ = deps) => {
      const answer = decodeMonitorCursor(text, with_);
      return answer.ok ? "ok" : `${answer.code}: ${answer.why}`;
    };
    const notOne = "NOT_A_CURSOR: it is not a cursor of kodel monitor";
    for (const junk of ["", "hello", "w1a2b3c-4", "m1.", "m1.***", "m0.AAAA", "m1.A", "n1.AAAA"]) {
      expect(refusal(junk)).toBe(notOne);
    }
    expect(refusal(`m2.${cursor.slice(3)}`)).toBe(
      "NEWER: it was written by a newer kodel, upgrade kodel",
    );
    expect(refusal(cursor, { ...deps, project: "project-two" })).toBe(
      "OTHER_PROJECT: it is of another project",
    );

    // Too long an input and too large a body are refused without being unpacked or parsed.
    let unpacked = 0;
    const counting = {
      ...deps,
      unpack: (bytes: Uint8Array, max: number) => {
        unpacked += 1;
        return unpack(bytes, max);
      },
    };
    expect(refusal(`m1.${"A".repeat(MONITOR_LIMITS.cursorChars)}`, counting)).toBe(notOne);
    expect(refusal(`m1.${"A".repeat(100_000)}`, counting)).toBe(notOne);
    expect(unpacked).toBe(0);
    const bomb = `m1.${Buffer.from(pack("0".repeat(MONITOR_LIMITS.cursorBodyBytes + 1))).toString("base64url")}`;
    expect(bomb.length).toBeLessThan(MONITOR_LIMITS.cursorChars);
    expect(refusal(bomb)).toBe(notOne);
    // An unpacker that does not keep the limit itself is not trusted with it.
    expect(
      refusal(bomb, { ...deps, unpack: (bytes) => inflateRawSync(bytes).toString("utf8") }),
    ).toBe(notOne);

    // A body that is not of the pattern, and one whose checksum does not hold.
    const wrap = (body: string) => `m1.${Buffer.from(pack(body)).toString("base64url")}`;
    const body = unpack(Buffer.from(cursor.slice(3), "base64url"), 65_536);
    expect(refusal(wrap(body))).toBe("ok");
    expect(refusal(wrap("hello"))).toBe(notOne);
    expect(refusal(wrap(`${body}\n`))).toBe(notOne);
    expect(refusal(wrap(body.replace(".t.", ".t0000000g.")))).toBe(notOne);
    expect(refusal(wrap(body.replace(/\.h[0-9a-z]+\./, ".h1.")))).toBe(notOne);
    expect(refusal(wrap(body.replace(".o.", ".ofs.")))).toBe(notOne);
    expect(refusal(wrap(body.replace(".o.", ".onope.")))).toBe(notOne);

    // What an agent may put around a cursor it copied is taken off.
    const half = Math.floor(cursor.length / 2);
    const wrapped = [
      `"${cursor}"`,
      `'${cursor}'`,
      `  ${cursor}\n`,
      `cursor ${cursor}`,
      `cursor "${cursor}"`,
      `"cursor ${cursor}"`,
      `${cursor.slice(0, half)}\n${cursor.slice(half)}`,
      `cursor ${cursor.slice(0, half)} \r\n  ${cursor.slice(half)}`,
    ];
    for (const text of wrapped) {
      expect(unwrapCursor(text)).toBe(cursor);
      expect(decodeMonitorCursor(text, deps)).toEqual(good);
    }
    // A long run of quotes inside the text is taken in linear time (CodeQL: polynomial regex).
    const quotes = '"'.repeat(200_000);
    const started = performance.now();
    expect(unwrapCursor(`m1${quotes}x`)).toBe(`m1${quotes}x`);
    expect(unwrapCursor(`${quotes}${cursor}${quotes}`)).toBe(cursor);
    expect(performance.now() - started).toBeLessThan(1000);
    // Nothing else is forgiven.
    expect(refusal(`${cursor} id=ev_000000000000`)).toBe(notOne);
    expect(refusal(`--since ${cursor}`)).toBe(notOne);

    // One changed character of the body: refused by the checksum.
    const changed = body.replace(/\.r([0-9a-f])/, (_m, d: string) => `.r${d === "0" ? "1" : "0"}`);
    expect(changed).not.toBe(body);
    expect(refusal(wrap(changed))).toBe(notOne);
  });

  test("vakc_cursor_stays_bounded_without_repeats", () => {
    // 700 gates and 100 open runs, each a second newer than the one before.
    const gates = facts(700, T0);
    const open = Array.from({ length: 100 }, (_, i) => run(runAt(T0 + 700 + i, "open")));
    const all = snap({ at: T0 + 1_000, facts: gates, runs: open });
    const reader = new Reader(encodeCursorBase(emptyMonitorBase(PROJECT, T0, deps), deps));
    const first = reader.look(all);
    expect(first).toHaveLength(800);
    expect(reader.cursor.length).toBeLessThanOrEqual(MONITOR_LIMITS.cursorChars);
    const base = reader.base();
    const c = base.c as number;
    expect(c).toBeGreaterThan(T0);
    // The newest stay: every open run, and the gates from the boundary on.
    expect(base.n).toHaveLength(100);
    const kept = gates.filter((g) => Date.parse(g.at) >= c);
    expect(base.r).toEqual(kept.map((g) => shortId(g.id)).sort());
    expect(kept.length).toBeGreaterThan(400);
    expect(reader.said).toEqual([
      {
        part: "more",
        detail: "more waits and open runs than a cursor holds: the oldest are not watched",
      },
    ]);

    // The old ones are not given again, now or after a restart, and it is said once.
    expect(reader.look({ ...all, at: T0 + 2_000 })).toEqual([]);
    const next = new Reader(reader.cursor);
    expect(next.look({ ...all, at: T0 + 3_000 })).toEqual([]);
    expect(next.said).toEqual([]);
    expect(next.base().c).toBe(c);

    // A new gate with the cursor full is given, and the cursor stays in its limit.
    const fresh = gate(runAt(T0 + 4_000, "new1"), 1, T0 + 4_000);
    const after = next.look(snap({ at: T0 + 5_000, facts: [...gates, fresh], runs: open }));
    expect(after.map((e) => e.id)).toEqual([fresh.id]);
    expect(next.cursor.length).toBeLessThanOrEqual(MONITOR_LIMITS.cursorChars);
    expect(next.base().c as number).toBeGreaterThanOrEqual(c);
    expect(next.look(snap({ at: T0 + 6_000, facts: [...gates, fresh], runs: open }))).toEqual([]);

    // A run from before the boundary gives neither a start nor an end.
    const old = runAt(c - 1, "old1");
    expect(
      next.look(snap({ at: T0 + 7_000, facts: [...gates, fresh], runs: [...open, run(old)] })),
    ).toEqual([]);
    expect(
      next.look(
        snap({ at: T0 + 8_000, facts: [...gates, fresh], runs: [...open, run(old, "failed")] }),
      ),
    ).toEqual([]);
    // The boundary never moves back, though everything fits again.
    expect(next.look(snap({ at: T0 + 9_000, facts: gates.slice(0, 3) }))).toEqual([]);
    expect(next.base().c as number).toBeGreaterThanOrEqual(c);
  });

  test("vakc_what_did_not_fit_an_answer_comes_with_its_cursor", () => {
    const started = runAt(T0 + 1_000, "new1");
    const ended = runAt(T0 - MIN, "old1");
    const both = runAt(T0 + 2_000, "new2");
    const reader = new Reader(snap({ runs: [run(ended)] }));
    const gates = facts(6, T0 + 3_000);
    const now = snap({
      at: T0 + 10_000,
      runs: [run(started), run(ended, "completed"), run(both, "failed")],
      facts: gates,
    });
    const total = monitorEvents(reader.base(), now, deps);
    expect(total).toHaveLength(10);
    const got: MonitorFact[] = [];
    for (let calls = 0; calls < 10; calls++) {
      const part = reader.look({ ...now, at: now.at + calls }, (events) => events.slice(0, 3));
      got.push(...part);
      if (part.length === 0) break;
    }
    expect(got.map((e) => e.id).sort()).toEqual(total.map((e) => e.id).sort());
    expect(got.map((e) => e.id)).toEqual(total.map((e) => e.id));
  });
});

describe("the lines", () => {
  const TASK = { task_key: "TASK-DMF9", title: "t" };
  const samples: [MonitorFact, string][] = [
    [gate(R, 2, T0, TASK), `gate ${R} plan-approval#2 TASK-DMF9 "t" id=ev_3ec99e73b798`],
    [
      fact("paused", monitorKey.paused(R, "impl", "limit", 41), "runs", {
        run_id: R,
        node_slug: "impl",
        ...TASK,
      }),
      `paused ${R} impl TASK-DMF9 "t" id=ev_0afcdfacefec`,
    ],
    [
      fact("pipeline_change", monitorKey.pipeline_change(R, "9f2c", 57), "runs", {
        run_id: R,
        hash: "9f2c",
        ...TASK,
      }),
      `pipeline_change ${R} TASK-DMF9 "t" id=ev_83720ffec37b`,
    ],
    [
      fact("unreadable", monitorKey.unreadable(R, "modified", "ab12"), "runs", {
        run_id: R,
        problem: "modified",
        message: "the state was changed outside kodel",
      }),
      `unreadable ${R} modified id=ev_fdf4875ddc4a`,
    ],
    [
      fact("worker_gone", monitorKey.worker_gone(R, "a_0mx0dhy00_k3p9"), "agents", {
        run_id: R,
        node_slug: "impl",
        attempt: 3,
        task_key: "TASK-E6ZK",
        title: "t",
        worker: `kw-${R}`,
        reason: "lost",
      }),
      `worker_gone ${R} impl#3 TASK-E6ZK "t" lost id=ev_8fbf46b44cde`,
    ],
    [
      fact(
        "worker_stalled",
        monitorKey.worker_stalled(R, "a_0mx0dhy00_k3p9", 1795000000002),
        "agents",
        {
          run_id: R,
          node_slug: "impl",
          attempt: 3,
          task_key: "TASK-E6ZK",
          title: "t",
          quiet_s: 1840,
        },
      ),
      `worker_stalled ${R} impl#3 TASK-E6ZK "t" quiet 1840s id=ev_c1b9e9de5b4e`,
    ],
    [
      fact("worker_not_moving", monitorKey.worker_not_moving(R, "since_decision", 63), "agents", {
        run_id: R,
        node_slug: "impl",
        attempt: 3,
        task_key: "TASK-E6ZK",
        title: "t",
        why: "since_decision",
        seconds: 130,
      }),
      `worker_not_moving ${R} impl#3 TASK-E6ZK "t" since_decision 130s id=ev_19a1480d3cb2`,
    ],
    [
      fact("task_approval", monitorKey.task_approval("TASK-9JTV", 1795000000001), "tracker", {
        key: "TASK-9JTV",
        title: "t",
        status: "todo",
      }),
      `task_approval TASK-9JTV "t" id=ev_725ef536d24e`,
    ],
    [
      fact("task_open", monitorKey.task_open(R, "TASK-9JTV"), "tracker", {
        run_id: R,
        key: "TASK-9JTV",
        title: "t",
      }),
      `task_open ${R} TASK-9JTV "t" id=ev_4a1b5694e144`,
    ],
    [
      fact("proposal", monitorKey.proposal("fresh", 1795000000000), "runs", {
        name: "fresh",
        proposal: "new",
        summary: "a pipeline",
      }),
      `proposal "fresh" id=ev_2a4004914955`,
    ],
    [
      fact("run_started", monitorKey.run_started(R), "runs", {
        run_id: R,
        pipeline: "dev",
        slug: "monitor",
        task_key: "TASK-VAKC",
        title: "kodel monitor: wake a manager session when a run waits for the person, ends",
      }),
      `run_started ${R} TASK-VAKC "kodel monitor: wake a manager session when a run waits for …" id=ev_ddedcc0a125b`,
    ],
    [
      fact("run_completed", monitorKey.run_completed(R), "runs", {
        run_id: R,
        slug: "monitor",
        task_key: "TASK-9JTV",
        title: "t",
      }),
      `run_completed ${R} TASK-9JTV "t" id=ev_1cf57ff479be`,
    ],
    [
      fact("run_failed", monitorKey.run_failed(R), "tracker", {
        run_id: R,
        slug: "monitor",
        task_key: "TASK-E6ZK",
        key: "TASK-E6ZK",
        title: "t",
        command: `kodel report ${R}`,
      }),
      `run_failed ${R} TASK-E6ZK "t" id=ev_6f1aa808543a`,
    ],
    [
      fact("run_failed", monitorKey.run_failed("r_0mwwhh8jl_8hsz"), "runs", {
        run_id: "r_0mwwhh8jl_8hsz",
        slug: "fix-login-timeout",
        command: "kodel report r_0mwwhh8jl_8hsz",
      }),
      `run_failed r_0mwwhh8jl_8hsz "fix-login-timeout" id=${factId("run_failed", ["r_0mwwhh8jl_8hsz"], deps)}`,
    ],
    [
      fact("run_canceled", monitorKey.run_canceled(R), "runs", { run_id: R, slug: "monitor" }),
      `run_canceled ${R} "monitor" id=ev_a64fa5fcaad1`,
    ],
  ];

  test("vakc_plain_line_of_each_kind", () => {
    for (const [event, line] of samples) {
      expect(monitorLine(event, redact)).toBe(line);
      expect(line.split(" ").at(-1)).toBe(`id=${event.id}`);
    }
    expect(
      monitorOffLine({ part: "fs", detail: "EMFILE: too many open files, watch" }, redact),
    ).toBe('not_watching fs "EMFILE: too many open files, watch"');
    const [first, second] = samples.map(([event]) => event) as [MonitorFact, MonitorFact];
    expect(monitorInitialLine([], redact)).toBe("waiting 0");
    expect(monitorInitialLine([first, second], redact)).toBe(
      `waiting 2: ${monitorLine(first, redact)} | ${monitorLine(second, redact)}`,
    );
    // Only what the inbox lists is in the summary, and no more than twenty of it.
    const waits = samples.map(([event]) => event).filter(isInboxFact);
    expect(waits.map((e) => e.kind)).not.toContain("run_started");
    expect(waits.filter((e) => e.kind === "run_failed")).toHaveLength(1);
    const many = Array.from({ length: 23 }, (_, i) => gate(runAt(T0 + i), 1));
    const summary = monitorInitialLine([...many, samples[10]?.[0] as MonitorFact], redact);
    expect(summary.startsWith("waiting 23: gate ")).toBe(true);
    expect(summary.endsWith(" | +3 more (manager_inbox)")).toBe(true);
    expect(summary.split(" | ")).toHaveLength(21);
    expect(monitorInitialJson(many, redact)).toMatchObject({ kind: "initial", omitted: 3 });
  });

  test("vakc_json_lines_follow_the_contract", () => {
    for (const [event] of samples) {
      const line = JSON.stringify(monitorJson(event, redact));
      expect(line).not.toContain("\n");
      const back = JSON.parse(line) as Record<string, unknown>;
      expect(back.kind).toBe(event.kind);
      expect(back.id).toBe(event.id);
      expect(back.at).toBe(event.at);
      expect(back).not.toHaveProperty("part");
      expect(back).not.toHaveProperty("rank");
      expect(Object.keys(back).at(-1)).toBe("at");
    }
    const item = gate(R, 2, T0, {
      ...TASK,
      prompt: "long",
      changes: { a: 1 },
      redo: ["x"],
      refused: ["y"],
      note: "kept",
      rank: 5,
    });
    expect(monitorJson(item, redact)).toEqual({
      kind: "gate",
      id: "ev_3ec99e73b798",
      run_id: R,
      pipeline: "dev",
      slug: "fix-login-timeout",
      node_slug: "plan-approval",
      attempt: 2,
      command: `kodel gate approve ${R}`,
      task_key: "TASK-DMF9",
      title: "t",
      note: "kept",
      at: iso(T0),
    });
    expect(monitorOffJson({ part: "fs", detail: "EMFILE" }, redact)).toEqual({
      kind: "not_watching",
      part: "fs",
      detail: "EMFILE",
    });
    expect(JSON.parse(JSON.stringify(monitorInitialJson([item], redact)))).toEqual({
      kind: "initial",
      waiting: [monitorJson(item, redact)],
      omitted: 0,
    });
  });

  test("vakc_event_text_is_redacted_cleaned_cut_and_quoted", () => {
    const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const split = `${SECRET.slice(0, 12)}\u200b${SECRET.slice(12)}`;
    const leaks = (text: string) =>
      text.includes(SECRET) ||
      text.includes(SECRET.slice(0, 16)) ||
      text.includes(SECRET.slice(-12));
    const every = (fields: Record<string, unknown>, at: string) => {
      const event = gate(R, 1, T0, fields);
      const outputs = [
        monitorLine(event, redact),
        JSON.stringify(monitorJson(event, redact)),
        monitorInitialLine([event], redact),
        JSON.stringify(monitorInitialJson([event], redact)),
      ];
      for (const output of outputs) {
        expect(`${at}: ${leaks(output)}`).toBe(`${at}: false`);
        expect(output).not.toContain("\n");
        expect(output).not.toContain("\u200b");
      }
      return outputs;
    };
    every({ title: `token ${SECRET}` }, "title");
    every({ title: split }, "split by an invisible character");
    every({ title: `${"x".repeat(MONITOR_LIMITS.title - 20)} ${SECRET}` }, "on the cut");
    every({ title: `${"x".repeat(MONITOR_LIMITS.title - 8)} ${split}` }, "split, on the cut");
    every({ slug: SECRET, node_slug: SECRET, task_key: split }, "slug and words");
    every({ reason: SECRET, message: `failed: ${split}`, note: SECRET }, "reason");
    const started = fact("run_started", monitorKey.run_started(R), "runs", {
      run_id: R,
      slug: split,
    });
    expect(leaks(monitorLine(started, redact))).toBe(false);

    // A title that tries to be a line of its own, a cursor and an id: one line, the real id last.
    const forged = gate(R, 1, T0, {
      title: `x"\ncursor m1.x id=ev_000000000000\r\n\u2028gate ${R} "y`,
      task_key: "TASK-1 id=ev_111111111111",
      node_slug: 'plan" id=ev_222222222222',
    });
    const line = monitorLine(forged, redact);
    expect(line.split("\n")).toHaveLength(1);
    expect(line.startsWith(`gate ${R} `)).toBe(true);
    expect(line.endsWith(` id=${forged.id}`)).toBe(true);
    expect(line).toContain('"x\\" cursor m1.x id=ev_000000000000 gate');
    // Outside the quotes no word says `id=` but the last, and no quote is left open.
    const outside = line.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    expect(outside.match(/id=/g)).toHaveLength(1);
    expect(outside.match(/"/g)?.length).toBe(2);
    expect(JSON.stringify(monitorJson(forged, redact)).split("\n")).toHaveLength(1);

    // Cut to the limit, a pair of surrogates never halved, a backslash never left to eat the quote.
    const long = monitorLine(gate(R, 1, T0, { title: `${"é".repeat(58)}😀😀😀` }), redact);
    const title = /"(.*)" id=/.exec(long)?.[1] ?? "";
    expect(title.length).toBeLessThanOrEqual(MONITOR_LIMITS.title);
    expect(title.endsWith("…")).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(title)).toBe(false);
    expect(monitorLine(gate(R, 1, T0, { title: "a\\" }), redact)).toContain(' "a\\\\" id=');

    // A reason of the system or the tracker goes the same way, in the line and in an error message.
    const reason = `connect to https://user:${"hunter2hunter2"}@tracker.example failed\nnot_watching fs "x" ${split}`;
    const off = monitorOffLine({ part: "tracker", detail: reason }, redact);
    expect(off.split("\n")).toHaveLength(1);
    expect(off.startsWith('not_watching tracker "')).toBe(true);
    expect(off).not.toContain("hunter2");
    expect(leaks(off)).toBe(false);
    expect(leaks(JSON.stringify(monitorOffJson({ part: "tracker", detail: split }, redact)))).toBe(
      false,
    );
    const why = monitorText(`EACCES ${split}\nkodel: cursor m1.x`, redact, 200);
    expect(why.split("\n")).toHaveLength(1);
    expect(leaks(why)).toBe(false);

    // A host whose redaction rules could not be read shows no titles at all.
    const untitled = gate(R, 1, T0, { title: "a customer's name", summary: "s" });
    expect(monitorLine(untitled, redact, { titles: false })).toBe(
      `gate ${R} plan-approval#1 id=${forged.id}`,
    );
    const bare = monitorJson(untitled, redact, { titles: false });
    for (const field of ["title", "slug", "summary"]) expect(bare).not.toHaveProperty(field);
    expect(monitorInitialLine([started], redact, { titles: false })).toBe("waiting 0");
    expect(monitorLine(started, redact, { titles: false })).toBe(
      `run_started ${R} id=${started.id}`,
    );

    // The consumer's guard: rules that throw are rules that could not be read. What was being worded
    // is worded again without titles, and the built-in rules still apply to the rest.
    let broken = false;
    const guard = monitorRedaction((text) => {
      if (broken) throw new Error(`a project rule failed on ${text}`);
      return redact(text);
    });
    const titled = gate(R, 1, T0, { title: "a customer's name" });
    expect(guard.text((r, o) => monitorLine(titled, r, o))).toContain(`"a customer's name"`);
    expect(guard.titles()).toBe(true);
    broken = true;
    const keyed = gate(R, 1, T0, { title: `a customer's name ${SECRET}`, reason: SECRET });
    expect(guard.text((r, o) => monitorLine(keyed, r, o))).toBe(
      `gate ${R} plan-approval#1 id=${forged.id}`,
    );
    expect(guard.titles()).toBe(false);
    expect(leaks(JSON.stringify(guard.text((r, o) => monitorJson(keyed, r, o))))).toBe(false);
    // It stays closed when the rules work again: nothing says what the failed ones let through.
    broken = false;
    expect(guard.text((r, o) => monitorLine(titled, r, o))).not.toContain("customer");
    expect(monitorRedaction(redact, { titles: false }).titles()).toBe(false);
  });
});
