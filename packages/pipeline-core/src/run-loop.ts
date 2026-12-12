/**
 * The loop of a run: an event is decided under the run's lock, the decision is written, its
 * snapshots are taken and its work is started; what the work finds comes back as the next event
 * through the same loop. One code for every host (the local node, Kodel Server, the test engine):
 * a host gives the adapters of `backend.ts`, the rules stay in `decide` and the `evaluate*` checks.
 */
import type {
  CheckFacts,
  Clock,
  CommandOutput,
  DecisionToWrite,
  EffectExecutor,
  KeptOutput,
  Owners,
  Redactor,
  ReviewUsage,
  RunStore,
  SnapshotKey,
  Wake,
  WorkContext,
} from "./backend";
import { type CheckVerdict, evaluateCommand, evaluateDiff } from "./checks";
import { GATE_COMMENTS_HEADING } from "./engine-launch";
import { KodelError } from "./errors";
import type { ExecutorRecord } from "./executor";
import type { PipelineSpec } from "./pipeline";
import { type RedactRule, redactDeep, redactText } from "./redact";
import { defaultRegistry, type Registry } from "./registry";
import { evaluateResult, evaluateReview, rowsToCsv, validateReport } from "./result";
import {
  type AgentDecision,
  claimedStepsOpen,
  type DecidedVia,
  type Decision,
  decide,
  type Effect,
  type EngineOptions,
  inOwnBranch,
  isSessionVisit,
  liveClaim,
  type RunEvent,
  type RunFacts,
  type RunState,
} from "./run";
import type { WaitScope } from "./service";

/** How long a command with no limit of its own may run: it may never hang a run for good. */
export const DEFAULT_COMMAND_TIMEOUT_S = 3_600;
/** How much of a failed command's output its reason carries. */
const REASON_TAIL = 2_000;
const KEPT_TEXT_MAX = 2_000;
/** A file name a store could have made for kept output: one level under artifacts/, no dot segments. */
const ARTIFACT_REF = /^artifacts\/[A-Za-z0-9._-]+\.txt$/;
/** How often a wait for work another process owns looks at the run again, at most. */
const WAIT_POLL_MS = 300;
/** Every this many looks, the wait also ticks, so work that went silent is started again meanwhile. */
const WAIT_TICK_EVERY = 4;

/** The text fields an event carries from outside; the rest is structure and is left alone. */
const FREE_TEXT_FIELDS = [
  "reason",
  // The comments an approval carries on (`human_decided`).
  "carried",
  "summary",
  "message",
  "suggestion",
  "note",
  "changesError",
  "changesNote",
  // The words an agent gave a stop (`agent_stopped`).
  "instruction",
  // The person's free answer to a question (`question_answered`).
  "reply",
] as const;

/** Redact every string inside a value: the nested texts of questions, answers and replies. */
const redactNested = (value: unknown, rules: RedactRule[]): unknown =>
  typeof value === "string"
    ? redactText(value, rules)
    : Array.isArray(value)
      ? value.map((item) => redactNested(item, rules))
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, redactNested(item, rules)]),
          )
        : value;

/** Event fields that hold texts below their top level. */
const NESTED_TEXT_FIELDS = ["questions", "answers", "replies"] as const;

/** An event with every text it carries from outside redacted: what reaches the state and the journal. */
export function redactRunEvent(event: RunEvent, rules: RedactRule[]): RunEvent {
  const copy = { ...event } as Record<string, unknown>;
  for (const field of FREE_TEXT_FIELDS) {
    const value = copy[field];
    if (typeof value === "string") copy[field] = redactText(value, rules);
  }
  for (const field of NESTED_TEXT_FIELDS) {
    if (copy[field] !== undefined) copy[field] = redactNested(copy[field], rules);
  }
  // The command line a manager ran; only that event's: a check's `command` is the pipeline's own text.
  if (copy.type === "manager_command" && typeof copy.command === "string") {
    copy.command = redactText(copy.command, rules);
  }
  // What a code host reported (a pull request, its checks) is the host's text from outside, field by field.
  if (copy.type === "work_finished" && typeof copy.result === "object" && copy.result !== null) {
    copy.result = redactDeep(copy.result, rules);
  }
  // The words the agent says the person gave it are the agent's input like any other text.
  const by = copy.byAgent;
  if (typeof by === "object" && by !== null && "instruction" in by) {
    const { instruction } = by as { instruction: unknown };
    if (typeof instruction === "string") {
      copy.byAgent = { ...by, instruction: redactText(instruction, rules) };
    }
  }
  // The words the agent says the person gave it when it started the run through a manager.
  const origin = copy.origin;
  if (typeof origin === "object" && origin !== null && "agent_instruction" in origin) {
    const { agent_instruction } = origin as { agent_instruction: unknown };
    if (typeof agent_instruction === "string") {
      copy.origin = { ...origin, agent_instruction: redactText(agent_instruction, rules) };
    }
  }
  return copy as unknown as RunEvent;
}

/** An error as text for a person or an agent; the code of the engine's own errors goes first. */
export function describeError(error: unknown): string {
  return error instanceof KodelError
    ? `${error.code}: ${error.message}`
    : error instanceof Error
      ? error.message
      : String(error);
}

