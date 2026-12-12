/**
 * The watcher of an sdk session (TASK-FHXB, D-10): the holder runs `kodel wait <run> --json --timeout 600` again
 * and again, never two at once, and tells the agent of a person's decision with one message. The rule: when no
 * turn runs and the last decision of the run was made after the session started, not before the agent's last
 * call of a kodel tool (`lastCall`; equal times count) and was not told yet, one message goes. Everything else is
 * silence. The process and the clock come in, so a test drives it by hand.
 */
import { spawn } from "node:child_process";
import { z } from "zod";

/** The exit code of `kodel wait` whose `--timeout` ran out (`gave_up`): not a failure of the watcher. */
export const WATCH_GAVE_UP_CODE = 2;
/** A watcher that failed is started again after this long, and the session ends at the fifth failure in a row. */
export const WATCH_RETRY_MS = 5_000;
export const WATCH_MAX_FAILURES = 5;
/** A run that waits for nobody is looked at again after this long, then twice as long each time, up to the most. */
export const WATCH_IDLE_FIRST_MS = 30_000;
export const WATCH_IDLE_MAX_MS = 5 * 60_000;

export const WATCH_FAILED_TEXT =
  "the run is not watched any more (was kodel upgraded? stop this agent and start it again)";

const answerSchema = z.object({
  run: z.string().min(1).max(128),
  outcome: z.string(),
  run_over: z.boolean(),
  stopped: z.boolean().optional(),
  last_decision: z
    .object({ seq: z.number().int(), at: z.number(), what: z.string().max(4096) })
    .optional(),
});

export interface WatchAnswer {
  run: string;
  outcome: "decided" | "not_waiting" | "gave_up";
  run_over: boolean;
  /** The run was stopped after its step and stands: the agent's work on it is over, as at its end. */
  stopped?: boolean;
  last_decision?: { seq: number; at: number; what: string };
}

const OUTCOMES = new Set(["decided", "not_waiting", "gave_up"]);

/** The one line of `kodel wait --json`, or `undefined` for anything else (an unknown `outcome` too). */
export const parseWatchLine = (stdout: string): WatchAnswer | undefined => {
  const line = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .pop();
  if (line === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = answerSchema.safeParse(raw);
  if (!parsed.success || !OUTCOMES.has(parsed.data.outcome)) return undefined;
  return parsed.data as WatchAnswer;
};

/** The message the agent gets for a decision (the contract's text). */
export const wakeText = (run: string, what: string): string =>
  `Kodel run ${run}: ${what}. Call pipeline_next_step with run_id ${run} and go on from its answer; never call pipeline_start.`;

export interface WatchProcess {
  /** Ends with the exit code and what the watcher printed. */
  done: Promise<{ code: number | null; stdout: string }>;
  kill(): void;
}
export type WatchSpawner = (argv: string[], env: Record<string, string>) => WatchProcess;

/** A child of the holder, never of the agent: its stdout is read, nothing else. */
export const spawnWatch: WatchSpawner = (argv, env) => {
  const child = spawn(argv[0] as string, argv.slice(1), {
    env,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8");
  });
  const done = new Promise<{ code: number | null; stdout: string }>((resolve) => {
    child.once("error", () => resolve({ code: null, stdout }));
    child.once("close", (code) => resolve({ code, stdout }));
  });
  return {
    done,
    kill: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // gone
      }
    },
  };
};

export interface WatchTimers {
  /** Returns the function that cancels the timer. */
  setTimeout(fn: () => void, ms: number): () => void;
}

