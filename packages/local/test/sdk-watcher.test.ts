import { describe, expect, test } from "bun:test";
import {
  parseWatchLine,
  SdkWatcher,
  turnEndsSession,
  WATCH_FAILED_TEXT,
  WATCH_GAVE_UP_CODE,
  WATCH_IDLE_FIRST_MS,
  WATCH_IDLE_MAX_MS,
  WATCH_RETRY_MS,
  type WatchProcess,
  wakeText,
} from "../src/sdk-watcher";
import { ManualTimers } from "./helpers/attach-fakes";

const RUN = "r_000000000_0000";

/** A watcher process the test answers by hand. */
class FakeWatch {
  spawned: { argv: string[]; env: Record<string, string> }[] = [];
  private answers: ((result: { code: number | null; stdout: string }) => void)[] = [];
  killed = 0;
  spawn = (argv: string[], env: Record<string, string>): WatchProcess => {
    this.spawned.push({ argv, env });
    return {
      done: new Promise((resolve) => this.answers.push(resolve)),
      kill: () => {
        this.killed++;
      },
    };
  };
  get live(): number {
    return this.answers.length;
  }
  answer(line: object | string, code: number | null = 0): void {
    const resolve = this.answers.shift();
    if (!resolve) throw new Error("no watcher runs");
    resolve({ code, stdout: typeof line === "string" ? line : `${JSON.stringify(line)}\n` });
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = (over: { started?: number; lastCall?: () => number | undefined } = {}) => {
  const watch = new FakeWatch();
  const timers = new ManualTimers();
  const told: string[] = [];
  const ends: { code: number; error?: string }[] = [];
  let busy = false;
  const watcher = new SdkWatcher({
    wake: { argv: ["kodel", "wait", RUN, "--json", "--timeout", "600"], env: { PATH: "/bin" } },
    spawn: watch.spawn,
    timers,
    sessionStarted: over.started ?? 1_000,
    busy: () => busy,
    lastCall: over.lastCall ?? (() => undefined),
    tell: (text) => told.push(text),
    end: (how) => ends.push(how),
  });
  return {
    watch,
    timers,
    told,
    ends,
    watcher,
    setBusy: (value: boolean) => {
      busy = value;
    },
  };
};

const decided = (seq: number, at: number, what = 'approved at "plan"') => ({
  run: RUN,
  outcome: "decided",
  run_over: false,
  last_decision: { seq, at, what },
});

describe("the watcher of an sdk session (TASK-FHXB, D-10)", () => {
  test("fhxb_holder_tells_the_agent_once_per_decision", async () => {
    let lastCall: number | undefined;
    const s = setup({ started: 1_000, lastCall: () => lastCall });
    // one watcher at once, at the start
    s.watcher.start();
    s.watcher.start();
    expect(s.watch.live).toBe(1);
    expect(s.watch.spawned[0]?.argv).toEqual(["kodel", "wait", RUN, "--json", "--timeout", "600"]);

    // a decision made before the watcher started, after the session did: told once
    s.watch.answer({ ...decided(41, 2_000), outcome: "not_waiting" });
    await flush();
    expect(s.told).toEqual([wakeText(RUN, 'approved at "plan"')]);
    expect(s.told[0]).toBe(
      `Kodel run ${RUN}: approved at "plan". Call pipeline_next_step with run_id ${RUN} and go on from its answer; never call pipeline_start.`,
    );
    // the same decision again: silence, and the run waits for nobody, so the next look is later
    expect(s.watch.live).toBe(1);
    s.watch.answer({ ...decided(41, 2_000), outcome: "not_waiting" });
    await flush();
    expect(s.told.length).toBe(1);
    expect(s.watch.live).toBe(0);
    s.timers.advance(WATCH_IDLE_FIRST_MS);
    expect(s.watch.live).toBe(1);

    // a decision earlier than the agent's last call of kodel: the agent saw it in an answer of kodel
    lastCall = 5_000;
    s.watch.answer(decided(42, 4_000));
    await flush();
    expect(s.told.length).toBe(1);
    // a decision at the same time as the last call: told
    s.watch.answer(decided(43, 5_000));
    await flush();
    expect(s.told.length).toBe(2);

    // a decision while a turn runs: it waits for the end of the turn and is judged then
    s.setBusy(true);
    const looks = s.watch.spawned.length;
    s.watch.answer(decided(44, 6_000));
    await flush();
    expect(s.told.length).toBe(2);
    // and no look is made while it waits: one would answer `not_waiting` with the same decision at once, over and over
    expect(s.watch.live).toBe(0);
    expect(s.watch.spawned.length).toBe(looks);
    s.timers.advance(WATCH_IDLE_MAX_MS);
    expect(s.watch.live).toBe(0);
    // the agent called kodel during that turn, after the decision: silence at the end
    lastCall = 7_000;
    s.setBusy(false);
    s.watcher.idle();
    expect(s.told.length).toBe(2);
    // another one, and the turn ends with no later call: told at the end
    s.setBusy(true);
    s.watch.answer(decided(45, 8_000, 'rejected at "plan"'));
    await flush();
    s.setBusy(false);
    s.watcher.idle();
    expect(s.told.at(-1)).toBe(wakeText(RUN, 'rejected at "plan"'));
    expect(s.told.length).toBe(3);

    // the watching goes on as long as the session lives, never two at once
    expect(s.watch.live).toBe(1);
    s.watcher.stop();
    expect(s.watch.killed).toBe(1);
  });

  test("fhxb_sdk_gate_decision_wakes_the_session_once: a turn's end looks at once, not after a quiet spell", async () => {
    // The run waited for nobody while the agent worked: the next look waits out a quiet spell.
    const s = setup({ started: 1_000, lastCall: () => 3_000 });
    s.watcher.start();
    s.watch.answer({ run: RUN, outcome: "not_waiting", run_over: false });
    await flush();
    expect(s.watch.live).toBe(0);
    // The agent's turn ends (it came to a gate): the watcher looks at once, and the spell starts short again.
    s.watcher.idle();
    expect(s.watch.live).toBe(1);
    expect(s.watch.spawned).toHaveLength(2);
    // The person decides at the gate: told within the look, not minutes later.
    s.watch.answer(decided(50, 4_000));
    await flush();
    expect(s.told).toEqual([wakeText(RUN, 'approved at "plan"')]);
    // The spell's timer does not start a second watcher beside the one that runs.
    s.timers.advance(WATCH_IDLE_MAX_MS);
    expect(s.watch.live).toBe(1);
    // A turn's end while a watcher runs, or after a failure (a retry waits its time), starts nothing more.
    s.watcher.idle();
    expect(s.watch.live).toBe(1);
    s.watch.answer("not json", 1);
    await flush();
    s.watcher.idle();
    expect(s.watch.live).toBe(0);
    s.timers.advance(WATCH_RETRY_MS);
    expect(s.watch.live).toBe(1);
    s.watcher.stop();
  });

  test("fhxb_holder_tells_the_agent_once_per_decision: an old decision from before the session is silence", async () => {
    const s = setup({ started: 10_000 });
    s.watcher.start();
    s.watch.answer({ ...decided(3, 9_999), outcome: "not_waiting" });
    await flush();
    expect(s.told).toEqual([]);
    // no decision at all: silence, and later looks are rarer, up to five minutes
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      let waited = 0;
      while (s.watch.live === 0) {
        s.timers.advance(1_000);
        waited += 1_000;
      }
      delays.push(waited);
      s.watch.answer({ run: RUN, outcome: "not_waiting", run_over: false });
      await flush();
    }
    expect(delays[0]).toBe(WATCH_IDLE_FIRST_MS);
    expect(delays[1]).toBe(2 * WATCH_IDLE_FIRST_MS);
    expect(delays.at(-1)).toBe(WATCH_IDLE_MAX_MS);
    // the run waits again and the watcher gives up at its time: a quiet start of another, at once
    while (s.watch.live === 0) s.timers.advance(1_000);
    s.watch.answer({ run: RUN, outcome: "gave_up", run_over: false }, WATCH_GAVE_UP_CODE);
    await flush();
    expect(s.watch.live).toBe(1);
    expect(s.told).toEqual([]);
    expect(s.ends).toEqual([]);
  });

  test("fhxb_idle_holder_turn_or_watcher_failure_ends_the_session", async () => {
    // a turn the holder began that ended in an error or without a call of kodel ends the session
    expect(turnEndsSession("start", "ok", false)).toBe(true);
    expect(turnEndsSession("wake", "ok", false)).toBe(true);
    expect(turnEndsSession("wake", "error", true)).toBe(true);
    expect(turnEndsSession("wake", "ok", true)).toBe(false);
    expect(turnEndsSession("start", "ok", true)).toBe(false);
    // a person's turn, or one a person interrupted, never does
    expect(turnEndsSession("person", "ok", false)).toBe(false);
    expect(turnEndsSession("person", "error", false)).toBe(false);
    expect(turnEndsSession("wake", "interrupted", false)).toBe(false);

    // a watcher that fails (a code that is not 0 and not its time, not JSON, an unknown outcome) is tried again
    // after five seconds; the fifth failure in a row ends the session with the text about an upgrade
    const s = setup();
    s.watcher.start();
    const failures: [object | string, number | null][] = [
      ["kodel: unknown option --json", 1],
      ["not json at all", 0],
      [{ run: RUN, outcome: "teleported", run_over: false }, 0],
      [{ run: RUN, outcome: "decided" }, 0],
      ["", null],
    ];
    for (const [i, [line, code]] of failures.entries()) {
      expect(s.watch.live).toBe(1);
      s.watch.answer(line, code);
      await flush();
      if (i < failures.length - 1) {
        expect(s.watch.live).toBe(0);
        s.timers.advance(WATCH_RETRY_MS - 1);
        expect(s.watch.live).toBe(0);
        s.timers.advance(1);
      }
    }
    expect(s.ends).toEqual([{ code: 1, error: WATCH_FAILED_TEXT }]);
    expect(WATCH_FAILED_TEXT).toBe(
      "the run is not watched any more (was kodel upgraded? stop this agent and start it again)",
    );
    expect(s.watch.live).toBe(0);
    s.timers.advance(60_000);
    expect(s.watch.live).toBe(0);

    // a success between failures starts the count again
    const t = setup();
    t.watcher.start();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) {
        t.watch.answer("broken", 1);
        await flush();
        t.timers.advance(WATCH_RETRY_MS);
      }
      t.watch.answer({ run: RUN, outcome: "gave_up", run_over: false }, WATCH_GAVE_UP_CODE);
      await flush();
    }
    expect(t.ends).toEqual([]);

    // the run is over: the session ends with 0
    t.watch.answer({ run: RUN, outcome: "not_waiting", run_over: true });
    await flush();
    expect(t.ends).toEqual([{ code: 0 }]);
    expect(t.watch.live).toBe(0);
  });