const lastChars = (text: string, n: number) => (text.length > n ? `...${text.slice(-n)}` : text);

/** The verdict on a command from how it ended: the exit it was expected to give, its time, a stop. */
export function commandVerdict(
  output: Pick<CommandOutput, "exit" | "timedOut" | "aborted" | "tail">,
  expect: { exit: number },
  timeoutS: number | undefined,
): CheckVerdict {
  const tail = output.tail.trim() ? `\n${lastChars(output.tail.trim(), REASON_TAIL)}` : "";
  if (output.timedOut)
    return {
      passed: false,
      reason: `timed out after ${timeoutS ?? "?"} s${tail}`,
      exit: output.exit,
    };
  if (output.aborted)
    return { passed: false, reason: `the command was stopped${tail}`, exit: output.exit };
  const verdict = evaluateCommand(output.exit, { expect });
  return verdict.passed
    ? { ...verdict, exit: output.exit }
    : { ...verdict, reason: `${verdict.reason}${tail}`, exit: output.exit };
}

/**
 * Only the shapes the journal expects of kept output, whoever produced it: texts are redacted and
 * bounded, and a `ref` that does not name a file under artifacts/ is dropped.
 */
export function keptFields(kept: KeptOutput, rules: RedactRule[]): KeptOutput {
  const out = kept.output;
  const text = (value: string) => redactText(value, rules).slice(0, KEPT_TEXT_MAX);
  return {
    ...(typeof kept.command === "string" ? { command: text(kept.command) } : {}),
    ...(out &&
    typeof out.ref === "string" &&
    ARTIFACT_REF.test(out.ref) &&
    !out.ref.includes("..") &&
    Number.isInteger(out.bytes) &&
    out.bytes >= 0 &&
    typeof out.truncated === "boolean"
      ? { output: { ref: out.ref, bytes: out.bytes, truncated: out.truncated } }
      : {}),
    ...(typeof kept.output_error === "string"
      ? { output_error: text(kept.output_error).slice(0, 200) }
      : {}),
  };
}

type CheckEffect = Extract<Effect, { type: "run_check" }>;
type WorkEffect = Extract<Effect, { type: "run_command" | "run_check" | "run_host" }>;
type SessionEffect = Extract<Effect, { type: "run_engine_step" }>;

/** The verdict of a check on the facts its executor gathered. */
export function judgeCheck(
  effect: CheckEffect,
  facts: CheckFacts,
  rules: RedactRule[],
): CheckVerdict & KeptOutput & { findings?: string[]; broken?: boolean; usage?: ReviewUsage } {
  switch (facts.kind) {
    case "command": {
      const timeout = (effect.params.timeout as number | undefined) ?? DEFAULT_COMMAND_TIMEOUT_S;
      const expect = (effect.params.expect as { exit: number } | undefined) ?? { exit: 0 };
      return {
        ...commandVerdict(redactedOutput(facts.output, rules), expect, timeout),
        command: redactText(facts.command, rules),
      };
    }
    case "changes":
      return evaluateDiff(facts.changes, effect.params);
    case "no_baseline":
      return {
        passed: false,
        reason: `there is no snapshot "${effect.baseline}" to compare with`,
      };
    case "report": {
      if (facts.report === undefined) return evaluateResult(undefined, effect.params);
      const valid = validateReport(facts.report, effect.params);
      return valid.ok
        ? evaluateResult(valid.report, effect.params)
        : { passed: false, reason: valid.message };
    }
    case "verdict":
      return { ...facts.verdict, ...keptFields(facts.verdict, rules) };
    case "review": {
      const valid = validateReport(facts.report, effect.params);
      const usage = facts.usage === undefined ? {} : { usage: facts.usage };
      if (!valid.ok) {
        return {
          passed: false,
          broken: true,
          reason: `the reviewer's report: ${valid.message}`,
          ...usage,
        };
      }
      // An incomplete report is no judgement: the reviewer did not finish, and the author cannot fix that.
      if (valid.report.completeness !== "complete") {
        const verdict = evaluateResult(valid.report, effect.params);
        return { passed: false, broken: true, reason: redactText(verdict.reason, rules), ...usage };
      }
      const verdict = evaluateReview(valid.report, effect.params);
      return { ...verdict, reason: redactText(verdict.reason, rules), ...usage };
    }
    case "broken":
      return { passed: false, broken: true, reason: redactText(facts.reason, rules) };
  }
}

const redactedOutput = <T extends Pick<CommandOutput, "tail">>(output: T, rules: RedactRule[]): T =>
  ({ ...output, tail: redactText(output.tail, rules) }) as T;

/** What a worker's take of a step came to, as the machine decided it under the run's lock. */
export type ClaimResult =
  /** The step is the caller's: newly (`renewed: false`) or again, its hold made fresh. */
  | { status: "held"; node: string; renewed: boolean }
  /** Another worker holds the step; `taken_by` is the mark of that hold, not a name. */
  | { status: "taken"; node_slug: string; attempt: number; taken_by: string }
  /** Nobody holds the step, but `maxParallel` steps are held already: it waits its turn. */
  | { status: "queued"; node_slug: string; attempt: number; held: number; max_parallel: number }
  /** No open agent step is free (or open at all, or the run is not going). */
  | { status: "none" }
  | { status: "refused"; error: KodelError };

