/**
 * What a node's API answers: the shapes the web UI, the desktop app and the terminal UI read. This file is the
 * contract: the CLI's server and screens import these types from here, so a change of a shape is a change of the
 * contract. It knows nothing of the CLI and only names types of the engine (`@kodel-ai/pipeline-core`).
 */
import type {
  DependencyRef,
  Effort,
  ExecutorSource,
  ModelChoice,
  SdkCapabilities,
  SessionState,
  TaskState,
} from "@kodel-ai/pipeline-core";
import type { DecisionMark, WaitMark } from "@kodel-ai/pipeline-core/serve";

/**
 * Where a run or a session works (RWSP): `GET /v1/projects/{id}/workspaces/{ws}`, `{ws}` being `run:<id>`,
 * `session:<wid>` or `main`. The engine's own shape: a backend that serves working copies answers with it.
 */
export type {
  ChangeCode,
  ChangesData,
  CommitDetail,
  CommitView,
  LogPage,
  TreeData,
  TreeEntry,
  WorkspaceCapabilities,
  WorkspaceChange,
  WorkspaceMachine,
  WorkspacePlace,
  WorkspaceRepo,
} from "@kodel-ai/pipeline-core";

// The workspaces of a project (TASK-WS): the folders the node made for runs and sessions, from its records.

/** One workspace, as the project's settings list it. */
export interface WorkspaceItemView {
  /** The record's id: `ws:<id>` names it in the workspace routes. */
  id: string;
  status: "preparing" | "ready" | "failed" | "deleting";
  /** The folder, as the node names it. */
  path: string;
  /** Who it was made for: `run:<id>` or `session:<wid>`. */
  owner: string;
  task?: string;
  template?: string;
  /** The branch kodel made for it, short (`kodel/r_…`). */
  branch?: string;
  created_at: string;
  last_activity_at: string;
  /** The runs that have not ended and the sessions that are not over working there: `run:<id>`, `session:<wid>`. */
  in_use_by: string[];
  /** Why it failed (a `post_setup`), redacted. */
  error_message?: string;
}

// The runs: the list and the card of a run.

/** `unreadable`: nothing can be decided about it, so it does not wait for anyone. */
export type Status = "waiting" | "running" | "failed" | "done" | "canceled" | "unreadable";

/**
 * What a run needs from a person, in the order the engine itself puts them (the first blocks the rest). `answer`: a
 * step asks the person a question (TASK-F8Y4).
 */
export type Need = "hand_edit" | "pipeline_edit" | "paused" | "approve" | "answer";

/** `working`: the engine runs a command or a check. `agent`: the agent's turn. `quiet`: nothing heard for long. */
export type Activity = "working" | "agent" | "quiet";

export type StepState = "done" | "running" | "waiting" | "pending" | "failed";

export interface StepLine {
  name: string;
  state: StepState;
  note?: string;
}

/** The agent session the run was last worked in, as the journal records it (`load.ts`). */
export interface AgentSession {
  id: string;
  /** Where the engine got the id from: only `observed-env` is exact. */
  source: ExecutorSource;
  /** What the session is called in the agent's own log, when the journal has it. */
  name?: string;
  /** The copy of the agent's log found the session to call this run's tools. */
  proven: boolean;
}

/**
 * One decision that waits in a run: a gate or a paused step. A fork can hold several; the screen lets
 * the person pick one, and `a` / `r` / `c` act on the picked one by its node and attempt.
 */
export interface DecisionRef {
  kind: "gate" | "pause" | "question";
  node: string;
  /** The attempt of a gate or a question (the one the person looked at); a pause has none. */
  attempt?: number;
  prompt: string;
  /** The command that decides it, as the engine words it. */
  command: string;
  /** Of a question: its id (`OpenQuestion.id`), which the answer names. */
  question?: string;
}

/** One option of a question to the person. */
export interface QuestionOptionView {
  id: string;
  label: string;
  /** What follows from choosing it. */
  leadsTo?: string;
  /** Only a person may choose it (`accept` of the engine's question): a manager's answer cannot. */
  personOnly?: true;
}

/** One question of an ask, as the journal keeps its text. */
export interface QuestionItemView {
  /** `Q-1` … `Q-10`. */
  id: string;
  question: string;
  context?: string;
  options: QuestionOptionView[];
  /** The option the asker would choose; taken when the person leaves the question unanswered. */
  recommendation: string;
}

/**
 * A question a step of a run asks the person (TASK-F8Y4): the agent's (`pipeline_ask`), or the engine's when a check
 * judged in rounds failed its last round. Answered with `answers/check`, then `answers`.
 */
export interface OpenQuestion {
  /** The question's id, as the run's state keeps it: the answer names it. */
  id: string;
  node: string;
  attempt: number;
  from: "agent" | "engine";
  /** The check whose rounds ran out, for the engine's question. */
  check?: string;
  /** What the asker says to the person; the engine's question has none. */
  message?: string;
  questions: QuestionItemView[];
}

/**
 * The person's answer to a question: per question an option or their own words (`other`; the recommendation where
 * both are left out), and a reply.
 */
export interface QuestionAnswerInput {
  /** The step that asks; needed only when more than one does. */
  node?: string;
  /** The id of the question answered (`OpenQuestion.id`). */
  question: string;
  reply?: string;
  answers: { question: string; option?: string; other?: string }[];
}

/** What the node says of an answer before it is written: what it will send, or why not. */
export type AnswerCheck =
  | {
      ok: true;
      node: string;
      /** What each question gets: an option (the recommendation for one left out, `by: "default"`) or `other`. */
      answers: { question: string; option?: string; other?: string; by: "person" | "default" }[];
    }
  | { ok: false; message: string };

/** What an approval does with the comments recorded at a gate: on to the next step, or dropped. */
export type CommentsChoice = "carry" | "drop";

/**
 * What the checks said before anything is written: the questions to ask, or why not. `code`
 * `GATE_COMMENTS_UNDECIDED`: an approval of a gate with comments (`comments` of them) that did not
 * say what becomes of them; ask the person and check again with the choice.
 */
export type CheckResult =
  | {
      ok: true;
      questions: string[];
      /**
       * Of a gate: only what the person could not have seen in the window's own confirmation (files changed since
       * the run stopped here, a check that could not tell, a run made in another checkout). Empty: the window's
       * confirmation was the only one, and the decision is written without another question.
       */
      warnings?: string[];
    }
  | {
      ok: false;
      message: string;
      needsReason?: true;
      code?: "GATE_COMMENTS_UNDECIDED";
      comments?: number;
    };

/** What came of a write: the notice for the person. */
export interface DecisionOutcome {
  ok: boolean;
  message: string;
  /**
   * How many of the gate's comments went to the run's agent with a decision that was written: the node's own count,
   * which a note to a manager carries. The API leaves it out of its answer.
   */
  sent?: number;
}

export interface Session {
  id: string;
  title: string;
  /** The session the run was last worked in; absent when the journal names none. */
  agentSession?: AgentSession;
  pipeline: string;
  status: Status;
  need?: Need;
  activity?: Activity;
  /** The step the run is at, or why it ended. */
  step: string;
  /**
   * The start of what the time column counts: when the wait began (waiting), when the run started
   * (running) or when it ended (finished). Milliseconds, like every time the engine keeps.
   */
  since: number;
  /** How long nothing was heard from a run that is `quiet`. */
  quietMs?: number;
  workdir?: string;
  /** The key of the task the engine tied this run to; absent when the run is not tied to one. */
  taskKey?: string;
  /** The root of the checkout that made the run, when it is another one: `kodel serve` here leaves it alone. */
  foreignRoot?: string;
  /** The card's lines about what is asked of the person. */
  headline?: string;
  prompt?: string;
  /** What waits behind this need, once it is decided (a pipeline edit that holds an approval). */
  after?: string;
  /** The command that decides it, as the engine words it. */
  command?: string;
  /**
   * Every gate and pause of a waiting run that a key here can decide, the one the engine names first
   * in front. Empty when what waits is not one of them (a change of the pipeline, a hand edit). Not
   * set at all on sample data: the older keys then stand.
   */
  decisions?: DecisionRef[];
  /** The questions a waiting run asks the person, with their texts: one per step that asks (TASK-F8Y4). */
  questions?: OpenQuestion[];
  /** What waits for a person in a run shown as running, which a key here cannot decide. */
  besides?: { kind: "gate" | "pause" | "question"; node: string; command: string }[];
  /** Why a failed run failed. */
  reason?: string;
  /**
   * The last wait a person had to decide, the decision after it and whether an agent moved since,
   * as the journal has them (`worker-resume.ts`): what the card of a run with a background agent reads.
   */
  lastWait?: WaitMark;
  decision?: DecisionMark;
  moved?: boolean;
  /** The latest background worker of the run that `kodel serve` saw gone (`worker_note`). */
  workerGone?: WorkerGone;
  /** Set on a `running` run whose latest background agent ended outside a wait: it waits for the person. */
  agentExited?: AgentExited;
  /**
   * Set on a `running` run whose agent is alive but ended its turn at the step open for it, and that nobody woke
   * (`worker: sdk`, idle at least `AGENT_STOPPED_MS`): it waits for the person to write to it.
   */
  agentStopped?: AgentStopped;
  /**
   * The run was asked to stop after its current step (`kodel run stop`): `marked` while a step still
   * runs to its end, `stopped` once it stands and waits for `kodel resume`.
   */
  stopAfterStep?: "marked" | "stopped";
  steps: StepLine[];
  log: string[];
}

