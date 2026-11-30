/**
 * Following an event source (TASK-VAKC): batches and their cursors, the quiet window of `--once`, the
 * file-system hints and the safety look, on a clock and a watcher the tests drive. The last test opens
 * a real watcher, where the platform has one.
 */
import { describe, expect, test } from "bun:test";
import { watch as fsWatch } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyMonitorBase,
  factId,
  MONITOR_LIMITS,
  type MonitorFact,
  type MonitorOff,
  monitorKey,
} from "@kodel-ai/pipeline-core";
import {
  createEventSource,
  type EventBatch,
  type EventHint,
  type EventLook,
  type EventSource,
  followEvents,
  type HintWatch,
  interruptibleSleep,
  monitorDeps,
  openEventHints,
} from "../src";
import { fakeHost, kinds, runAt, T0 } from "./helpers/fake-events";

const R = "r_0mx0dhxwy_xwk7";
const PROJECT = "project-one";
const HOUR = 3_600_000;

/** A clock that moves only in a sleep, and things planned to happen at moments of it. */
function simulation() {
  let at = T0;
  const plan: { at: number; run: () => void }[] = [];
  return {
    now: () => at,
    /** Milliseconds since the start. */
    time: () => at - T0,
    at(ms: number, run: () => void) {
      plan.push({ at: T0 + ms, run });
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

/** A source whose facts a test sets, which notes every look and takes hints from the test. */
function scripted(sim: ReturnType<typeof simulation>) {
  const script = {
    facts: [] as MonitorFact[],
    off: [] as MonitorOff[],
    looks: [] as { at: number; part: unknown; quietFrom: number | undefined }[],
    /** How long a look takes (a confirming read). */
    lookMs: 0,
    watching: 0,
    stopped: 0,
    onHint: undefined as ((hint: EventHint) => void) | undefined,
    add(n: number) {
      script.facts.push({
        kind: "gate",
        id: factId("gate", monitorKey.gate(R, "approve", n), monitorDeps),
        run_id: R,
        pipeline: "dev",
        node_slug: "approve",
        attempt: n,
        command: `kodel gate approve|reject ${R}`,
        at: new Date(sim.now()).toISOString(),
        part: "runs",
      });
    },
    hint(hint: EventHint = { runs: [R] }) {
      script.onHint?.(hint);
    },
    source: {
      project: PROJECT,
      async look(part, options): Promise<EventLook> {
        script.looks.push({
          at: sim.time(),
          part: part ?? "full",
          quietFrom: options?.quietFrom,
        });
        const at = sim.now();
        sim.move(script.lookMs);
        return {
          project: PROJECT,
          at,
          parts: {
            runs: { read: "full", facts: [...script.facts] },
            tracker: { read: "full", facts: [] },
            agents: { read: "full", facts: [] },
          },
          runs: { read: true, list: [], unreadable: [] },
          off: [...script.off],
          full: part === undefined,
          unconfirmed: [],
        };
      },
      open: () => ({ ok: false, code: "NOT_A_CURSOR", why: "not used" }),
      hints(onHint) {
        script.onHint = onHint;
        script.watching += 1;
        return () => {
          script.onHint = undefined;
          script.stopped += 1;
        };
      },
    } satisfies EventSource,
  };
  return script;
}

function following(
  sim: ReturnType<typeof simulation>,
  script: ReturnType<typeof scripted>,
  more: Partial<Parameters<typeof followEvents>[1]> = {},
) {
  const stop = new AbortController();
  const batches: { at: number; batch: EventBatch }[] = [];
  const end = followEvents(script.source, {
    base: emptyMonitorBase(PROJECT, T0, monitorDeps),
    signal: stop.signal,
    now: sim.now,
    sleep: sim.sleep,
    onBatch: (batch) => {
      batches.push({ at: sim.time(), batch });
    },
    ...more,
  });
  return { stop, batches, end };
}
const attempts = (batch: EventBatch) => batch.events.map((event) => event.attempt);

describe("vakc following the event source", () => {
  test("vakc_stream_writes_each_batch_with_its_cursor", async () => {
    const sim = simulation();
    const script = scripted(sim);
    script.off.push({
      part: "fs",
      detail: "EMFILE: too many open files, watch; looking every 5 s",
    });
    sim.at(1_000, () => {
      script.add(1);
      script.hint();
    });
    const batches: EventBatch[] = [];
    const { stop, end } = following(sim, script, {
      onBatch: (batch) => {
        batches.push(batch);
        // The consumer is busy with the first batch while three more things begin to wait.
        if (batches.length === 1) {
          for (const n of [2, 3, 4]) {
            script.add(n);
            script.hint();
          }
        }
      },
    });
    sim.at(60_000, () => stop.abort());
    const done = await end;

    // Two batches in a minute: no batch for a look that found nothing.
    expect(batches.map(attempts)).toEqual([[1], [2, 3, 4]]);
    // Each batch has the cursor that holds its events: a consumer that writes both as one record
    // never has an event without its cursor.
    const [first, second] = batches as [EventBatch, EventBatch];
    expect(first.cursor).toMatch(/^m1\.[A-Za-z0-9_-]+$/);
    expect(second.cursor).not.toBe(first.cursor);
    expect(second.base.r).toHaveLength(4);
    // What is not watched is said with the first batch, not on its own, and once.
    expect(first.said).toEqual([
      { part: "fs", detail: "EMFILE: too many open files, watch; looking every 5 s" },
    ]);
    expect(second.said).toEqual([]);
    expect(done).toMatchObject({ why: "aborted", said: [] });
    expect(script.stopped).toBe(1);

    // A stream in which nothing happens gives nothing at all; the line it owes waits for its end.
    const idleSim = simulation();
    const idle = scripted(idleSim);
    idle.off.push({ part: "fs", detail: "no watch" });
    const still = following(idleSim, idle);
    idleSim.at(30_000, () => still.stop.abort());
    const over = await still.end;
    expect(still.batches).toEqual([]);
    expect(over.why).toBe("aborted");
    expect(over.said).toEqual([{ part: "fs", detail: "no watch" }]);
    expect(over.base.o).toEqual(["fs"]);
  });

  test("vakc_once_exits_after_quiet_window_with_whole_batch", async () => {
    const sim = simulation();
    const script = scripted(sim);
    sim.at(1_000, () => {
      script.add(1);
      script.hint();
    });
    // Two more within the quiet window; the second with no hint, found by the look that ends the window.
    sim.at(1_600, () => {
      script.add(2);
      script.hint();
    });
    sim.at(2_500, () => script.add(3));
    const first = following(sim, script, { once: true });
    const done = await first.end;
    expect(done.why).toBe("once");
    expect(first.batches.map(({ batch }) => attempts(batch))).toEqual([[1, 2, 3]]);
    // About two seconds after the last event, and never held for longer than the cap.
    const exitedAt = first.batches[0]?.at ?? 0;
    expect(exitedAt).toBe(3_750 + MONITOR_LIMITS.quietMs);
    expect(done.cursor).toBe(first.batches[0]?.batch.cursor ?? "");
    expect(script.stopped).toBe(1);

    // What began to wait while no monitor ran comes to the next process, and nothing it had comes again.
    script.add(4);
    const second = following(sim, script, { once: true, base: done.base });
    const again = await second.end;
    expect(second.batches.map(({ batch }) => attempts(batch))).toEqual([[4]]);
    expect(again.why).toBe("once");

    // Events that never stop: the batch leaves at the cap.
    const busySim = simulation();
    const busy = scripted(busySim);
    for (let n = 1; n <= 40; n++) {
      busySim.at(n * 1_000, () => {
        busy.add(n);
        busy.hint();
      });
    }
    const capped = following(busySim, busy, { once: true });
    await capped.end;
    const [only] = capped.batches;
    expect(capped.batches).toHaveLength(1);
    expect(only?.at).toBeLessThanOrEqual(1_150 + MONITOR_LIMITS.quietCapMs + 500);
    expect(only?.batch.events.length).toBeGreaterThanOrEqual(9);
  });

  test("vakc_timeout_is_counted_by_ticks_lived", async () => {
    // A second with nothing: the watch gives up, with a cursor.
    const sim = simulation();
    const script = scripted(sim);
    const short = await following(sim, script, { once: true, timeoutMs: 1_000 }).end;
    expect(short.why).toBe("timeout");
    expect(sim.time()).toBe(1_000);
    expect(short.cursor).toMatch(/^m1\./);

    // The machine sleeps nine hours under a timeout of eight: the sleep counts as one tick.
    const napSim = simulation();
    const nap = scripted(napSim);
    napSim.at(12_000, () => napSim.move(9 * HOUR));
    const napping = following(napSim, nap, { once: true, timeoutMs: 8 * HOUR });
    napSim.at(9 * HOUR + 60_000, () => napping.stop.abort());
    expect((await napping.end).why).toBe("aborted");
    // After the gap nothing is known of the time slept through: a quiet agent is quiet from now.
    const after = nap.looks.find((look) => look.at > 9 * HOUR);
    expect(after?.quietFrom).toBe(T0 + (after?.at ?? 0));
    expect(nap.looks[1]?.quietFrom).toBe(0);
  });

  test("vakc_an_fs_event_wakes_the_source_before_the_safety_poll", async () => {
    const sim = simulation();
    const script = scripted(sim);
    sim.at(1_000, () => {
      script.add(1);
      script.hint({ runs: [R] });
    });
    const { stop, batches, end } = following(sim, script);
    sim.at(4_000, () => stop.abort());
    await end;
    // The look comes 150 ms after the hint, at the run it names, long before the safety look.
    expect(script.looks.map((look) => [look.at, look.part])).toEqual([
      [0, "full"],
      [1_000 + MONITOR_LIMITS.hintDebounceMs, { runs: [R] }],
    ]);
    expect(batches.map(({ at, batch }) => [at, kinds(batch.events)])).toEqual([[1_150, ["gate"]]]);
  });

  test("vakc_a_missed_fs_event_is_caught_by_the_safety_poll", async () => {
    const sim = simulation();
    const script = scripted(sim);
    // The disk changed and the watcher said nothing.
    sim.at(1_000, () => script.add(1));
    const { stop, batches, end } = following(sim, script);
    sim.at(7_000, () => stop.abort());
    await end;
    expect(script.looks.map((look) => [look.at, look.part])).toEqual([
      [0, "full"],
      [MONITOR_LIMITS.safetyMs, "full"],
    ]);
    expect(batches.map(({ at }) => at)).toEqual([MONITOR_LIMITS.safetyMs]);
  });

  test("vakc_hints_are_coalesced_and_idle_is_one_look_per_tick", async () => {
    const burst = async (lookMs: number) => {
      const sim = simulation();
      const script = scripted(sim);
      script.lookMs = lookMs;
      // Fifty hints in one second.
      for (let i = 0; i < 50; i++) sim.at(1_000 + i * 20, () => script.hint({ runs: [R] }));
      const { stop, end } = following(sim, script);
      sim.at(33_000, () => stop.abort());
      await end;
      return script.looks;
    };
    const looks = await burst(0);
    const inBurst = looks.filter((look) => look.at >= 1_000 && look.at < 2_000);
    expect(inBurst.map((look) => look.at)).toEqual([1_150, 1_650]);
    expect(inBurst.every((look) => look.part !== "full")).toBe(true);
    for (let i = 1; i < looks.length; i++) {
      const gap = (looks[i]?.at ?? 0) - (looks[i - 1]?.at ?? 0);
      expect(gap).toBeGreaterThanOrEqual(MONITOR_LIMITS.minLookGapMs);
    }
    // Thirty seconds of rest: one whole look per safety tick, nothing between.
    const rest = looks.filter((look) => look.at > 3_000);
    expect(rest.map((look) => look.part)).toEqual(Array(6).fill("full"));
    expect(rest.map((look) => look.at)).toEqual([5_000, 10_000, 15_000, 20_000, 25_000, 30_000]);

    // With a confirming read in every look (a second each) the looks are no closer together.
    const slow = await burst(MONITOR_LIMITS.confirmMs);
    const slowBurst = slow.filter((look) => look.at >= 1_000 && look.at < 2_000);
    expect(slowBurst.length).toBeLessThanOrEqual(2);
    for (let i = 1; i < slow.length; i++) {
      expect((slow[i]?.at ?? 0) - (slow[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(1_000);
    }
  });
});

/** A watcher a test drives: which folders are watched, how, and what each is told. */
function fakeWatch(fail: (dir: string) => Error | undefined = () => undefined) {
  const open = new Map<
    string,
    { recursive: boolean; change: (file?: string) => void; error: (error: unknown) => void }
  >();
  const calls: string[] = [];
  const watch: HintWatch = (dir, options, onChange, onError) => {
    calls.push(dir);
    const error = fail(dir);
    if (error !== undefined) throw error;
    open.set(dir, { recursive: options.recursive, change: onChange, error: onError });
    return { close: () => void open.delete(dir) };
  };
  return { watch, open, calls };
}
const errno = (code: string, message: string) => Object.assign(new Error(message), { code });

describe("vakc the file-system hints", () => {
  test("vakc_watching_that_fails_falls_back_to_the_safety_poll", () => {
    // The watcher of the runs cannot be opened; the folder of the tasks is not there.
    let at = T0;
    let limit: Error | undefined = errno("EMFILE", "EMFILE: too many open files, watch");
    const fake = fakeWatch((dir) =>
      dir === "/p/runs"
        ? limit
        : dir === "/p/tasks"
          ? errno("ENOENT", "no such folder")
          : undefined,
    );
    const off: (string | undefined)[] = [];
    const hints: EventHint[] = [];
    const watching = openEventHints({
      runsRoot: "/p/runs",
      tasksDir: "/p/tasks",
      sessionsDir: "/p/sessions",
      platform: "linux",
      bun: false,
      watch: fake.watch,
      now: () => at,
      onHint: (hint) => hints.push(hint),
      onOff: (detail) => off.push(detail),
    });
    // The failure is said with what is done instead; the missing folder is no failure, and the
    // sessions are watched all the same.
    expect(off).toEqual(["EMFILE: too many open files, watch; looking every 5 s"]);
    expect([...fake.open.keys()]).toEqual(["/p/sessions"]);
    fake.open.get("/p/sessions")?.change("a_0mx0dhy00_k3p9");
    expect(hints).toEqual(["full"]);

    // Tried again with a growing pause: 5 s, 10 s, 20 s, … and never more than five minutes apart.
    const tries: number[] = [];
    for (let tick = 1; tick <= 400; tick++) {
      at = T0 + tick * MONITOR_LIMITS.safetyMs;
      const before = fake.calls.filter((dir) => dir === "/p/runs").length;
      watching.tick();
      if (fake.calls.filter((dir) => dir === "/p/runs").length > before) tries.push(at - T0);
    }
    const gaps = tries.map((time, i) => time - (tries[i - 1] ?? 0));
    expect(gaps.slice(0, 7)).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000]);
    expect(Math.max(...gaps)).toBe(MONITOR_LIMITS.watchRetryMaxMs);
    // The folder that is not there is tried at every tick, so one made later is watched.
    expect(fake.calls.filter((dir) => dir === "/p/tasks").length).toBeGreaterThan(400);
    expect(off).toHaveLength(1);

    // The limit goes: the next try opens the watcher and the line is taken back.
    limit = undefined;
    at += MONITOR_LIMITS.watchRetryMaxMs;
    watching.tick();
    expect(fake.open.has("/p/runs")).toBe(true);
    // It is believed once it has stayed open for a safety look: a system may refuse a watch only
    // after it was opened, and such a try must not reset the pauses.
    expect(off).toHaveLength(1);
    at += MONITOR_LIMITS.safetyMs;
    watching.tick();
    expect(off.at(-1)).toBeUndefined();

    // Refused after it was opened, at every try: the pauses grow all the same.
    const late = fakeWatch();
    let lateAt = T0;
    const lateOff: (string | undefined)[] = [];
    const lateWatching = openEventHints({
      runsRoot: "/p/runs",
      platform: "darwin",
      bun: false,
      watch: late.watch,
      now: () => lateAt,
      onHint: () => {},
      onOff: (detail) => lateOff.push(detail),
    });
    const opens: number[] = [];
    for (let tick = 0; tick <= 40; tick++) {
      lateAt = T0 + tick * MONITOR_LIMITS.safetyMs;
      const before = late.calls.length;
      lateWatching.tick();
      if (late.calls.length > before || tick === 0) opens.push(lateAt - T0);
      late.open.get("/p/runs")?.error(errno("EMFILE", "EMFILE: too many open files, watch"));
    }
    expect(opens.slice(0, 5)).toEqual([0, 5_000, 15_000, 35_000, 75_000]);
    expect(lateOff).toEqual([undefined, "EMFILE: too many open files, watch; looking every 5 s"]);
    lateWatching.close();

    // A watcher that fails after it was opened closes; the others go on.
    fake.open.get("/p/sessions")?.error(errno("EPERM", "EPERM: operation not permitted, watch"));
    expect(off.at(-1)).toBe("EPERM: operation not permitted, watch; looking every 5 s");
    expect(fake.open.has("/p/runs")).toBe(true);
    watching.close();
    expect(fake.open.size).toBe(0);
  });

  test("vakc_run_folders_are_watched_one_by_one_on_linux", () => {
    // TC-32, Linux: no recursive watch. The state is a temporary file renamed in the run's folder and
    // the journal is appended to there, so each open run has a watcher of its own folder.
    const fake = fakeWatch();
    const hints: EventHint[] = [];
    const watching = openEventHints({
      runsRoot: "/p/runs",
      platform: "linux",
      bun: false,
      watch: fake.watch,
      onHint: (hint) => hints.push(hint),
      onOff: () => {},
    });
    expect(fake.open.get("/p/runs")?.recursive).toBe(false);
    // A new run: its folder appears in the folder of the runs.
    fake.open.get("/p/runs")?.change(R);
    watching.openRuns([R]);
    const dir = join("/p/runs", R);
    expect(fake.open.get(dir)?.recursive).toBe(false);
    fake.open.get(dir)?.change("state.json.tmp-1");
    fake.open.get(dir)?.change("state.json");
    fake.open.get(dir)?.change("journal.jsonl");
    expect(hints).toEqual(Array(4).fill({ runs: [R] }));
    expect(watching.watching()).toBe(2);
    // The run is read ended: its watcher is closed.
    watching.openRuns([]);
    expect(fake.open.has(dir)).toBe(false);
    expect(watching.watching()).toBe(1);
    watching.close();

    // macOS: one recursive watcher per folder; a change names its run by the first part of its path.
    const mac = fakeWatch();
    const macHints: EventHint[] = [];
    const onMac = openEventHints({
      runsRoot: "/p/runs",
      tasksDir: "/p/tasks",
      sessionsDir: "/p/sessions",
      platform: "darwin",
      bun: false,
      watch: mac.watch,
      onHint: (hint) => macHints.push(hint),
      onOff: () => {},
    });
    onMac.openRuns([R]);
    expect([...mac.open.keys()]).toEqual(["/p/runs", "/p/tasks", "/p/sessions"]);
    expect([...mac.open.values()].every((watcher) => watcher.recursive)).toBe(true);
    mac.open.get("/p/runs")?.change(`${R}/journal.jsonl`);
    mac.open.get("/p/runs")?.change(".tmp-listing");
    mac.open.get("/p/tasks")?.change("TASK-VAKC.yaml");
    // Of the sessions only the first level counts: a session that came or went.
    mac.open.get("/p/sessions")?.change("a_0mx0dhy00_k3p9");
    mac.open.get("/p/sessions")?.change("a_0mx0dhy00_k3p9/stdout.log");
    expect(macHints).toEqual([{ runs: [R] }, "tasks", "full"]);
    onMac.close();
  });

  test("vakc_no_watch_under_bun_or_on_windows", () => {
    for (const [platform, bun, word] of [
      ["linux", true, "under Bun"],
      ["win32", false, "on Windows"],
    ] as const) {
      const fake = fakeWatch();
      const off: (string | undefined)[] = [];
      const watching = openEventHints({
        runsRoot: "/p/runs",
        platform,
        bun,
        watch: fake.watch,
        onHint: () => {},
        onOff: (detail) => off.push(detail),
      });
      watching.openRuns([R]);
      watching.tick();
      // Nothing is opened, and it is said, with what is done instead.
      expect(fake.calls).toEqual([]);
      expect(off).toEqual([`file-system events are not used ${word}; looking every 5 s`]);
      watching.close();
    }
  });

  test("vakc_not_watching_fs_reaches_the_look_only_while_hints_are_taken", async () => {
    const fake = fakeHost([{ id: runAt(T0), status: "running" }]);
    const source = createEventSource({
      project: PROJECT,
      host: fake.host,
      now: () => T0,
      watch: {
        runsRoot: "/p/runs",
        platform: "linux",
        bun: false,
        watch: () => {
          throw errno("EMFILE", "EMFILE: too many open files, watch");
        },
      },
    });
    const fs = (look: EventLook) => look.off.filter((line) => line.part === "fs");
    // A reader that only looks (the inbox) says nothing of a watch it never asked for.
    expect(fs(await source.look())).toEqual([]);
    const stop = source.hints(() => {});
    expect(fs(await source.look())).toEqual([
      { part: "fs", detail: "EMFILE: too many open files, watch; looking every 5 s" },
    ]);
    stop();
    expect(fs(await source.look())).toEqual([]);
  });

  test("vakc_real_fs_watch_wakes_the_monitor", async () => {
    const required = process.env.KODEL_REQUIRE_FSWATCH === "1";
    const dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-fswatch-")));
    try {
      // Whether this runtime and this place give file-system events at all: a sandbox and Bun do not.
      const probe = await new Promise<string | undefined>((resolve) => {
        let watcher: ReturnType<typeof fsWatch> | undefined;
        const done = (why: string | undefined) => {
          clearTimeout(timer);
          watcher?.close();
          resolve(why);
        };
        const timer = setTimeout(() => done("fs.watch gave no event in 2 s"), 2_000);
        try {
          watcher = fsWatch(dir, { recursive: process.platform === "darwin" }, () =>
            done(undefined),
          );
          watcher.on("error", (error) => done(String(error)));
          void writeFile(join(dir, "probe"), "x");
        } catch (error) {
          done(String(error));
        }
      });
      if (probe !== undefined) {
        const reason = `fs.watch cannot be used here (${process.versions.bun === undefined ? "node" : "bun"}, ${process.platform}): ${probe}`;
        if (required) throw new Error(`KODEL_REQUIRE_FSWATCH=1, but ${reason}`);
        console.log(`skipped vakc_real_fs_watch_wakes_the_monitor: ${reason}`);
        return;
      }
      const runsRoot = join(dir, "runs");
      await mkdir(join(runsRoot, R), { recursive: true });
      const fake = fakeHost([{ id: R, status: "running" }]);
      const source = createEventSource({
        project: PROJECT,
        host: fake.host,
        // The runtime was just seen to give events, whichever it is.
        watch: { runsRoot, bun: false },
      });
      const first = await source.look();
      const stop = new AbortController();
      const started = Date.now();
      let toldAt: number | undefined;
      const end = followEvents(source, {
        base: emptyMonitorBase(PROJECT, first.at, monitorDeps),
        signal: stop.signal,
        now: Date.now,
        sleep: interruptibleSleep,
        onBatch: (batch) => {
          if (kinds(batch.events).includes("gate")) {
            toldAt = Date.now();
            stop.abort();
          }
        },
      });
      // After the first look of the watch a gate opens, and the run's state is written.
      await new Promise((resolve) => setTimeout(resolve, 600));
      (fake.runs[0] as { gate?: unknown }).gate = { node: "approve", attempt: 1 };
      const changedAt = Date.now();
      await writeFile(join(runsRoot, R, "state.json"), "{}");
      const guard = setTimeout(() => stop.abort(), 8_000);
      await end;
      clearTimeout(guard);
      expect(toldAt).toBeDefined();
      // Before the safety look could have seen it.
      expect((toldAt ?? Number.POSITIVE_INFINITY) - changedAt).toBeLessThan(4_000);
      expect((toldAt ?? 0) - started).toBeLessThan(MONITOR_LIMITS.safetyMs + 600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
