/**
 * `kodel monitor` (TASK-VAKC), the command's own half: what it writes and when, how it ends and with
 * which code. The source is a scripted one on a clock that moves only in a sleep; the tests of the
 * source itself are in `packages/local/test/event-*.test.ts`. The last tests run the command as the
 * CLI builds it, over a real project.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type EventLook,
  type EventSource,
  LocalPipelineHost,
  monitorDeps,
  openTaskService,
  projectPlace,
  sessionPlace,
} from "@kodel-ai/local";
import {
  decodeMonitorCursor,
  emptyMonitorBase,
  encodeCursorBase,
  factId,
  type MonitorFact,
  type MonitorOff,
  type MonitorRun,
  monitorKey,
} from "@kodel-ai/pipeline-core";
import { serverInstructions } from "@kodel-ai/pipeline-core/mcp";
import { type ServeRunView, stalledWorker } from "@kodel-ai/pipeline-core/serve";
import { askLink, makeStates, snapshotAll } from "../../local/test/helpers/run-states";
import { runCli } from "../src/cli";
import { HUMAN_ONLY_COMMANDS } from "../src/human-only";
import {
  MONITOR_EXIT,
  type MonitorDeps,
  type MonitorFlags,
  monitorFlags,
  monitorWorkerOf,
  openMonitorSource,
  restartProbe,
  runMonitor,
} from "../src/monitor-command";

const R = "r_0mx0dhxwy_xwk7";
const PROJECT = "project-one";
const T0 = Date.UTC(2026, 10, 29, 10, 0, 0);
const HOUR = 3_600_000;
const FS_OFF: MonitorOff = {
  part: "fs",
  detail: "EMFILE: too many open files, watch; looking every 5 s",
};

const temps: string[] = [];
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A clock that moves only in a sleep, and things planned to happen at moments of it. */
function simulation(start = T0) {
  let at = start;
  const plan: { at: number; run: () => void }[] = [];
  return {
    now: () => at,
    /** Milliseconds since the start. */
    time: () => at - start,
    at(ms: number, run: () => void) {
      plan.push({ at: start + ms, run });
      plan.sort((a, b) => a.at - b.at);
    },
    move(ms: number) {
      at += ms;
    },
    sleep: async (ms: number, signal: AbortSignal) => {
      const target = at + ms;
      for (;;) {
        const next = plan[0];
        if (next === undefined || next.at > target) break;
        plan.shift();
        at = Math.max(at, next.at);
        next.run();
        if (signal.aborted) return;
      }
      at = Math.max(at, target);
    },
  };
}
type Sim = ReturnType<typeof simulation>;

const gateId = (n: number) => factId("gate", monitorKey.gate(R, "approve", n), monitorDeps);

/** A source whose facts a test sets; its cursors are real ones. */
function scripted(sim: Sim) {
  const script = {
    facts: [] as MonitorFact[],
    tracker: [] as MonitorFact[],
    runs: [] as MonitorRun[],
    off: [] as MonitorOff[],
    /** Set to make the list of runs unreadable. */
    down: undefined as string | undefined,
    looks: 0,
    add(n: number, title?: string) {
      script.facts.push({
        kind: "gate",
        id: gateId(n),
        run_id: R,
        pipeline: "dev",
        node_slug: "approve",
        attempt: n,
        ...(title === undefined ? {} : { title }),
        command: `kodel gate approve|reject ${R}`,
        at: new Date(sim.now()).toISOString(),
        part: "runs",
      });
    },
    source: {
      project: PROJECT,
      async look(part): Promise<EventLook> {
        script.looks += 1;
        const down = script.down;
        return {
          project: PROJECT,
          at: sim.now(),
          parts: {
            runs:
              down === undefined
                ? { read: "full", facts: [...script.facts] }
                : { read: "none", facts: [] },
            tracker: { read: "full", facts: [...script.tracker] },
            agents: { read: "full", facts: [] },
          },
          runs: { read: down === undefined, list: [...script.runs], unreadable: [] },
          off: [
            ...script.off,
            ...(down === undefined ? [] : [{ part: "runs" as const, detail: down }]),
          ],
          full: part === undefined,
          unconfirmed: [],
        };
      },
      open: (cursor) => decodeMonitorCursor(cursor, { ...monitorDeps, project: PROJECT }),
      hints: () => () => undefined,
    } satisfies EventSource,
  };
  return script;
}
type Script = ReturnType<typeof scripted>;

interface Started {
  /** Each write of the output, with the moment it was made. */
  writes: { at: number; text: string }[];
  lines(): string[];
  err(): string;
  stop: AbortController;
  done: Promise<number>;
}

function monitor(
  script: Script,
  sim: Sim,
  flags: Partial<MonitorFlags> = {},
  more: Partial<MonitorDeps> & { onWrite?: (text: string, n: number) => void | Promise<void> } = {},
): Started {
  const writes: Started["writes"] = [];
  let err = "";
  const stop = new AbortController();
  const { onWrite, ...deps } = more;
  const done = runMonitor({
    source: script.source,
    flags: { once: false, initial: false, timeoutS: 28_800, json: false, ...flags },
    redact: (text) => text,
    write: async (text) => {
      writes.push({ at: sim.time(), text });
      await onWrite?.(text, writes.length);
    },
    err: (text) => {
      err += text;
    },
    now: sim.now,
    sleep: sim.sleep,
    signal: stop.signal,
    ...deps,
  });
  return {
    writes,
    lines: () => writes.flatMap((w) => w.text.split("\n").filter((line) => line !== "")),
    err: () => err,
    stop,
    done,
  };
}