/** What the engine itself found out, as opposed to what the agent says. */
export interface CheckLine {
  node: string;
  label: string;
  passed: boolean;
  ms?: number;
}

export interface Finding {
  severity: string;
  location: string;
  description: string;
}

export type ChangeSummary =
  | { kind: "files"; files: [string, number][]; totalFiles: number; totalLines: number }
  | { kind: "none" }
  | { kind: "unavailable"; reason: string }
  | { kind: "no_repo" };

/** One try at a step: what it ended with and everything that was found out about it. */
export interface Attempt {
  n: number;
  /** The label the step ended with, or nothing while it is still going. */
  outcome?: string;
  ok?: boolean;
  ms?: number;
  exit?: number;
  /** Why a command or a check failed, or why a person rejected. */
  reason?: string;
  /** What the agent said it did; it is the agent's word, not checked. */
  summary?: string;
  checks: CheckLine[];
  decision?: { decision: string; reason?: string };
  review?: { completeness: string; findings: Finding[] };
  /** The journal records of this try, formatted. */
  log: string[];
  /** When the try began, and when it ended (nothing while it goes on), in milliseconds. */
  from?: number;
  to?: number;
}

/** One thing the agent said or did, with a tool call joined to its result. */
export interface LogEntry {
  ts: number;
  kind: "text" | "you" | "call" | "subagent";
  text: string;
  tool?: string;
  result?: { ok: boolean; ms?: number; size?: number; text?: string };
  /** For a subagent: what it said and called in its own log, when that log can be read. */
  children?: LogEntry[];
}

/** One entry of a run into a step, in the order it happened: the call list of the run. */
export interface Visit {
  slug: string;
  kind: string;
  human: boolean;
  state: StepState;
  /** The step was entered again after something failed. */
  rework: boolean;
  attempt: Attempt;
}

/**
 * One row of the comments a person made at the gate: where (`path:8-10`, `path`, `attachment:plan.md@1:7-9`) and
 * what. A comment made on selected text carries the text in its description, `"<quote>" — <comment>`, so the agent
 * reads it in the same row.
 */
export interface Comment {
  location: string;
  description: string;
}

/** The `location` of a comment on the whole gate, about no place of a file: the window shows it as such. */
export const WHOLE_GATE_LOCATION = "(gate)";

export interface Metrics {
  /** Time the run was not waiting for a person, and time it was. */
  workMs: number;
  waitMs: number;
  stepsDone: number;
  stepsTotal: number;
  /** Entries into a step beyond the first. */
  retries: number;
  checksPassed: number;
  checksTotal: number;
  /** From the agent's own logs, when they can be read. */
  tokens?: { total: number; cost?: number; approx: boolean };
}

export interface AgentWords {
  text: string;
  ts: number;
  /** Where it came from: the agent's log, or the summary a step left in the journal. */
  from: "log" | "journal";
  /** For a summary: the step that left it. */
  step?: string;
}

/** One version of an attachment the run keeps (T-45), as the card shows it. */
export interface AttachmentVersionView {
  version: number;
  /** `text`, or the kind of image. */
  type: string;
  bytes: number;
  lines?: number;
  /** The step that wrote it. */
  node: string;
  attempt: number;
  at: number;
  /** False for an image: it was stored as given, not scanned for secrets. */
  scanned: boolean;
  /** `missing` and `changed` have nothing to show: the stored file is not what the run recorded. */
  state: "ok" | "missing" | "changed";
  /** For an image whose stored file verifies: where it is, for the person to open. */
  path?: string;
}

/** An attachment of the run: every version of one name, oldest first. */
export interface AttachmentView {
  name: string;
  versions: AttachmentVersionView[];
  /** A version was written since the run stopped at the gate. */
  fresh?: boolean;
}

/** A check of a commit on the code host, as the `ci` step of a run last read it. */
export interface CodeCheckView {
  name: string;
  status: "queued" | "in_progress" | "completed";
  /** `success`, `failure`, `neutral`, `cancelled`, `skipped`, `timed_out`, `action_required` or `stale`. */
  conclusion?: string;
  /** Required by the branch's protection or rulesets (every check, when the host would not say). */
  required: boolean;
  url?: string;
}

/** The pull request and the checks of a run, as its `pr` and `ci` steps last found them (the journal; no network). */
export interface GateCode {
  pr?: {
    number: number;
    url: string;
    /** The commit the pull request was at when the `pr` step looked. */
    head_sha: string;
    draft?: boolean;
    /** False: it does not merge into its base. Null: the host had not computed it yet. */
    mergeable?: boolean | null;
  };
  ci?: {
    /** The commit the checks are of. */
    head_sha: string;
    /** The `ci` step's label: `all_passed`, `required_passed`, `no_ci`, `required_failed` or `failed`. */
    outcome: string;
    checks: CodeCheckView[];
    /** How many times the step ran the failed jobs again. */
    reruns: number;
  };
  /** The commit the latest of those steps pushed: what the pull request is at, as far as the run knows. */
  pushed?: string;
}

/** Everything the card of a run waiting at a human step shows beyond the list row. */
export interface GateDetail {
  /** A run waiting at a human step, or one that is going on: the second has no question to answer. */
  kind: "gate" | "running";
  /** The step the run waits at, or is at. */
  node: string;
  /** The try the gate is on; comments are kept against it. */
  attempt: number;
  /** `gate 2 of 2` on the way this run takes, or `step 3 of 7` for a run that is going on. */
  position: string;
  prompt: string;
  instructions?: string;
  report?: AgentWords;
  visits: Visit[];
  /** The latest attempt of each step, as the engine judged it. */
  checks: CheckLine[];
  changes: ChangeSummary;
  /** Files that changed after the checks passed: the agent kept working. */
  changedAfterChecks: string[];
  /** What the run keeps besides the project files, by name; absent on a host that keeps none. */
  attachments?: AttachmentView[];
  comments: Comment[];
  metrics: Metrics;
  /** What the agent said and the tools it called, when its log can be read. */
  agentLog?: LogEntry[];
  /** The journal of the run, oldest first. */
  journal: string[];
  /**
   * The commit the run's worktree is at, for a gate: what an approval sends back (`head`), so a `merge` merges only
   * the commit the person saw. Absent without a repository or a commit.
   */
  head?: string;
  /** The pull request and checks of the run, when it has `pr` or `ci` steps that ran. */
  code?: GateCode;
}

/** A worker of a run that `kodel serve` saw gone, as its `worker_note` says (TASK-G8KM, T-44). */
export interface WorkerGone {
  worker: string;
  id?: string;
  reason: string;
  /** When it was seen gone (milliseconds). */
  at: number;
  exit_code?: number;
}

/**
 * The latest background agent of a running run ended outside a wait (not at a gate or a pause), read from its
 * session record as `kodel status` and `kodel agent ls` read it: nothing drives the run until a person restarts the
 * agent or cancels the run.
 */
