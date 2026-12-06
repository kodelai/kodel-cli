/**
 * A worker: a background coding agent the TUI starts to drive one run (TASK-9PNS). This is the part
 * that is not about any one agent: the names of the session records, what the screen knows of a
 * worker, and the interface the loop sees. `claude-worker.ts` is the claude profile behind it, and
 * `worker-launcher-session.ts` the one that starts real sessions; tests give the TUI a fake.
 */
import type { WorkerGone } from "@kodel-ai/node-client";
import type {
  JournalRecord,
  SessionMode,
  SessionState,
  SessionWorker,
  Started,
  StopVia,
} from "@kodel-ai/pipeline-core";
import type { RunDecision } from "@kodel-ai/pipeline-core/serve";

export type { WorkerGone } from "@kodel-ai/node-client";

/** A session lives this long at most; the person's `kodel agent stop` ends it sooner. */
export const WORKER_TIMEOUT_MS = 12 * 3_600_000;
/**
 * A worker in a terminal of its own stays alive at a wait, so it lives this long at most (7 days). The
 * command it watches its run with gives up at the same moment: one constant for both.
 */
export const WORKER_TERMINAL_TIMEOUT_MS = 7 * 24 * 3_600_000;
/** How often the worker records are read while the screen is open. */
export const WORKER_REFRESH_MS = 4_000;

const PREFIX = "kw-";
const RESUME = /^kw-(r_[0-9a-z]+_[0-9a-z]+)(?:-d([1-9][0-9]*))?$/;

/** `kw-<run id>` for the first session of a run, `kw-<run id>-d<seq>` for the resume after the decision at journal line `seq`. */
export function workerNameOf(runId: string, decisionSeq?: number): string {
  return decisionSeq === undefined ? `${PREFIX}${runId}` : `${PREFIX}${runId}-d${decisionSeq}`;
}

/** The run and the decision a record name stands for; nothing for a name that is not a worker's. */
export function workerRunOf(name: string): { runId: string; decisionSeq?: number } | undefined {
  const match = RESUME.exec(name);
  if (!match || match[1] === undefined) return undefined;
  const seq = match[2];
  return seq === undefined ? { runId: match[1] } : { runId: match[1], decisionSeq: Number(seq) };
}

const SESSION_PREFIX = "kx-";
/** The id of a session a person started by hand: `w` and eight characters, also its branch and its folder. */
export const WORKER_ID_PATTERN = /^w[0-9a-z]{8}$/;
const SESSION_NAME = /^kx-(w[0-9a-z]{8})$/;

/** `kx-<wid>`: the record of a session a person started by hand, with no run (the web UI's Worker mode). */
export const workerSessionNameOf = (wid: string): string => `${SESSION_PREFIX}${wid}`;

/** The id a record name stands for; nothing for a name that is not a hand-started session's (`workerRunOf` takes only `kw-`). */
export function workerSessionWidOf(name: string): string | undefined {
  return SESSION_NAME.exec(name)?.[1];
}

/** A decision the person made, as the journal records it: what the resume prompt and the question name. */
export type WorkerDecision = RunDecision;

/** What the screen knows of the worker of one run: its latest record, read from the session records. */
export interface WorkerStatus {
  /** The latest record: the `-d<seq>` one with the highest seq, else `kw-<run>`. */
  id: string;
  name: string;
  /** `unknown`: the record cannot be read (a `problem` entry, or a read that failed). */
  state: SessionState | "unknown";
  /** The words of `kodel agent ls` for the state. */
  label: string;
  exitCode?: number;
  /** When the latest record's session started (milliseconds). */
  started: number;
  /** When it reached its state (milliseconds), when known. */
  since?: number;
  /** The id of the agent's own conversation, when the records name it. */
  sessionId?: string;
  /** The session that started the latest record (a manager of the node), when it says so; a resume keeps it. */
  parent?: string;
  /** The decisions that have a record, in any state. */
  resumed: number[];
  /** How many `-d` records the run has. */
  resumes: number;
  /** The decision the latest record resumed after; absent for `kw-<run>`. */
  decisionSeq?: number;
  /** When the latest record's session last printed anything (milliseconds); absent when the record does not say. */
  lastOutputAt?: number;
  /**
   * A person stopped the latest record (`kodel agent stop`; the stop record says who asked, whatever end the
   * status record names): it is not a worker that died. A session kodel ended because its run was over
   * (`finish`) is stopped too, but not by the person, and does not carry this.
   */
  stopped?: true;
  /** With `stopped`: the stop came through a manager's server (the note on the stop record); it changes no rule. */
  stoppedVia?: StopVia;
  /**
   * The latest record's session is over (`lost` or `killed`) while its process still runs without a holder: the
   * worker is alive for every rule, and only the person's `kodel agent stop` ends it.
   */
  childAlive?: true;
  /** The latest record is a session in a terminal of its own (`mode: pty`): a person's terminal can be connected to it. */
  terminal?: true;
  /**
   * The latest record stays alive at a wait: a session in a terminal of its own, or one kodel drives over the
   * agent's own protocol (`mode: sdk`, whose holder tells it of the person's decision). The serve rule reads this.
   */
  staysAtWait?: true;
  /** The latest record's mode, as it says; absent for a record that cannot be read. */
  mode?: SessionMode;
  /** The engine of the latest record's agent (its profile name), when the record names one. */
  engine?: string;
  /**
   * How the latest record ended: its reason (`stopped`, `timeout`, `holder_error`, `holder_gone`, …), or
   * `signal` for one that names only a signal (a holder told to end by a shutdown, a program that was killed).
   */
  endedBy?: string;
  /** The agent's profile says an idle session keeps writing to its terminal: output is no sign of work. */
  idleWrites?: true;
  /** The process table could not be read for this record: an agent left behind a dead wrapper would not be seen. */
  groupUnread?: true;
  /** The latest record's agent is driven by the host one step at a time (its `agent` record says `driver: host`). */
  hostDriven?: true;
}