  test("ph1stop_a_run_stopped_after_its_step_ends_the_session_as_its_end_does", async () => {
    const t = setup();
    t.watcher.start();
    t.watch.answer({ run: RUN, outcome: "not_waiting", run_over: false, stopped: true });
    await flush();
    expect(t.ends).toEqual([{ code: 0 }]);
    expect(t.watch.live).toBe(0);
    expect(
      parseWatchLine('{"run":"r","outcome":"not_waiting","run_over":false,"stopped":true}'),
    ).toEqual({ run: "r", outcome: "not_waiting", run_over: false, stopped: true });
  });

  test("fhxb_idle_holder_turn_or_watcher_failure_ends_the_session: the line of kodel wait --json", () => {
    expect(parseWatchLine(`${JSON.stringify(decided(1, 2))}\n`)).toEqual(decided(1, 2) as never);
    expect(parseWatchLine('{"run":"r","outcome":"not_waiting","run_over":false}')).toEqual({
      run: "r",
      outcome: "not_waiting",
      run_over: false,
    });
    expect(parseWatchLine('{"run":"r","outcome":"waiting","run_over":false}')).toBeUndefined();
    expect(parseWatchLine("r_1: approved. Call pipeline_next_step.")).toBeUndefined();
    expect(parseWatchLine("")).toBeUndefined();
  });
});