export interface AgentExited {
  /** The record's name (`kw-<run>`, or `kw-<run>-d<seq>`). */
  agent: string;
  /** The words of `kodel agent ls` for its state: `exited (1)`, `killed (SIGKILL)`, `lost (holder gone)`. */
  label: string;
  code?: number;
  /** The last error line of the agent's log, redacted and cut short; absent when the log has none. */
  line?: string;
  /** When it ended (milliseconds), when the record says. */
  at?: number;
}

/** The agent of a running run ended its turn without handing in its step: nobody wakes it. */
export interface AgentStopped {
  /** The record's name (`kw-<run>`, or `kw-<run>-d<seq>`). */
  agent: string;
  /** When its turn ended (milliseconds). */
  at: number;
}

// The tasks.

export interface TaskRow {
  key: string;
  title: string;
  state: TaskState;
  status: string;
  priority?: string;
  parent?: string;
  runCount: number;
  /** An agent made or changed the task and no person approved it since (`kodel task approve`). */
  waitsForApproval?: boolean;
  /** The dependencies that hold the task back from `kodel serve`; absent when none does. */
  blockedBy?: string[];
  /** When the task last changed in its source, else when it was made (milliseconds); absent when the source says neither. */
  changedAt?: number;
}

/** The links of a task as the card shows them and the start warning reads them. */
export interface TaskLinkData {
  dependsOn?: string[];
  dependencies?: DependencyRef[];
  blocks?: string[];
  conflictsWith?: string[];
}

export interface TaskComment {
  text: string;
  at: string;
  by?: string;
}

/** Everything the card of a task shows. */
export interface TaskCardData extends TaskLinkData {
  key: string;
  title: string;
  state: TaskState;
  status: string;
  priority?: string;
  parent?: string;
  waitsForApproval?: boolean;
  blockedBy?: string[];
  runs: string[];
  body?: string;
  comments: TaskComment[];
  subtasks: { key: string; title: string }[];
  /** When the task last changed in its source, as it says it: sent back with an approval of what was shown. */
  updatedAt?: string;
  /** The key this task was published to in another source; it is closed here and goes on there. */
  movedTo?: string;
  /**
   * The task sources a person may publish this task to (`kodel task publish`): its source keeps `moved_to`, the task
   * is open and not published yet, and the target's `create` is not `off`. Absent when there is none.
   */
  publishTo?: string[];
}

/** What publishing a task to another source answers. */
export interface PublishedTask {
  /** The key of the new task in the target source. */
  key: string;
  /** The runs attached to it. */
  runs: string[];
  /** What was not carried over (a parent, links, fields, a value the target does not have). */
  left: string[];
  /** Steps that failed after the new task was made (a run not attached, the old task not closed). */
  problems: string[];
}

export type TasksLoad =
  | {
      status: "ready";
      /** Every state, in the adapter's order. */
      rows: TaskRow[];
      /** The adapter has more than the page that was read. */
      more: boolean;
      /** Task files the adapter could not read, and rows it sent that were dropped. */
      problems: number;
      /** The unstarted tasks, in the adapter's order: the Backlog filters and cuts them when it draws. */
      todo: TaskRow[];
      /** There are more unstarted tasks than were read. */
      todoCut: boolean;
    }
  | { status: "error"; message: string };

export type CardSlot =
  | { status: "loading" }
  | { status: "ready"; card: TaskCardData }
  | { status: "failed"; message: string };

/** What the form of a new task sends: the fields `TaskService.create` takes from a person here. */
export interface NewTaskInput {
  title: string;
  body?: string;
  priority?: string;
  parent?: string;
}

// The agent of a run of `worker: sdk`.

/** The agent of a run as the page sees it: its latest session, driven over the engine's own protocol. */
export interface AgentView {
  /** The session record (`kw-<run>` or `kw-<run>-d<seq>`): the first half of the stream's cursor. */
  id: string;
  name: string;
  mode: "sdk";
  engine?: string;
  /** `running` while its holder lives; any other state shows the feed it kept. */
  state: SessionState | "unknown";
  capabilities: SdkCapabilities;
}

// A session a person started by hand, with no run (the web UI's Worker mode).

/**
 * A hand-started session as the page sees it: the agent (`id` is its session record, the first half of the stream's
 * cursor) and what it is about. `wid` names it everywhere (`kx-<wid>`, the branch `kodel/<wid>` of its own worktree).
 */
export interface WorkerView extends AgentView {
  wid: string;
  /** The task it works on, by key. */
  task?: string;
  /** The first line of the first message, redacted. */
  title: string;
  /** The branch of its worktree at the start (`(detached)` for a detached head). */
  branch: string;
  /** It works in the worktree of an open run, not in one of its own. */
  shared: boolean;
  started_at: number;
  /** When the session last did anything: the time of its last output, else of its last state. */
  last_at: number;
}

/**
 * How one engine's settings stand to the commit: `differs` (the committed block is readable and this engine's block is
 * not the same), `untracked` (git does not track the config file) or `unreadable` (git, or the committed file, could not
 * be read; `reason` says why). A value of `env` is never in it.
 */
export interface EngineDiff {
  engine: string;
  state: "differs" | "untracked" | "unreadable";
  reason?: string;
  keys: { key: string; committed?: string; working: string }[];
}

/** An engine a session can be started with: its `worker` in the working copy is `sdk`. */
/** What the node knows of an engine's program, as `kodel agent doctor` checks it. */
export interface EngineFactsView {
  /** Its program is on the node's PATH. */
  installed: boolean;
  /** Only for showing. */
  version?: string;
  /** Signed in: for the sandbox of the agents when there is one, else the engine's own sign-in. */
  signed_in: "yes" | "no" | "unknown";
}

/**
 * An engine a session or a run can be driven with in a project (`GET /v1/projects/{id}/engines`): every `worker: sdk`
 * engine of the project, ready or not. A node older than these facts sends only `name`, `default` and `needs_confirm`.
 */
export interface WorkerEngine extends Partial<EngineFactsView> {
  name: string;
  /** The first one ready (claude when it is). */
  default?: true;
  /** Its settings are not the committed ones: starting it needs the person's confirmation. */
  needs_confirm?: true;
  /** It can be started now; else `why`, in kodel's words. */
  ready?: boolean;
  why?: string;
  /**
   * The models the window may offer, as the engine itself listed them to the node (the probe the managers use): absent
   * until it said them. Each `ModelChoice` also names the efforts it takes; the per-engine table of efforts is PSCR-C1's.
   */
  models?: ModelChoice[];
  /** When it said them (ms). */
  models_at?: number;
}

export interface StartWorkerBody {
  /** The first message, as the person wrote it. */
  text: string;
  /** The task it works on; absent: none. */
  task?: string;
  engine?: string;
  /** `same`: the worktree of the task's open run, when it has one; `own`: a worktree of its own (the default). */
  branch?: "same" | "own";
  /** The `flow` of a confirmation that was asked for with this very body. */
  flow?: number;
  /** Makes a repeat of the request return the same session. */
  request_id?: string;
}

/** The session, or the confirmation the person must give first (the settings that would be used, against the commit). */
export type StartWorkerAnswer =
  | { worker: WorkerView }
  | { step: "confirm"; flow: number; diffs: EngineDiff[] };

// Manager sessions of the node (TASK-W6WY): a conversation with an agent of the manager's role, not tied to a run.

/** A task the person put into a manager's context: the manager reads it with its own tools. */
export interface ManagerRef {
  project: string;
  task: string;
}

/**
 * A manager conversation as the node lists it: the view of its agent (the id of the first session of the
 * conversation, the state of the last), and what the history shows of it.
 */
export interface ManagerView extends AgentView {
  /** The model it runs with, or will continue with; none: the engine's own default. */
  model?: string;
  /** How hard it reasons, as the model. */
  effort?: Effort;
  /** From the first message the person sent. */
  title: string;
  started_at: number;
  /** When it last said or was told something. */
  last_at: number;
}

/**
 * An engine kodel can run a manager on, as this node has it (`GET /v1/managers/engines`): every one kodel knows, ready
 * or not, with what the node knows of its program and the models it lists.
 */