/** An approval of a step with comments must say what becomes of them; this one did not. */
export function commentsUndecided(node: string, count: number): KodelError {
  return new KodelError(
    "GATE_COMMENTS_UNDECIDED",
    `${count} comment(s) were recorded at "${node}": say whether the approval carries them on to the next step or drops them`,
    undefined,
    { count },
  );
}

/** A follow-up the run refused (it had moved on), as the loop tells a host that keeps them. */
export interface RefusedFollowUp {
  event: RunEvent;
  error: KodelError;
  /** The run had ended (or was not going) when the follow-up came. */
  afterEnd: boolean;
}

/** What a host adds around the loop; every hook is optional. */
export interface RunLoopHooks {
  /** Under the lock, right after a decision was written and before its work starts. */
  afterCommit?(decision: DecisionToWrite): Promise<void>;
  /** After the lock was let go, for every decision `apply` came to (refusals and repeats too). */
  afterApply?(decision: Decision): Promise<void>;
  /** Before a tick is decided: a host's own look at work only it can see (engine sessions). */
  beforeTick?(): Promise<void>;
  /** A result of work the run refused. Never a failure of the loop: the rest goes on. */
  followUpRefused?(refused: RefusedFollowUp): void;
}

export interface RunLoopOptions {
  runId: string;
  store: RunStore;
  executor: EffectExecutor;
  clock: Clock;
  owners: Owners;
  redactor: Redactor;
  /** Default: the clock's sleep. */
  wake?: Wake;
  /** The pipeline `event` is decided with: the run's own version, or the one the event moves it to. */
  pipeline(state: RunState | undefined, event: RunEvent): Promise<PipelineSpec>;
  /** The engine's options for one decision; a `KodelError` refuses the event with it. */
  engine(): Promise<EngineOptions>;
  /** What the host knows of the run when an event ends it (its commits); read only then. */
  facts?(state: RunState): Promise<RunFacts>;
  registry?: Registry;
  /** How often running work says it is alive; 0: only once, when it starts. */
  heartbeatMs?: number;
  /** This host starts engine sessions, so a wait counts their work as its own. */
  startsSessions?: boolean;
  /** The text of an error that failed a piece of work (a host scrubs its own paths). */
  describeError?(error: unknown): string;
  hooks?: RunLoopHooks;
}

interface Running {
  controller: AbortController;
  node: string;
  attempt: number;
}

/** The loop of one run in one process. */
export class RunLoop {
  readonly runId: string;
  private queue: Promise<unknown> = Promise.resolve();
  /** Work running in this process, one per piece (a node's command, one numbered check, a session). */
  private readonly running = new Map<string, Running>();
  /** Jobs that are waited for by `settle`: the node they are about, or none (everyone's). */
  private readonly pending = new Map<Promise<void>, string | undefined>();

  constructor(private readonly o: RunLoopOptions) {
    this.runId = o.runId;
  }

  private get rules(): RedactRule[] {
    return this.o.redactor.rules;
  }

  /**
   * Apply one event under the run's lock, write the result and start the work it asks for. `trust`
   * is a person accepting the state as it is; `guard` is looked at under the lock, right before the
   * event is decided, and an error it gives refuses the event.
   */
  apply(
    event: RunEvent,
    options: { trust?: boolean; guard?: () => Promise<KodelError | undefined> } = {},
  ): Promise<Decision> {
    const step = this.serial(async (): Promise<Decision> => {
      const error = await options.guard?.();
      if (error !== undefined) return { ok: false, error } satisfies Decision;
      return this.decideHeld(event, options.trust === true);
    });
    return step.then(async (decision) => {
      await this.o.hooks?.afterApply?.(decision);
      return decision;
    });
  }