const encodeEmpty = (project: string): string =>
  encodeCursorBase(emptyMonitorBase(project, Date.now(), monitorDeps), monitorDeps);
const linesOf = (text: string) => text.split("\n").filter((line) => line !== "");
const lastCursor = (started: Started): string =>
  started
    .lines()
    .filter((line) => line.startsWith("cursor "))
    .at(-1)
    ?.slice("cursor ".length) ?? "";
const GATE = (n: number) => `gate ${R} approve#${n} id=${gateId(n)}`;
const CURSOR = /^cursor m1\.[A-Za-z0-9_-]+$/;

describe("vakc kodel monitor, the command", () => {
  test("vakc_stream_writes_each_batch_with_its_cursor", async () => {
    // Nothing happens: nothing is written, not even a cursor to start with, until the stream is stopped.
    {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim);
      sim.at(22_000, () => m.stop.abort());
      expect(await m.done).toBe(0);
      expect(m.writes).toHaveLength(1);
      expect(m.writes[0]?.at).toBe(22_000);
      expect(m.writes[0]?.text).toMatch(/^cursor m1\.[A-Za-z0-9_-]+\n$/);
      expect(script.looks).toBeGreaterThanOrEqual(4);
    }
    const sim = simulation();
    const script = scripted(sim);
    script.off = [FS_OFF];
    const m = monitor(
      script,
      sim,
      {},
      {
        // Three more come while the consumer is busy with the first.
        onWrite: (_text, n) => {
          if (n === 1) for (const k of [2, 3, 4]) script.add(k);
        },
      },
    );
    sim.at(6_000, () => script.add(1));
    sim.at(30_000, () => m.stop.abort());
    expect(await m.done).toBe(0);
    expect(m.writes).toHaveLength(3);
    // The `not_watching` line woke nobody: it came with the first batch, in the same write.
    expect(m.writes[0]?.at).toBe(10_000);
    const first = linesOf(m.writes[0]?.text ?? "");
    expect(first.slice(0, 2)).toEqual([
      'not_watching fs "EMFILE: too many open files, watch; looking every 5 s"',
      GATE(1),
    ]);
    expect(first[2]).toMatch(CURSOR);
    expect(first).toHaveLength(3);
    const second = linesOf(m.writes[1]?.text ?? "");
    expect(second.slice(0, 3)).toEqual([GATE(2), GATE(3), GATE(4)]);
    expect(second[3]).toMatch(CURSOR);
    expect(second).toHaveLength(4);
    // Every write ends with its line break, and the last one is the cursor at the stop.
    for (const w of m.writes) expect(w.text.endsWith("\n")).toBe(true);
    expect(linesOf(m.writes[2]?.text ?? "")).toEqual([expect.stringMatching(CURSOR)]);
    expect(m.writes[2]?.at).toBe(30_000);
  });

  test("vakc_once_exits_after_quiet_window_with_whole_batch", async () => {
    const sim = simulation();
    const script = scripted(sim);
    const m = monitor(script, sim, { once: true });
    sim.at(4_500, () => script.add(1));
    sim.at(5_500, () => script.add(2));
    sim.at(6_500, () => script.add(3));
    expect(await m.done).toBe(0);
    // The first line is the cursor it started from; then one batch with all three and its cursor.
    expect(m.writes).toHaveLength(2);
    expect(linesOf(m.writes[0]?.text ?? "")).toEqual([expect.stringMatching(CURSOR)]);
    const batch = linesOf(m.writes[1]?.text ?? "");
    expect(batch.slice(0, 3)).toEqual([GATE(1), GATE(2), GATE(3)]);
    expect(batch[3]).toMatch(CURSOR);
    expect(batch).toHaveLength(4);
    expect(sim.time()).toBeLessThanOrEqual(5_000 + 10_000);

    // An event that came while no monitor ran is told to the next process, and nothing is told twice.
    script.add(4);
    const next = monitor(script, sim, { once: true, since: lastCursor(m) });
    expect(await next.done).toBe(0);
    expect(next.lines().filter((line) => line.startsWith("gate "))).toEqual([GATE(4)]);
    const third = monitor(script, sim, { once: true, since: lastCursor(next), timeoutS: 20 });
    expect(await third.done).toBe(MONITOR_EXIT.gaveUp);
    expect(third.lines().filter((line) => line.startsWith("gate "))).toEqual([]);
  });

  test("vakc_initial_prints_one_summary_line", async () => {
    // `--once --initial` with something waiting: the summary is the batch, after the quiet window.
    {
      const sim = simulation();
      const script = scripted(sim);
      script.add(1, "the first");
      script.add(2);
      const m = monitor(script, sim, { once: true, initial: true });
      expect(await m.done).toBe(0);
      const lines = m.lines();
      expect(lines[0]).toMatch(CURSOR);
      expect(lines[1]).toBe(
        `waiting 2: gate ${R} approve#1 "the first" id=${gateId(1)} | ${GATE(2)}`,
      );
      expect(lines.filter((line) => line.startsWith("gate "))).toEqual([]);
      // Nothing came in the quiet window: the cursor of the first line stands, and is not written twice.
      expect(lines).toHaveLength(2);
      expect(sim.time()).toBeGreaterThanOrEqual(2_000);
      expect(sim.time()).toBeLessThanOrEqual(2_500);
    }
    // With nothing waiting it says so and waits for an event.
    {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, { once: true, initial: true, timeoutS: 30 });
      sim.at(11_000, () => script.add(1));
      expect(await m.done).toBe(0);
      expect(m.lines()[1]).toBe("waiting 0");
      expect(m.lines()).toContain(GATE(1));
      expect(sim.time()).toBeGreaterThanOrEqual(15_000);
    }
    // In a stream an empty summary is not printed.
    {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, { initial: true });
      sim.at(7_000, () => m.stop.abort());
      expect(await m.done).toBe(0);
      expect(m.lines()).toEqual([expect.stringMatching(CURSOR)]);
    }
    // and one that names something is one write with its cursor.
    {
      const sim = simulation();
      const script = scripted(sim);
      script.add(1);
      const m = monitor(script, sim, { initial: true });
      sim.at(7_000, () => m.stop.abort());
      expect(await m.done).toBe(0);
      expect(m.writes[0]?.at).toBe(0);
      expect(linesOf(m.writes[0]?.text ?? "")).toEqual([
        `waiting 1: ${GATE(1)}`,
        expect.stringMatching(CURSOR),
      ]);
    }
    // More than twenty: the first twenty and how many more.
    {
      const sim = simulation();
      const script = scripted(sim);
      for (let n = 1; n <= 25; n++) script.add(n);
      const m = monitor(script, sim, { once: true, initial: true });
      expect(await m.done).toBe(0);
      const summary = m.lines()[1] ?? "";
      expect(summary.startsWith("waiting 25: ")).toBe(true);
      expect(summary.endsWith("| +5 more (manager_inbox)")).toBe(true);
      expect(summary.match(/id=ev_[0-9a-f]{12}/g)).toHaveLength(20);
    }
    // With `--since`: the summary first, then what the cursor has not told.
    {
      const sim = simulation();
      const script = scripted(sim);
      script.add(1);
      const known = monitor(script, sim, { once: true, timeoutS: 6 });
      expect(await known.done).toBe(MONITOR_EXIT.gaveUp);
      script.add(2);
      const m = monitor(script, sim, { once: true, initial: true, since: lastCursor(known) });
      expect(await m.done).toBe(0);
      expect(m.lines()[1]).toBe(`waiting 2: ${GATE(1)} | ${GATE(2)}`);
      expect(m.lines().filter((line) => line.startsWith("gate "))).toEqual([GATE(2)]);
    }
    // Only what the inbox lists: a failed run with a task is in, a run that started or completed is not.
    {
      const sim = simulation();
      const script = scripted(sim);
      const failed = "r_0mx0dhxwz_fail";
      script.runs = [
        { runId: R, status: "running", pipeline: "dev", slug: "going" },
        { runId: "r_0mx0dhxwx_done", status: "completed", pipeline: "dev", slug: "done" },
        { runId: failed, status: "failed", pipeline: "dev", taskKey: "TASK-E6ZK" },
      ];
      script.tracker = [
        {
          kind: "run_failed",
          id: factId("run_failed", monitorKey.run_failed(failed), monitorDeps),
          run_id: failed,
          pipeline: "dev",
          task_key: "TASK-E6ZK",
          key: "TASK-E6ZK",
          title: "it broke",
          status: "progress",
          command: `kodel report ${failed}`,
          at: new Date(sim.now()).toISOString(),
          part: "tracker",
        },
      ];
      const m = monitor(script, sim, { once: true, initial: true, json: true });
      expect(await m.done).toBe(0);
      const objects = m.lines().map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(objects[0]).toEqual({ kind: "cursor", cursor: expect.stringMatching(/^m1\./) });
      const summary = objects[1] as { kind: string; waiting: { kind: string }[]; omitted: number };
      expect(summary.kind).toBe("initial");
      expect(summary.waiting.map((item) => item.kind)).toEqual(["run_failed"]);
      expect(summary.omitted).toBe(0);
      expect(m.lines().join("\n")).not.toMatch(/run_started|run_completed/);
    }
  });

  test("vakc_cursor_survives_a_restart_of_the_command", async () => {
    const sim = simulation();
    const script = scripted(sim);
    const first = monitor(script, sim, { once: true });
    sim.at(1_000, () => script.add(1));
    expect(await first.done).toBe(0);
    const cursor = lastCursor(first);
    expect(first.lines()[0]).toMatch(CURSOR);

    // The cursor as an agent may hand it back: with the word, in quotes, broken over two lines.
    const wrapped = `"cursor ${cursor.slice(0, 20)}\n ${cursor.slice(20)}"`;
    script.add(2);
    const second = monitor(script, sim, { once: true, since: wrapped });
    expect(await second.done).toBe(0);
    expect(second.err()).toBe("");
    expect(second.lines()[0]).toBe(`cursor ${cursor}`);
    expect(second.lines().filter((line) => line.startsWith("gate "))).toEqual([GATE(2)]);

    // With `--json` the cursor is an object of its own, first and with the batch.
    script.add(3);
    const third = monitor(script, sim, { once: true, json: true, since: lastCursor(second) });
    expect(await third.done).toBe(0);
    const objects = third.lines().map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(objects.map((o) => o.kind)).toEqual(["cursor", "gate", "cursor"]);
    expect(objects[1]).toMatchObject({
      id: gateId(3),
      run_id: R,
      node_slug: "approve",
      attempt: 3,
    });
  });

  test("vakc_bad_cursor_is_refused_and_initial_is_suggested", async () => {
    const sim = simulation();
    const script = scripted(sim);
    script.add(1);
    const other = encodeCursorBase(
      emptyMonitorBase("another-project", T0, monitorDeps),
      monitorDeps,
    );
    const cases: [string, string][] = [
      ["nonsense", "it is not a cursor of kodel monitor"],
      ["w12", "it is not a cursor of kodel monitor"],
      ["m2.AAAA", "it was written by a newer kodel, upgrade kodel"],
      [other, "it is of another project"],
    ];
    for (const [since, why] of cases) {
      for (const flags of [{ once: true }, { initial: true }, { once: true, json: true }]) {
        const m = monitor(script, sim, { ...flags, since });
        expect(await m.done).toBe(MONITOR_EXIT.failed);
        expect(m.writes).toEqual([]);
        expect(m.err()).toBe(
          `kodel: this cursor cannot be used here: ${why}. Start again with: kodel monitor --once --initial\n`,
        );
      }
    }
    expect(script.looks).toBe(0);
  });

  test("vakc_monitor_ends_and_flags_as_the_contract_says", async () => {
    // A signal to stop: the cursor, and code 0.
    {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim);
      sim.at(3_000, () => script.add(1));
      sim.at(7_000, () => m.stop.abort());
      expect(await m.done).toBe(0);
      expect(m.lines().at(-1)).toMatch(CURSOR);
      expect(m.lines()).toContain(GATE(1));
      expect(m.err()).toBe("");
    }
    // The process that started it is gone: a stream and `--once` end by themselves, code 0.
    for (const once of [false, true]) {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(
        script,
        sim,
        { once, timeoutS: 0 },
        { parent: () => (sim.time() < 12_000 ? 4242 : 1) },
      );
      sim.at(600_000, () => m.stop.abort());
      expect(await m.done).toBe(0);
      expect(sim.time()).toBeLessThanOrEqual(15_000);
    }
    // No parent to begin with (started detached): nothing to lose, it goes on.
    // A parent that changed within the first moments (a wrapper that left): the one it has then counts.
    for (const parentAt of [
      () => 1,
      (ms: number) => (ms < 1_000 ? 4242 : 1),
      (ms: number) => (ms < 1_000 ? 4242 : 5151),
    ]) {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, {}, { parent: () => parentAt(sim.time()) });
      sim.at(60_000, () => m.stop.abort());
      expect(await m.done).toBe(0);
      expect(sim.time()).toBe(60_000);
    }
    // The output is closed: code 1, and nothing is written after the write that failed.
    for (const once of [false, true]) {
      const sim = simulation();
      const script = scripted(sim);
      let tries = 0;
      const m = monitor(
        script,
        sim,
        { once, since: encodeCursorBase(emptyMonitorBase(PROJECT, T0, monitorDeps), monitorDeps) },
        {
          write: async () => {
            tries += 1;
            // The first line of `--once` (its cursor) still got through; the batch does not.
            if (!once || tries > 1)
              throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
          },
        },
      );
      sim.at(1_000, () => script.add(1));
      sim.at(8_000, () => script.add(2));
      sim.at(60_000, () => m.stop.abort());
      expect(await m.done).toBe(MONITOR_EXIT.failed);
      expect(tries).toBe(once ? 2 : 1);
      expect(sim.time()).toBeLessThan(60_000);
      expect(m.err()).toBe("");
    }
    // `--timeout 1` and nothing happens: the line, the cursor, code 2.
    {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, { once: true, timeoutS: 1 });
      expect(await m.done).toBe(MONITOR_EXIT.gaveUp);
      const lines = m.lines();
      expect(lines[0]).toMatch(CURSOR);
      expect(lines[1]).toBe("still waiting: nothing happened in 1s. Not watching any more.");
      expect(lines[2]).toMatch(CURSOR);
      expect(lines).toHaveLength(3);
      // The line and its cursor are one write.
      expect(m.writes).toHaveLength(2);
      expect(sim.time()).toBe(1_000);

      const json = monitor(scripted(sim), sim, { once: true, timeoutS: 28_800, json: true });
      expect(await json.done).toBe(MONITOR_EXIT.gaveUp);
      expect(json.lines().map((line) => JSON.parse(line))).toEqual([
        { kind: "cursor", cursor: expect.any(String) },
        { kind: "still_waiting", seconds: 28_800 },
        { kind: "cursor", cursor: expect.any(String) },
      ]);
    }
    // The default says 8h.
    {
      const sim = simulation();
      const m = monitor(scripted(sim), sim, { once: true });
      expect(await m.done).toBe(MONITOR_EXIT.gaveUp);
      expect(m.lines()[1]).toBe("still waiting: nothing happened in 8h. Not watching any more.");
      expect(sim.time()).toBe(28_800_000);
    }
    // A machine that slept nine hours has not used up eight: the time asleep is one tick.
    {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, { once: true, timeoutS: 28_800 });
      sim.at(10_000, () => sim.move(9 * HOUR));
      sim.at(10_000 + 9 * HOUR + 60_000, () => script.add(1));
      expect(await m.done).toBe(0);
      expect(m.lines()).toContain(GATE(1));
      expect(m.lines().join("\n")).not.toContain("still waiting");
    }
    // `--timeout 0`: it never gives up.
    {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, { once: true, timeoutS: 0 });
      sim.at(10 * HOUR, () => script.add(1));
      expect(await m.done).toBe(0);
      expect(m.lines()).toContain(GATE(1));
    }
    // Events that keep coming do not hold the batch longer than ten seconds.
    {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, { once: true });
      for (let n = 0; n < 40; n++) sim.at(4_500 + n * 1_000, () => script.add(n + 1));
      expect(await m.done).toBe(0);
      expect(sim.time()).toBeLessThanOrEqual(5_000 + 10_000);
      expect(m.lines().filter((line) => line.startsWith("gate ")).length).toBeGreaterThanOrEqual(8);
    }
    // A `not_watching` line is no event: alone it does not end `--once`.
    {
      const sim = simulation();
      const script = scripted(sim);
      script.off = [FS_OFF];
      const since = encodeCursorBase(emptyMonitorBase(PROJECT, T0, monitorDeps), monitorDeps);
      const m = monitor(script, sim, { once: true, since, timeoutS: 12 });
      expect(await m.done).toBe(MONITOR_EXIT.gaveUp);
      expect(sim.time()).toBe(12_000);
      expect(m.lines().filter((line) => line.startsWith("not_watching fs "))).toHaveLength(1);
      // Without a cursor it is said at the head of the output.
      const fresh = monitor(script, sim, { once: true, timeoutS: 12 });
      expect(await fresh.done).toBe(MONITOR_EXIT.gaveUp);
      expect(fresh.lines()[1]?.startsWith("not_watching fs ")).toBe(true);
    }
    // The runs cannot be read for a minute: the cursor on stdout, the reason on stderr, code 1.
    {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim);
      sim.at(8_000, () => {
        script.down = "EACCES: permission denied,\nscandir '/x/.kodel/runs'";
      });
      sim.at(600_000, () => m.stop.abort());
      expect(await m.done).toBe(MONITOR_EXIT.failed);
      expect(sim.time()).toBeGreaterThanOrEqual(68_000);
      expect(sim.time()).toBeLessThanOrEqual(75_000);
      expect(m.lines().at(-1)).toMatch(CURSOR);
      expect(m.err()).toBe(
        "kodel: cannot watch the runs: EACCES: permission denied, scandir '/x/.kodel/runs'\n",
      );
    }
    // The flags.
    expect(monitorFlags({})).toEqual({
      ok: true,
      flags: { once: false, initial: false, timeoutS: 28_800, json: false },
    });
    expect(
      monitorFlags({ once: true, timeout: "0", since: "m1.x", initial: true, json: true }),
    ).toEqual({
      ok: true,
      flags: { once: true, initial: true, since: "m1.x", timeoutS: 0, json: true },
    });
    const refused = monitorFlags({ timeout: "60" });
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.message).toContain("--timeout goes with --once");
    for (const bad of ["8h", "-1", "1.5", ""]) {
      expect(monitorFlags({ once: true, timeout: bad }).ok).toBe(false);
    }
  });

  test("vakc_not_watching_fs_is_said_once", async () => {
    const sim = simulation();
    const script = scripted(sim);
    script.off = [FS_OFF];
    const m = monitor(script, sim);
    sim.at(21_000, () => script.add(1));
    sim.at(41_000, () => script.add(2));
    sim.at(60_000, () => m.stop.abort());
    expect(await m.done).toBe(0);
    // It woke nobody: no write before the first event, and it came with that event.
    expect(m.writes[0]?.at).toBe(25_000);
    expect(linesOf(m.writes[0]?.text ?? "")[0]?.startsWith("not_watching fs ")).toBe(true);
    expect(m.lines().filter((line) => line.startsWith("not_watching "))).toHaveLength(1);

    // The next process, with the cursor of this one, does not say it again.
    script.add(3);
    const next = monitor(script, sim, { once: true, since: lastCursor(m) });
    expect(await next.done).toBe(0);
    expect(next.lines()).toContain(GATE(3));
    expect(next.lines().filter((line) => line.startsWith("not_watching "))).toEqual([]);

    // A stream that is stopped before any event says it with its last cursor.
    const quiet = monitor(script, sim);
    sim.at(sim.time() + 7_000, () => quiet.stop.abort());
    expect(await quiet.done).toBe(0);
    expect(quiet.writes).toHaveLength(1);
    expect(quiet.lines()).toEqual([
      'not_watching fs "EMFILE: too many open files, watch; looking every 5 s"',
      expect.stringMatching(CURSOR),
    ]);
    // In JSON it is an object like the others.
    const json = monitor(script, sim, { json: true });
    sim.at(sim.time() + 7_000, () => json.stop.abort());
    expect(await json.done).toBe(0);
    expect(JSON.parse(json.lines()[0] ?? "{}")).toEqual({
      kind: "not_watching",
      part: "fs",
      detail: FS_OFF.detail,
    });
  });

  test("vakc_monitor_asks_to_be_started_again", async () => {
    const dir = temp("kodel-monitor-restart-");
    const configFile = join(dir, "config.yaml");
    const selfFile = join(dir, "kodel.js");
    const reset = () => {
      rmSync(configFile, { recursive: true, force: true });
      writeFileSync(configFile, "worktree:\n  mode: off\n");
      writeFileSync(selfFile, "// build 1\n");
    };

    // The project config changed (a new rule, another place for the history): code 3 at the next look.
    for (const change of [
      {
        make: () => writeFileSync(configFile, "worktree:\n  mode: off\nstorage: home\n"),
        text: "kodel: the project config changed; start the monitor again with the last cursor\n",
      },
      {
        make: () => writeFileSync(selfFile, "// build 2, a longer file\n"),
        text: "kodel: kodel was updated; start the monitor again with the last cursor\n",
      },
    ]) {
      reset();
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, {}, { restart: restartProbe({ configFile, selfFile }) });
      sim.at(3_000, () => script.add(1));
      sim.at(7_000, () => {
        change.make();
        script.add(2);
      });
      sim.at(600_000, () => m.stop.abort());
      expect(await m.done).toBe(MONITOR_EXIT.again);
      expect(sim.time()).toBe(10_000);
      expect(m.err()).toBe(change.text);
      // The batch of that look is told first, then the cursor.
      expect(m.lines().filter((line) => line.startsWith("gate "))).toEqual([GATE(1), GATE(2)]);
      expect(m.lines().at(-1)).toMatch(CURSOR);

      // Started again with that cursor it tells nothing twice.
      script.add(3);
      const again = monitor(
        script,
        sim,
        { once: true, since: lastCursor(m) },
        { restart: restartProbe({ configFile, selfFile }) },
      );
      expect(await again.done).toBe(0);
      expect(again.lines().filter((line) => line.startsWith("gate "))).toEqual([GATE(3)]);
    }
    // `--once` asks the same way, and tells what it holds first.
    {
      reset();
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(
        script,
        sim,
        { once: true, timeoutS: 0 },
        { restart: restartProbe({ configFile, selfFile }) },
      );
      sim.at(7_000, () => writeFileSync(configFile, "worktree:\n  mode: on\n"));
      expect(await m.done).toBe(MONITOR_EXIT.again);
      expect(m.lines().at(-1)).toMatch(CURSOR);
    }
    // A config that cannot be read: the monitor goes on with the one it has and says so once.
    {
      reset();
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, {}, { restart: restartProbe({ configFile, selfFile }) });
      sim.at(7_000, () => {
        rmSync(configFile);
        mkdirSync(configFile);
      });
      sim.at(12_000, () => script.add(1));
      sim.at(22_000, () => script.add(2));
      sim.at(40_000, () => m.stop.abort());
      expect(await m.done).toBe(0);
      expect(m.err()).toBe("");
      const said = m.lines().filter((line) => line.startsWith("not_watching config "));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("the project config cannot be read");
      expect(m.lines().filter((line) => line.startsWith("gate "))).toEqual([GATE(1), GATE(2)]);
    }
    // A project that never had the file, and a kodel with no file to look at, are not a change.
    {
      const probe = restartProbe({ configFile: join(dir, "none.yaml") });
      expect(await probe()).toEqual({});
      expect(await probe()).toEqual({});
      writeFileSync(join(dir, "none.yaml"), "x: 1\n");
      expect(await probe()).toEqual({ changed: "config" });
    }
  });

  test("vakc_rules_that_cannot_be_read_leave_titles_out", async () => {
    // TC-12 at the command: the host's redaction fails on a title, and from that batch on no free
    // text is written; the lines keep their shape and their ids, and the person is told once.
    const key = "sk-ant-abcdefghijklmnopqrstuvwxyz0123";
    const failing = (text: string): string => {
      if (text.includes("trips the rule")) throw new Error(`a project rule failed on ${key}`);
      return text;
    };
    for (const json of [false, true]) {
      const sim = simulation();
      const script = scripted(sim);
      const m = monitor(script, sim, { json }, { redact: failing });
      sim.at(6_000, () => script.add(1, "a customer's name"));
      sim.at(20_000, () => {
        script.add(2, "another customer");
        script.add(3, `this one trips the rule ${key}`);
      });
      sim.at(40_000, () => script.add(4, "a third customer"));
      sim.at(60_000, () => m.stop.abort());
      expect(await m.done).toBe(0);
      const [first, second, third] = m.writes.map((w) => linesOf(w.text));
      if (json) {
        expect(JSON.parse(first?.[0] ?? "{}")).toMatchObject({ title: "a customer's name" });
        for (const line of [...(second ?? []), ...(third ?? [])].slice(0, -1)) {
          expect(JSON.parse(line)).not.toHaveProperty("title");
        }
        expect((second ?? []).slice(0, 2).map((line) => JSON.parse(line).id)).toEqual([
          gateId(2),
          gateId(3),
        ]);
      } else {
        // While the rules worked the title was shown.
        expect(first?.[0]).toBe(`gate ${R} approve#1 "a customer's name" id=${gateId(1)}`);
        // The whole batch in which they failed has none, the line before the failing one too.
        expect(second?.slice(0, 2)).toEqual([GATE(2), GATE(3)]);
        expect(third?.[0]).toBe(GATE(4));
      }
      const out = m.writes.map((w) => w.text).join("");
      expect(out).not.toContain("another customer");
      expect(out).not.toContain("third customer");
      expect(out).not.toContain(key);
      expect(m.err()).toBe(
        "kodel: the project's redaction rules cannot be applied: titles and other free text are left out of the lines\n",
      );
    }
    // A caller that knows from the start says so, and nothing more is said of it.
    const sim = simulation();
    const script = scripted(sim);
    script.add(1, "a customer's name");
    const m = monitor(script, sim, { once: true, initial: true }, { titles: false });
    expect(await m.done).toBe(0);
    expect(m.lines().find((line) => line.startsWith("waiting "))).toBe(
      `waiting 1: gate ${R} approve#1 id=${gateId(1)}`,
    );
    expect(m.err()).toBe("");
  });
});

