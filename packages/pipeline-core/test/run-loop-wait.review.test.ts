/**
 * How the run loop waits (`docs/run-loop.md`): `busy` (work of this process or another's, by node and scope),
 * `waitForRest` (its deadline, the wake it polls with and the tick every few rounds), the heartbeat of running work,
 * and `stop` (work aborted as if the process had died, its result never written).
 */
import { describe, expect, test } from "bun:test";
import {
  type Clock,
  type CommandOutput,
  type EffectExecutor,
  parsePipeline,
  type RunEvent,
  RunLoop,
  type RunLoopOptions,
  type RunState,
  type RunStore,
  readRunState,
} from "../src";

const spec = parsePipeline(
  [
    "name: p",
    "nodes:",
    "  - slug: build",
    "    kind: command",
    "    command: make",
    "  - slug: look",
    "    kind: human",
    "    prompt: look at it",
    "edges:",
    "  - { from: build, to: look }",
    "  - { from: build, to: look, when: failed }",
    "  - { from: look, to: build, when: rejected }",
    "",
  ].join("\n"),
);

class Kept {
  state: RunState | undefined;
  journal: string[] = [];
  reads = 0;

  store(): RunStore {
    return {
      withLock: async (fn) => fn(),
      load: async () => ({ ok: true, state: this.state }),
      read: async () => {
        this.reads++;
        return this.state;
      },
      commit: async (decision) => {
        this.state = readRunState(JSON.stringify(decision.encoded.state), decision.state.runId);
        this.journal.push(...decision.journal.map((r) => r.event));
      },
      keepOutput: async (step, output) => ({
        output: {
          ref: `artifacts/${step.node}-${step.attempt}-${step.part}.txt`,
          bytes: output.tail.length,
          truncated: output.truncated,
        },
      }),
    };
  }
}

/**
 * A clock of virtual time: a sleep that is not cut short moves the time by its length (on the next turn of the event
 * loop, so a race it loses never moves it); `every` keeps its callbacks for the test to fire.
 */
function virtualClock() {
  const v = {
    t: 0,
    beats: [] as { ms: number; fn: () => void; stopped: boolean }[],
  };
  const clock: Clock = {
    now: () => 1_000 + v.t,
    stopwatch: () => {
      const from = v.t;
      return () => v.t - from;
    },
    sleep: async (ms, signal) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!signal?.aborted) v.t += ms;
    },
    every: (ms, fn) => {
      const beat = { ms, fn, stopped: false };
      v.beats.push(beat);
      return () => {
        beat.stopped = true;
      };
    },
  };
  return { v, clock };
}

const ran = (exit: number): CommandOutput => ({
  exit,
  timedOut: false,
  aborted: false,
  tail: "",
  truncated: false,
  durationMs: 5,
});

/** A command that runs until the test lets it end (or its signal aborts). */
function held() {
  let release: (out: CommandOutput) => void = () => undefined;
  let started = 0;
  let aborted = 0;
  const executor: EffectExecutor = {
    command: (_effect, context) =>
      new Promise<CommandOutput>((resolve) => {
        started++;
        release = resolve;
        context.signal.addEventListener("abort", () => {
          aborted++;
          resolve({ ...ran(1), aborted: true });
        });
      }),
  };
  return {
    executor,
    end: (exit = 0) => release(ran(exit)),
    started: () => started,
    aborted: () => aborted,
  };
}

function loopOf(
  kept: Kept,
  executor: EffectExecutor,
  clock: Clock,
  more: Partial<RunLoopOptions> = {},
) {
  return new RunLoop({
    runId: "r1",
    store: kept.store(),
    executor,
    clock,
    owners: { self: "a:1", isAlive: () => true },
    redactor: { rules: [] },
    pipeline: async () => spec,
    engine: async () => ({}),
    ...more,
  });
}

const start: RunEvent = { type: "start", runId: "r1", task: "t", specHash: "h" };