export interface WorkerProgress {
  /** The digest, oldest first. */
  lines: string[];
}

/** `note`: something the starter is told once though the start may go on. */
export type PreflightResult =
  /** `engines`: every engine a new agent can be started with here, the default first. */
  { ok: true; note?: string; engines?: string[] } | { ok: false; reason: string };

export interface PreflightInput {
  /** `decisions.dialog` of the project config: a background agent cannot answer a dialog. */
  dialog: boolean;
  /** Whether the host can tie a run to a task (`host.taskLink()` is defined). */
  taskLink: boolean;
  /** How many pipelines load. */
  pipelines: number;
  /** Why a pipeline file does not load, the first one (`file: message`): said when none loads. */
  pipelineProblem?: string;
  /** The folder the worktrees of the runs are made in: where the agent's question about trust would come. */
  worktreesDir?: string;
  /** Nobody watches the start (the daemon): what would stop at a question is refused. */
  unattended?: boolean;
  /** The run has no task (`kodel agent start --pipeline`): the tracker is not asked. */
  noTask?: boolean;
  /** The engine of the agent asked about; the default (claude) without it. */
  engine?: string;
  /** The places in `serve.start` of the rules this engine is taken from: each must name it as committed. */
  rules?: readonly number[];
}

export interface StartInput {
  runId: string;
  workdir: string;
  title: string;
  /** Who started the run, as a kind; kept in the session record (`startedBy`), never with any text. */
  startedBy?: Started;
  /** The manager session that started the run (`spec.parent` of the agent's record): an id, never a name. */
  parent?: string;
  /**
   * The engine of the run's agent; the default (claude) without it. It is the run's from then on: a resume takes the
   * one its record names.
   */
  engine?: string;
  /** The place in `serve.start` of the rule the engine is taken from: the engine is then used only as committed. */
  rule?: number;
  /**
   * `host`: the node drives the run one step at a time (decision V13). Only an sdk agent is driven so: it gets no
   * watcher, and its record says so for every later look; another mechanism drives its run itself as before.
   */
  driver?: "host";
}

/** What starts a session a person asked for by hand: no run, no wake, the person's own words as the first message. */
export interface StartSessionInput {
  wid: string;
  workdir: string;
  /** The first message, as the person wrote it. */
  text: string;
  /** The engine's profile name. */
  engine: string;
  /**
   * The settings of the engine as they were compared with the commit (and confirmed, where they differed): the agent
   * starts with exactly these, and the file is not read again.
   */
  settings: import("@kodel-ai/local").WorkerSettings | undefined;
  /** What the record `worker.json` says; `title` is already redacted. */
  worker: SessionWorker;
  /** The manager session that asked for it (`spec.parent`): the link its wake-up follows. */
  parent?: string;
  /** Who started it; a person at the page when absent. */
  startedBy?: Started;
}

/** A session started by hand that went to sleep (or was stopped), continued by a person's message. */
export interface ContinueSessionInput {
  wid: string;
  workdir: string;
  /** The person's message: the first turn of the new session. */
  text: string;
  /** The session it continues: its record (whose name the new one takes) and the engine's conversation. */
  previous: { id: string; conversation: string; engine: string };
  worker: SessionWorker;
  parent?: string;
  startedBy?: Started;
  /** The model to continue with (the one it ran with last, or a person's choice); the config's when absent. */
  model?: string;
}

export interface ResumeInput {
  runId: string;
  workdir: string;
  sessionId: string;
  decision: WorkerDecision;
  /** As `StartInput.driver`; a resume of an agent the host drove is driven by the host whatever this says. */
  driver?: "host";
}

/** The agent of a run started again where the run stands, after it ended outside a wait (task ZDXQ). */
export interface RestartInput {
  runId: string;
  workdir: string;
  /** What the agent's first prompt calls the run's task. */
  title: string;
  startedBy?: Started;
}

/** A person's question at a gate, for an agent whose session ended there (`WorkerLauncher.ask`). */
export interface AskInput {
  runId: string;
  workdir: string;
  /** What the engine gets: the question with what the agent may and may not do. */
  text: string;
  /** What the feed shows: the person's question. */
  shown: string;
  via: "web" | "local";
}