export interface ManagerEngine {
  name: string;
  /** The first one ready: where a conversation starts when the window names no engine. */
  default?: true;
  /** A conversation can start on it now. */
  ready: boolean;
  /** Why it cannot, in kodel's words. */
  why?: string;
  /** Its program is on the node's PATH. */
  installed: boolean;
  /** Only for showing. */
  version?: string;
  signed_in: "yes" | "no" | "unknown";
  /** It has no model of its own (opencode): a conversation on it names one. */
  needs_model?: true;
  /** The models it lists, with the efforts each takes and the one it starts with; absent until it said them. */
  models?: ModelChoice[];
  /** When it said them (ms). */
  models_at?: number;
  /** Its subscription's windows (0 to 1 used), as a session of it said them last: shared by the whole account. */
  limits?: { name: string; used: number; resets_at?: number }[];
  /** When they were said (ms). */
  limits_at?: number;
}

/** What the person set for the manager conversations of the node (`GET /v1/node/manager`). */
export interface ManagerSettingsView {
  /** What every conversation is told after kodel's rules; `""`: none. */
  instructions: string;
  /** Seconds without a turn after which a conversation frees its process, as it is now. */
  idle_stop_s: number;
  /** The node's environment sets it (`KODEL_SESSION_IDLE_STOP_S`), whatever is saved here. */
  idle_stop_from_env?: true;
  /** Whether a conversation is woken when an agent it started needs the person. */
  wake: boolean;
  /** Why the `manager:` block of the registry is not used: nothing is saved until it is fixed. */
  problem?: string;
}

/** A change of the manager's settings: a key left out stays; `idle_stop_s: null` goes back to the default. */
export interface ManagerSettingsChange {
  instructions?: string;
  idle_stop_s?: number | null;
  wake?: boolean;
}

// Questions about a run (the fork of the agent's session).

/** Lines of the diff the question is about: where they are, what they say, and the person's note on them. */
export interface AskRef {
  place: string;
  code: string;
  note: string;
}

export interface AskTurn {
  question: string;
  refs?: AskRef[];
  at: number;
  state: "running" | "done" | "failed";
  /** What the fork has said so far; its final answer once it is done. */
  answer: string;
  /** One short line per tool the fork called, in order. */
  tools: string[];
  error?: string;
  cost?: number;
}

export interface AskThread {
  turns: AskTurn[];
}

// Diffs, cancels and decisions.

/** One row of a diff as the page draws it: the parsing and the colours are done here. */
export interface WebDiffRow {
  kind: "hunk" | "ctx" | "add" | "del" | "note";
  old?: number;
  new?: number;
  segs: { text: string; type?: string }[];
  /** Where a comment on this row lands; none for a row that is not a line of the file. */
  place?: string;
}

export type WebDiff =
  | { kind: "rows"; rows: WebDiffRow[]; truncated: boolean }
  | { kind: "missing" }
  | { kind: "error"; message: string };

/** What a cancel of a run did (`kodel run cancel`, the page's cancel). */
export interface CancelAnswer {
  ok: true;
  run_id: string;
  status: "canceled";
  /** The run was already canceled: nothing was written, only the stop was tried again. */
  noop: boolean;
  task: { key: string; still_open: true } | null;
  branch?: string;
  worktree?: string;
  /** For the person to run when they no longer want the run's worktree and branch. */
  remove_commands: string[];
  /** Agents of the run that could not be stopped, with why; `kodel agent stop` ends them. */
  agents_left: string[];
  notes: string[];
}

/**
 * A run whose state was changed outside kodel, as a person is shown it before they accept it (`kodel ack`): kodel
 * keeps only a fingerprint of the state it wrote, so what is shown is the state as it reads now.
 */
export interface HandEditLook {
  /** What kodel found, in its words. */
  message: string;
  /** The run's status as the state says now. */
  status: string;
  /** The steps the state says the run stands at, `slug#attempt`. */
  at: string[];
  /** The state as it reads now, as JSON; cut when it is long. */
  state: string;
}

export interface Me {
  device: { id: string; name: string };
  project: string;
  source: "demo" | "project";
  canDecide: boolean;
  canComment: boolean;
  canAsk: boolean;
  canCommentTask: boolean;
  canCreateTask: boolean;
  /** Publish a task to another task source (`kodel task publish`): off in the demo and where nothing is written. */
  canPublishTask?: boolean;
  /** Approve a task an agent made or changed (`kodel task approve`): off in the demo and where nothing is written. */
  canApproveTask?: boolean;
  canCancel: boolean;
  canStartTask: boolean;
  canStopAgent: boolean;
  /** Start the agent of a run again where the run stands, after it ended outside a wait. */
  canRestartAgent?: boolean;
  /** Stop a run after its current step (`kodel run stop`): off in the demo and where the server writes nothing. */
  canStopRun?: boolean;
  /** Tie a run made without a task to one afterwards (`kodel run link`, TS5): off where nothing is written. */
  canLinkTask?: boolean;
  /** Accept the state of a run changed outside kodel, as `kodel ack` does: off where nothing is written. */
  canAck?: boolean;
  /** Messages to and interrupts of an agent of `worker: sdk`: off in the demo and where the server writes nothing. */
  canChat: boolean;
  /** Sessions started by hand with no run: off in the demo, on Windows and where the server writes nothing. */
  canWorkers?: boolean;
  /** The project's pipelines are read and changed here (`docs/pipelines.md`). */
  canPipelines?: boolean;
}

/** What the server says about a start or a stop that was asked for; the words are the engine's. */
export interface WarningView {
  why: "full" | "blocked" | "conflict";
  reason: string;
}
export type ActionAnswer<R> =
  | {
      step: "confirm";
      flow: number;
      pipelines?: string[];
      /** The engines the person may choose the agent among, the default first; absent when there is one. */
      engines?: string[];
      warnings?: WarningView[];
      note?: string;
    }
  | { step: "done"; result: R };
export type StartResultView =
  | { status: "started"; run_id: string; agent: string; pipeline: string; forced?: string[] }
  | { status: "refused"; why: string; reason: string; hint?: string; retry?: true };
/** What a stop of a run after its step did (`kodel run stop`, the page's button). */
export type RunStopView =
  | { status: "marked" | "stopped" | "already"; run_id: string; at: string[] }
  | { status: "refused"; code: string; reason: string };
/** What a link of a run or a session to a task did (TS5: `kodel run link`, the page's "Link to task"). */
export type RunLinkView =
  | { status: "linked" | "already"; key: string; warning?: string }
  | { status: "refused"; code: string; reason: string };
/** What a link asks for: an existing task by its key, or a task made first from the draft the person edited. */
export type TaskLinkInput =
  | { key: string }
  | { create: { title: string; body?: string; priority?: "high" | "normal" | "low" } };
/** A task drafted from the history of a run or a session, for the person to edit before it is made. */
export interface TaskDraftView {
  title: string;
  body: string;
}
export type RestartResultView =
  | { status: "restarted"; agent: string; run_id: string }
  | { status: "refused"; why: string; reason: string; retry?: true };
export type StopResultView =
  | { status: "stopped"; agent: string; run_id: string; note: string }
  | { status: "refused"; why: string; reason: string; retry?: true };

// ── the node (TASK-JEGN) ────────────────────────────────────────────────────────

/** A repository of a project: its short name, where it is cloned from, its default branch, and whether it holds `.kodel/`. */
export interface RepositoryView {
  name: string;
  /** Absent for a checkout with no `origin` yet. */
  clone_url?: string;
  default_branch: string;
  primary: boolean;
  /** Not cloned when a workspace is made: added to one that needs it later. */
  lazy?: boolean;
  /** Who adds it to a workspace that lacks it: the person (`ask`) or the run's agent (`agent`). */
  add?: "ask" | "agent";
}

/** A port of a workspace the node forwards to a browser (TASK-WS, `docs/workspaces.md`, "Ports"). */
export interface ForwardItemView {
  id: string;
  workspace: string;
  port: number;
  label?: string;
  /** `public`: shared with anyone who has its link. */
  visibility: "owner" | "members" | "public";
  status: "open" | "closed" | "dead";
  created_via: "agent" | "person";
  run?: string;
  created_at: number;
  /** Why it is dead. */
  reason?: string;
}

/** A registered project as the node shows it (`/v1/projects`). */
export interface ProjectView {
  /** The short handle of the project on this node, the one in the URLs. */
  id: string;
  /** The project's global id; absent only where the node does not know it (a demo). */
  uuid?: string;
  /** Its repositories (one today), once the node has opened it. */
  repositories?: RepositoryView[];
  state: "active" | "idle" | "off" | "error" | "missing";
  reason?: string;
  /** Whether and why the node starts the project's ready tasks on its own (`docs/daemon.md`, "Autostart"). */
  autostart?: AutostartView;
  /** Since when the node starts the project's tasks on its own; absent while it does not. */
  serving_since?: number;
  counts?: { runs?: number; waiting?: number; agents?: number };
}

