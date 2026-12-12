/**
 * The facts about the background agents of the runs (TASK-VAKC): gone, stalled, not moving. The rules
 * are the daemon's (`serve/plan.ts`), asked by a reader that acts on nothing: the event source and the
 * inbox say the same of a project no daemon looks at.
 */
import {
  factId,
  MONITOR_LIMITS,
  type MonitorFact,
  type MonitorHash,
  type MonitorOff,
  monitorKey,
} from "./monitor";
import { agentStoppedAt } from "./serve/agent-stopped";
import {
  noFirstCall,
  notMovingSince,
  type ServeRunView,
  serveVerdict,
  stalledWorker,
  workerGoneReason,
} from "./serve/plan";

/** A daemon's note that a worker is gone, as the journal has it. */
export interface AgentGoneNote {
  /** The journal line of the note. */
  seq: number;
  /** The name of the worker (`kw-<run>`), which repeats. */
  worker: string;
  /** The id of the session record; a note of a launch that left no record has none. */
  id?: string;
  reason: string;
  /** When the worker ended, when the note says (milliseconds); else when the note was written. */
  at?: number;
  ts?: number;
}

/** An open run of this checkout and its worker, as the daemon's gatherer reads them, with what a fact names. */
export interface AgentRunView {
  run: ServeRunView;
  pipeline: string;
  /** The task of the run, when it has one: `run.taskKey` and its title. */
  title?: string;
  /** The step the run is at, when it is one. */
  step?: { node_slug: string; attempt?: number };
  /** The last `worker_note` of the journal that says `gone`. */
  gone?: AgentGoneNote;
  /** The journal line of the last step an agent was served, claimed or completed. */
  movedSeq?: number;
  /**
   * Why the worker's record is `unknown`: `FOREIGN` is a session of another machine, never looked at;
   * the other two leave the agents unwatched. Absent for an `unknown` record reads as `CANNOT_READ`.
   */
  problem?: "FOREIGN" | "NEWER_FORMAT" | "CANNOT_READ";
}

export interface AgentFactsOptions extends MonitorHash {
  now: number;
  /** `serve.stalled_after_s` of the project, whether or not a daemon runs; 0 turns the rule off. */
  stalledAfterS: number;
  /** The daemon of this checkout, when its record says it lives: `not_resumed` is said only of one that could resume. */
  daemon?: { active: boolean; free: boolean };
  /** The earliest moment the reader vouches for (the end of a gap between two looks); 0 by default. */
  quietFrom?: number;
  /** Whether this reader sees the processes of other sessions; a sandbox hides them. */
  processesVisible: boolean;
}

export interface AgentFacts {
  facts: MonitorFact[];
  /** `partial`: an agent that vanished without a trace, or one whose record cannot be read, is not seen. */
  read: "full" | "partial";
  off?: MonitorOff;
}

const GONE_NOTE =
  "the run is open and has no agent: any agent of the project continues it, or kodel daemon resumes it after a decision";
const GONE_REASONS = ["lost", "killed", "exited", "not_started"];

const isOpen = (run: ServeRunView) => run.status === "running" || run.status === "paused";
const iso = (ms: number): string => new Date(ms).toISOString();
const seconds = (ms: number): number => Math.max(0, Math.floor(ms / 1000));

/**
 * The agent facts of the runs. `worker_gone`: the worker's record says it ended outside a wait, or the
 * daemon noted it gone, and no agent was served, claimed or completed a step since; its key is the id of
 * the session record, and for a note that names none the journal line of the note. `worker_stalled` and
 * `worker_not_moving` by the times in the storage, so a reader of any age sees them. Where processes
 * cannot be seen, a worker is never said gone by the process table alone.
 */