/** What the loop asks of a launcher. Nothing here decides anything about a run. */
export interface WorkerLauncher {
  preflight(input: PreflightInput): Promise<PreflightResult>;
  /** Starts the first session of a run; throws `SessionError` or a plain `Error` with the reason. */
  start(input: StartInput): Promise<{ name: string }>;
  /**
   * Starts the resumed session as `kw-<run>-d<seq>`. `NAME_TAKEN` means another TUI (or the person)
   * did it already; any other `SessionError` is the reason the resume did not happen.
   */
  resume(input: ResumeInput): Promise<{ name: string }>;
  /**
   * Starts the agent of a run again, in a new conversation, under the name of its latest record (which it takes
   * over): the same engine and mechanism, the same driver. Throws `SessionError` `NAME_TAKEN` when the latest record
   * is alive, any other error with the reason it was not started. Absent where a launcher cannot.
   */
  restart?(input: RestartInput): Promise<{ name: string }>;
  /**
   * Continues the conversation of a run's agent whose sdk session ended, under the name of its latest record, with a
   * person's question at a gate as its first turn; the session stays at the gate after its answer. Throws
   * `SessionError` `NAME_TAKEN` when the latest record is alive. Absent where a launcher cannot.
   */
  ask?(input: AskInput): Promise<{ name: string }>;
  /**
   * Starts the session of a person's own, `kx-<wid>`, with no run: the agent has the tools of a worker and no wake.
   * Throws `SessionError` or a plain `Error` with the reason (refused before anything is spawned, or the start failed).
   */
  startSession?(input: StartSessionInput): Promise<{ id: string; name: string }>;
  /** Continues a session started by hand in a new session, with the engine's `resume`. */
  continueSession?(input: ContinueSessionInput): Promise<{ id: string; name: string }>;
  /** The worker of every run named, by run id; a run without a record is absent. Throws when the records cannot be read. */
  statuses(runIds: readonly string[]): Promise<Map<string, WorkerStatus>>;
  progress(runId: string): Promise<WorkerProgress>;
  logs(runId: string, bytes?: number): Promise<string>;
  /**
   * Stops the latest record of a run for a person: it reads `stopped` from then on. `via` only notes that
   * a manager's server asked; every reader takes the stop as the person's.
   */
  stop(runId: string, via?: StopVia): Promise<void>;
  /**
   * Ends the live session of a run that is over, with the processes it started. A session that is
   * already stopped or gone is no error. It decides nothing about a run, and it is not the person's
   * stop: the record does not read as one the person stopped.
   */
  finish(runId: string): Promise<void>;
  /** Whether a person's terminal can be connected to the run's live record now, and which record that is. */
  attachable(runId: string): Promise<{ ok: true; id: string } | { ok: false; reason: string }>;
  /**
   * The host's turn to the live agent of a run it drives (decision V13): `true` when the agent took it, `false` when
   * a turn runs (or none can be given now). Throws when the run's latest agent is not one the host drives.
   */
  turn?(runId: string, text: string): Promise<boolean>;
}

/** The `worker_note`s of a journal, oldest first; a record without the shape is left out (a journal is not trusted). */
export function workerNotesOf(journal: readonly JournalRecord[]): WorkerGone[] {
  return journal.flatMap((r) => {
    if (r.event !== "worker_note" || r.what !== "gone" || typeof r.worker !== "string") return [];
    return [
      {
        worker: r.worker,
        ...(typeof r.session_id === "string" ? { id: r.session_id } : {}),
        reason: typeof r.reason === "string" ? r.reason : "unknown",
        at: typeof r.at === "number" ? r.at : r.ts,
        ...(typeof r.exit_code === "number" ? { exit_code: r.exit_code } : {}),
      },
    ];
  });
}

const clockOf = (ms: number) => new Date(ms).toTimeString().slice(0, 5);

/**
 * One line for a worker that is gone: `agent kw-r_… lost at 10:02 (its holder is gone); any agent continues …`.
 * The advice to continue is for a run that is still open only.
 */
export function workerGoneLine(
  note: WorkerGone,
  clean: (text: string) => string = (t) => t,
  open = true,
): string {
  const at = clockOf(note.at);
  const name = clean(note.worker);
  const code = note.exit_code === undefined ? "" : `, code ${note.exit_code}`;
  const what =
    note.reason === "lost"
      ? `lost at ${at} (its holder is gone)`
      : note.reason === "killed"
        ? `killed at ${at}${code === "" ? "" : ` (${code.slice(2)})`}`
        : note.reason === "exited"
          ? `exited at ${at} outside a wait (${code === "" ? "no code" : code.slice(2)})`
          : note.reason === "not_started"
            ? `not started at ${at} (the launch failed)`
            : `gone at ${at} (${clean(note.reason)})`;
  return open
    ? `agent ${name} ${what}; any agent continues the run with pipeline_next_step`
    : `agent ${name} ${what}`;
}