  /**
   * Run `fn` in this run's queue, holding the run's lock: after every event this process applied
   * before, and before every one after. A host's own write that looks at the run first (a note that
   * must not be written twice) runs here and decides with `decideHeld`.
   */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const step = this.queue.catch(() => undefined).then(() => this.o.store.withLock(fn));
    this.queue = step;
    return step;
  }

  /**
   * Decide one event and write what it decided, for a caller that already holds the run's lock (the
   * start of an engine step, which must not let the lock go between its look and its write).
   */
  async decideHeld(incoming: RunEvent, trust: boolean): Promise<Decision> {
    const { store, clock, hooks } = this.o;
    // Whatever text came with the event (a reason, a message) reaches state and journal redacted.
    const event = redactRunEvent(incoming, this.rules);
    let engine: EngineOptions;
    try {
      // The work this decision issues is this process's: a crash before it starts is seen at once.
      engine = { ...(await this.o.engine()), workOwner: this.o.owners.self };
    } catch (error) {
      if (error instanceof KodelError) return { ok: false, error } satisfies Decision;
      throw error;
    }
    const loaded = await store.load(event, trust);
    if (!loaded.ok) return { ok: false, error: loaded.error } satisfies Decision;
    const state = loaded.state;
    const spec = await this.o.pipeline(state, event);
    const now = clock.now();
    let decision = decide(spec, state, event, now, engine);
    // The core reads no git; when this event ends the run, what the host knows is read here and the
    // same decision is made again with it. Nothing was written yet, and `decide` is pure.
    if (
      decision.ok &&
      !decision.noop &&
      state &&
      this.o.facts &&
      decision.journal.some((r) => r.event === "run_finished")
    ) {
      decision = decide(spec, state, event, now, engine, await this.o.facts(state));
    }
    if (!decision.ok || decision.noop) return decision;
    // A tick that found nothing to do changes nothing, so it writes nothing.
    const changed =
      event.type !== "tick" || decision.journal.length > 0 || decision.effects.length > 0;
    if (changed) {
      // What is written is what the codec of the run's format produced, never the model.
      if (decision.encoded === undefined) {
        throw new Error("a decision to write carries nothing encoded");
      }
      const toWrite = decision as DecisionToWrite;
      await store.commit(toWrite);
      await hooks?.afterCommit?.(toWrite);
    }
    await this.dispatch(decision.effects);
    return decision;
  }

  /**
   * The effects of one decision. The snapshots are taken first, under the lock, and only then is the
   * work started (and not waited for): a command of this very decision must not write into the
   * baseline its own `diff` check is judged against.
   */
  private async dispatch(effects: Effect[]): Promise<void> {
    const keys: SnapshotKey[] = [];
    const work: WorkEffect[] = [];
    const sessions: SessionEffect[] = [];
    const agents: Extract<Effect, { type: "need_agent" }>[] = [];
    for (const effect of effects) {
      switch (effect.type) {
        case "take_snapshot":
          keys.push({ key: effect.key, gate: false });
          break;
        case "await_human":
          keys.push({ key: `gate:${effect.node}:${effect.attempt}`, gate: true });
          break;
        case "run_command":
        case "run_check":
        case "run_host":
          work.push(effect);
          break;
        case "run_engine_step":
          sessions.push(effect);
          break;
        case "need_agent":
          agents.push(effect);
          break;
      }
    }
    if (keys.length > 0) await this.o.executor.snapshot?.(keys);
    for (const effect of work) this.spawn(effect);
    for (const effect of sessions) this.spawnSession(effect);
    for (const effect of agents) {
      const event = this.o.executor.agent?.(effect);
      if (event !== undefined) this.track(this.applyWithRetry(event), effect.node);
    }
  }

  /** Wait for `job` in `settle`; `node` is the step it is about (none: everyone waits for it). */
  track(job: Promise<unknown>, node?: string): void {
    const settled = job.then(
      () => undefined,
      () => undefined,
    );
    this.pending.set(settled, node);
    void settled.finally(() => this.pending.delete(settled));
  }

  private spawn(effect: WorkEffect) {
    // One piece of work per key: the node's command, or one numbered check. The work after this piece
    // (the next check) is started while this one is still being wound up.
    const key =
      effect.type === "run_check"
        ? `${effect.node}#${effect.attempt}#check${effect.index}`
        : `${effect.node}#${effect.attempt}#command`;
    if (this.running.has(key)) return;
    const controller = new AbortController();
    const heartbeat = () =>
      this.apply({
        type: "heartbeat",
        node: effect.node,
        attempt: effect.attempt,
        owner: this.o.owners.self,
      }).catch(() => undefined);
    const heartbeatMs = this.o.heartbeatMs ?? 0;
    const stopBeat =
      heartbeatMs > 0 ? this.o.clock.every(heartbeatMs, () => void heartbeat()) : undefined;
    this.running.set(key, { controller, node: effect.node, attempt: effect.attempt });
    // Say who is running it right away: if this process goes, the next one sees at once that the
    // owner is gone and starts the work again, without waiting for the heartbeat to go stale.
    void heartbeat();
    const job = (async () => {
      try {
        let event: RunEvent | undefined;
        try {
          event = await this.perform(effect, { runId: this.runId, signal: controller.signal });
        } catch (error) {
          if (controller.signal.aborted) return;
          const reason = `the host could not finish this: ${(this.o.describeError ?? describeError)(error)}`;
          event =
            effect.type !== "run_check"
              ? {
                  type: "work_finished",
                  node: effect.node,
                  attempt: effect.attempt,
                  passed: false,
                  reason,
                }
              : {
                  type: "check_finished",
                  node: effect.node,
                  attempt: effect.attempt,
                  index: effect.index,
                  passed: false,
                  reason,
                };
        }
        if (event !== undefined && !controller.signal.aborted) await this.applyWithRetry(event);
      } catch {
        // The result could not be saved (a lock that stayed taken, a full disk). That is the store's
        // failure, not the node's, so the node is not marked failed: without a heartbeat the work
        // looks stale, and the next tick runs it again.
      } finally {
        stopBeat?.();
        this.running.delete(key);
      }
    })();
    this.track(job, effect.node);
  }

  /** Whether this process runs the session of this step now. */
  runsSession(node: string, attempt: number): boolean {
    return this.running.has(`${node}#${attempt}#session`);
  }

  /** Start or join the session of an engine step; what it proves comes back as an event. */
  spawnSession(effect: SessionEffect): void {
    const key = `${effect.node}#${effect.attempt}#session`;
    if (this.running.has(key)) return;
    const engineStep = this.o.executor.engineStep;
    if (engineStep === undefined) return;
    const controller = new AbortController();
    this.running.set(key, { controller, node: effect.node, attempt: effect.attempt });
    const job = (async () => {
      try {
        const event = await engineStep.call(this.o.executor, effect, {
          runId: this.runId,
          signal: controller.signal,
        });
        if (event !== undefined && !controller.signal.aborted) await this.applyWithRetry(event);
      } catch {
        // The session stays what it is; the next tick of a host that starts sessions finds it again.
      } finally {
        this.running.delete(key);
      }
    })();
    this.track(job, effect.node);
  }

  /** The specHash a result is labelled with: the version the work was issued under. */
  private async issuedUnder(spec: string | undefined): Promise<string | undefined> {
    if (spec !== undefined) return spec;
    return (await this.o.store.read())?.specHash;
  }

  private async keep(
    step: { node: string; attempt: number; part: string },
    output: CommandOutput,
  ): Promise<KeptOutput> {
    const keepOutput = this.o.store.keepOutput;
    if (keepOutput === undefined) return {};
    const kept = await keepOutput.call(this.o.store, step, redactedOutput(output, this.rules));
    return keptFields(kept, this.rules);
  }

  /** Do one piece of work and say what came of it; `undefined`: no result to give. */
  private async perform(effect: WorkEffect, context: WorkContext): Promise<RunEvent | undefined> {
    const { executor } = this.o;
    switch (effect.type) {
      case "run_command": {
        if (executor.command === undefined) throw new Error("this host runs no commands");
        const output = await executor.command(effect, context);
        if (output === undefined) return undefined;
        const specHash = await this.issuedUnder(effect.spec);
        const verdict = commandVerdict(
          redactedOutput(output, this.rules),
          effect.expect,
          effect.timeout ?? DEFAULT_COMMAND_TIMEOUT_S,
        );
        const kept = await this.keep(
          { node: effect.node, attempt: effect.attempt, part: "command" },
          output,
        );
        return {
          type: "work_finished",
          node: effect.node,
          attempt: effect.attempt,
          passed: verdict.passed,
          reason: verdict.reason,
          exit: output.exit,
          duration_ms: output.durationMs,
          ...kept,
          ...(specHash === undefined ? {} : { specHash }),
        };
      }
      case "run_check": {
        if (executor.check === undefined) throw new Error("this host runs no checks");
        const elapsed = this.o.clock.stopwatch();
        const facts = await executor.check(effect, context);
        if (facts === undefined) return undefined;
        const specHash = await this.issuedUnder(effect.spec);
        const verdict = judgeCheck(effect, facts, this.rules);
        // Only a failed check keeps its output: a passing one has nothing to explain.
        const kept =
          facts.kind === "command" && !verdict.passed
            ? await this.keep(
                { node: effect.node, attempt: effect.attempt, part: `check${effect.index}` },
                facts.output,
              )
            : {};
        return {
          type: "check_finished",
          node: effect.node,
          attempt: effect.attempt,
          index: effect.index,
          passed: verdict.passed,
          reason: verdict.reason,
          ...(verdict.exit === undefined ? {} : { exit: verdict.exit }),
          duration_ms: elapsed(),
          ...keptFields({ ...verdict, ...kept }, this.rules),
          ...(specHash === undefined ? {} : { specHash }),
          ...(verdict.findings === undefined ? {} : { findings: verdict.findings }),
          ...(verdict.broken === true ? { broken: true } : {}),
          ...(verdict.usage === undefined ? {} : { usage: verdict.usage }),
        };
      }
      case "run_host": {
        if (executor.host === undefined) throw new Error("this host has no code host");
        const done = await executor.host(effect, context);
        if (done?.type !== "work_finished") return done;
        // Kept output only in the shapes the journal expects, as for a command's work.
        const { output, output_error, ...rest } = done;
        return {
          ...rest,
          ...keptFields(
            {
              ...(output === undefined ? {} : { output }),
              ...(output_error === undefined ? {} : { output_error }),
            },
            this.rules,
          ),
        };
      }
    }
  }

  /** Save a result, trying again a few times: the usual cause is another writer holding the lock. */
  async applyWithRetry(event: RunEvent): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        const decision = await this.apply(event);
        if (!decision.ok) await this.refused(event, decision.error);
        return;
      } catch (error) {
        if (attempt >= 3) throw error;
        await this.o.clock.sleep(200 * attempt);
      }
    }
  }

  private async refused(event: RunEvent, error: KodelError): Promise<void> {
    const hook = this.o.hooks?.followUpRefused;
    if (hook === undefined) return;
    const status = (await this.o.store.read().catch(() => undefined))?.status;
    hook({ event, error, afterEnd: status !== "running" && status !== "paused" });
  }

  /** The pieces of work running in this process. */
  activeWork(): { node: string; attempt: number }[] {
    return [...this.running.values()].map(({ node, attempt }) => ({ node, attempt }));
  }

  /**
   * Stop all work in this process without reporting anything, as if the process had died. Returns
   * how many pieces of work were stopped.
   */
  stop(): number {
    const running = [...this.running.values()];
    for (const { controller } of running) controller.abort();
    return running.length;
  }

  /**
   * Which nodes' work is the caller's to wait for, having decided or completed `node`. `step`: the
   * node's own. `chain`: the nodes of its branch and the nodes outside every branch (`inOwnBranch`),
   * read from the state as it stands, since the chain grows while it is waited for.
   */
  private async ownWork(node: string, scope: WaitScope): Promise<(of: string) => boolean> {
    const state = scope === "chain" ? await this.o.store.read().catch(() => undefined) : undefined;
    if (!state) return (of) => of === node;
    return (of) => inOwnBranch(state, node, of);
  }

  /** Sleep up to `ms`, cut short by `until` (no timer is left behind once it settles). */
  private async race(jobs: Promise<unknown>[], ms: number): Promise<void> {
    if (!Number.isFinite(ms)) {
      await Promise.race(jobs);
      return;
    }
    const cut = new AbortController();
    try {
      await Promise.race([...jobs, this.o.clock.sleep(Math.max(ms, 0), cut.signal)]);
    } finally {
      cut.abort();
    }
  }

  /**
   * Wait until the work running in this process has finished and its results are applied.
   * `parked`: how many jobs are stuck on purpose (tests), so they are not waited for. `remaining`:
   * the ms the caller still has (default: no limit). With `node`, only the jobs that are the caller's
   * (`WaitScope`) and the jobs of no node (everyone's: the end of a run, say).
   */
  async settle(
    options: {
      parked?: () => number;
      remaining?: () => number;
      node?: string;
      scope?: WaitScope;
    } = {},
  ): Promise<void> {
    const parked = options.parked ?? (() => 0);
    const remaining = options.remaining ?? (() => Number.POSITIVE_INFINITY);
    const { node } = options;
    const scope = options.scope ?? "chain";
    const mine = async () => {
      if (node === undefined) return [...this.pending.keys()];
      const own = await this.ownWork(node, scope);
      return [...this.pending].filter(([, of]) => of === undefined || own(of)).map(([job]) => job);
    };
    // The queue too is waited for no longer than the deadline: it may stand behind another's lock.
    const queued = () => this.race([this.queue.catch(() => undefined)], remaining());
    for (;;) {
      await queued();
      let jobs = await mine();
      if (jobs.length <= parked()) {
        await queued();
        jobs = await mine();
        if (jobs.length <= parked()) return;
      }
      const left = remaining();
      if (left <= 0) return;
      await this.race(jobs, left);
    }
  }

  /**
   * Wait for the run's work to come to rest, but no longer than `ms`: the work of this process, and
   * work another owns, watched in the stored state (`Wake`). With `node`, only the caller's work.
   */
  async waitForRest(ms: number, node?: string, scope: WaitScope = "chain"): Promise<void> {
    if (ms <= 0) return;
    const elapsed = this.o.clock.stopwatch();
    const remaining = () => ms - elapsed();
    const own = { remaining, ...(node === undefined ? {} : { node }), scope };
    await this.settle(own);
    let rounds = 0;
    while (remaining() > 0 && (await this.busy(node, scope))) {
      const wait = Math.min(WAIT_POLL_MS, remaining());
      await (this.o.wake ? this.o.wake.changed(wait) : this.o.clock.sleep(wait));
      // Only the caller's own work is taken over: a sibling's command started here would be left out
      // of the wait, and lost when the process that waits exits right after.
      if (++rounds % WAIT_TICK_EVERY === 0) await this.tick(node, scope).catch(() => undefined);
      // a tick may have started work in this process
      await this.settle(own);
    }
  }

  /**
   * Work is going, or every open agent step is in a worker's hands: either way the caller that waits
   * has nothing to do until something hands in. A session counts only on a host that starts them.
   */
  async busy(node?: string, scope: WaitScope = "chain"): Promise<boolean> {
    const state = await this.o.store.read().catch(() => undefined);
    if (!state) return false;
    const spec = await this.o.pipeline(state, { type: "tick" }).catch(() => undefined);
    const registry = this.o.registry ?? defaultRegistry();
    // Without the pipeline a session visit is told by what only it lacks: engine work with no
    // heartbeat (a command's has one from its start).
    const session = (v: RunState["active"][number]) =>
      spec === undefined
        ? v.phase === "engine" && v.heartbeatAt === undefined
        : isSessionVisit(spec, v, registry);
    const starts = this.o.startsSessions === true;
    const own = state.active.filter(
      (v) =>
        (starts || !session(v)) &&
        (node === undefined ||
          (scope === "chain" ? inOwnBranch(state, node, v.node) : v.node === node)),
    );
    return (
      own.some((v) => v.phase === "engine" || v.phase === "checks") ||
      (node === undefined && claimedStepsOpen(state, this.o.clock.now()))
    );
  }

  /** Owners of work in the run that are gone, so their work can start again at once. */
  private async deadOwners(state: RunState | undefined): Promise<string[]> {
    const { owners } = this.o;
    const found = new Set<string>();
    for (const visit of state?.active ?? []) {
      if (visit.owner !== undefined && visit.owner !== owners.self) found.add(visit.owner);
    }
    return [...found].filter((owner) => !owners.isAlive(owner));
  }

  /**
   * Start again stale or orphaned work; with `node`, only the work that is the caller's. This is
   * also how work survives a crash between the write of a decision and its start: the work's visit
   * names its owner, a dead owner is seen here, and the work is issued again at once.
   */
  async tick(node?: string, scope: WaitScope = "chain"): Promise<Decision> {
    await this.o.hooks?.beforeTick?.().catch(() => undefined);
    const state = await this.o.store.read().catch(() => undefined);
    const deadOwners = await this.deadOwners(state);
    let nodes: string[] | undefined;
    if (node !== undefined) {
      const own = await this.ownWork(node, scope);
      nodes = (state?.active ?? []).map((v) => v.node).filter(own);
    }
    return this.apply({
      type: "tick",
      ...(deadOwners.length > 0 ? { deadOwners } : {}),
      ...(nodes === undefined ? {} : { nodes }),
    });
  }

  // ── answers ─────────────────────────────────────────────────────────────

  /**
   * Journal that a call of the agent was refused, so that what was tried can be looked at later. Left
   * out when the state is not as the engine left it (writing would fail again, or paper over it),
   * when the lock cannot be had, and for a run that has finished; a failure to write it down never
   * replaces the refusal itself.
   */
  async recordRefusal(
    about: string,
    node: string | undefined,
    attempt: number | undefined,
    error: { code: string; message: string },
  ): Promise<void> {
    if (error.code === "STATE_MODIFIED_EXTERNALLY" || error.code === "STATE_LOCKED") return;
    try {
      const state = await this.o.store.read();
      if (state?.status !== "running" && state?.status !== "paused") return;
      await this.apply({
        type: "call_refused",
        about,
        ...(node === undefined ? {} : { node }),
        ...(attempt === undefined ? {} : { attempt }),
        code: error.code,
        message: error.message,
      });
    } catch {
      // nothing more to do about it
    }
  }

  /**
   * A worker takes a step: the one named, or the next free one. Which step is free is the machine's
   * word under the run's lock, with the claim itself, so two workers taking at once get one claim
   * between them. Only the token's hash reaches the core; the token is the host's to make and keep.
   */
  async claim(input: {
    node?: string;
    tokenHash: string;
    ttlMs: number;
    maxParallel: number;
  }): Promise<ClaimResult> {
    const decision = await this.apply({
      type: "step_claimed",
      ...(input.node === undefined ? {} : { node: input.node }),
      token: input.tokenHash,
      ttlMs: input.ttlMs,
      maxParallel: input.maxParallel,
    });
    if (!decision.ok) {
      await this.recordRefusal("take_step", input.node, undefined, decision.error);
      if (decision.error.code === "NODE_NOT_RUNNING") return { status: "none" };
      return { status: "refused", error: decision.error };
    }
    const after = decision.state;
    const now = this.o.clock.now();
    // What was claimed, and whether it was a renewal, is the machine's word under the lock: a state
    // read around it may be another take's.
    const claimed = decision.noop ? undefined : decision.claimed;
    if (claimed !== undefined) return { status: "held", ...claimed };
    const node = input.node;
    if (node === undefined) return { status: "none" };
    const visit = after.active.find((v) => v.node === node && v.phase === "agent");
    if (!visit) return { status: "none" };
    const live = liveClaim(after.nodes[node], now);
    if (live === undefined) {
      // A run marked to stop hands no step out: the mark held it back, not the cap, and `none` says the run stopped.
      if (after.stopAfterStep !== undefined) return { status: "none" };
      // Held back by the cap, not by a holder: the machine left the step as it was.
      const held = after.active.filter(
        (v) => v.phase === "agent" && liveClaim(after.nodes[v.node], now) !== undefined,
      ).length;
      return {
        status: "queued",
        node_slug: node,
        attempt: visit.attempt,
        held,
        max_parallel: input.maxParallel,
      };
    }
    // The caller's own live claim is never "taken" from itself: it is a renewal.
    if (live.tokenHash !== input.tokenHash) {
      return { status: "taken", node_slug: node, attempt: visit.attempt, taken_by: live.by };
    }
    return { status: "held", node, renewed: true };
  }

  /**
   * Keep what the agent was shown at a step, once per answer and client (`key`), unless the run keeps
   * no prompts (`state.served` absent). It never changes what the agent is told: whatever goes wrong
   * here, the answer still goes out. The machine numbers the record under the run's lock; the store
   * writes it after the event was accepted, so no record is without an event.
   */
  async serve(
    state: RunState,
    input: {
      node: string;
      attempt: number;
      /** The answer as it is kept: redacted already, and hashed to `promptHash`. */
      answer: Record<string, unknown>;
      promptHash: string;
      key: string;
      /** Who is being served, looked at only when the record is new. */
      executor?: () => Promise<ExecutorRecord | undefined>;
    },
  ): Promise<void> {
    try {
      const served = state.served;
      if (served === undefined) return;
      if (served[`${input.node}:${input.attempt}`]?.includes(input.key)) return;
      const executor = await input.executor?.();
      const decision = await this.apply({
        type: "step_served",
        node: input.node,
        attempt: input.attempt,
        key: input.key,
        promptHash: input.promptHash,
        ...(executor === undefined ? {} : { executor }),
      });
      if (!decision.ok || decision.noop) return;
      const record = decision.journal.find((r) => r.event === "step_served");
      if (typeof record?.ref !== "string" || typeof record.n !== "number") return;
      const write = this.o.store.writeServed;
      if (write === undefined) return;
      try {
        await write.call(this.o.store, record.ref, {
          v: 1,
          node: input.node,
          attempt: input.attempt,
          n: record.n,
          prompt_hash: input.promptHash,
          answer: input.answer,
        });
      } catch (error) {
        await this.apply({
          type: "served_write_failed",
          node: input.node,
          attempt: input.attempt,
          n: record.n,
          message: describeError(error),
        });
      }
    } catch {
      // The answer is what the agent needs; a record that could not be made is not worth failing it.
    }
  }

  /**
   * The comments recorded at a human step while the person talked to the agent, as CSV, or nothing
   * when the step takes none or none were made.
   */
  async gateComments(node: string): Promise<{ csv: string; count: number } | undefined> {
    const readReport = this.o.store.readReport;
    if (readReport === undefined) return undefined;
    const state = await this.o.store.read();
    if (!state) throw new Error(`run ${this.runId} has no state`);
    const spec = await this.o.pipeline(state, { type: "tick" });
    const nodeSpec = spec.nodes.find((n) => n.slug === node);
    const columns = (
      (this.o.registry ?? defaultRegistry())
        .node(nodeSpec?.kind ?? "")
        ?.resultsSpec?.(nodeSpec?.params ?? {}) as { columns?: Record<string, unknown> } | undefined
    )?.columns;
    const visit = state.active.find((v) => v.node === node && v.phase === "human");
    if (!columns || !visit) return undefined;
    const report = await readReport.call(this.o.store, node, visit.attempt);
    if (!report || report.rows.length === 0) return undefined;
    return { csv: rowsToCsv(Object.keys(columns), report.rows), count: report.rows.length };
  }

  /**
   * A person (or an agent the project lets decide) decides a gate. A rejection without a reason of its
   * own carries the comments recorded at the step, so the step it returns to sees them; with both, the
   * person's reason comes first. An approval of a step with comments says what becomes of them
   * (`comments`): `carry` hands them to every step the approval leads into, `drop` leaves them behind;
   * without it the approval is refused (`GATE_COMMENTS_UNDECIDED`), so no caller drops or carries them
   * unasked. What was decided on is what is carried or dropped: a comment recorded meanwhile refuses
   * it, and so does the host's own `guard` (what else the person was shown).
   */
  async decideGate(input: {
    node: string;
    decision: "approved" | "rejected";
    reason?: string;
    byAgent?: AgentDecision;
    source?: DecidedVia;
    comments?: "carry" | "drop";
    /** The commit the person was shown; an approval keeps it for a `merge` that names the gate. */
    head?: string;
    guard?: () => Promise<KodelError | undefined>;
  }): Promise<Decision> {
    const { node } = input;
    const recorded = await this.gateComments(node);
    const approved = input.decision === "approved";
    if (approved && recorded !== undefined && input.comments === undefined) {
      return { ok: false, error: commentsUndecided(node, recorded.count) };
    }
    const sendBack = input.decision === "rejected" ? recorded : undefined;
    const parts = [
      input.reason,
      sendBack ? `${GATE_COMMENTS_HEADING}\n${sendBack.csv}` : undefined,
    ].filter((part): part is string => part !== undefined && part !== "");
    const full = parts.length > 0 ? parts.join("\n\n") : undefined;
    const choice = approved && recorded !== undefined ? input.comments : undefined;
    const guard = async (): Promise<KodelError | undefined> => {
      const refused = await input.guard?.();
      if (refused !== undefined) return refused;
      if (!approved) return undefined;
      const now = await this.gateComments(node);
      if (now?.csv === recorded?.csv) return undefined;
      return recorded === undefined && now !== undefined
        ? commentsUndecided(node, now.count)
        : new KodelError(
            "INVALID_ARGUMENTS",
            "the comments recorded at this step changed while you were deciding; look again",
          );
    };
    return this.apply(
      {
        type: "human_decided",
        node,
        decision: input.decision,
        ...(full === undefined ? {} : { reason: full }),
        ...(input.byAgent === undefined ? {} : { byAgent: input.byAgent }),
        ...(input.source === undefined ? {} : { source: input.source }),
        ...(input.head === undefined ? {} : { head: input.head }),
        ...(choice === undefined || recorded === undefined
          ? {}
          : {
              comments: choice,
              commentCount: recorded.count,
              ...(choice === "carry" ? { carried: recorded.csv } : {}),
            }),
      },
      { guard },
    );
  }
}