export function agentFacts(views: readonly AgentRunView[], options: AgentFactsOptions): AgentFacts {
  const { now } = options;
  const facts = new Map<string, MonitorFact>();
  let blind: string | undefined = options.processesVisible
    ? undefined
    : "the processes of other sessions cannot be seen from here: an agent that vanishes without a trace is not reported";
  const add = (fact: MonitorFact) => {
    if (!facts.has(fact.id)) facts.set(fact.id, fact);
  };

  for (const view of views) {
    const { run } = view;
    if (run.foreign === true || view.problem === "FOREIGN") continue;
    const worker = run.worker;
    const head = {
      run_id: run.runId,
      pipeline: view.pipeline,
      ...(view.step === undefined ? {} : { node_slug: view.step.node_slug }),
      ...(view.step?.attempt === undefined ? {} : { attempt: view.step.attempt }),
      ...(run.taskKey === undefined ? {} : { task_key: run.taskKey }),
      ...(view.title === undefined ? {} : { title: view.title }),
    };
    const gone = (sessionId: string | undefined, noteSeq: number | undefined) =>
      factId("worker_gone", monitorKey.worker_gone(run.runId, sessionId, noteSeq), options);

    if (worker !== undefined && worker.state === "unknown") {
      blind ??= `the record of ${worker.name} cannot be read (${view.problem ?? "CANNOT_READ"}): its agent is not watched`;
    }
    if (worker?.groupUnread === true) {
      blind ??= "the process table cannot be read: an agent left behind a dead wrapper is not seen";
    }

    // Gone by its own record. `lost` is told from the process table: a reader that cannot see it says nothing.
    let byRecord = false;
    if (worker !== undefined && worker.state !== "unknown") {
      const reason = workerGoneReason(run);
      const unseen =
        reason === "lost" && (!options.processesVisible || worker.groupUnread === true);
      const taken =
        worker.since !== undefined &&
        run.lastAgentAt !== undefined &&
        run.lastAgentAt > worker.since;
      if (reason !== undefined && !unseen && !taken) {
        byRecord = true;
        add({
          kind: "worker_gone",
          id: gone(worker.id, undefined),
          ...head,
          worker: worker.name,
          reason,
          command: "kodel agent ls",
          note: GONE_NOTE,
          at: iso(worker.since ?? worker.lastOutputAt ?? worker.started),
          part: "agents",
        });
      }
    }

    // Gone by the daemon's note, until any agent takes the run on. A record that says a later death wins.
    const note = view.gone;
    if (
      note !== undefined &&
      !byRecord &&
      isOpen(run) &&
      (view.movedSeq === undefined || view.movedSeq < note.seq)
    ) {
      // A note may carry the worker's name where the id belongs: a name repeats, so it is no id.
      const sessionId = note.id !== undefined && note.id !== note.worker ? note.id : undefined;
      add({
        kind: "worker_gone",
        id: gone(sessionId, note.seq),
        ...head,
        worker: note.worker,
        reason: GONE_REASONS.includes(note.reason) ? note.reason : "unknown",
        command: "kodel agent ls",
        note: GONE_NOTE,
        at: iso(note.at ?? note.ts ?? now),
        part: "agents",
      });
    }

    if (worker === undefined || worker.state === "unknown") continue;

    const stalled = stalledWorker(run, {
      now,
      stalledMs: options.stalledAfterS * 1000,
      quietFrom: options.quietFrom ?? 0,
    });
    if (stalled !== undefined) {
      add({
        kind: "worker_stalled",
        id: factId(
          "worker_stalled",
          monitorKey.worker_stalled(run.runId, worker.id, stalled.quietSince),
          options,
        ),
        ...head,
        worker: worker.name,
        quiet_s: stalled.quietS,
        command: stalled.terminal
          ? `kodel agent attach ${worker.id}`
          : `kodel agent stop ${worker.id}`,
        at: iso(now),
        rank: stalled.quietSince,
        part: "agents",
      });
    }

    const notMoving = (why: string, mark: string | number, since: number, command: string) =>
      add({
        kind: "worker_not_moving",
        id: factId(
          "worker_not_moving",
          monitorKey.worker_not_moving(run.runId, why, mark),
          options,
        ),
        ...head,
        worker: worker.name,
        why,
        seconds: seconds(now - since),
        command,
        at: iso(now),
        rank: since,
        part: "agents",
      });
    const attach = `kodel agent attach ${worker.id}`;
    if (noFirstCall(run)) notMoving("no_first_call", worker.id, worker.started, attach);
    const decision = notMovingSince(run);
    if (decision !== undefined) notMoving("since_decision", decision.seq, decision.ts, attach);
    // The worker ended at the wait, the person decided, and a daemon that lives and has a place for it
    // has not resumed it: only then is it a thing to tell.
    // A live sdk agent whose turn ended at a step open for it, and that nobody woke: the person writes to it.
    if (run.agentStep === true && isOpen(run)) {
      const stoppedAt = agentStoppedAt({
        live: worker.state === "running",
        idleSince: worker.idleSince,
        enteredAt: run.enteredAt,
        now,
      });
      if (stoppedAt !== undefined) {
        notMoving("agent_stopped", stoppedAt, stoppedAt, `kodel agent logs ${worker.id}`);
      }
    }
    const verdict = serveVerdict(run);
    if (
      verdict.kind === "resume" &&
      options.daemon?.active === true &&
      options.daemon.free &&
      now - verdict.decision.ts >= MONITOR_LIMITS.notResumedMs
    ) {
      notMoving("not_resumed", verdict.seq, verdict.decision.ts, "kodel daemon status");
    }
  }

  return {
    facts: [...facts.values()],
    read: blind === undefined ? "full" : "partial",
    ...(blind === undefined ? {} : { off: { part: "agents", detail: blind } }),
  };
}