/**
 * Where a project stands when `POST /v1/projects` answers: the node looks at once and waits, about 15 seconds, for it.
 * `served`: it is open, its pages answer (a secret can be set). `error`: the node cannot open it; `project.state` and
 * `project.reason` say why, and it can still be removed. `opening`: the wait ran out first; it opens a moment later.
 */
export type ProjectAddStatus = "served" | "opening" | "error";

/** Where a project stands when `DELETE /v1/projects/{id}` answers: `gone`, or `removing` when the wait ran out first. */
export type ProjectRemoveStatus = "gone" | "removing";

/**
 * The answer of `DELETE /v1/projects/{id}`. `deleted`, only with `?files=1`: the folders the node deleted from its disk,
 * the worktrees of the project's runs and sessions outside its folder first, the folder last.
 */
export interface ProjectRemoved {
  status: ProjectRemoveStatus;
  deleted?: string[];
}

/** The answer of `POST /v1/projects`. */
export interface ProjectAdded {
  project: ProjectView;
  /** What the add set up in the folder: `git init`, and `.kodel/config.yaml`. */
  init: { git: boolean; kodel: boolean };
  status: ProjectAddStatus;
}

/** Who paused a queue (a paired device's name, `local`, or `terminal`) and when (milliseconds). */
export interface AutostartPause {
  by: string;
  at: number;
}

/** Whether and why the node starts a project's ready tasks on its own. */
export interface AutostartView {
  /** The node starts them now. */
  on: boolean;
  /** The node's setting (`autostart` in its `projects.yaml`, on by default). */
  setting: boolean;
  /** The pause of the node's queue, every project's. */
  node_paused?: AutostartPause;
  /** The pause of this project's queue. */
  paused?: AutostartPause;
  /** Why nothing starts now, in kodel's words; absent when the ready tasks start. */
  why?: string;
  /** The tasks the node would start, in their order, as its last cycle saw them. */
  queue?: string[];
  /** The limits that hold the queue back, when they do. */
  full?: { workers: number; max_workers: number; runs: number; max_runs: number };
}

/** One engine the node can start on this machine (`GET /v1/engines`); `problem` is in kodel's own words. */
export interface EngineView {
  name: "claude" | "codex" | "opencode";
  found: boolean;
  version?: string;
  path?: string;
  problem?: string;
}

/** What adding a folder would do, and what the folder is (`POST /v1/projects/check`). */
export interface ProjectCheck {
  path: string;
  root?: string;
  git: boolean;
  kodel: boolean;
  pipelines: string[];
  /** The id the project is registered under, when its root is. */
  registered?: string;
  /** The top of the git repository the folder is in, when that is not the folder itself. */
  repo_root?: string;
  /** What `add` will do first; set when there is no `problem`. */
  init?: { git: boolean; kodel: boolean };
  problem?: string;
}

/** What a clone did (`POST /v1/projects/clone`). */
export interface CloneResult {
  /** The folder of the new checkout: add it with `POST /v1/projects`. */
  path: string;
  /** The address git cloned: an ssh address given with a token is cloned over https. Never holds a token. */
  url: string;
  /** The variable the checkout's git signs in with: keep the token as the project's secret of that name. */
  secret?: string;
}

/** The node's own settings (`GET` and `POST /v1/node/settings`, `docs/daemon.md`). */
export interface NodeSettingsView {
  /** Where a clone goes by default, as set (`~` is the home folder of the node's machine). */
  projects_folder: string;
  /** The same folder with `~` expanded on the node's machine. */
  projects_folder_path: string;
  /** Whether it is the default (`~/Projects`): nothing set in the registry. */
  projects_folder_default: boolean;
  github: GitHubView;
}

/** The node's sign-in to GitHub: never the token itself. */
export interface GitHubView {
  /** Whether the node knows the client id of a GitHub OAuth app; without one it cannot connect. */
  available: boolean;
  connected: boolean;
  /** The account the node is signed in as. */
  login?: string;
  connected_at?: number;
  /** A sign-in under way, or how the last one ended. */
  flow?: GitHubFlowView;
}

/** A GitHub device sign-in: the code the person types at `verification_uri`. */
export interface GitHubFlowView {
  state: "waiting" | "expired" | "denied" | "failed";
  user_code: string;
  verification_uri: string;
  expires_at: number;
  /** Why it failed, in kodel's words. */
  message?: string;
}

/** A repository the node's GitHub account can read (`GET /v1/node/github/repos`). */
export interface GitHubRepo {
  full_name: string;
  name: string;
  owner: string;
  private: boolean;
  description?: string;
  /** Its https address: what a clone takes. */
  clone_url: string;
  updated_at?: string;
}

/** Where the files of the task tracker are kept: under the node's state base, or in the project's `.kodel`. */
export type TaskStore = "home" | "project";

/** Where a project's pipelines are kept: under the node's state base (no commit), or in `.kodel/pipelines`. */
export type PipelineStore = "home" | "project";

/**
 * The person's settings of a project, kept by the node under its state base, never in the repository
 * (`GET` and `POST /v1/projects/{id}/settings`, `docs/tasks.md`).
 */
export interface ProjectSettings {
  tasks: {
    store: TaskStore;
    /** The sources of the project's tasks, in order; the `local` one is always among them. */
    sources: TaskSourceSettings[];
    /** The source a new task goes to when it names none. */
    default_create: string;
  };
  /**
   * Where the project's pipelines are kept (`docs/pipelines.md`): under the node's state base, or in the project's
   * `.kodel/pipelines`; `chosen` false: the person has not chosen, and the node found the place.
   */
  pipelines: { store: PipelineStore; chosen: boolean };
  /** The limits of the project's agents at the host (`docs/serve.md`, "The limits"). */
  agents: {
    /** The cap of the project's agents at work at once; absent: only the executor's `max_agents` holds. */
    max?: number;
    /** Open runs with an agent, waiting ones too. */
    max_runs: number;
    /** Steps of one fork held at once by the subagents of one session. */
    max_parallel: number;
  };
  /**
   * Whether the node keeps the project's checkout up to date with `origin`, and how often it looks
   * (`docs/workspaces.md`, "Keeping the checkout up to date").
   */
  sync?: { enabled: boolean; interval_s: number };
  /**
   * Which pipeline takes which task when the node starts tasks on its own (`serve.start` of the project's config,
   * `docs/serve.md`): the rules in order, the first that matches decides. `start` absent: the config writes no rule
   * (a project with one pipeline starts its tasks with it); `[]`: it starts nothing on its own. `problem`: the config
   * cannot be read.
   */
  serve?: { start?: ServeStartRule[]; problem?: string };
}

/** One rule of `serve.start`, as the person wrote it (`docs/serve.md`, "The `serve` block"). */
export interface ServeStartRule {
  pipeline: string;
  /** Kept as it is: a save from the window sends back what it read. */
  engine?: string;
  match?: {
    /** Names of sources of `tasks.sources`. */
    source?: string[];
    status?: string[];
    priority?: string[];
    parent?: string;
    /** `required` (the default): a task an agent made or changed waits for `kodel task approve`. */
    approval?: "required" | "any";
  };
}

/** One source of a project's tasks (`tasks.sources`, `docs/tasks.md`). */
export interface TaskSourceSettings {
  /** The adapter that keeps its tasks: `local`, or `plugin:<id>`. */
  kind: string;
  /** The name it is known by (`default_create`, a serve rule's `match.source`). */
  name: string;
  /** The part of its keys before the dash; the `local` source's default (`TASK`) when absent. */
  prefix?: string;
  /** The block of its adapter. */
  options: Record<string, unknown>;
  /** Who may create tasks in it: nobody through kodel, only the person, or the agent too. */
  create: TaskSourcePolicy;
  /** Who may move the status of its tasks (the agent's value lets the engine's `tasks.on_run` move it too). */
  transition: TaskSourcePolicy;
  /** For a plugin's source: where its code is, a folder or `git:<url>#<commit>`. */
  from?: string;
}