export const realWatchTimers: WatchTimers = {
  setTimeout(fn, ms) {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

export interface WatcherDeps {
  wake: { argv: string[]; env: Record<string, string> };
  spawn?: WatchSpawner;
  timers?: WatchTimers;
  /** When the session started: a decision before it was made for another agent. */
  sessionStarted: number;
  /** Whether a turn runs now: an answer then waits for its end. */
  busy: () => boolean;
  /** When the agent last began a call of a kodel tool. */
  lastCall: () => number | undefined;
  /** Begins a turn with this text. */
  tell: (text: string) => void;
  /** The session ends: the run is over or stopped after its step (`0`), or the watcher failed for good (`1`, with the text of an error). */
  end: (how: { code: number; error?: string }) => void;
}

export class SdkWatcher {
  private readonly spawn: WatchSpawner;
  private readonly timers: WatchTimers;
  private running: WatchProcess | undefined;
  private cancelTimer: (() => void) | undefined;
  private stopped = false;
  private failures = 0;
  private idleMs = 0;
  /** The next look waits out a quiet spell (the run waited for nobody), not a retry after a failure. */
  private quiet = false;
  private readonly told = new Set<number>();
  /** A decision that came while a turn ran: judged at its end. */
  private pending: { run: string; decision: NonNullable<WatchAnswer["last_decision"]> } | undefined;
  /** How many watchers were started (tests read it). */
  started = 0;

  constructor(private readonly deps: WatcherDeps) {
    this.spawn = deps.spawn ?? spawnWatch;
    this.timers = deps.timers ?? realWatchTimers;
  }

  start(): void {
    this.launch();
  }

  /** The holder ends: the watcher goes with it and no other is started. */
  stop(): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.running?.kill();
    this.running = undefined;
  }

  /**
   * A turn ended: an answer that waited for it is judged now. And the run may have come to a wait, or to its end,
   * during the turn: a look that waits out a quiet spell is made at once, so a decision made then is told without
   * the spell's delay (AC-5), and the next spell starts short again.
   */
  idle(): void {
    if (this.stopped) return;
    if (this.pending !== undefined) {
      const { run, decision } = this.pending;
      this.pending = undefined;
      this.judge(run, decision);
      this.launch();
    }
    if (this.quiet && this.running === undefined) {
      this.quiet = false;
      this.idleMs = 0;
      this.cancelTimer?.();
      this.cancelTimer = undefined;
      this.launch();
    }
  }

  private later(ms: number, quiet = false): void {
    this.cancelTimer?.();
    this.quiet = quiet;
    this.cancelTimer = this.timers.setTimeout(() => {
      this.cancelTimer = undefined;
      this.quiet = false;
      this.launch();
    }, ms);
  }

  private launch(): void {
    if (this.stopped || this.running !== undefined) return;
    let process: WatchProcess;
    try {
      process = this.spawn(this.deps.wake.argv, this.deps.wake.env);
    } catch {
      this.failed();
      return;
    }
    this.started++;
    this.running = process;
    process.done.then(
      (result) => {
        if (this.running !== process) return;
        this.running = undefined;
        if (!this.stopped) this.answered(result);
      },
      () => {
        if (this.running !== process) return;
        this.running = undefined;
        if (!this.stopped) this.failed();
      },
    );
  }

  private failed(): void {
    this.failures++;
    if (this.failures >= WATCH_MAX_FAILURES) {
      this.stop();
      this.deps.end({ code: 1, error: WATCH_FAILED_TEXT });
      return;
    }
    this.later(WATCH_RETRY_MS);
  }

  private answered(result: { code: number | null; stdout: string }): void {
    const answer =
      result.code === 0 || result.code === WATCH_GAVE_UP_CODE
        ? parseWatchLine(result.stdout)
        : undefined;
    if (answer === undefined) {
      this.failed();
      return;
    }
    this.failures = 0;
    if (answer.run_over || answer.stopped === true) {
      this.stop();
      this.deps.end({ code: 0 });
      return;
    }
    const decision = answer.last_decision;
    const fresh = decision !== undefined && this.qualifies(decision);
    if (fresh && decision !== undefined) {
      if (this.deps.busy()) {
        // Parked until the turn ends: a look now would answer the same decision at once, again and again.
        this.pending = { run: answer.run, decision };
        this.idleMs = 0;
        return;
      }
      this.judge(answer.run, decision);
    }
    if (answer.outcome === "not_waiting" && !fresh) {
      // Nothing to tell, and nobody to wait for: look again later, less often each time.
      this.idleMs =
        this.idleMs === 0 ? WATCH_IDLE_FIRST_MS : Math.min(this.idleMs * 2, WATCH_IDLE_MAX_MS);
      this.later(this.idleMs, true);
      return;
    }
    this.idleMs = 0;
    this.launch();
  }

  private qualifies(decision: NonNullable<WatchAnswer["last_decision"]>): boolean {
    if (this.told.has(decision.seq)) return false;
    if (decision.at < this.deps.sessionStarted) return false;
    const last = this.deps.lastCall();
    return last === undefined || decision.at >= last;
  }

  private judge(run: string, decision: NonNullable<WatchAnswer["last_decision"]>): void {
    if (!this.qualifies(decision)) return;
    this.told.add(decision.seq);
    this.deps.tell(wakeText(run, decision.what));
  }
}

/**
 * Whether a turn that ended ends the session: one the holder began (the first, or a message of the watcher) that
 * ended in an error, or without any call of kodel, leaves an agent nobody would wake. A person's turn, or one a
 * person interrupted, never does.
 */
export const turnEndsSession = (
  origin: "start" | "person" | "wake",
  status: "ok" | "error" | "interrupted",
  calledKodel: boolean,
): boolean =>
  origin !== "person" && status !== "interrupted" && (status === "error" || !calledKodel);