describe("review the waits of the run loop", () => {
  test("review_loop_busy_while_a_command_of_this_process_runs_and_not_after", async () => {
    const { clock } = virtualClock();
    const kept = new Kept();
    const work = held();
    const loop = loopOf(kept, work.executor, clock);
    expect(await loop.busy()).toBe(false);
    await loop.apply(start);
    expect(work.started()).toBe(1);
    expect(await loop.busy()).toBe(true);
    expect(await loop.busy("build", "step")).toBe(true);
    // Another step's own work is not this one's.
    expect(await loop.busy("look", "step")).toBe(false);
    expect(loop.activeWork()).toEqual([{ node: "build", attempt: 1 }]);
    work.end(0);
    await loop.settle();
    expect(loop.activeWork()).toEqual([]);
    expect(kept.state?.active.map((v) => v.node)).toEqual(["look"]);
    // A person's gate is no work going on.
    expect(await loop.busy()).toBe(false);
  });

  test("review_loop_stop_aborts_the_work_as_if_the_process_died_and_writes_no_result", async () => {
    const { clock } = virtualClock();
    const kept = new Kept();
    const work = held();
    const loop = loopOf(kept, work.executor, clock);
    await loop.apply(start);
    const before = [...kept.journal];
    expect(loop.stop()).toBe(1);
    await loop.settle();
    expect(work.aborted()).toBe(1);
    expect(loop.activeWork()).toEqual([]);
    // No result of the aborted work was applied: the step is still the engine's, owned by the stopped process.
    expect(kept.journal).toEqual(before);
    expect(kept.state?.active[0]).toMatchObject({ node: "build", phase: "engine", owner: "a:1" });
    expect(loop.stop()).toBe(0);
  });

  test("review_loop_running_work_says_it_is_alive_at_once_and_on_every_beat_until_it_ends", async () => {
    const { v, clock } = virtualClock();
    const kept = new Kept();
    const work = held();
    const loop = loopOf(kept, work.executor, clock, { heartbeatMs: 5_000 });
    await loop.apply(start);
    await loop.settle({ remaining: () => 0 });
    expect(v.beats.map((b) => b.ms)).toEqual([5_000]);
    const first = kept.state?.active[0];
    expect(first?.owner).toBe("a:1");
    expect(first?.heartbeatAt).toBeDefined();
    v.t += 7_000;
    v.beats[0]?.fn();
    await loop.settle({ remaining: () => 0 });
    const beat = kept.state?.active[0]?.heartbeatAt;
    expect(beat).toBeDefined();
    expect(Date.parse(String(beat))).toBeGreaterThan(Date.parse(String(first?.heartbeatAt)));
    expect(v.beats[0]?.stopped).toBe(false);
    work.end(0);
    await loop.settle();
    expect(v.beats[0]?.stopped).toBe(true);
  });

  test("review_loop_without_a_heartbeat_interval_beats_only_once_at_the_start", async () => {
    const { v, clock } = virtualClock();
    const kept = new Kept();
    const work = held();
    const loop = loopOf(kept, work.executor, clock);
    await loop.apply(start);
    await loop.settle({ remaining: () => 0 });
    expect(v.beats).toEqual([]);
    expect(kept.state?.active[0]?.heartbeatAt).toBeDefined();
    work.end(0);
    await loop.settle();
  });

  test("review_wait_for_rest_with_no_time_returns_at_once", async () => {
    const { clock } = virtualClock();
    const kept = new Kept();
    const work = held();
    const loop = loopOf(kept, work.executor, clock);
    await loop.apply(start);
    const reads = kept.reads;
    await loop.waitForRest(0);
    await loop.waitForRest(-5);
    expect(kept.reads).toBe(reads);
    expect(loop.activeWork()).toHaveLength(1);
    work.end(0);
    await loop.settle();
  });

  test("review_wait_for_rest_ends_at_its_deadline_while_its_own_work_still_runs", async () => {
    const { v, clock } = virtualClock();
    const kept = new Kept();
    const work = held();
    const loop = loopOf(kept, work.executor, clock);
    await loop.apply(start);
    await loop.waitForRest(10_000);
    expect(v.t).toBe(10_000);
    expect(loop.activeWork()).toHaveLength(1);
    work.end(0);
    await loop.settle();
  });

  test("review_wait_for_rest_polls_the_wake_for_work_another_owns_and_ticks_every_fourth_round", async () => {
    const { v, clock } = virtualClock();
    const kept = new Kept();
    // Process b:2 runs the command; this process (a:1) only waits for it.
    const other = held();
    const owner = loopOf(kept, other.executor, clock, {
      owners: { self: "b:2", isAlive: () => true },
    });
    await owner.apply(start);
    const waits: number[] = [];
    let ticks = 0;
    const loop = loopOf(kept, { command: async () => ran(0) }, clock, {
      wake: {
        changed: async (ms) => {
          waits.push(ms);
          v.t += ms;
        },
      },
      hooks: {
        beforeTick: async () => {
          ticks++;
        },
      },
    });
    await loop.waitForRest(2_000);
    expect(waits).toEqual([300, 300, 300, 300, 300, 300, 200]);
    expect(ticks).toBe(1);
    // The other process's work was left to it.
    expect(loop.activeWork()).toEqual([]);
    expect(other.started()).toBe(1);
    other.end(0);
    await owner.settle();
  });

  test("review_wait_for_rest_ends_once_the_other_owner_s_work_comes_to_rest", async () => {
    const { v, clock } = virtualClock();
    const kept = new Kept();
    const other = held();
    const owner = loopOf(kept, other.executor, clock, {
      owners: { self: "b:2", isAlive: () => true },
    });
    await owner.apply(start);
    let waits = 0;
    const loop = loopOf(kept, { command: async () => ran(0) }, clock, {
      wake: {
        changed: async (ms) => {
          waits++;
          v.t += ms;
          if (waits === 2) {
            other.end(0);
            await owner.settle();
          }
        },
      },
    });
    await loop.waitForRest(60_000);
    expect(waits).toBe(2);
    expect(v.t).toBe(600);
    expect(kept.state?.active.map((visit) => visit.node)).toEqual(["look"]);
  });
});