/** What a person reads before trusting a plugin (TASK-PC62); the window sends `hashes` back with its trust. */
export interface PluginSummaryView {
  plugin: string;
  version: string;
  from: string;
  surfaces: string[];
  capabilities?: string[];
  reads: string[];
  /** The node's sign-ins it gets at run time, read live (`github`); absent from an older node. */
  credentials?: string[];
  talks_to: string[];
  receives: string[];
  options: Record<string, unknown>;
  source: Record<string, unknown>;
  hashes: { tree: string; manifest: string; config: string };
  files: number;
  bytes: number;
}

/** One plugin source of a project as the window shows it (`GET /v1/projects/{id}/plugins`). */
export interface PluginView {
  id: string;
  source: string;
  from: string;
  state: "trusted" | "changed" | "untrusted" | "broken";
  changed?: ("code" | "manifest" | "config")[];
  problem?: { code: string; message: string };
  summary?: PluginSummaryView;
  record?: { trusted_at: string; via: { kind: string; device?: string }; version: string };
  /** For each variable the plugin reads: whether the node's secret store holds it. Never the values. */
  secrets?: Record<string, boolean>;
  /** The schema of its options from the manifest (a subset of JSON Schema), for the form. */
  options_schema?: PluginOptionsSchema;
  /** The options the settings hold now. */
  options?: Record<string, unknown>;
  /** What the source does now (kept by the node, outside the trust); absent from an older node. */
  policies?: SourcePoliciesView;
  /** Whether its tracker keeps labels, which an `autostart` condition by labels needs; absent when unread. */
  labels?: boolean;
}

/**
 * Which tasks of a source the node starts on its own: none, every one, or those with the labels (any or all of
 * them) and, when given, the status.
 */
export type SourceAutostart =
  | "off"
  | "all"
  | { labels: string[]; match: "any" | "all"; status?: string };

/** The policies of a task source as they are now: kept by the node, or still read from the settings. */
export interface SourcePoliciesView {
  create: TaskSourcePolicy;
  transition: TaskSourcePolicy;
  autostart: SourceAutostart;
  /** `settings`: read from the project's settings, as before the node kept them; `node`: a person set them there. */
  from: "node" | "settings";
}

/** One task source of a project with its policies (`GET /v1/projects/{id}/plugins`, `sources`). */
export interface SourcePolicyView {
  name: string;
  kind: string;
  policies: SourcePoliciesView;
}

/** A person's change of a task source's policies (`POST /v1/projects/{id}/sources/{source}/policies`). */
export interface SourcePoliciesInput {
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  autostart?: SourceAutostart;
}

/** What `kodel plugin doctor` says of one plugin source (`GET /v1/projects/{id}/plugins/doctor`). */
export interface PluginDoctorEntryView {
  id: string;
  source: string;
  state: PluginView["state"];
  ok: boolean;
  /** Its tracker answered `verify` with nothing wrong; absent when it was not asked. */
  verified?: boolean;
  problems: {
    kind: "broken" | "untrusted" | "secrets" | "sign_in" | "verify";
    message: string;
    /** The person's command that fixes it, where there is one. */
    command?: string;
  }[];
}

export interface PluginDoctorView {
  ok: boolean;
  plugins: PluginDoctorEntryView[];
}

/** The options of a plugin as its manifest declares them: an object of strings, numbers, booleans, enums and lists. */
export interface PluginOptionsSchema {
  type: "object";
  description?: string;
  properties: Record<
    string,
    {
      type: "string" | "number" | "integer" | "boolean" | "array";
      description?: string;
      enum?: (string | number)[];
      default?: unknown;
      format?: string;
      items?: { type: string; enum?: (string | number)[] };
    }
  >;
  required?: string[];
}

export interface PluginsView {
  plugins: PluginView[];
  /** Every task source with its policies, the local one included; absent from an older node. */
  sources?: SourcePolicyView[];
}

/** Add a tracker plugin as a task source: a git repository at a ref, or a folder on the node. */
export interface AddPluginInput {
  git?: { url: string; ref?: string; path?: string };
  folder?: string;
  /** The part of its keys before the dash; without it the node picks one (GH for GitHub). */
  prefix?: string;
  name?: string;
  options?: Record<string, unknown>;
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
}

/** A connector's transport as the catalog keeps it: secrets by name (`${secret:NAME}`), never a value (TASK-YX58). */
export type ConnectorTransportView =
  | { kind: "http"; url: string; headers?: Record<string, string> }
  | { kind: "stdio"; command: string[]; env?: Record<string, string>; cwd?: string }
  | { kind: "plugin"; from: string; options?: Record<string, unknown> };

/** An entry of the node's catalog of connectors, as written and as sent to put one. */
export interface ConnectorEntryView {
  title?: string;
  transport: ConnectorTransportView;
  timeout_s?: number;
  log?: "full" | "args_off";
  tools?: { allow: string[] };
}

/** What a token of an MCP client may do: everything (and what a new kodel adds), or these groups. */
export type McpTokenRights = "all" | string[];

/** A token of an MCP client, as the node lists it: never its secret. */
export interface McpTokenView {
  id: string;
  name: string;
  rights: McpTokenRights;
  projects: "all" | string[];
  createdAt: number;
  lastUsedAt?: number;
}

/** A group of what a token may do, with the tools it turns on as the node has them. */
export interface McpRightView {
  id: string;
  label: string;
  description: string;
  /** Every token has it. */
  always?: true;
  /** Rarely given: under "More". */
  more?: true;
  warning?: string;
  tools: string[];
}

/** The node's MCP access (`GET /v1/node/mcp-access`). */
export interface McpAccessView {
  enabled: boolean;
  /** The address a client connects to. */
  url?: string;
  rights: McpRightView[];
  tokens: McpTokenView[];
}

/** A connector of the node's catalog (`GET /v1/node/connectors`). */
export interface NodeConnectorView {
  id: string;
  entry: ConnectorEntryView;
  /** The secrets it reads, and whether the node holds each (a project may set its own). */
  secrets: { name: string; node: boolean }[];
  approval?: {
    at: string;
    /** `terminal`, `local`, or `device <id>`. */
    by: string;
    /** Whether it is of the entry as it stands. */
    fits: boolean;
    tools: number;
    served: string[];
  };
  /** The hash of how it is reached, sent back with an approval. */
  config: string;
  /** The grant to the node's manager sessions: masks, or `all`; absent when it has none. */
  manager?: string[] | "all";
}

/** One tool of a connector as its server lists it. */
export interface ConnectorToolView {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
  read_only?: boolean;
  /** Why an engine could not be given it (a name too long); it is never served. */
  problem?: string;
}

/** What a probe found: the tools now, against the last approval (`POST /v1/node/connectors/{id}/probe`). */
export interface ConnectorProbeView {
  config: string;
  tools: ConnectorToolView[];
  tools_hash: string;
  diff?: { added: string[]; removed: string[]; changed: string[]; same: string[] };
}

/** A plugin developed on the node (`GET /v1/node/plugins/dev`): its last accepted version and what changed since. */
export interface DevPluginView {
  id: string;
  /** The last version the person accepted; absent before the first. */
  last?: number;
  /** Files changed since the last version (every file before the first); null when the folder cannot be accepted. */
  changed: number | null;
  /** Why the folder cannot be accepted as it is. */
  problem?: string;
}

/** What accepting the folder now would make (`GET /v1/node/plugins/dev/{plugin}`). */
export interface DevPluginCheckView {
  id: string;
  next: number;
  last?: number;
  /** What the person was shown: sent back with the acceptance, which is refused if the folder changed since. */
  tree: string;
  changes: { status: "A" | "M" | "D"; path: string }[];
  summary: {
    plugin: string;
    version: string;
    surfaces: string[];
    capabilities?: string[];
    code_hosts?: string[];
    reads: string[];
    credentials: string[];
    talks_to: string[];
    receives: string[];
    files: number;
    bytes: number;
  };
  tools: string[];
  diff: string;
}

/** A version of a plugin the person accepted: what a project or a connector names as `plugin:<id>@v<N>`. */
export interface DevPluginVersionView {
  version: number;
  ref: string;
  commit: string;
  accepted_at: string;
  by: string;
  note?: string;
  manifest_version: string;
}