describe("vakc kodel monitor over a real project", () => {
  test("vakc_a_config_that_cannot_be_read_says_stalls_are_not_watched", async () => {
    const root = temp("kodel-monitor-config-");
    const stateDir = temp("kodel-monitor-config-state-");
    const dataDir = join(root, ".kodel");
    mkdirSync(join(dataDir, "pipelines"), { recursive: true });
    const config = join(dataDir, "config.yaml");
    writeFileSync(config, "worktree:\n  mode: off\n");
    const open = () =>
      openMonitorSource({
        host: new LocalPipelineHost({ root, heartbeatMs: 0, integrityDir: stateDir }),
        root,
        dataDir,
        place: projectPlace(dataDir),
        environment: { KODEL_STATE_DIR: stateDir, HOME: stateDir },
        launcher: { exec: process.execPath, args: ["kodel"] },
      });
    const configOff = async () =>
      (await (await open()).look()).off.filter((line) => line.part === "config");
    expect(await configOff()).toEqual([]);

    // `stalled_after_s` cannot be read: the rule is off, and the consumer is told that it is.
    writeFileSync(config, "worktree:\n  mode: off\nserve:\n  stalled_after_s: soon\n");
    const off = await configOff();
    expect(off).toHaveLength(1);
    expect(off[0]?.detail).toStartWith("an agent that goes quiet is not reported as stalled");
    expect(off[0]?.detail).toContain("the project config cannot be read");

    // Through the command: one `not_watching config` line with the start cursor, whatever the
    // command's own look at the config says of it afterwards.
    const sim = simulation(Date.now());
    const m = monitor(
      { source: await open() } as unknown as Script,
      sim,
      { once: true, timeoutS: 1 },
      { restart: restartProbe({ configFile: config }) },
    );
    expect(await m.done).toBe(MONITOR_EXIT.gaveUp);
    const said = m.lines().filter((line) => line.startsWith("not_watching config "));
    expect(said).toHaveLength(1);
    expect(said[0]).toStartWith('not_watching config "an agent that goes quiet is not reported');
  }, 60_000);

  test("vakc_monitor_writes_nothing", async () => {
    const tmp = temp("kodel-monitor-states-");
    const states = await makeStates(tmp);
    const dataDir = join(states.root, ".kodel");
    const stateDir = join(tmp, "state");
    const environment = { KODEL_STATE_DIR: stateDir, HOME: join(tmp, "home") };
    mkdirSync(environment.HOME);
    // A task an agent made waits for approval; a run cannot be read; a session record lies in the
    // folder of this checkout (whatever the reader makes of it, it must leave it as it is).
    writeFileSync(join(dataDir, "config.yaml"), "worktree:\n  mode: off\n");
    const tasks = await openTaskService({ storeRoot: dataDir, env: environment });
    const local = tasks.service.sources[0];
    if (local === undefined) throw new Error("no local source");
    await local.adapter.create(
      { title: "made by an agent", created_by: "agent" },
      { signal: new AbortController().signal },
    );
    const broken = states.runs.fork;
    const statePath = join(dataDir, "runs", broken, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), pauses: "none" }),
    );
    const sessions = sessionPlace({ base: stateDir, root: states.root }).dir;
    cpSync(
      resolve(import.meta.dir, "../../../fixtures/session-formats/v2/worker-print-before-t47"),
      join(sessions, "a_0loyw3v28_0000"),
      { recursive: true },
    );

    const open = () =>
      openMonitorSource({
        host: states.reader({ runTaskLink: askLink }),
        root: states.root,
        dataDir,
        place: projectPlace(dataDir),
        environment,
        launcher: { exec: process.execPath, args: ["kodel"] },
      });
    const run = async (flags: Partial<MonitorFlags>, stopAfterMs?: number) => {
      const sim = simulation(Date.now());
      const script = { source: await open() } as unknown as Script;
      const m = monitor(script, sim, flags);
      if (stopAfterMs !== undefined) sim.at(stopAfterMs, () => m.stop.abort());
      const code = await m.done;
      return { code, m };
    };
    // Once before the picture is taken, as the other "writes nothing" tests do: a first read may make folders.
    await run({ once: true, initial: true });
    const before = await snapshotAll(tmp);

    const once = await run({ once: true, initial: true });
    expect(once.code).toBe(0);
    const summary = once.m.lines().find((line) => line.startsWith("waiting ")) ?? "";
    expect(summary).toContain(`gate ${states.runs.gate} approve#1`);
    expect(summary).toContain(`unreadable ${broken} cannot_read`);
    expect(summary).toContain("task_approval ");
    expect(await snapshotAll(tmp)).toEqual(before);

    const stream = await run({ since: lastCursor(once.m) }, 12_000);
    expect(stream.code).toBe(0);
    const everything = await run({ json: true, since: encodeEmpty(states.root) }, 12_000);
    expect(everything.code).toBe(0);
    expect(everything.m.lines().length).toBeGreaterThan(4);
    for (const line of everything.m.lines()) expect(() => JSON.parse(line)).not.toThrow();
    expect(await snapshotAll(tmp)).toEqual(before);
  }, 120_000);

  test("vakc_monitor_runs_for_an_agent", async () => {
    const root = temp("kodel-monitor-agent-");
    const stateDir = temp("kodel-monitor-agent-state-");
    mkdirSync(join(root, ".kodel", "pipelines"), { recursive: true });
    writeFileSync(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
    const cli = async (...args: string[]) => {
      let out = "";
      let err = "";
      const code = await runCli(["--root", root, "monitor", ...args], {
        cwd: root,
        out: (text) => {
          out += text;
        },
        err: (text) => {
          err += text;
        },
        // No terminal, and the engine's mark: an agent's shell.
        interactive: false,
        confirm: async () => {
          throw new Error("the monitor asks nobody");
        },
        select: async () => {
          throw new Error("the monitor asks nobody");
        },
        environment: {
          KODEL_ENGINE: "1",
          KODEL_STATE_DIR: stateDir,
          HOME: stateDir,
          PATH: process.env.PATH ?? "",
        },
        insideSession: () => "inside",
        monitor: { signal: new AbortController().signal },
      });
      return { code, out, err };
    };
    const gaveUp = await cli("--once", "--timeout", "1");
    expect(`${gaveUp.code}: ${gaveUp.err}`).toBe("2: ");
    const lines = linesOf(gaveUp.out);
    expect(lines[0]).toMatch(CURSOR);
    expect(lines).toContain("still waiting: nothing happened in 1s. Not watching any more.");
    expect(lines.at(-1)).toMatch(CURSOR);

    const bad = await cli("--since", "nonsense");
    expect(bad.code).toBe(1);
    expect(bad.out).toBe("");
    expect(bad.err).toContain("kodel monitor --once --initial");
    const flag = await cli("--timeout", "5");
    expect(flag.code).toBe(1);
    expect(flag.out).toBe("");
    expect(flag.err).toContain("--timeout goes with --once");

    // Not a person's command: the registry the guards and the deny rules are built from has no such word.
    expect(HUMAN_ONLY_COMMANDS.filter((command) => command.includes("monitor"))).toEqual([]);
    // A worker is not told of it: neither by the instructions of its server nor where `kodel wait` is offered.
    for (const role of [undefined, "worker"] as const) {
      const text = serverInstructions(role === undefined ? {} : { role });
      expect(text).toContain("kodel wait");
      expect(text).not.toMatch(/\bmonitor\b/);
    }
    const nextStep = readFileSync(
      resolve(import.meta.dir, "../../pipeline-core/src/next-step.ts"),
      "utf8",
    );
    expect(nextStep).toContain("kodel wait");
    expect(nextStep).not.toMatch(/\bmonitor\b/);
  }, 60_000);

  test("vakc_event_id_is_stable", async () => {
    // TC-50, the monitor's half: the gate that waits has one id in the summary of `--initial`, after
    // a cursor that was refused, as an event of a cursor that holds nothing, and in every new process.
    const tmp = temp("kodel-monitor-ids-");
    const states = await makeStates(tmp);
    const run = states.runs.gate;
    const id = factId("gate", monitorKey.gate(run, "approve", 1), monitorDeps);
    const environment = {
      PATH: process.env.PATH ?? "",
      HOME: join(tmp, "home"),
      KODEL_STATE_DIR: join(tmp, "state"),
    };
    mkdirSync(environment.HOME);
    const main = resolve(import.meta.dir, "../src/main.ts");
    // Each call is a process of its own: nothing is carried from one to the next but the disk.
    const cli = (...args: string[]) => {
      const done = spawnSync(process.execPath, [main, "--root", states.root, "monitor", ...args], {
        cwd: states.root,
        env: environment,
        encoding: "utf8",
        timeout: 60_000,
      });
      return { code: done.status, out: done.stdout, err: done.stderr };
    };
    const idsOf = (line: string | undefined) =>
      [...(line ?? "").matchAll(new RegExp(`gate ${run} approve#1 .*?id=(ev_[0-9a-f]+)`, "g"))].map(
        (match) => match[1],
      );
    const summaryOf = (out: string) => linesOf(out).find((line) => line.startsWith("waiting "));

    const first = cli("--once", "--initial");
    expect(`${first.code}: ${first.err}`).toBe("0: ");
    expect(idsOf(summaryOf(first.out))).toEqual([id]);

    // A cursor that cannot be used gives nothing; the start it advises names the gate by the same id.
    const refused = cli("--once", "--since", "m1.nonsense");
    expect(refused.code).toBe(1);
    expect(refused.out).toBe("");
    expect(refused.err).toContain("kodel monitor --once --initial");
    const again = cli("--once", "--initial");
    expect(`${again.code}: ${again.err}`).toBe("0: ");
    expect(idsOf(summaryOf(again.out))).toEqual([id]);

    // As an event, not a summary: from a cursor of this project that holds nothing.
    const project = (
      await openMonitorSource({
        host: states.reader(),
        root: states.root,
        dataDir: join(states.root, ".kodel"),
        place: projectPlace(join(states.root, ".kodel")),
        environment,
        launcher: { exec: process.execPath, args: [main] },
      })
    ).project;
    const everything = cli("--once", "--since", encodeEmpty(project));
    expect(`${everything.code}: ${everything.err}`).toBe("0: ");
    const event = linesOf(everything.out).find((line) => line.startsWith(`gate ${run} `));
    expect(idsOf(event)).toEqual([id]);
    expect(event?.endsWith(` id=${id}`)).toBe(true);
  }, 240_000);
});

describe("fhxb an sdk agent seen by the monitor (TASK-FHXB, AC-6)", () => {
  test("fhxb_monitor_does_not_call_an_sdk_agent_at_a_wait_stalled", () => {
    // A live sdk agent whose run waits for the person, quiet far past the limit: alive, not stuck.
    const worker = monitorWorkerOf([
      {
        id: "a_000000001_fake",
        name: `kw-${R}`,
        command: "claude -p --input-format stream-json",
        status: { state: "running" },
        mode: "sdk",
        agent: { engine: "claude" },
      },
    ]);
    expect(worker).toMatchObject({ state: "running", terminal: true, look: "logs" });
    const run: ServeRunView = {
      runId: R,
      status: "running",
      canNote: true,
      waitsForPerson: true,
      noted: [],
      idleAtWait: true,
      marksAt: T0 + 2 * HOUR,
      ...(worker === undefined ? {} : { worker }),
    };
    expect(stalledWorker(run, { now: T0 + 2 * HOUR, stalledMs: 60_000, quietFrom: T0 })).toBe(
      undefined,
    );
  });
});
