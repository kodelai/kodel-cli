/**
 * What a host gives the run loop (`RunLoop`): where a run is kept, how its work is done, the time,
 * who owns work and how text is cleaned before it is written. The local node implements these over
 * files, git and processes; Kodel Server over Postgres and its executors; the test engine in memory.
 * The rules stay in the core: an adapter gathers facts, `decide` and the `evaluate*` functions judge.
 */
import type { ChangeSet, CheckVerdict } from "./checks";
import type { KodelError } from "./errors";
import type { RedactRule } from "./redact";
import type { ResultReport } from "./result";
import type { Decision, Effect, OutputRef, RunEvent, RunHostEffect, RunState } from "./run";

/** A decision that is to be written: accepted, not a repeat, and encoded by the run's format. */
export type DecisionToWrite = Extract<Decision, { ok: true }> & {
  encoded: { state: unknown; journal: Record<string, unknown>[] };
};

/** What a command printed and how it ended, as the executor saw it. The verdict is the core's. */
export interface CommandOutput {
  /** The exit code; 128 plus the signal number when a signal ended it; 127 if it could not start. */
  exit: number;
  timedOut: boolean;
  /** Stopped by the host (the work was cancelled), not by itself. */
  aborted: boolean;
  /** The end of stdout and stderr together. The loop redacts it again before it keeps or shows it. */
  tail: string;
  /** Earlier output was dropped. */
  truncated: boolean;
  durationMs: number;
}

/** What a step that ran a command keeps of it in the journal, beyond its verdict. */
export interface KeptOutput {
  command?: string;
  output?: OutputRef;
  output_error?: string;
}

/**
 * Where one run is kept. Every method is about the run the store was made for. A store refuses with
 * a `KodelError` it returns (never throws) what the event must not be decided over: a state that was
 * changed outside the engine, one in a format this engine does not read.
 */
export interface RunStore {
  /** Run `fn` holding the run's lock against every other writer (other processes, other replicas). */
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * The state to decide `event` over, read under the lock; `undefined` before the run started.
   * `trust`: a person accepts the state as it is, so it is not checked for changes made outside.
   */
  load(
    event: RunEvent,
    trust: boolean,
  ): Promise<{ ok: true; state: RunState | undefined } | { ok: false; error: KodelError }>;
  /**
   * Write a decision: the encoded state and journal records, and nothing else, as one change. A store
   * that seals a finished run does it here (`decision.state.status`).
   */
  commit(decision: DecisionToWrite): Promise<void>;
  /** The state as it stands, without the lock: for waits and looks, never for a decision. */
  read(): Promise<RunState | undefined>;
  /**
   * Keep what a command printed (the text is already redacted). A write that fails is said in
   * `output_error`, never thrown: the verdict stands whatever happens to the output.
   */
  keepOutput?(
    step: { node: string; attempt: number; part: string },
    output: Pick<CommandOutput, "tail" | "truncated">,
  ): Promise<{ output?: OutputRef; output_error?: string }>;
  /** What an attempt reported as results (a review's findings, a person's comments at a gate). */
  readReport?(node: string, attempt: number): Promise<ResultReport | undefined>;
  /**
   * Keep what the agent was shown at a step (`step_served` names the record). A store that keeps
   * nothing leaves it out; one that fails throws, and the loop journals the failure.
   */
  writeServed?(ref: string, record: ServedRecord): Promise<void>;
}

/** What the agent was shown at a step, as a store keeps it: the answer is already redacted. */
export interface ServedRecord {
  v: 1;
  node: string;
  attempt: number;
  /** The number of this record among the step's, as `step_served` gave it. */
  n: number;
  prompt_hash: string;
  answer: Record<string, unknown>;
}

/** Where a piece of work is done; aborted when the work is stopped (`RunLoop.stop`). */
export interface WorkContext {
  runId: string;
  signal: AbortSignal;
}

/** A snapshot the loop asks for, under the lock, before any work of the same decision starts. */
export interface SnapshotKey {
  key: string;
  /** The tree a person is asked about at a gate (`gate:<node>:<attempt>`), not a `diff` baseline. */
  gate: boolean;
}

/** What a check found, for the core to judge; a check kind the core does not know judges itself. */
export type CheckFacts =
  | { kind: "command"; command: string; output: CommandOutput }
  | { kind: "changes"; changes: ChangeSet }
  /** The baseline a `diff` check compares with was not kept. */
  | { kind: "no_baseline" }
  /** What the step reported (`undefined`: nothing). */
  | { kind: "report"; report: unknown }
  /**
   * What a reviewer of a check judged in rounds reported (its rows already carry their ids), or why it could
   * not judge (`broken`): its process is missing, timed out or printed nothing usable. A broken round is no
   * round; the run waits for a person.
   */
  | { kind: "review"; report: unknown; usage?: ReviewUsage }
  | { kind: "broken"; reason: string }
  | { kind: "verdict"; verdict: CheckVerdict & KeptOutput };

/** What one round of a reviewer used, as far as its engine says (the money in USD, tokens as counted). */
export interface ReviewUsage {
  usd?: number;
  input?: number;
  output?: number;
  /** Tokens in and out together, where the engine gives only that (codex's log). */
  total?: number;
}

type Of<T extends Effect["type"]> = Extract<Effect, { type: T }>;

/**
 * How the work of a run is done. Each method gathers facts and returns them; `undefined` says the
 * work has no result to give (it was handed to someone else, or its process is gone): nothing is
 * applied, and the work is found again by `tick` once its owner is dead or its heartbeat stale. A
 * method that throws fails its step with the error as the reason. A method a host leaves out fails
 * the work it would have done.
 */
export interface EffectExecutor {
  /** Record the tree under each key. Never throws: a snapshot that fails is kept as missing. */
  snapshot?(keys: SnapshotKey[]): Promise<void>;
  command?(effect: Of<"run_command">, context: WorkContext): Promise<CommandOutput | undefined>;
  check?(effect: Of<"run_check">, context: WorkContext): Promise<CheckFacts | undefined>;
  /** An operation on the code host; answers with the `work_finished` it came to. */
  host?(effect: RunHostEffect, context: WorkContext): Promise<RunEvent | undefined>;
  /**
   * The session of an engine step: started under the run's lock (`RunLoop.decideHeld`) or joined,
   * answering with what it proved.
   */
  engineStep?(effect: Of<"run_engine_step">, context: WorkContext): Promise<RunEvent | undefined>;
  /** An agent step: a host that drives the agent itself may answer for it; most wait for the agent. */
  agent?(effect: Of<"need_agent">): RunEvent | undefined;
}

/** The time of a host. The core reads no clock and sets no timer of its own. */
export interface Clock {
  /** The time decisions are made at, in ms. */
  now(): number;
  /** A stopwatch: the function returns the ms since it was made. */
  stopwatch(): () => number;
  /** Resolves after `ms`, or at once when `signal` aborts (no timer is left behind). */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Call `fn` every `ms` until the returned function is called. */
  every(ms: number, fn: () => void): () => void;
}

/** Who owns work: this process (or replica), and whether another owner is still alive. */
export interface Owners {
  readonly self: string;
  isAlive(owner: string): boolean;
}

/** Wakes a waiter when the run may have changed (another process wrote it), or after `ms`. */
export interface Wake {
  changed(ms: number): Promise<void>;
}

/** The rules every text written from outside input (events, output) is redacted with. */
export interface Redactor {
  readonly rules: RedactRule[];
}