/** A plugin an agent proposed to develop (`GET /v1/node/plugins/proposals`): it waits for the person. */
export interface PluginProposalView {
  id: string;
  kind: "tools" | "tracker" | "code-host";
  idea: string;
  why: string;
  /** The project it would serve, when the agent named one. */
  project?: string;
  by: { role: "manager" | "worker"; session?: string; run?: string };
  proposed_at: string;
}

/** A conversation with the agent that develops a plugin (`kp-<n>`): a session of the node like a manager's. */
export interface PluginSessionView extends AgentView {
  title: string;
  started_at: number;
}

/** A secret of the node, for connectors of every project: never its value. */
export interface NodeSecretView {
  name: string;
  set_by: string;
  set_at: number;
  expires_at?: number;
}

/** A connector as one project sees it (`GET /v1/projects/{id}/connectors`). */
export interface ProjectConnectorView {
  id: string;
  title?: string;
  transport: string;
  source: string;
  facts: {
    id: string;
    state: "ready" | "needs_secret" | "needs_auth" | "untrusted" | "unavailable";
    tools: string[];
    /** The project's grant: masks, or `all`; absent when it has none. */
    grant?: string[] | "all";
    detail?: string;
  };
}

/**
 * A secret of a project (TASK-PSBC): never its value. A name a plugin reads is listed before it is set (`set:
 * false`). `used_by` names who reads it: `plugin:<id>`, and `agents` when the project's agents and the command
 * steps of its runs get it.
 */
export interface ProjectSecretView {
  name: string;
  set: boolean;
  /** It stands for the node's GitHub sign-in, read each time it is used, in place of a value of its own. */
  link?: "github";
  /** `local` or `device <id>`. */
  set_by?: string;
  /** Milliseconds since the epoch. */
  set_at?: number;
  /** When it stops working, where the person said so; milliseconds since the epoch. */
  expires_at?: number;
  agents: boolean;
  used_by: string[];
}

/** A new value, or a change of what is known about a secret; a new secret needs its value. */
export interface ProjectSecretInput {
  name: string;
  value?: string;
  /** In place of `value`: a link to the node's GitHub sign-in, read each time it is used; the client never sees it. */
  from?: "github";
  /** `null` takes the expiry away. */
  expires_at?: number | null;
  agents?: boolean;
}

/** Who may create or move the tasks of a source (`docs/tasks.md`, "Who may create and move"). */
export type TaskSourcePolicy = "off" | "person" | "agent";

/** A change of the settings: only the keys given change; `sources` given replaces the whole list. */
export interface ProjectSettingsPatch {
  tasks?: {
    store?: TaskStore;
    sources?: {
      kind: string;
      name?: string;
      prefix?: string;
      options?: Record<string, unknown>;
      create?: TaskSourcePolicy;
      transition?: TaskSourcePolicy;
      from?: string;
    }[];
    default_create?: string;
  };
  /** Each from 1 to 64; `max: null` takes the project's cap away. */
  agents?: { max?: number | null; max_runs?: number; max_parallel?: number };
  /**
   * `bring`: the pipelines of the place left are copied into the new one, when it has none (`docs/pipelines.md`).
   */
  pipelines?: { store: PipelineStore; bring?: boolean };
  /** The branch work starts from, for each repository named (`docs/workspaces.md`). */
  repositories?: { name: string; default_branch: string }[];
  /** `interval_s` from 10 to 86400. */
  sync?: { enabled?: boolean; interval_s?: number };
  /** The rules given replace the whole list, in their order; `[]`: start nothing; `null`: no rule written. */
  serve?: { start: ServeStartRule[] | null };
}

/** The settings as the node read them, and what the screen needs to show them. */
export interface ProjectSettingsView {
  settings: ProjectSettings;
  /** The project's folder on the node's disk, with the home folder written `~`. */
  folder: string;
  /** The folder the task files are in, with the home folder written `~`. */
  tasks_folder: string;
  /** The folder the pipelines are read from, and the pipeline files of each of the two places. */
  pipelines: { folder: string; in_project: string[]; on_machine: string[] };
  /** The kinds of source this node knows. */
  adapters: string[];
}

/** One thing that waits for a person, with the project it is in (`/v1/inbox`). */
export interface InboxView {
  project: string;
  kind: string;
  run_id?: string;
  task?: string;
  key?: string;
  title?: string;
  node_slug?: string;
  /** The attempt of a gate that waits. */
  attempt?: number;
  command?: string;
  /** Why an agent is not moving (`worker_not_moving`): `agent_stopped` (its turn ended at its step) waits for the person. */
  why?: string;
}

/**
 * How one thing a node needs stands (`GET /v1/node/readiness`): `ok` holds, `problem` stops the node from working on
 * its own, `unknown` cannot be told from here (or only some agents care), `off` is not set up and is not needed.
 */
export type ReadinessState = "ok" | "problem" | "unknown" | "off";

/** One line of the check, in kodel's own words: never what a program printed. */
export interface ReadinessItem {
  /** Stable within one answer: `platform`, `git`, `engine:claude`, `signed_in:claude`, `repo:<project>`, ... */
  id: string;
  label: string;
  state: ReadinessState;
  /** What was found: a version, a folder, an address with no credential, the reason. */
  value?: string;
  /** What to do on the node's machine; given for `problem` and `unknown`. */
  fix?: string;
}

/** The node's machine, its engines, or one registered project. */
export interface ReadinessGroup {
  title: string;
  /** The project the group is about; absent for the machine and the engines. */
  project?: string;
  items: ReadinessItem[];
}

/** The machine's part of the readiness: its groups, and the projects whose groups are asked for one by one. */
export interface MachineReadinessView {
  checked_at: number;
  groups: ReadinessGroup[];
  projects: string[];
}

/** The node itself (`GET /v1/node`): which kodel serves, since when, and how it was started. */
export interface NodeView {
  pid: number;
  /** When the node started, in milliseconds since the epoch. */
  started: number;
  /** The kodel that serves: `<version>+<commit>` (`0.1.0-beta.2+3f4e38d`), `dev` for the commit of a source run. */
  build: string;
  url: string;
  mcp: boolean;
  ask: boolean;
  demo?: boolean;
  /**
   * The channel the node updates itself from, when its person started it with `--self-update` (`docs/daemon.md`,
   * "Updating the node"); absent, the node does not update itself and a window offers nothing.
   */
  self_update?: { channel: "alpha" | "beta" | "stable" };
  /**
   * The voice of manager conversations (`docs/voice.md`), when a default provider is set up and on: a page then offers
   * a microphone in a conversation and opens `GET /v1/managers/{manager}/voice` as a WebSocket. Absent, voice is not set
   * up on this node.
   */
  voice?: { provider: string; model: string; recording?: true };
}

/** Where a voice provider of the node stands (`GET /v1/node/voice`). */
export type VoiceProviderState =
  /** Its key was checked and works. */
  | "working"
  /** Turned off by the person. */
  | "off"
  | "needs_key"
  /** The provider refused the key, or it has no access to the model. */
  | "key_refused"
  /** The node could not reach the provider to check. */
  | "unreachable";

/** One voice provider the node has: its settings, never its key. */
export interface VoiceProviderView {
  id: string;
  title: string;
  enabled: boolean;
  model: string;
  voice: string;
  /** The language the voice always speaks (ISO-639-1); absent, it follows the person. */
  language?: string;
  /** Dollars a talk may cost before it pauses; absent, no limit. */
  limit?: number;
  mic: "near" | "far";
  patience: "eager" | "normal" | "patient";
  record: boolean;
  /** Whether a key is kept, and its last four characters. */
  key: { set: boolean; hint?: string };
  state: VoiceProviderState;
  /** What the last check said when it did not work. */
  problem?: string;
}

/** A provider kodel knows, whether or not the node has it. */
export interface VoiceCatalogEntry {
  id: string;
  title: string;
  /** False for one that is still to come. */
  available: boolean;
  models: { id: string; note?: string }[];
  voices: string[];
  /** The languages the voice may always speak (ISO 639-1); the window names them in the person's language. */
  languages: string[];
  default_model: string;
  default_voice: string;
  /** Where to get a key. */
  key_url?: string;
}

export interface VoiceSettingsView {
  /** The provider talks go through. */
  default?: string;
  providers: VoiceProviderView[];
  catalog: VoiceCatalogEntry[];
  /** Where the recordings for debugging are kept, on the node's machine. */
  recordings: string;
}

/** A change of one provider's settings (`POST /v1/node/voice/{provider}`); `null` clears a field. */
export interface VoiceProviderPatch {
  enabled?: boolean;
  model?: string;
  voice?: string;
  language?: string | null;
  limit?: number | null;
  mic?: "near" | "far";
  patience?: "eager" | "normal" | "patient";
  record?: boolean;
  /** A new key: checked, then kept by the node and never sent back. */
  key?: string;
}

/** One line of what was said with the voice of a manager conversation (`GET /v1/managers/{manager}/voice/talks`). */
export interface VoiceTalkLine {
  /** The talk the line belongs to. */
  talk: string;
  at: number;
  kind: "start" | "person" | "voice" | "tool" | "end";
  text?: string;
  /** A tool's name. */
  name?: string;
  ok?: boolean;
  ms?: number;
  /** What the talk cost, on its end. */
  dollars?: number;
  provider?: string;
  model?: string;
}

/** The node's kodel against its channel on npm (`GET /v1/node/update`). */
export interface NodeSelfUpdateView {
  channel: "alpha" | "beta" | "stable";
  /** The release the node runs. */
  current: string;
  /** The release the channel names now. */
  latest?: string;
  /** `latest` is not what the node runs or has put in place, and the node can update itself. */
  available: boolean;
  /** `latest` is older than what runs: a channel the node was moved to. */
  older?: boolean;
  /** A release already put in place: the node restarts with it once the calls in hand are done. */
  installed?: string;
  installing?: boolean;
  /** Why the node cannot update itself here (it runs from source, cannot write its files). */
  unavailable?: string;
  checked_at: number;
}

/** Whether a node can work on its own: on a server, with nobody at its terminal (`docs/daemon.md`, "On a server"). */
export interface NodeReadiness {
  /** No item is a `problem`. */
  ready: boolean;
  checked_at: number;
  groups: ReadinessGroup[];
}

// ── pipelines (`docs/pipelines.md`, "The window") ───────────────────────────

/** What a step is: the coding agent's work, a command the engine runs, or a person's decision. */
export type PipelineNodeKind = "agent" | "command" | "human" | (string & {});

/** One check of a step as the engine reads it. */
export interface PipelineCheckSpec {
  kind: string;
  /** The label the step ends with when this check fails. */
  on_fail: string;
  params: Record<string, unknown>;
}

/** One step as the engine reads it, with the labels it can end with. */
export interface PipelineNodeSpec {
  slug: string;
  name?: string;
  kind: PipelineNodeKind;
  /** Kind-specific: `prompt`, `command`, `instructions`, `model`, `engine`, `fresh_context`, `outcomes`, `results`. */
  params: Record<string, unknown>;
  checks: PipelineCheckSpec[];
  timeout?: number;
  expected_duration?: number;
  max_attempts: number;
  max_consecutive_failures: number;
  on_fail: string;
  join?: "all";
  /** The labels it ends with on success and on a failure. */
  emits: { success: string[]; failure: string[] };
}

export interface PipelineEdgeSpec {
  from: string;
  to: string;
  when: string;
}

export interface PipelineSpecView {
  name: string;
  description?: string;
  version: string;
  /** The step a run starts at: the first in the file. */
  entry: string;
  nodes: PipelineNodeSpec[];
  edges: PipelineEdgeSpec[];
}

/** How one step fared over the runs of the pipeline's present definition. */
export interface PipelineNodeStats {
  node: string;
  runs: number;
  attempts: number;
  /** Attempts that ended in a failure: a check, the command, a person's rejection. */
  failed: number;
  /** Seconds of an attempt; at a gate, of the wait for the person. */
  median_s: number;
  /** The most frequent reason of a failure, in the engine's words. */
  top_failure?: string;
}

export interface PipelineStatsView {
  /** Runs read, and how they ended. */
  runs: number;
  completed: number;
  /** Per finished run, in seconds. */
  median_s: number;
  nodes: PipelineNodeStats[];
}

export interface PipelineSummaryView {
  name: string;
  description?: string;
  file: string;
  steps: number;
  gates: number;
  forks: number;
  /** The kinds of the steps in the order of the file, for the strip on the card; a fork's heads are a pair. */
  strip: (PipelineNodeKind | [PipelineNodeKind, PipelineNodeKind])[];
  /** Runs of it that are not over. */
  going: number;
  /** Runs of it in all. */
  runs: number;
  /** A proposal of the agent waits for this pipeline. */
  proposal: boolean;
}

/** A pipeline proposed by an agent outside a run, waiting for the person. */
export interface PipelineProposalSummary {
  name: string;
  kind: "new" | "change";
  summary: string;
  /** When it was proposed (ms). */
  at?: number;
  /** The hash an accept sends back (`POST …/proposals/{name}/accept`): a new one is a new text. */
  hash?: string;
}

/**
 * `event: pipeline_proposals` on `/v1/events`: the pipelines an agent proposed in a project (the manager too,
 * `pipeline_propose_change`), sent when the list changes: a new one, another text under the same name (another
 * `hash`), one accepted or dropped. The last list of each project is sent when a page connects.
 */
export interface PipelineProposalsEvent {
  project: string;
  proposals: { name: string; kind: "new" | "change"; hash: string; at: number }[];
}

export interface PipelinePlaceView {
  store: PipelineStore;
  chosen: boolean;
  /** The folder, with the home folder written `~`. */
  folder: string;
}

export interface PipelineListView {
  place: PipelinePlaceView;
  pipelines: PipelineSummaryView[];
  /** Files that do not read as pipelines. */
  problems: { file: string; message: string }[];
  proposals: PipelineProposalSummary[];
}

/** A version the node keeps of a pipeline; `before`: the text a save replaced, from before kodel kept it. */
export interface PipelineVersionView {
  n: number;
  at: number;
  by: "person" | "agent" | "before";
  summary?: string;
}

export interface PipelineView {
  name: string;
  file: string;
  /** The hash of the text, sent back with a save so a change made since is not written over. */
  hash: string;
  yaml: string;
  spec: PipelineSpecView;
  place: PipelinePlaceView;
  versions: PipelineVersionView[];
  going: number;
  stats: PipelineStatsView;
  proposal: boolean;
  /** The text had something that looks like a secret and is shown redacted: it is not edited here. */
  redacted?: boolean;
}

/** One problem the engine's validator found, at a line of the text when it can tell. */
export interface PipelineIssue {
  message: string;
  path: (string | number)[];
  line?: number;
  col?: number;
}

/** What differs per step between two versions of a pipeline. */
export interface PipelineNodeChange {
  slug: string;
  changes: ("added" | "removed" | "work" | "checks" | "routing")[];
}

/**
 * A change the form makes to the text: a value set or removed at a path (`["nodes", 2, "prompt"]`), a step added
 * after another, a step removed or duplicated. The node applies it to the text, its comments kept, and checks the result.
 */
export type PipelineEdit =
  | { op: "set"; path: (string | number)[]; value?: unknown }
  | { op: "add_step"; after: string; slug: string; kind: string }
  | { op: "remove_step"; slug: string }
  /** A copy of a step right after it, under `as` or the first free `<slug>-copy`. */
  | { op: "duplicate_step"; slug: string; as?: string };

/** The engine's reading of a text the person edits: what is wrong, or the steps it makes. */
export interface PipelineCheckView {
  /** The text after the edits, when edits were sent. */
  yaml?: string;
  ok: boolean;
  issues: PipelineIssue[];
  spec?: PipelineSpecView;
  /** Against the pipeline of the same name as it is now; absent for a new one. */
  changes?: PipelineNodeChange[];
}

export type PipelineSaveAnswer =
  | { ok: true; name: string; file: string; kind: "new" | "change"; hash: string }
  | { ok: false; code: "invalid" | "conflict" | "exists" | "refused"; message: string };

export interface PipelineProposalView {
  name: string;
  kind: "new" | "change";
  summary: string;
  at: number;
  yaml: string;
  /** The text it changes, for a change. */
  base_yaml?: string;
  /** Sent back with an accept: what is written is what was shown. */
  hash: string;
  spec?: PipelineSpecView;
  changes?: PipelineNodeChange[];
  /** The commands the pipeline would run, the new ones marked. */
  commands: { where: string; command: string; is_new: boolean }[];
  /** Why it cannot be accepted. */
  refused?: string;
  redacted?: boolean;
}
