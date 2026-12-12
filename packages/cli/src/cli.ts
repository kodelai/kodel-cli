/**
 * The commands. The ones that decide something (`gate`, `resume`, `ack`, `seal`) are for a person
 * at a terminal and are deliberately not MCP tools: the agent cannot call them. They also refuse to
 * run without a terminal and ask for a confirmation, so an agent with shell access cannot simply
 * type them; the deny rules in the agent's settings are a second line, not the only one.
 */

import { appendFile, mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  type AddedProject,
  addProject,
  addProjectRepository,
  addRepositoryToWorkspace,
  canonicalRoot,
  chooseWorkspaceTemplate,
  clonesOf,
  closeForward,
  committedAgentRights,
  createManagerReads,
  enginesAgainstHead,
  findOwnManagerSession,
  findProjectRoot,
  GitWorktreeProvider,
  hashSource,
  holderAlive,
  holderGone,
  insideHostSession,
  interruptibleSleep,
  LocalPipelineHost,
  type LocalRun,
  listForwards,
  listWorkspaceRecords,
  liveUsersAmong,
  loadAgentHints,
  loadConfig,
  loadMcpRoles,
  makeLoginToken,
  managerPlaceInput,
  nodePlace,
  nodeProjectFolder,
  openTaskService,
  type ProjectRoot,
  projectStamp,
  proposePlugin,
  readNodeRecord,
  readPluginProposal,
  readProjectIdentity,
  readRegistry,
  readServeStatus,
  readWorkspaceRecord,
  removeProject,
  removeProjectRepository,
  removeWorkspace,
  resolveBase,
  resolveStoragePlace,
  type StoragePlace,
  servePlace,
  serveTasksOf,
  sessionPlace,
  setAutostartPause,
  shareForward,
  type UnattendedEngines,
  unshareForward,
  worktreesDirOf,
} from "@kodel-ai/local";
import { MAX_PAYLOAD_BYTES, runHook } from "@kodel-ai/local/hooks";
import {
  connectorRight,
  connectorsOfStep,
  type Decision,
  deadBranchNote,
  HostQueue,
  isTerminalState,
  type JournalRecord,
  KodelError,
  type ManagerHost,
  MCP_RIGHTS,
  type NewTask,
  NO_MANAGER_RIGHTS,
  needsApproval,
  openAgentSteps,
  type PipelineHost,
  type Question,
  RECORD_VERSION,
  type RunState,
  type RunTaskLink,
  redactText,
  runSlug,
  runStands,
  runTaskDraft,
  type ServerRole,
  type SessionAdapter,
  SessionError,
  type SessionListEntry,
  type SubtaskRef,
  type Task,
  type TaskFilter,
  type TaskPatch,
  type TaskService,
  type TaskSummary,
  type ToolResult,
  type WorkspaceRecord,
  workspaceUserLabel,
} from "@kodel-ai/pipeline-core";
import { autostartOf, DEFAULT_MAX_AGENTS, type RegistryEntry } from "@kodel-ai/pipeline-core/node";
import { Command, CommanderError, Option } from "commander";
import pkg from "../package.json" with { type: "json" };
import {
  type AgentContext,
  type AgentProject,
  pipesAdapter,
  registerAgentCommands,
} from "./agent-commands";
import { BUILD } from "./build-info";
import {
  type CancelInput,
  type CancelPorts,
  cancelLines,
  cancelRun,
  checkReason,
} from "./cancel-run";
import { monitorCommand } from "./claude-worker";
import { registerConnectorCommands } from "./connector-commands";
import type { ServedConnectors } from "./connector-tools";
import { attachmentLine, describePendingChange } from "./decide-text";
import { engineHostOptions } from "./engine-steps";
import {
  FEEDBACK_ENDPOINT,
  FEEDBACK_MESSAGE_MAX,
  type Fetch,
  feedbackContext,
  isFeedbackType,
  submitFeedback,
} from "./feedback";
import { formatEffects, formatProposal, formatReport } from "./format";
import {
  type CommentsChoice,
  commitGateDecision,
  commitResume,
  DecisionRefused,
  prepareGateDecision,
  prepareResume,
  WORK_WAIT_MS,
} from "./gate-decision";
import { INSIDE_SESSION_REFUSAL } from "./human-only";
import { type Choice, InitError, runInit } from "./init";
import { firstProblem } from "./manual-start";
import {
  dialogTimeoutFrom,
  noProjectHost,
  noProjectManager,
  type ServerOptions,
  serveNoTools,
  serverToolSet,
  serveStdio,
  stopAndWait,
} from "./mcp-server";
import {
  describeDuration,
  MONITOR_EXIT,
  MONITOR_TIMEOUT_S,
  monitorConfigFile,
  monitorFlags,
  openMonitorSource,
  restartProbe,
  runMonitor,
} from "./monitor-command";
import { NODE_DRAIN_MS, NODE_EXIT_REFUSED } from "./node/daemon";
import type { InProcessExecutor } from "./node/executor";
import { plain, UNSAFE_CODES } from "./plain";
import { registerPluginCommands } from "./plugin-commands";
import { stopRunAfterStep } from "./stop-run";
import { formatTable } from "./table";
import {
  formatFailure,
  formatProblems,
  formatSchema,
  formatTask,
  formatTaskTable,
} from "./task-format";
import { workerGoneLine, workerRunOf } from "./worker-launcher";
import { workerStatusOf } from "./worker-launcher-session";

export interface CliEnv {
  cwd: string;
  out(text: string): void;
  err(text: string): void;
  /** Whether a person is at a terminal: stdin and stdout are both a TTY. */
  interactive: boolean;
  /** Ask the person a yes/no question; the answer to an empty line is `defaultYes` (no unless given). */
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  /** Ask the person to pick any number of the choices; the answer is the values picked. */
  select(question: string, choices: Choice[]): Promise<string[]>;
  /** One line typed at a terminal (`kodel answer`); a test gives its own. */
  readLine?(question: string): Promise<string>;
  /** The environment the command runs in (`process.env`), looked at for the engine's marker. */
  environment?: Record<string, string | undefined>;
  /** For `feedback`: the HTTP client (the global `fetch` if none) and the text piped to stdin. */
  fetch?: Fetch;
  readStdin?(): Promise<string>;
  /**
   * One line typed at a terminal, not echoed (a secret's value); `undefined` when the person gave up. Given only
   * when stdin is a terminal: piped input is read to its end with `readStdin`.
   */
  readSecretLine?(question: string): Promise<string | undefined>;
  /** For `wait`: how often it looks at the run, in milliseconds (a second if none). */
  pollMs?: number;
  /** For `wait`: in place of the pause of `pollMs` between two looks (a test says when it looks again). */
  betweenLooks?(): Promise<void>;
  /** For `wait`: called once, when it is watching a run that waits (so a test knows when to decide). */
  onWatching?(): void;
  /** For `agent`: how to start the holder processes (a test points it at the source entry). */
  sessionLauncher?: { exec: string; args: string[] };
  /** The platform (`process.platform` if none): `serve` refuses on `win32`, and `agent` uses it when a test stands on another one. */
  platform?: string;
  /**
   * Whether this command runs inside a kodel agent session (`insideSessionOf`): the person's commands
   * refuse on `inside`. The program's entry gives the real probe; without one the guard says nothing.
   */
  insideSession?(): "inside" | "outside" | "unknown";
  /** For `serve`: ends the daemon when aborted, in place of the signals of the process (tests). */
  serveSignal?: AbortSignal;
  /**
   * For `monitor`: one write of the output, done when the text is handed over, rejected when the output
   * is closed. The program's entry gives the real one; without it `out` is used.
   */
  write?(text: string): Promise<void>;
  /**
   * For `monitor`, what a test gives in place of the process's own: the signal that stops it, the pid of
   * the process that started it, and the file kodel runs from.
   */
  monitor?: { signal?: AbortSignal; parent?: () => number; self?: string };
  /** For `agent`: whether a terminal session can be started (a test answers for a machine it is not on). */
  ptyProbe?: () => { ok: true } | { ok: false; reason: string };
  /** Whether `out` is a terminal (stdout is a TTY): `agent doctor` colours its marks only there. */
  outIsTerminal?: boolean;
  /** For `agent`: the size a terminal session starts with (a test has no terminal to ask). */
  terminalSize?: () => { cols: number; rows: number } | undefined;
  /**
   * For `agent start`, `prune` and `doctor`: what a test gives in place of the machine's own (the session
   * adapter, the attach client, the probes, the launcher of workers and the committed `engines` block).
   */
  agent?: Pick<
    AgentContext,
    "sessions" | "attach" | "attachTerminal" | "exec" | "which" | "readText" | "uuid" | "now"
  > & {
    launcher?: AgentProject["launcher"];
    engines?: AgentProject["engines"];
  };
}

/** The flags of `kodel mcp`. */
interface McpFlags {
  decisions: boolean;
  waitHint: boolean;
  waitCommand?: string;
  /** `--host-drives`: the node drives the agent one step at a time (decision V13). */
  hostDrives?: boolean;
  /** `--decide-in-window`: the person decides the gates in the window (the server of a `worker: sdk` agent). */
  decideInWindow?: boolean;
  /** `--manual-session`: the server of a session a person started by hand (the Worker mode, TS4). */
  manualSession?: boolean;
  /** `--session-task <key>`: the task that session was started on. */
  sessionTask?: string;
  monitorCommand?: string;
  role?: string;
  readOnly?: boolean;
  /** The manager server of the node (stage 4): every project of the registry, one manager session. */
  node?: boolean;
  /** `--run <id>`: the run this server's agent works; its connectors are served and checked by its steps. */
  run?: string;
  /** `--plugin <id>`: with `--role plugin-dev`, the plugin developed on the node this server's session works on. */
  plugin?: string;
  sessionRequired?: boolean;
}

/** A problem to report to the user without a stack trace. */
class UserError extends Error {}

/** A refusal of the shared decision checks, as the problem the command reports. */
async function refusing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DecisionRefused) throw new UserError(error.message);
    throw error;
  }
}

export { plain };

/**
 * How long `wait` stays when nobody decides. Long enough for a night, short enough not to live for
 * weeks; a shorter one would wake the agent again and again while the person is away.
 */
export const WAIT_TIMEOUT_S = 28_800;

/** What a server that decides and acts for nobody is given of `decisions.agent`. */
const NO_AGENT_DECISIONS = {
  gate: false,
  pipelineChange: false,
  cancelRun: false,
  startTask: false,
  stopAgent: false,
  exec: false,
  answerQuestion: false,
};

/** How long `wait` looks for the journal record of a change it has seen in the state. */
const JOURNAL_GRACE_MS = 3000;

/** The exit code of `wait` that gave up: not 0 (it reported a decision) and not 1 (it failed). */
const WAIT_GAVE_UP = 2;

/** Aborted at the first `SIGINT` or `SIGTERM`. */
function stopSignal(): AbortSignal {
  const controller = new AbortController();
  const done = () => {
    process.off("SIGINT", done);
    process.off("SIGTERM", done);
    controller.abort();
  };
  process.once("SIGINT", done);
  process.once("SIGTERM", done);
  return controller.signal;
}

function wholeSeconds(text: string): number {
  if (!/^\d+$/.test(text.trim())) {
    throw new UserError(
      `--timeout is a whole number of seconds, 0 for no limit; "${plain(text)}" is not`,
    );
  }
  return Number(text);
}

/** Gives a command group its plural alias (`task` -> `tasks`); use it for every new group. */
export function withPlural(group: Command): Command {
  return group.alias(`${group.name()}s`);
}

/**
 * JSON for a terminal. `JSON.stringify` escapes the C0 controls but not the delete and C1 controls,
 * the characters that reorder text, or the line and paragraph separators: they are escaped here,
 * so `--json` of a task cannot move the cursor or reorder what a person reads.
 */
export function safeJson(value: unknown): string {
  let out = "";
  for (const char of JSON.stringify(value, null, 2)) {
    const code = char.codePointAt(0) ?? 0;
    const unsafe = code >= 0x7f && UNSAFE_CODES.some(([from, to]) => code >= from && code <= to);
    out += unsafe ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }
  return out;
}

/** The status of a run whose state could not be read: its format when that is the reason, else "unreadable". */
function unreadableStatus(unreadable: { format?: number } | undefined): string {
  return unreadable?.format === undefined ? "unreadable" : `format ${unreadable.format}`;
}

/** A join was entered after branches of a fork had failed: the run's end stands on failed branches. */
function failedBranches(state: RunState): boolean {
  return Object.values(state.forks ?? {}).some(
    (fork) => fork.joined > 0 && Object.values(fork.arrived).some((a) => a.failure !== undefined),
  );
}

/** The pauses of a run, each as "reason at node". */
const describePauses = (state: RunState): string[] =>
  state.pauses.map((p) => `${plain(p.reason)} at ${plain(p.node)}`);

/** One visit as "node#attempt", with " [branch]" in a fork. */
const describeVisit = (v: RunState["active"][number]): string =>
  `${plain(v.node)}#${v.attempt}${v.fork === undefined ? "" : ` [${plain(v.fork.branch)}]`}`;

/** Every visit of a run; a run with a fork has several. */
const describeVisits = (state: RunState): string[] => state.active.map(describeVisit);

/**
 * Where a running run is: the steps being worked, then the gates that wait for a person (`waiting at
 * approve#1 (gate)`), so a run that waits at a gate does not read as running.
 */
function describeWhere(state: RunState): string {
  const working = state.active.filter((v) => v.phase !== "human").map(describeVisit);
  const gates = state.active.filter((v) => v.phase === "human").map(describeVisit);
  const parts: string[] = [];
  if (working.length > 0) parts.push(`${plain(String(state.status))} at ${working.join(", ")}`);
  if (gates.length > 0) {
    parts.push(`waiting at ${gates.join(", ")} (${gates.length === 1 ? "gate" : "gates"})`);
  }
  return parts.length > 0 ? parts.join(", ") : plain(String(state.status));
}

/** What `kodel run stop` prints once the mark is on: whether the run already stands, and where. */
function stopLine(state: RunState): string {
  if (!runStands(state)) {
    return `marked to stop after its current step; ${describeRun(state)}`;
  }
  const at = [...new Set(state.pauses.filter((p) => p.reason === "stop").map((p) => p.node))];
  const where = at.length === 0 ? "" : ` at ${at.map((n) => `"${plain(n)}"`).join(", ")}`;
  return `stopped${where}; kodel resume ${state.runId} lets it go on`;
}

function describeRun(
  state: RunState | undefined,
  unreadable?: { code: string; format?: number },
): string {
  if (!state) return unreadableStatus(unreadable);
  const paused = describePauses(state).join("; ");
  if (state.status === "paused") return `paused (${paused || "?"})`;
  if (state.status === "completed" && failedBranches(state))
    return "completed with failed branches";
  const held = paused ? ` (paused: ${paused})` : "";
  const marked = state.stopAfterStep === undefined ? "" : ", stops after its current step";
  return `${describeWhere(state)}${held}${marked}`;
}

/** The journal events that are a decision of a person (or of whoever the project lets decide). */
const DECISION_EVENTS: readonly string[] = [
  "gate_decided",
  "run_resumed",
  "pipeline_accepted",
  "question_answered",
];

/** A decision record in the words `kodel wait` prints: `approved at "plan"`, `resumed`, `change accepted`. */
function decisionWords(record: JournalRecord): string {
  const node = plain(String(record.node ?? ""));
  if (record.event === "gate_decided") {
    return `${record.decision === "approved" ? "approved" : "rejected"} at "${node}"`;
  }
  if (record.event === "question_answered") return `question answered at "${node}"`;
  return record.event === "run_resumed" ? "resumed" : "change accepted";
}

/** What `kodel wait` saw: the outcome, the line it prints without `--json`, and what `--json` adds. */
export interface WaitResult {
  outcome: "decided" | "not_waiting" | "gave_up";
  /** The plain line, after `<run>: `. */
  text: string;
  /** The run is over (no longer running or paused). */
  runOver: boolean;
  /** The run was stopped after its step and stands: the agent's work on it is over until a person resumes it. */
  stopped?: boolean;
  /** The last decision of the run's journal, if it has one. */
  lastDecision?: { seq: number; at: number; what: string };
}

/** The one line of `kodel wait --json` (the holder's watcher reads it: `parseWatchLine` in `@kodel-ai/local`). */
export function waitJson(
  runId: string,
  result: WaitResult,
): {
  run: string;
  outcome: WaitResult["outcome"];
  run_over: boolean;
  stopped?: true;
  last_decision?: { seq: number; at: number; what: string };
} {
  return {
    run: runId,
    outcome: result.outcome,
    run_over: result.runOver,
    ...(result.stopped === true ? { stopped: true as const } : {}),
    ...(result.lastDecision === undefined ? {} : { last_decision: result.lastDecision }),
  };
}

/**
 * Stays until a run stops waiting for a person and says what happened. It only reads. `limitS` 0 is no limit;
 * `pause` is the time between two looks (a test says when it looks again).
 */
async function watchRun(
  run: LocalRun,
  opts: {
    limitS: number;
    pollMs: number;
    pause: () => Promise<void>;
    onWatching?: () => void;
  },
): Promise<WaitResult> {
  const { limitS, pollMs, pause } = opts;
  const lastSeq = async () => (await run.journal()).reduce((last, r) => Math.max(last, r.seq), 0);
  /** The last decision and whether the run is over, read when the answer is ready. */
  const closing = async (): Promise<Pick<WaitResult, "runOver" | "stopped" | "lastDecision">> => {
    const journal = await run.journal();
    const last = journal.filter((r) => DECISION_EVENTS.includes(r.event)).at(-1);
    const state = await run.state();
    return {
      runOver: state.status !== "running" && state.status !== "paused",
      // What the agent would be told: to stop, with the run standing (a gate that waits is not this).
      ...(await run.inspect().then(
        (step) => ("stopped" in step && step.stopped.standing ? { stopped: true } : {}),
        () => ({}),
      )),
      ...(last === undefined
        ? {}
        : { lastDecision: { seq: last.seq, at: last.ts, what: decisionWords(last) } }),
    };
  };
  // The journal first: a decision between the reads below is then still after `seen`.
  const seen = await lastSeq();
  /**
   * Every decision a person has to make, as one key: the answer's own, and the others it names
   * (`also_waiting`: the gates and pauses of the other branches of a fork). Any decision changes
   * the key, so a decision about any branch ends the wait; a new wait at the same step (a gate
   * reached again after a rejection) counts as an end too, by the attempt. A pause has no
   * attempt of its own: a branch resumed and paused again at the same step between two looks
   * is told apart by the last `run_resumed` of the journal.
   */
  const look = async () => {
    const resumed = (await run.journal()).reduce(
      (last, r) => (r.event === "run_resumed" ? Math.max(last, r.seq) : last),
      0,
    );
    const step = await run.inspect();
    const state = await run.state();
    const attemptOf = (node: string) => state.active.find((v) => v.node === node)?.attempt;
    const parts: string[] = [];
    if ("waiting" in step) {
      const { reason, behind, node_slug, question_id } = step.waiting;
      parts.push([reason, behind, node_slug, attemptOf(node_slug), question_id].join("|"));
    }
    const also =
      "waiting" in step
        ? step.waiting.also_waiting
        : "node" in step
          ? step.node.also_waiting
          : "running" in step
            ? step.running.also_waiting
            : undefined;
    for (const other of also ?? []) {
      parts.push([other.reason, other.node_slug, attemptOf(other.node_slug)].join("|"));
    }
    const key = parts.length === 0 ? undefined : `${parts.sort().join(";")};resumed|${resumed}`;
    return { step, state, key };
  };
  /** The step a `waiting` answer is about, or the first other decision an answer names. */
  const where = (now: Awaited<ReturnType<typeof look>>) =>
    "waiting" in now.step
      ? { node: now.step.waiting.node_slug, reason: now.step.waiting.reason }
      : (() => {
          const also =
            "node" in now.step
              ? now.step.node.also_waiting
              : "running" in now.step
                ? now.step.running.also_waiting
                : undefined;
          const first = also?.[0];
          return first ? { node: first.node_slug, reason: first.reason } : undefined;
        })();
  const first = await look();
  if (first.key === undefined) {
    return {
      outcome: "not_waiting",
      text: `not waiting for a person (${describeRun(first.state)}). Call pipeline_next_step.`,
      ...(await closing()),
    };
  }
  opts.onWatching?.();
  const started = Date.now();
  let now = first;
  while (now.key === first.key) {
    await pause();
    now = await look();
    if (now.key !== first.key) break;
    if (limitS > 0 && Date.now() - started >= limitS * 1000) {
      const at = where(first);
      return {
        outcome: "gave_up",
        text: `still waiting at "${plain(at?.node ?? "?")}" (${at?.reason ?? "?"}), nothing was decided in ${describeDuration(limitS)}. Not watching any more.`,
        ...(await closing()),
      };
    }
  }
  // What the person did is in the journal, and the journal is written just after the state, so
  // the record may come a moment after the change was seen. The first thing they did after we
  // began is the answer.
  const decisive = [...DECISION_EVENTS, "run_finished"];
  let done: JournalRecord | undefined;
  for (let rounds = 0; !done && rounds <= Math.ceil(JOURNAL_GRACE_MS / pollMs); rounds++) {
    if (rounds > 0) await pause();
    done = (await run.journal()).find((r) => r.seq > seen && decisive.includes(r.event));
  }
  const at = where(now);
  const where_ = at
    ? ` now waits at "${plain(at.node)}" (${at.reason})`
    : ` is now ${describeRun(now.state)}`;
  const what =
    done === undefined
      ? `no decision, but the run${where_}`
      : done.event === "run_finished"
        ? `the run ended: ${plain(String(done.status))}`
        : decisionWords(done);
  return { outcome: "decided", text: `${what}. Call pipeline_next_step.`, ...(await closing()) };
}

/** The run's slug: the one it was started with, or the name its task text would have given an older run. */
function slugOf(meta: { slug?: string; task: string }, state: RunState | undefined): string {
  return meta.slug ?? state?.slug ?? runSlug(undefined, meta.task);
}

function failIfRefused(decision: Decision): void {
  if (!decision.ok) {
    throw new UserError(`${decision.error.code}: ${plain(decision.error.message)}`);
  }
}

/**
 * `kodel attachment show <run> <name> --version <n>`: `--version` is the program's own flag (it prints
 * the version of kodel wherever it stands), so after `attachment show` it is passed on under another
 * name, and there it names a version of the attachment.
 */
function attachmentShowArgs(argv: string[]): string[] {
  const at = argv.findIndex(
    (arg, i) => arg === "show" && (argv[i - 1] === "attachment" || argv[i - 1] === "attachments"),
  );
  if (at < 0) return argv;
  return argv.map((arg, i) =>
    i <= at
      ? arg
      : arg === "--version"
        ? "--attachment-version"
        : arg.startsWith("--version=")
          ? `--attachment-version=${arg.slice("--version=".length)}`
          : arg,
  );
}

export async function runCli(argv: string[], env: CliEnv): Promise<number> {
  let exitCode = 0;
  const program = new Command();
  program
    .name("kodel")
    .description("Spec-driven pipelines inside your coding agent")
    .version(pkg.version)
    .option(
      "--root <dir>",
      "the project the pipelines belong to (default: the nearest folder above with a committed project config; KODEL_ROOT also sets it)",
    )
    .exitOverride()
    .configureOutput({ writeOut: env.out, writeErr: env.err });

  // The project of the command's folder (or `--root`); the notes go to stderr (stdout is the protocol
  // of `mcp` and the data of `--json`).
  const locateFromCwd = async (): Promise<ProjectRoot> => {
    const result = await findProjectRoot(env.cwd, {
      explicit: program.opts<{ root?: string }>().root,
      env: env.environment ?? {},
    });
    if (result.via === "worktree") {
      env.err(`kodel: using the project at ${plain(result.root)}: you are in a worktree of it\n`);
    } else if (result.climbed) {
      env.err(`kodel: using the project at ${plain(result.root)}: it is above this folder\n`);
    }
    return result;
  };

  /**
   * Whether this machine keeps the history of some project under `~/.kodel` (or `KODEL_STATE_DIR`):
   * the `projects` folder is there. Read from the command's own environment, not from the machine's.
   * For a project that is not in `home` mode it is the sign that the history of an earlier mode may
   * be in the other place (a branch without the keys was checked out, say).
   */
  const homeTreeInUse = async (): Promise<boolean> => {
    const given = env.environment?.["KODEL_STATE_DIR"] ?? "";
    const home = env.environment?.["HOME"] ?? env.environment?.["USERPROFILE"] ?? "";
    const base = given !== "" ? given : home !== "" ? join(home, ".kodel") : "";
    if (base === "" || !isAbsolute(base)) return false;
    return stat(join(base, "projects")).then(
      (info) => info.isDirectory(),
      () => false,
    );
  };

  /**
   * What works with one project: its root, the place of its history, its host, its launcher of
   * background workers and the ports of a cancel. A command uses the project of its folder; `kodel
   * daemon` builds one set for each project of the registry (TASK-JEGN).
   */
  /**
   * The host's queue and the in-process executor of the node, while `kodel daemon run` runs in this process: the
   * projects of the node start and stop their agents through the executor and count their places in the queue.
   */
  let nodeHost: { queue: HostQueue; executor: InProcessExecutor } | undefined;

  /** `node`: the id of the project in the node's registry, when the scope is one of the node's projects. */
  const scopeOf = (locate: () => Promise<ProjectRoot>, node?: string) => {
    // Found once, the first time it is needed.
    let found: Promise<ProjectRoot> | undefined;
    const project = (): Promise<ProjectRoot> => {
      found ??= locate();
      return found;
    };
    // Where the config says the history is kept. Asked once per command, the first time it is needed
    // (a command that reads a config the loader refuses says so once, not at every use); the server
    // asks again at each call that opens a run, through `watchStorage`, silently.
    const resolvePlace = async (silent: boolean): Promise<StoragePlace> => {
      const { root, dataDir } = await project();
      return resolveStoragePlace({
        root,
        dataDir,
        env: env.environment ?? {},
        // A config the loader refuses still names the place for a command that only reads; say so.
        ...(silent
          ? {}
          : {
              onConfigProblem: (message: string) =>
                env.err(
                  `kodel: the config was refused (${plain(message)}); reading the place it names\n`,
                ),
            }),
      });
    };
    let placed: Promise<StoragePlace> | undefined;
    const storagePlace = (): Promise<StoragePlace> => {
      placed ??= resolvePlace(false);
      return placed;
    };
    const host = async () => {
      const { root, dataDir } = await project();
      return new LocalPipelineHost({
        root,
        storeRoot: dataDir,
        storage: await storagePlace(),
        ...engineHostOptions("human", {
          root,
          ...(env.environment === undefined ? {} : { environment: env.environment }),
          ...(env.sessionLauncher ? { launcher: env.sessionLauncher } : {}),
        }),
      });
    };
    const storeRoot = async () => (await project()).dataDir;

    /**
     * The one launcher of background workers, for `tui` and `serve` alike (`worker-factory.ts`). In the node it is
     * reached through the node's executor: every start and stop of an agent of the project goes through it.
     */
    const openWorkerLauncher = async (engines?: () => Promise<UnattendedEngines>) => {
      const { root, dataDir } = await project();
      const { openWorkerLauncher: open } = await import("./worker-factory");
      const launcher = await open({
        root,
        dataDir,
        environment: env.environment ?? process.env,
        self: env.sessionLauncher ?? { exec: process.execPath, args: [process.argv[1] ?? "kodel"] },
        ...(env.platform === undefined ? {} : { platform: env.platform }),
        ...(engines === undefined ? {} : { engines }),
      });
      if (node === undefined || nodeHost === undefined) return launcher;
      return nodeHost.executor.launcherFor(node, launcher);
    };

    /**
     * What a cancel (NE3N) works with: the runs of this project, the start lock, and the stops of its
     * background agents and engine sessions, all as kodel's own end of them (`finish`), not a person's.
     */
    /** The session records of the project, as `kodel agent ls` reads them. */
    const sessionAdapter = async (): Promise<SessionAdapter> => {
      if (env.agent?.sessions) return env.agent.sessions();
      const { root } = await project();
      return pipesAdapter({
        root,
        environment: env.environment ?? process.env,
        launcher: env.sessionLauncher ?? {
          exec: process.execPath,
          args: [process.argv[1] ?? "kodel"],
        },
      });
    };

    const cancelPorts = async (given?: LocalPipelineHost): Promise<CancelPorts> => {
      const h = given ?? (await host());
      const sessions = sessionAdapter;
      return {
        open: (runId) => h.open(runId),
        withWorkerStartLock: (fn) => h.withWorkerStartLock(fn),
        finishWorkers: async (runId) => {
          const launcher = await (env.agent?.launcher ?? openWorkerLauncher)();
          await launcher.finish(runId);
        },
        stopSession: async (id) => {
          try {
            await (await sessions()).stop(id, { by: "finish" });
          } catch (error) {
            // A session that has already ended is what a stop wants.
            const gone =
              error instanceof SessionError &&
              (error.code === "NOT_RUNNING" || error.code === "NOT_FOUND");
            if (!gone) throw error;
          }
        },
      };
    };
    /**
     * What a start by hand reads, at each start: the `serve.start` rules of the config, and the limits at the host
     * (the project's settings, its sessions started by hand, the executor's load).
     */
    const manualServe = async (): Promise<import("./manual-start").ManualServe> => {
      const { root, dataDir } = await project();
      const { manualLimits } = await import("./host-limits");
      const start = (await loadConfig(dataDir)).serve.start;
      const limits = await manualLimits({
        root,
        environment: env.environment ?? process.env,
        sessions: async () => (await sessionAdapter()).list(),
        ...(node === undefined || nodeHost === undefined
          ? {}
          : { node: { project: node, queue: nodeHost.queue } }),
      });
      return { start, limits };
    };
    return {
      /** The project's id on the node; absent outside a node. */
      nodeId: node,
      project,
      resolvePlace,
      storagePlace,
      host,
      storeRoot,
      openWorkerLauncher,
      sessionAdapter,
      cancelPorts,
      manualServe,
    };
  };
  type ProjectScope = ReturnType<typeof scopeOf>;
  const main = scopeOf(locateFromCwd);
  const {
    project,
    storagePlace,
    host,
    storeRoot,
    openWorkerLauncher,
    sessionAdapter,
    cancelPorts,
  } = main;

  /**
   * The agent of each run (`kw-<run>`) with the words of `kodel agent ls` for its state, by run id. Nothing where
   * the records cannot be listed (Windows, a read that fails): the list of runs is still printed.
   */
  const runAgents = async (): Promise<Map<string, string> | undefined> => {
    if (process.platform === "win32" && env.agent?.sessions === undefined) return undefined;
    const rows = await (await sessionAdapter()).list().catch(() => undefined);
    if (rows === undefined) return undefined;
    const byRun = new Map<string, SessionListEntry[]>();
    for (const row of rows) {
      const runId = row.name === undefined ? undefined : workerRunOf(row.name)?.runId;
      if (runId === undefined) continue;
      byRun.set(runId, [...(byRun.get(runId) ?? []), row]);
    }
    const agents = new Map<string, string>();
    for (const [runId, entries] of byRun) {
      const worker = workerStatusOf(entries);
      if (worker !== undefined) agents.set(runId, `${worker.name} ${worker.label}`);
    }
    return agents;
  };

  /** The project as `agent start`, `prune` and `doctor` read it (`agent-commands.ts`). */
  const agentProject = async (): Promise<AgentProject> => {
    const { root, dataDir } = await project();
    return {
      root,
      version: pkg.version,
      async config() {
        const config = await loadConfig(dataDir);
        return {
          dialog: config.decisions.dialog,
          agentDecides: Object.entries(config.decisions.agent)
            .filter(([, on]) => on === true)
            .map(([key]) => key),
          worktreesDir: await worktreesDirOf({
            root,
            config: config.worktree,
            env: env.environment ?? process.env,
          }),
        };
      },
      engines: env.agent?.engines ?? (() => enginesAgainstHead({ root, storeRoot: dataDir })),
      launcher: env.agent?.launcher ?? ((engines) => openWorkerLauncher(engines)),
      host,
    };
  };

  async function openRun(host_: LocalPipelineHost, runId: string) {
    const run = await host_.open(runId);
    if (!run) {
      // The default project on a machine that keeps no history under `~/.kodel` keeps its text; the
      // hint is for a project that can have the history in the other place.
      const place = await storagePlace().catch(() => undefined);
      const hint =
        place?.mode === "home" || (await homeTreeInUse())
          ? "; if the storage setting in the config or KODEL_STATE_DIR is not what it was when the run was made, it may be kept in the other place"
          : "";
      throw new UserError(`there is no run "${runId}"${hint}`);
    }
    return run;
  }

  /** A decision on a run that another clone of the project made is allowed, and said. */
  async function warnIfForeign(run: Awaited<ReturnType<typeof openRun>>): Promise<void> {
    const root = await run.foreignRoot().catch(() => undefined);
    if (root !== undefined) {
      env.err(
        `kodel: run ${plain(run.runId)} was made by the checkout at ${plain(root)}, not this one; you are deciding on its behalf\n`,
      );
    }
  }

  /**
   * The decisions are a person's. Three guards, each against a mistake and none a security boundary (a
   * program run by the same user can arrange what each one looks at):
   *
   * 1. The mark: a command the engine runs (a test an agent wrote, say), and every process of an agent
   *    session, has `KODEL_ENGINE` in its environment and is refused whatever its terminal is. A program
   *    that unsets it passes this one.
   * 2. The session: a command whose parent processes include the holder of a live kodel agent session,
   *    or that runs on the terminal of one, is refused whatever its environment says (a holder is known
   *    by its own command line, so also when its record is under another `KODEL_STATE_DIR`). An agent in a
   *    terminal of its own has a terminal, so without this guard only the mark would stand between it
   *    and `kodel gate`. Where the process table cannot be read it says nothing and the other two decide.
   * 3. The terminal: no terminal on stdin and stdout, no decision. A script, and a command an agent runs
   *    without a terminal, stop here.
   *
   * What passes all three is what passed before: a process that left its session and got itself a
   * pseudo-terminal of its own (`docs/decisions.md`).
   */
  /**
   * `pipedInput`: the command reads a secret from stdin (`agent login --token-stdin`), so only its output need be a
   * terminal; the guards of an agent's session hold all the same.
   */
  function requireHuman(opts: { pipedInput?: boolean } = {}): void {
    if (env.environment?.KODEL_ENGINE !== undefined) {
      throw new UserError(
        "this command is for a person; it will not run from a command the engine runs",
      );
    }
    if (env.insideSession?.() === "inside") throw new UserError(INSIDE_SESSION_REFUSAL);
    if (opts.pipedInput === true ? env.outIsTerminal !== true : !env.interactive) {
      throw new UserError(
        "this command is for a person at a terminal; it will not run from a script or an agent",
      );
    }
  }

  async function mustConfirm(question: string): Promise<void> {
    if (!(await env.confirm(question))) throw new UserError("not confirmed, nothing was changed");
  }

  /** A change of the run's pipeline that waits for the person, as one line; none when there is none. */
  async function pendingLine(
    run: Awaited<ReturnType<typeof openRun>>,
  ): Promise<string | undefined> {
    const found = await run.pendingChange().catch(() => undefined);
    if (!found) return undefined;
    const { info } = found;
    const where = info.watched === undefined ? "" : ` in ${plain(info.watched)}`;
    if (info.refused !== undefined) {
      return `a change of the pipeline${where} cannot be accepted: ${plain(info.refused)}`;
    }
    return `a change of the pipeline${where} waits for you: ${plain(info.apply)}`;
  }

  /**
   * Engine work started by a command runs in this process, so the command stays until it is done:
   * the work the decision led into, the whole chain of it (the host follows the decided node's
   * branch and what comes after the fork), not a sibling branch's command that may go on for an
   * hour (that one is started again by whoever asks next, if this process has to leave it). The
   * process exits right after, so work left running here would be lost and run a second time.
   */
  async function afterDecision(run: Awaited<ReturnType<typeof openRun>>, nodes: string[]) {
    const until = Date.now() + WORK_WAIT_MS;
    for (const node of nodes) await run.waitForRest(until - Date.now(), node);
    // Defensively, whatever else this process started is waited for too: the exit that follows would
    // leave it running unseen, to be started a second time by the next caller.
    await run.settle(() => 0, until);
    const state = await run.state();
    env.out(`${run.runId}: ${describeRun(state)}\n`);
  }

  /** How to carry on a run that is still paused: with `--node` when more than one step is paused. */
  function resumeHint(runId: string, state: RunState): string {
    if (state.pauses.length <= 1) return `kodel resume ${runId}`;
    const nodes = state.pauses.map((p) => `"${plain(p.node)}"`).join(", ");
    return `kodel resume ${runId} --node <slug> (paused at ${nodes})`;
  }

  /** The tools a server of one role serves, said on stderr; a set the config cannot give stops it. */
  const toolSetFor =
    (role: ServerRole | undefined, readOnly: boolean) =>
    (input: Parameters<typeof serverToolSet>[0]): string[] => {
      const resolved = serverToolSet({
        ...input,
        ...(role === undefined ? {} : { role }),
        readOnly,
      });
      if (resolved.refused !== undefined) throw new UserError(resolved.refused);
      for (const { name, why } of resolved.unapplied) {
        env.err(`kodel: mcp.roles: ${plain(name)} is not served here: ${plain(why)}\n`);
      }
      env.err(
        `kodel: serving ${resolved.names.length} tools (${role === undefined ? "no role: every tool" : `role ${role}`}${readOnly ? ", read-only" : ""})\n`,
      );
      return resolved.names;
    };

  /**
   * The sessions a person starts by hand in a project, with no run (the Worker mode): the launcher's start of one, a
   * worktree of its own or the open run's, and the `engines` block of the working copy against the commit, read at each
   * call. The page's routes and the manager's session tools stand on the same one.
   */
  async function handSessions(input: {
    root: string;
    dataDir: string;
    host: LocalPipelineHost;
    tasks?: TaskService;
    launcher: () => ReturnType<ProjectScope["openWorkerLauncher"]>;
  }): Promise<import("./web/workers").WorkerSessions> {
    const { workerSessions } = await import("./web/workers");
    const { readManualTask } = await import("./manager-ports");
    const { root, dataDir, host: h, tasks } = input;
    const environment = env.environment ?? process.env;
    const worktrees = async () => {
      // A project of several repositories gives its sessions a workspace of clones too (TASK-WS).
      const identity = await readProjectIdentity(root, environment).catch(() => undefined);
      const clones = clonesOf(identity, await realpath(root));
      return new GitWorktreeProvider(root, (await loadConfig(dataDir)).worktree, {
        stateBase: resolveBase(environment),
        env: { KODEL_SANDBOX: process.env.KODEL_SANDBOX, ...environment },
        ...(clones === undefined ? {} : { clones }),
      });
    };
    return workerSessions({
      adapter: pipesAdapter({
        root,
        environment,
        launcher: env.sessionLauncher ?? {
          exec: process.execPath,
          args: [process.argv[1] ?? "kodel"],
        },
      }),
      startSession: async (start) => {
        const ready = await input.launcher();
        if (ready.startSession === undefined) {
          throw new Error("this build cannot start a session by hand");
        }
        return ready.startSession(start);
      },
      continueSession: async (next) => {
        const ready = await input.launcher();
        if (ready.continueSession === undefined) {
          throw new Error("this build cannot continue a session started by hand");
        }
        return ready.continueSession(next);
      },
      worktrees: {
        prepareSession: async (prepare) => {
          // A session in a folder of its own gets the template of its task, as a run would (TASK-WS).
          let facts: { labels?: string[]; type?: string } = {};
          if (prepare.task !== undefined && tasks !== undefined) {
            const task = await tasks.taskForRun(prepare.task).catch(() => undefined);
            facts = {
              ...(task?.labels === undefined ? {} : { labels: task.labels }),
              ...(task?.type === undefined ? {} : { type: task.type }),
            };
          }
          const template = chooseWorkspaceTemplate(resolveBase(environment), dataDir, facts);
          return (await worktrees()).prepareSession({
            ...prepare,
            ...(template === undefined ? {} : { template }),
          });
        },
        discard: async (workdir) => (await worktrees()).discard(workdir),
      },
      openRuns: async (task) => {
        const open: { runId: string; workdir?: string }[] = [];
        for (const summary of await h.runSummaries()) {
          const state = summary.state;
          if (state === undefined || state.taskKey !== task) continue;
          if (["completed", "failed", "canceled"].includes(state.status)) continue;
          if (h.foreignRootOf?.(summary.meta) !== undefined) continue;
          open.push({
            runId: summary.meta.runId,
            ...(state.workdir === undefined ? {} : { workdir: state.workdir }),
          });
        }
        return open;
      },
      taskExists: async (key) => {
        if (tasks === undefined) return "off";
        const read = await readManualTask(tasks, key);
        if (read.status === "missing") return "missing";
        if (read.status === "failed") throw new Error(read.message);
        return "found";
      },
      ...(tasks === undefined
        ? {}
        : {
            tasks: {
              resolve: async (typed: string) => (await tasks.taskForRun(typed)).key,
              note: async (key: string, text: string) => {
                try {
                  await tasks.advanceForRun(await tasks.taskForRun(key), undefined, {
                    comment: text,
                  });
                  return undefined;
                } catch (error) {
                  return `the task was not updated: ${error instanceof Error ? error.message : String(error)}`;
                }
              },
            },
          }),
      engines: () => enginesAgainstHead({ root, storeRoot: dataDir }),
      installed: async () => {
        const { probeEngines } = await import("./engine-probe");
        const found = await probeEngines({
          environment: process.env,
          platform: process.platform,
        });
        return found.filter((e) => e.found).map((e) => e.name);
      },
      redact: (text) => h.historyRedact(text),
    });
  }

  /**
   * What `kodel mcp` serves a project: the host, the task tools and the options of the server, for one
   * role and `--read-only`. The stdio server takes one; the web server's MCP endpoint takes one per kind
   * of token (T-44).
   */
  /**
   * The connectors a worker's server serves (TASK-YX58): of its run's steps, or of the project's grants. A catalog or a
   * run that cannot be read leaves the server without them, said on stderr; the rest of the server is served.
   */
  async function serverConnectors(
    resolved: ProjectRoot,
    host: PipelineHost,
    runId: string | undefined,
  ): Promise<ServedConnectors | undefined> {
    try {
      const { connectorPlace, ConnectorGateway } = await import("@kodel-ai/local");
      const environment = env.environment ?? process.env;
      const place = await connectorPlace(resolved.root, environment);
      const opened = runId === undefined ? undefined : await host.open(runId);
      if (runId !== undefined && opened === undefined) {
        env.err(`kodel: no run ${plain(runId)}: no connector is served\n`);
        return undefined;
      }
      const registry = host.registry;
      const gateway = new ConnectorGateway({
        source: place.source,
        scope: place.scope,
        ...(opened === undefined
          ? {}
          : {
              run: {
                id: opened.runId,
                steps: async () => {
                  const { spec } = await opened.pinnedPipeline();
                  return spec.nodes.map((n) => ({
                    slug: n.slug,
                    refs: connectorsOfStep(spec, n.slug, registry),
                  }));
                },
                open: async () => {
                  const [{ spec }, state] = await Promise.all([
                    opened.pinnedPipeline(),
                    opened.state(),
                  ]);
                  return openAgentSteps(spec, state.nodes, registry).map((slug) => ({
                    slug,
                    attempt: state.nodes[slug]?.attempt ?? 0,
                  }));
                },
              },
            }),
        granted: async () =>
          (await place.source.list(place.scope, { signal: AbortSignal.timeout(30_000) }))
            .filter((c) => c.facts.grant !== undefined)
            .map((c) => c.id),
        journalDir: join(place.home.folder, "connector-calls"),
      });
      const tools = await gateway.tools(AbortSignal.timeout(30_000));
      return { gateway, tools };
    } catch (error) {
      env.err(
        `kodel: the connectors are not served: ${plain(error instanceof Error ? error.message : String(error))}\n`,
      );
      return undefined;
    }
  }

  async function projectMcp(
    resolved: ProjectRoot,
    input: {
      role: ServerRole | undefined;
      readOnly: boolean;
      decisions: boolean;
      waitHint: boolean;
      toolSet: (input: Parameters<typeof serverToolSet>[0]) => string[];
      /** The command the answers offer in place of `kodel wait <run>` (`--wait-command`). */
      waitCommand?: string;
      /** The host drives the agent one step at a time (`--host-drives`, decision V13). */
      hostDrives?: boolean;
      /** The person decides the gates in the window (`--decide-in-window`). */
      decideInWindow?: boolean;
      /** The server of a session a person started by hand, with no run (`--manual-session`, TS4). */
      manualSession?: boolean;
      /** The task that session was started on (`--session-task`). */
      sessionTask?: string;
      /** A server that serves no agent working a run: no copy of the agent's log, no engine step. */
      noEngine?: boolean;
      /**
       * The agent of this server runs on this machine and can start `kodel monitor` (`kodel mcp`); a
       * client of `kodel web --mcp` is on another one and gets its events another way.
       */
      monitor?: boolean;
      /** How the manager's instructions spell `kodel monitor` in place of this build's own line (`--monitor-command`). */
      monitorCommand?: string;
      /** The project's set of functions; the command's own by default (the node passes each project's). */
      scope?: ProjectScope;
      /** Never ask the client in a dialog, whatever `decisions.dialog` says (MCP over HTTP, TASK-JEGN AC-6). */
      noDialog?: boolean;
      /**
       * Build every decision tool of a manager, whatever `decisions.agent` says: the node's manager server checks who
       * may call one (the committed config for this machine's manager, the token for a client over HTTP).
       */
      allDecisions?: boolean;
    },
  ) {
    const { role, readOnly, toolSet } = input;
    const { storagePlace, resolvePlace, openWorkerLauncher, cancelPorts, manualServe } =
      input.scope ?? main;
    const overrides = await loadMcpRoles(resolved.dataDir);
    let tasks: TaskService | undefined;
    let runLink: RunTaskLink | undefined;
    try {
      const opened = await openTaskService({
        storeRoot: resolved.dataDir,
        env: env.environment ?? process.env,
      });
      tasks = opened.service;
      runLink = opened.runLink;
    } catch (error) {
      // Any failure (an unreadable config included) leaves the pipeline tools running.
      const why = error instanceof Error ? error.message : String(error);
      env.err(`kodel: the task tools are not served: ${plain(why)}\n`);
    }
    // The instructions are sent once, when the agent connects: a change of this setting applies
    // when the server is started again. A config that cannot be read leaves the default, except
    // for a valid `agent_hints` block: a bad value elsewhere must not undo `wait: false`.
    const hints = await loadAgentHints(resolved.dataDir);
    const waitHint = input.waitHint === false ? false : hints.wait;
    // TS4: only a conversation a person works in by hand stands to a task this way. The agent of a background run
    // (`--no-decisions` without `--manual-session`), one the host drives, a manager and a read-only server get nothing.
    const byHand =
      role !== "manager" &&
      !readOnly &&
      input.hostDrives !== true &&
      (input.decisions !== false || input.manualSession === true);
    const sessionTask: ServerOptions["sessionTask"] = byHand
      ? {
          suggest: hints.suggest_task,
          ...(input.manualSession === true ? { worker: true } : {}),
          ...(input.sessionTask === undefined ? {} : { task: input.sessionTask }),
        }
      : undefined;
    // `agent_hints.wait: false` turns both offers off: `kodel wait` and the manager's monitor.
    const self = env.sessionLauncher ?? {
      exec: process.execPath,
      args: [process.argv[1] ?? "kodel"],
    };
    const stateDir = (env.environment ?? process.env).KODEL_STATE_DIR;
    const watchCommand =
      input.monitor === true && waitHint
        ? monitorCommand({
            ...self,
            root: resolved.root,
            ...(stateDir === undefined || stateDir === "" ? {} : { stateDir }),
            platform: env.platform ?? process.platform,
            ...(input.monitorCommand === undefined ? {} : { spelled: input.monitorCommand }),
          })
        : undefined;
    const noDecisions = input.decisions === false;
    const fromConfig = await loadConfig(resolved.dataDir)
      .then(async (config) => ({
        dialog: input.noDialog === true ? false : config.decisions.dialog,
        agentDecisions: {
          gate: config.decisions.agent.gate,
          pipelineChange: config.decisions.agent.pipeline_change,
          answerQuestion: config.decisions.agent.answer_question,
          // NE3N: a cancel is a manager's only, never a server with no role.
          cancelRun: config.decisions.agent.cancel_run && role === "manager",
          startTask: config.decisions.agent.start_task,
          stopAgent: config.decisions.agent.stop_agent,
          // TASK-WSPC: a manager's only, and only as committed; read again at every call.
          exec:
            role === "manager" &&
            (await committedAgentRights({ root: resolved.root, storeRoot: resolved.dataDir }))
              .rights.exec,
        },
      }))
      .catch(() => ({
        dialog: false,
        agentDecisions: NO_AGENT_DECISIONS,
      }));
    // `--no-decisions` serves a background agent: whatever the project lets an agent decide, this
    // server decides nothing and asks nobody; the one line says so where the person can read it.
    const settings = noDecisions
      ? { waitHint, dialog: false, agentDecisions: NO_AGENT_DECISIONS }
      : role === "worker" || readOnly
        ? // The worker decides nothing for the person, whatever the project lets an agent decide;
          // a read-only server neither decides nor asks (an answer in a dialog is a write).
          {
            waitHint,
            dialog: readOnly ? false : fromConfig.dialog,
            agentDecisions: NO_AGENT_DECISIONS,
          }
        : input.allDecisions === true && role === "manager"
          ? {
              waitHint,
              ...fromConfig,
              agentDecisions: {
                gate: true,
                pipelineChange: true,
                cancelRun: true,
                startTask: true,
                stopAgent: true,
                exec: true,
                answerQuestion: true,
              },
            }
          : { waitHint, ...fromConfig };
    if (noDecisions) {
      env.err(
        "kodel: --no-decisions: this server serves no decision tool and shows no dialog; a decisions.agent allowance of the project does not apply to it\n",
      );
    }
    const dialogTimeoutMs = dialogTimeoutFrom(env.environment);
    // The place the config names when the server starts. A config that names a place that cannot
    // be used (`home` without an id, a bad base) does not take the server down: the tools say why.
    let storage: StoragePlace | undefined;
    let storageError: KodelError | undefined;
    try {
      storage = await storagePlace();
    } catch (error) {
      // Whatever went wrong in finding the place (an unreadable config included) is carried to the
      // calls that need the history; the rest of the server is served.
      storageError =
        error instanceof KodelError
          ? error
          : new KodelError(
              "CONFIG_INVALID",
              `the place of the history cannot be found: ${error instanceof Error ? error.message : String(error)}`,
            );
      env.err(`kodel: ${plain(storageError.message)}\n`);
    }
    const only = toolSet({
      overrides,
      // The local host keeps attachments with its runs, and its runs reach their code host.
      attachments: true,
      code: true,
      ...(tasks === undefined ? {} : { tasks }),
      ...(runLink === undefined ? {} : { runLink }),
      agentDecisions: settings.agentDecisions,
    });
    const local = new LocalPipelineHost({
      root: resolved.root,
      storeRoot: resolved.dataDir,
      // The node's proposals of plugins (TASK-YX58), named by the project the node registered at this root.
      proposePlugin: async (ask) => {
        const base = resolveBase(env.environment ?? process.env);
        const entry = (await readRegistry(base)).projects.find((p) => p.path === resolved.root);
        return proposePlugin(base, {
          kind: ask.kind,
          idea: ask.idea,
          why: ask.why,
          ...(entry === undefined ? {} : { project: entry.id }),
          by: { role: "worker", ...(ask.run_id === undefined ? {} : { run: ask.run_id }) },
        });
      },
      ...(storage === undefined ? {} : { storage, watchStorage: () => resolvePlace(true) }),
      ...(storageError === undefined ? {} : { storageError }),
      agentDecisions: settings.agentDecisions,
      servedTools: only,
      ...(input.waitHint === false ? { agentHints: { wait: false } } : {}),
      build: BUILD,
      // A read-only server writes nothing: no timer that copies the agent's log, and no engine
      // step is started from it. A server that serves no agent working a run (`kodel web --mcp`)
      // decides like a person at a terminal: it starts no engine step and copies no log.
      ...(readOnly
        ? {}
        : input.noEngine === true
          ? engineHostOptions("human", {
              root: resolved.root,
              ...(env.environment === undefined ? {} : { environment: env.environment }),
              ...(env.sessionLauncher ? { launcher: env.sessionLauncher } : {}),
            })
          : {
              // This process serves the agent: it copies the agent's log into the runs while they go.
              agentLogTimer: true,
              ...engineHostOptions("mcp", {
                root: resolved.root,
                ...(env.environment === undefined ? {} : { environment: env.environment }),
                ...(env.sessionLauncher ? { launcher: env.sessionLauncher } : {}),
              }),
            }),
      // The same tie the tools were built for; without one the host asks the config itself.
      ...(runLink === undefined ? {} : { runTaskLink: runLink }),
    });
    const { managerPorts, managerSessionPorts } = await import("./manager-ports");
    const { managerWorkspacePorts } = await import("./manager-workspaces");
    const environment = env.environment ?? process.env;
    let launcher: ReturnType<typeof openWorkerLauncher> | undefined;
    let hand: ReturnType<typeof handSessions> | undefined;
    const sessionLauncher = env.sessionLauncher ?? {
      exec: process.execPath,
      args: [process.argv[1] ?? "kodel"],
    };
    const manager = {
      ...createManagerReads({
        host: local,
        ...(tasks === undefined ? {} : { tasks: serveTasksOf(tasks) }),
        // The source of `kodel monitor`, built the same way and only when the inbox or the watch is
        // first asked for: the session records through their list alone, so nothing here can start,
        // stop or settle an agent, on a read-only server either.
        source: async () => {
          if (storage === undefined) {
            throw (
              storageError ??
              new KodelError("CONFIG_INVALID", "the place of the history cannot be found")
            );
          }
          return openMonitorSource({
            host: local,
            root: resolved.root,
            dataDir: resolved.dataDir,
            place: storage,
            environment,
            launcher: sessionLauncher,
          });
        },
      }),
      // Read at each call, so that a key turned off takes the acting tools away without a restart. A
      // key this server was not started with (`--no-decisions`, a worker, `--read-only`) stays off.
      // `exec` is read only as committed (TASK-WSPC): a working copy cannot hand the manager a shell.
      agentKeys: async () => {
        const { decisions } = await loadConfig(resolved.dataDir);
        const exec =
          settings.agentDecisions.exec === true &&
          (await committedAgentRights({ root: resolved.root, storeRoot: resolved.dataDir })).rights
            .exec;
        return {
          start_task: settings.agentDecisions.startTask && decisions.agent.start_task,
          stop_agent: settings.agentDecisions.stopAgent && decisions.agent.stop_agent,
          exec,
        };
      },
      ...managerWorkspacePorts({
        root: resolved.root,
        dataDir: resolved.dataDir,
        host: local,
        environment,
        launcher: sessionLauncher,
        platform: env.platform ?? process.platform,
      }),
      ...managerSessionPorts({
        platform: env.platform ?? process.platform,
        workers: () =>
          (hand ??= handSessions({
            root: resolved.root,
            dataDir: resolved.dataDir,
            host: local,
            ...(tasks === undefined ? {} : { tasks }),
            launcher: () => (launcher ??= openWorkerLauncher()),
          })),
        ...(tasks === undefined ? {} : { tasks }),
      }),
      ...managerPorts({
        root: resolved.root,
        environment,
        launcher: env.sessionLauncher ?? {
          exec: process.execPath,
          args: [process.argv[1] ?? "kodel"],
        },
        platform: env.platform ?? process.platform,
        acting: {
          host: local,
          launcher: () => (launcher ??= openWorkerLauncher()),
          ...(tasks === undefined ? {} : { tasks }),
          // Read at each call: an edit of the limits applies to the next start.
          serve: manualServe,
          dialog: async () => (await loadConfig(resolved.dataDir)).decisions.dialog,
          worktreesDir: async () =>
            worktreesDirOf({
              root: resolved.root,
              config: (await loadConfig(resolved.dataDir)).worktree,
              env: env.environment ?? process.env,
            }),
          root: resolved.root,
          version: pkg.version,
        },
      }),
    };
    return {
      host: local,
      tasks,
      runLink,
      options: {
        ...(role === undefined ? {} : { role }),
        readOnly,
        only,
        manager,
        waitHint: settings.waitHint,
        ...(input.waitCommand === undefined ? {} : { waitCommand: input.waitCommand }),
        ...(input.hostDrives === true ? { hostDrives: true } : {}),
        ...(input.decideInWindow === true ? { decideInWindow: true } : {}),
        ...(sessionTask === undefined ? {} : { sessionTask }),
        ...(watchCommand === undefined ? {} : { monitorCommand: watchCommand }),
        // A read-only server is given no host that decides: no dialog and no decision tool can reach one.
        ...(readOnly ? {} : { humans: local }),
        dialog: settings.dialog,
        agentDecisions: settings.agentDecisions,
        ...(readOnly || settings.agentDecisions.cancelRun !== true
          ? {}
          : {
              cancel: async (cancelInput: CancelInput) =>
                cancelRun(await cancelPorts(local), cancelInput),
            }),
        ...(dialogTimeoutMs === undefined ? {} : { dialogTimeoutMs }),
      } satisfies ServerOptions,
    };
  }

  /**
   * What the web server serves for one project: the API of the page (decisions, comments, tasks, the
   * starts and stops, the cancel, the chat with an sdk agent, the questions with `--ask`), the work a
   * decision starts, the project's redaction and, with `--mcp`, the manager's MCP server per kind of
   * token. `kodel web` built it for its one project; the node builds one per registered project.
   */
  async function projectWeb(
    scope: ProjectScope,
    opts: { base: string; ask: boolean },
  ): Promise<{
    api: import("./web/handler").WebApi;
    work: import("./tui/decide").WorkHandle;
    redact: (text: string) => string;
  }> {
    const { projectApi } = await import("./web/command");
    const { createDecisionTools } = await import("./tui/decide");
    const h = await scope.host();
    const { root, dataDir } = await scope.project();
    const tools = createDecisionTools(h, { hardStop: () => stopAndWait(h) });
    // Questions to the agent are off unless the person who starts the server turns them on.
    let asker: import("./web/ask").Asker | undefined;
    if (opts.ask) {
      const { Asker } = await import("./web/ask");
      const { askDir, locateRunSession } = await import("./web/command");
      asker = new Asker({
        dir: askDir(opts.base, root),
        locate: (runId) => locateRunSession(h, root, runId),
        redact: (text) => h.historyRedact(text),
      });
    }
    const { openTasksForTui, tuiTaskOptions } = await import("./tui/tasks-open");
    const taskReaders = tuiTaskOptions(
      await openTasksForTui(dataDir, undefined, env.environment ?? process.env),
    );
    let api = projectApi(h, root, tools, asker, taskReaders, scope.cancelPorts);
    // Start and Stop agent: through the same functions as the terminal's `s`; no key is read.
    const { webActing } = await import("./web/acting");
    const opened = await openTaskService({
      storeRoot: dataDir,
      env: env.environment ?? process.env,
    }).catch(() => undefined);
    let launcher: ReturnType<typeof scope.openWorkerLauncher> | undefined;
    api = {
      ...api,
      ...webActing({
        platform: env.platform ?? process.platform,
        restartHost: h,
        acting: {
          host: h,
          launcher: () => (launcher ??= scope.openWorkerLauncher()),
          ...(opened === undefined ? {} : { tasks: opened.service }),
          serve: scope.manualServe,
          dialog: async () => (await loadConfig(dataDir)).decisions.dialog,
          worktreesDir: async () =>
            worktreesDirOf({
              root,
              config: (await loadConfig(dataDir)).worktree,
              env: env.environment ?? process.env,
            }),
          root,
          version: pkg.version,
        },
      }),
    };
    // The pipelines: read, checked by the engine, saved by the person, proposals accepted or dropped.
    {
      const { webPipelines } = await import("./web/pipelines");
      api = { ...api, pipelines: webPipelines(h) };
    }
    // Where a run or a session works (RWSP): the same folders the manager's workspace tools read.
    {
      const { webWorkspaces } = await import("./manager-workspaces");
      const { webRepositories } = await import("./web/repositories");
      const { webForwards } = await import("./web/forwards-api");
      api = {
        ...api,
        repositories: webRepositories(root, env.environment ?? process.env),
        forwards: webForwards(root, resolveBase(env.environment ?? process.env)),
        workspaces: webWorkspaces({
          root,
          host: h,
          environment: env.environment ?? process.env,
          launcher: env.sessionLauncher ?? {
            exec: process.execPath,
            args: [process.argv[1] ?? "kodel"],
          },
          platform: env.platform ?? process.platform,
        }),
      };
    }
    // The answer to a question a step asks (TASK-F8Y4): the same engine call as `kodel answer`.
    {
      const { createAnswerTools } = await import("./web/answer");
      api = { ...api, ...createAnswerTools(h) };
    }
    // Stop after the step: the same engine call as `kodel run stop`.
    api = {
      ...api,
      stopRun: async (runId, source) => {
        const run = await h.open(runId).catch(() => undefined);
        if (!run)
          return { status: "refused", code: "unknown_run", reason: "There is no such run." };
        return stopRunAfterStep(run, source === undefined ? {} : { source });
      },
    };
    // A run made without a task, tied to one afterwards: the same engine call as `kodel run link` (TS5).
    if (opened !== undefined) {
      api = {
        ...api,
        linkTask: async (runId, key, source) => {
          const run = await h.open(runId).catch(() => undefined);
          if (!run)
            return { status: "refused", code: "unknown_run", reason: "There is no such run." };
          try {
            const out = await run.linkTask(key, {
              by: "person",
              ...(source === undefined ? {} : { source }),
            });
            if (!out.decision.ok) {
              return {
                status: "refused",
                code: out.decision.error.code,
                reason: out.decision.error.message,
              };
            }
            return {
              status: out.decision.noop === true ? "already" : "linked",
              key: out.key ?? key,
              ...(out.warning === undefined ? {} : { warning: out.warning }),
            };
          } catch (error) {
            if (error instanceof KodelError) {
              return { status: "refused", code: error.code, reason: error.message };
            }
            throw error;
          }
        },
        runTaskDraft: async (runId) => {
          const run = await h.open(runId).catch(() => undefined);
          if (!run) return undefined;
          const state = await run.state();
          const journal = await run.journal().catch(() => []);
          const found = await run.changesSinceStart().catch(() => undefined);
          const reason = journal.findLast((r) => r.event === "run_finished")?.reason;
          return runTaskDraft({
            runId,
            task: state.task,
            ...(state.slug === undefined ? {} : { slug: state.slug }),
            status: state.status,
            ...(typeof reason === "string" ? { reason } : {}),
            journal,
            files: found?.kind === "changes" ? Object.keys(found.files) : [],
          });
        },
      };
    }
    // The chat with an agent of `worker: sdk` (D-9): its holder, reached as `kodel agent` reaches it.
    if ((env.platform ?? process.platform) !== "win32") {
      const { webAgent } = await import("./web/agent");
      const { adapterSessions, loadRunFeed, openRunFeedStream } = await import("./web/run-feed");
      const { runAgentsOver } = await import("./agent-exited");
      const { loadSessions } = await import("./tui/load");
      const environment = env.environment ?? process.env;
      const adapter = pipesAdapter({
        root,
        environment,
        launcher: env.sessionLauncher ?? {
          exec: process.execPath,
          args: [process.argv[1] ?? "kodel"],
        },
      });
      // The run's feed: its journal, report and attachments, and every agent session of it (`@kodel-ai/run-feed`).
      const feedDeps = {
        open: (runId: string) => h.open(runId),
        sessions: adapterSessions(adapter),
        project: scope.nodeId ?? api.project,
      };
      // A run whose agent ended outside a wait is read from the records as `kodel status` reads them.
      const agents = runAgentsOver(adapter, (text) => h.historyRedact(text));
      api = {
        ...api,
        sessions: () => loadSessions(h, Date.now(), agents),
        ...webAgent({
          statuses: async (ids) => {
            launcher ??= scope.openWorkerLauncher();
            return (await launcher).statuses(ids);
          },
          adapter,
          redact: (text) => h.historyRedact(text),
        }),
        // A question at a gate: to the live agent, or to its session continued when it ended there.
        agentQuestion: async (runId, question, via) => {
          const { askAtGate } = await import("./gate-question");
          launcher ??= scope.openWorkerLauncher();
          const ready = await launcher;
          return askAtGate(
            {
              open: (id) => h.open(id),
              statuses: (ids) => ready.statuses(ids),
              send: async (id, text, shown) => {
                if (adapter.send === undefined)
                  throw new Error("this build cannot send to the agent");
                await adapter.send(id, text, { shown });
              },
              ...(ready.ask === undefined ? {} : { ask: ready.ask.bind(ready) }),
              withWorkerStartLock: (fn) => h.withWorkerStartLock(fn),
              root,
            },
            { runId, question, via },
          );
        },
        runFeed: async (runId) => (await loadRunFeed(feedDeps, runId))?.answer,
        runFeedEvents: (runId, from) => openRunFeedStream(feedDeps, runId, from),
      };
    }
    // The sessions a person starts by hand, with no run (the Worker mode).
    if ((env.platform ?? process.platform) !== "win32") {
      api = {
        ...api,
        workers: await handSessions({
          root,
          dataDir,
          host: h,
          ...(opened === undefined ? {} : { tasks: opened.service }),
          launcher: () => (launcher ??= scope.openWorkerLauncher()),
        }),
      };
    }
    return {
      api,
      work: tools.work,
      redact: (text) => h.historyRedact(text),
    };
  }

  /**
   * `kodel manager-children`: the look of the wake-up of a manager session (a child of its holder). Prints one line:
   * how each run of the agents the conversation started stands. Nothing of a run's text.
   */
  async function lookAtChildren(): Promise<void> {
    const environment = env.environment ?? process.env;
    const base = resolveBase(environment);
    const place = sessionPlace(managerPlaceInput(base));
    const own = findOwnManagerSession(place);
    if (!own.ok) throw new UserError(own.reason);
    const parents = new Set(own.session.chain);
    const { asleep, childRuns, childSessions, sessionSignOf, signOf } = await import(
      "./manager-children"
    );
    const signs: Record<string, string> = {};
    const self = env.sessionLauncher ?? {
      exec: process.execPath,
      args: [process.argv[1] ?? "kodel"],
    };
    for (const entry of (await readRegistry(base)).projects) {
      try {
        const adapter = pipesAdapter({ root: entry.path, environment, launcher: self });
        const rows = await adapter.list();
        // The sessions it opened by hand: by their record and the turns their feed kept.
        for (const session of childSessions(rows, parents)) {
          const live =
            !isTerminalState(session.status.state) ||
            session.status.childAlive === true ||
            asleep(session.status);
          const events =
            live && adapter.feed !== undefined
              ? await adapter.feed(session.id, 0).catch(() => undefined)
              : [];
          if (events === undefined) continue;
          signs[session.name] = sessionSignOf(session.status, events);
        }
        const runs = childRuns(rows, parents);
        if (runs.length === 0) continue;
        const summaries = await (await scopeOfEntry(entry).host()).runSummaries();
        for (const runId of runs) {
          const sign = signOf(summaries.find((s) => s.meta.runId === runId)?.state);
          if (sign !== undefined) signs[runId] = sign;
        }
      } catch {
        // a project that cannot be read is not looked at this time
      }
    }
    env.out(`${JSON.stringify({ v: 1, signs })}\n`);
  }

  program
    .command("manager-children", { hidden: true })
    .description(
      "The look of a manager session's wake-up: how the agents it started stand (one line)",
    )
    .action(async () => {
      await lookAtChildren();
    });

  /** `kodel mcp --role manager --node --session-required`: the server of a manager session of the node. */
  /** The server of a session that develops a plugin on the node (TASK-YX58): run by its holder, outside the sandbox. */
  async function servePluginDev(plugin: string): Promise<void> {
    const environment = env.environment ?? process.env;
    const base = resolveBase(environment);
    const { devPaths, listVersions, snapshotDevPlugin, tryPluginTool } = await import(
      "@kodel-ai/local"
    );
    const { createPluginDevServer } = await import("./plugin-dev-server");
    const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
    const work = devPaths(base, plugin).work;
    const server = createPluginDevServer({
      version: pkg.version,
      plugin,
      work,
      check: async () => {
        const snap = await snapshotDevPlugin(base, plugin);
        try {
          return {
            ok: true,
            next: `v${snap.next}`,
            last: snap.last === undefined ? null : `v${snap.last.version}`,
            changes: snap.changes,
            reads: snap.summary.reads,
            talks_to: snap.summary.talks_to,
            surfaces: snap.summary.surfaces,
            tools: (snap.inspected.manifest.tools ?? []).map((t) => t.name),
          };
        } finally {
          await snap.dispose();
        }
      },
      tryTool: (input) =>
        tryPluginTool({
          folder: work,
          tool: input.tool,
          args: input.args,
          ...(input.options === undefined ? {} : { options: input.options }),
          hostEnv: environment,
          signal: input.signal,
        }),
      versions: async () =>
        (await listVersions(base, plugin)).map((v) => ({
          version: `v${v.version}`,
          ref: `plugin:${plugin}@v${v.version}`,
          accepted_at: v.accepted_at,
          ...(v.note === undefined ? {} : { note: v.note }),
        })),
    });
    await server.connect(new StdioServerTransport());
    // The command ends when its action returns: the server stays until its client goes.
    await new Promise<void>((resolve) => {
      server.server.onclose = resolve;
      process.stdin.once("end", resolve);
      process.stdin.once("close", resolve);
    });
  }

  /**
   * What the node's manager server has of every project, the same for the manager session of this machine (stdio) and
   * for a client over HTTP (`/v1/node/mcp`): the registry read at each call, each project's manager host, tasks,
   * history, pipelines and decisions, the rights of the committed config, and the node's proposals of plugins. The
   * caller adds who may call (a live holder or a token) and, for a session, its cards.
   */
  async function managerNodeDeps(input: {
    base: string;
    environment: Record<string, string | undefined>;
    /** The manager session the server serves, for the journal of connector calls and the proposals; none over HTTP. */
    session?: string;
  }): Promise<
    Omit<import("./manager-node-server").ManagerNodeDeps, "refusal" | "session" | "showCard"> & {
      /** The connectors' tools as granted now, through the same gateway: a long-lived node lists them per session. */
      connectorsNow?: () => Promise<ServedConnectors | undefined>;
    }
  > {
    const { base, environment } = input;
    type ProjectParts = {
      host: ManagerHost;
      tasks: TaskService | undefined;
      pipeline: import("./manager-node-server").ProjectPipeline;
    };
    // Kept per project, and built again when its config or its settings change (AC-22): a node runs for days.
    const { stampedCache } = await import("./stamped-cache");
    const partsOf = stampedCache<{ id: string; path: string }, ProjectParts>({
      key: (entry) => `${entry.id}\0${entry.path}`,
      stamp: (entry) => projectStamp(entry.path, base),
      build: async (entry) => {
        const scope = scopeOfEntry({ id: entry.id, path: entry.path });
        const made = await projectMcp(await scope.project(), {
          role: "manager",
          readOnly: false,
          decisions: true,
          // Every decision tool is built: the node's server says who may call one (the config or a token).
          allDecisions: true,
          waitHint: false,
          noEngine: true,
          noDialog: true,
          toolSet: toolSetFor("manager", false),
          scope,
        });
        const { managerPipeline } = await import("./mcp-server");
        return {
          host: (made.options.manager ?? {}) as ManagerHost,
          tasks: made.tasks,
          pipeline: managerPipeline(made.host, pkg.version, made.options),
        };
      },
    });
    // TASK-YX58: the connectors granted to the node's manager, called through the same gateway as a worker's.
    let connectors: ServedConnectors | undefined;
    let connectorsNow: (() => Promise<ServedConnectors | undefined>) | undefined;
    try {
      const { managerConnectorSource, ConnectorGateway } = await import("@kodel-ai/local");
      const manager = managerConnectorSource(base, environment);
      const gateway = new ConnectorGateway({
        source: manager.source,
        scope: manager.scope,
        granted: async () =>
          (await manager.source.list(manager.scope, { signal: AbortSignal.timeout(30_000) }))
            .filter((c) => c.facts.grant !== undefined)
            .map((c) => c.id),
        journalDir: join(base, "connectors", "calls", "manager"),
        ...(input.session === undefined ? {} : { session: input.session }),
      });
      connectors = { gateway, tools: await gateway.tools(AbortSignal.timeout(30_000)) };
      const kept = connectors;
      connectorsNow = async () => ({
        gateway,
        tools: await gateway.tools(AbortSignal.timeout(30_000)).catch(() => kept.tools),
      });
    } catch (error) {
      env.err(
        `kodel: the connectors are not served: ${plain(error instanceof Error ? error.message : String(error))}\n`,
      );
    }
    return {
      ...(connectors === undefined ? {} : { connectors }),
      ...(connectorsNow === undefined ? {} : { connectorsNow }),
      version: pkg.version,
      projects: async () =>
        (await readRegistry(base)).projects.map(({ id, path }) => ({ id, path })),
      hostFor: async (entry) => (await partsOf(entry)).host,
      tasksFor: async (entry) => (await partsOf(entry)).tasks,
      pipelineFor: async (entry) => (await partsOf(entry)).pipeline,
      rights: async (id) => {
        const entry = (await readRegistry(base)).projects.find((p) => p.id === id);
        if (entry === undefined)
          return { rights: { ...NO_MANAGER_RIGHTS }, note: "not registered" };
        return committedAgentRights({
          root: entry.path,
          storeRoot: nodeProjectFolder(base, entry.id),
        });
      },
      pluginProposal: async (id) => {
        const p = await readPluginProposal(base, id);
        return p === undefined
          ? undefined
          : {
              id: p.id,
              kind: p.kind,
              idea: p.idea,
              why: p.why,
              ...(p.project === undefined ? {} : { project: p.project }),
              by: p.by.role,
              ...(p.by.run === undefined ? {} : { run: p.by.run }),
              proposed_at: p.proposed_at,
            };
      },
      proposePlugin: (ask) =>
        proposePlugin(base, {
          ...ask,
          by: {
            role: "manager",
            ...(input.session === undefined ? {} : { session: input.session }),
          },
        }),
    };
  }

  async function serveManagerNode(): Promise<void> {
    const environment = env.environment ?? process.env;
    const base = resolveBase(environment);
    const place = sessionPlace(managerPlaceInput(base));
    const { createManagerNodeServer, managerTestSleepFrom } = await import("./manager-node-server");
    const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
    let own: ReturnType<typeof findOwnManagerSession> | undefined;
    const refusal = (): string | undefined => {
      // Found once it is found; checked alive at every call: an engine that outlives its holder gets nothing.
      if (own === undefined || !own.ok) own = findOwnManagerSession(place);
      if (!own.ok) return own.reason;
      return holderAlive(own.session.holder) ? undefined : holderGone(own.session.id).message;
    };
    // Finds the session this server serves, for the records of its calls.
    refusal();
    // A stdio server lives as long as its session: the connectors it found at start are the ones it lists.
    const { connectorsNow: _, ...shared } = await managerNodeDeps({
      base,
      environment,
      ...(own?.ok ? { session: own.session.id } : {}),
    });
    const testSleepS = managerTestSleepFrom(process.env);
    const server = createManagerNodeServer({
      ...shared,
      ...(testSleepS === undefined ? {} : { testSleepS }),
      refusal,
      session: () => (own?.ok ? own.session.id : undefined),
      // The holder above this server keeps the card in its feed; it is reached on its socket, as `kodel agent` does.
      showCard: async (card) => {
        const why = refusal();
        if (why !== undefined || own === undefined || !own.ok) {
          throw new Error(why ?? "no manager session is found");
        }
        const sessions = pipesAdapter({
          root: managerPlaceInput(base).root,
          environment,
          launcher: env.sessionLauncher ?? {
            exec: process.execPath,
            args: [process.argv[1] ?? "kodel"],
          },
        });
        await sessions.showCard(own.session.id, card);
      },
    });
    await server.connect(new StdioServerTransport());
    await new Promise<void>((resolve) => {
      server.server.onclose = resolve;
      process.stdin.once("end", resolve);
      process.stdin.once("close", resolve);
    });
  }

  program
    .command("mcp")
    .description("Serve the pipeline tools to a coding agent over stdio")
    .option(
      "--no-decisions",
      "serve no decision tool and show no dialog, whatever the project config says (a background agent's server)",
    )
    .option(
      "--no-wait-hint",
      "never offer the agent `kodel wait`: its turn ends at a wait (a background agent's server)",
    )
    .option(
      "--wait-command <text>",
      "the command the answers offer in place of `kodel wait <run>`, with {run} for the run id (the server of a background agent that stays alive at a wait)",
    )
    .option(
      "--host-drives",
      "the host drives this server's agent one step at a time: a completion ends its turn (the server of a background agent the node drives)",
    )
    .option(
      "--decide-in-window",
      "the person decides the gates in the window: the answers point the agent at the gate's buttons, not a command (the server of a worker: sdk agent)",
    )
    .option(
      "--manual-session",
      "the server of a session a person started by hand, with no run (the Worker mode): its agent is offered to create or link a task (agent_hints.suggest_task)",
    )
    .option(
      "--session-task <key>",
      "with --manual-session: the task the session was started on; its agent is told the key and offered nothing",
    )
    .option(
      "--run <id>",
      "the run this server's agent works: the connectors its pipeline's steps ask for are served, each call checked against the step being worked (docs/connectors.md)",
    )
    .option(
      "--monitor-command <text>",
      "how a manager's instructions spell the monitor, without its flags, in place of this build's own command line (where `kodel` on the PATH is the build to run)",
    )
    .option(
      "--role <role>",
      "serve the tools of one role: worker (works a run), manager (looks after the runs for the person) or plugin-dev (with --plugin: develops a plugin on the node); without it, every tool",
    )
    .option(
      "--read-only",
      "serve only the tools that write nothing, on top of the role and the mcp.roles block of the config",
    )
    .option(
      "--node",
      "serve the manager tools of every project of the node's registry (with --role manager --session-required): the server of a manager session",
    )
    .option(
      "--session-required",
      "with --node: serve only while the holder of the manager session above this process is alive",
    )
    .option(
      "--plugin <id>",
      "with --role plugin-dev: the plugin developed on the node whose session this server serves (docs/plugins.md)",
    )
    .action(async (opts: McpFlags) => {
      if (opts.role === "plugin-dev" || opts.plugin !== undefined) {
        if (opts.role !== "plugin-dev" || opts.plugin === undefined) {
          throw new UserError("--role plugin-dev needs --plugin <id>, and --plugin needs it");
        }
        await servePluginDev(opts.plugin);
        return;
      }
      if (opts.node === true || opts.sessionRequired === true) {
        if (opts.node !== true || opts.sessionRequired !== true || opts.role !== "manager") {
          throw new UserError("--node needs --role manager and --session-required, all three");
        }
        if (opts.readOnly === true) throw new UserError("--node cannot be --read-only");
        await serveManagerNode();
        return;
      }
      if (opts.sessionTask !== undefined && opts.manualSession !== true) {
        throw new UserError("--session-task needs --manual-session");
      }
      // The key is quoted in the instructions: only the characters a task key has.
      if (
        opts.sessionTask !== undefined &&
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(opts.sessionTask)
      ) {
        throw new UserError("--session-task needs a task key (letters, digits, - _ . :)");
      }
      // Before anything is served: a command without the run in it would watch nothing.
      if (opts.waitCommand !== undefined && !opts.waitCommand.includes("{run}")) {
        throw new UserError("--wait-command needs {run} where the run id goes");
      }
      const spelled = opts.monitorCommand?.trim();
      if (spelled === "" || (spelled !== undefined && /[\r\n`]/.test(spelled))) {
        throw new UserError(
          "--monitor-command needs the command on one line, without a backquote: the instructions quote it",
        );
      }
      // 5M9D: the start command is judged before anything is served, so a wrong one never leaves an
      // agent with a server that serves more, or other, tools than the person asked for.
      const underEngine = (env.environment ?? process.env).KODEL_ENGINE !== undefined;
      if (opts.role !== undefined && opts.role !== "worker" && opts.role !== "manager") {
        throw new UserError(`--role is worker or manager, not "${plain(opts.role)}"`);
      }
      const readOnly = opts.readOnly === true;
      if (underEngine && opts.role === "manager") {
        throw new UserError(
          "--role manager does not start from a command the engine runs (KODEL_ENGINE is set): connect a manager from an agent started outside kodel",
        );
      }
      // Every child of a session carries the engine's mark: there a server with no role is a worker.
      const role: ServerRole | undefined = opts.role ?? (underEngine ? "worker" : undefined);
      if (role === "worker" && readOnly) {
        throw new UserError(
          underEngine && opts.role === undefined
            ? "--read-only does not start from a command the engine runs (KODEL_ENGINE is set): the server is a worker there, and a run is worked with tools that write"
            : "--role worker cannot be --read-only: a run is worked with tools that write",
        );
      }
      const toolSet = toolSetFor(role, readOnly);
      // T-42: inside the process group of a live host session's child (an engine step), this server
      // would be a second Kodel client of the person, so it serves nothing. A group that cannot be
      // read fails open.
      const guard = insideHostSession(env.environment ?? process.env);
      if (guard.inside) {
        const why = `inside engine step session ${guard.session ?? "?"}`;
        env.err(`kodel: serving no tools ${why}\n`);
        await serveNoTools(pkg.version, why);
        return;
      }
      // A config that cannot be used for the tasks must not take the pipelines down with it: the
      // server starts without the task tools and says why on stderr (stdout is the protocol).
      let resolved: ProjectRoot;
      try {
        resolved = await project();
      } catch (error) {
        // Outside a project the server still starts: the agent gets the reason from every tool,
        // which is better than a server that is "not connected" and says nothing.
        if (error instanceof KodelError && error.code === "NO_PROJECT") {
          env.err(`kodel: ${plain(error.message)}\n`);
          // The role and `--read-only` hold here too: there is no config, so nothing else narrows.
          await serveStdio(noProjectHost(error), pkg.version, undefined, undefined, {
            ...(role === undefined ? {} : { role }),
            readOnly,
            only: toolSet({}),
            manager: noProjectManager(error),
          });
          return;
        }
        throw error;
      }
      // Not caught: an `mcp` block that cannot be used stops the server (non-zero exit, the reason on
      // stderr) instead of serving more than the person wrote. A problem in another block is not read here.
      const parts = await projectMcp(resolved, {
        role,
        readOnly,
        decisions: opts.decisions !== false,
        waitHint: opts.waitHint !== false,
        ...(opts.waitCommand === undefined ? {} : { waitCommand: opts.waitCommand }),
        ...(opts.hostDrives === true ? { hostDrives: true } : {}),
        ...(opts.decideInWindow === true ? { decideInWindow: true } : {}),
        ...(opts.manualSession === true ? { manualSession: true } : {}),
        ...(opts.sessionTask === undefined ? {} : { sessionTask: opts.sessionTask }),
        monitor: true,
        ...(spelled === undefined ? {} : { monitorCommand: spelled }),
        toolSet,
      });
      // TASK-YX58: a worker's server serves the connectors of its run, or those granted to a session with no run.
      const connectors =
        role === "worker" && !readOnly && (opts.run !== undefined || opts.manualSession === true)
          ? await serverConnectors(resolved, parts.host, opts.run)
          : undefined;
      await serveStdio(parts.host, pkg.version, parts.tasks, parts.runLink, {
        ...parts.options,
        ...(connectors === undefined ? {} : { connectors }),
      });
    });

  program
    .command("init")
    .description("Set the project up for your coding agents: MCP server, skills, config")
    .option(
      "--agent <list>",
      "agents to set up, comma-separated: claude-code, codex, opencode, all",
    )
    .option("-y, --yes", "ask nothing: use the flags and the agents found here")
    .option(
      "--storage <mode>",
      "where the history is kept: home (~/.kodel/projects/<id>, the default; written into a new config) or project (.kodel)",
    )
    .option(
      "--server-command <command>",
      'how the agent starts kodel, without a subcommand: init adds "mcp" for the server and "hook <agent>" for the hooks',
      "kodel",
    )
    .option("--hooks", "register the hooks without asking (they are on by default)")
    .option("--no-hooks", "do not register the hooks that let Kodel see your agent sessions")
    .option("--force", "replace skills that were edited or that kodel did not write")
    .option("--dry-run", "show what would change without writing")
    .action(
      async (opts: {
        agent?: string;
        yes?: boolean;
        storage?: string;
        serverCommand: string;
        hooks?: boolean;
        force?: boolean;
        dryRun?: boolean;
      }) => {
        if (opts.storage !== undefined && opts.storage !== "home" && opts.storage !== "project") {
          throw new UserError(`--storage is "home" or "project", not "${plain(opts.storage)}"`);
        }
        try {
          await runInit(
            {
              // init makes a project, so it never looks for one: the folder given, or this one.
              root: program.opts<{ root?: string }>().root ?? env.cwd,
              agents: opts.agent
                ?.split(",")
                .map((id) => id.trim())
                .filter(Boolean),
              yes: opts.yes ?? false,
              ...(opts.storage === undefined ? {} : { storage: opts.storage }),
              serverCommand: opts.serverCommand,
              hooks: opts.hooks,
              force: opts.force ?? false,
              dryRun: opts.dryRun ?? false,
            },
            {
              out: env.out,
              interactive: env.interactive,
              select: env.select,
              confirm: env.confirm,
              environment: env.environment ?? {},
            },
          );
        } catch (error) {
          if (error instanceof InitError) throw new UserError(error.message);
          throw error;
        }
      },
    );

  program
    .command("hook <agent>")
    .description(
      "Called by a coding agent on its events (reads the event on stdin; always exits 0)",
    )
    .action(async (agent: string) => {
      // Never fails and prints nothing unless a handler means it: see `hooks/run.ts`.
      const input = env.readStdin ? await env.readStdin().catch(() => "") : "";
      const out = await runHook(agent, {
        text: input,
        tooLarge: Buffer.byteLength(input) > MAX_PAYLOAD_BYTES,
      });
      if (out !== "") env.out(out);
    });

  program
    .command("status [run]")
    .description("List the runs, or show one")
    .option("--json", "print the run list as JSON")
    .option("--no-headers", "do not print the header row of the run list")
    .action(async (runId: string | undefined, opts: { json?: boolean; headers?: boolean }) => {
      const place = await storagePlace();
      const h = await host();
      if (!runId) {
        const runs = await h.runSummaries();
        // Only in `home` mode the history may hold runs of another clone of the project, and runs
        // that have no recorded hash (moved here); the default mode prints what it always printed.
        const home = place.mode === "home";
        const foreign = new Map<string, string>();
        let unhashed = 0;
        if (home) {
          for (const { meta } of runs) {
            // Whose a run is needs only its record; whether it has a hash needs the run opened, which
            // only the table has a use for.
            const root = h.foreignRootOf(meta);
            if (root !== undefined) foreign.set(meta.runId, root);
            if (opts.json || opts.headers === false) continue;
            const opened = await h.open(meta.runId).catch(() => undefined);
            if ((await opened?.integrityStatus().catch(() => undefined)) === "unknown") unhashed++;
          }
        }
        if (opts.json) {
          const list = runs.map(({ meta, state, unreadable }) => ({
            runId: meta.runId,
            pipeline: meta.pipeline,
            status: state?.status ?? unreadableStatus(unreadable),
            slug: slugOf(meta, state),
            task: meta.task,
            ...(state?.workdir === undefined ? {} : { workdir: state.workdir }),
            // Every visit and every pause: a run with a fork has several of each.
            active: (state?.active ?? []).map((v) => ({
              node: v.node,
              attempt: v.attempt,
              phase: v.phase,
              ...(v.fork === undefined ? {} : { branch: v.fork.branch }),
            })),
            pauses: (state?.pauses ?? []).map((p) => ({
              reason: p.reason,
              node: p.node,
              ...(p.fork === undefined ? {} : { branch: p.fork.branch }),
            })),
            ...(state !== undefined && failedBranches(state) ? { failed_branches: true } : {}),
            ...(foreign.has(meta.runId) ? { foreign: foreign.get(meta.runId) } : {}),
          }));
          env.out(`${JSON.stringify(list, null, 2)}\n`);
          return;
        }
        // Notes before the table: a script that asks for no headers parses only the table.
        const notes = home && opts.headers !== false;
        // A project that keeps its history in `.kodel` on a machine that keeps some under `~/.kodel`:
        // say which of the two this command reads, so a branch that dropped the keys is seen.
        if (!home && opts.headers !== false && !opts.json && (await homeTreeInUse())) {
          env.out(
            "storage: project (this project keeps its history in .kodel; history kept under ~/.kodel is not read)\n",
          );
        }
        if (notes && unhashed > 0) {
          env.out(
            `${unhashed} run${unhashed === 1 ? " has" : "s have"} no recorded hash here: ${unhashed === 1 ? "it is" : "they are"} trusted as found on first use\n`,
          );
        }
        if (runs.length === 0) env.out("no runs yet\n");
        const rows: string[][] = [];
        const agents = runs.length === 0 ? undefined : await runAgents().catch(() => undefined);
        for (const { meta, state, unreadable } of runs) {
          // Only a run that works somewhere other than the root says where.
          const where = state?.workdir === undefined ? "-" : plain(state.workdir);
          const open =
            state?.status === "running" || state?.status === "paused"
              ? await h.open(meta.runId).catch(() => undefined)
              : undefined;
          const pending = open && (await open.pendingChange().catch(() => undefined));
          const other = foreign.get(meta.runId);
          const note = `${pending ? "  [pipeline change waiting]" : ""}${other === undefined ? "" : `  [foreign: made by ${plain(other)}]`}`;
          rows.push([
            plain(meta.runId),
            plain(meta.pipeline),
            `${describeRun(state, unreadable)}${note}`,
            plain(agents?.get(meta.runId) ?? (agents === undefined ? "?" : "-")),
            where,
            plain(slugOf(meta, state)),
            plain(meta.task),
          ]);
        }
        const header = ["RUN", "PIPELINE", "STATUS", "AGENT", "WORKDIR", "SLUG", "TASK"];
        if (rows.length > 0) {
          for (const line of formatTable(header, rows, opts.headers !== false))
            env.out(`${line}\n`);
        }
        return;
      }
      const run = await openRun(h, runId);
      const state = await run.state();
      env.out(
        `run:       ${plain(state.runId)}\nslug:      ${plain(state.slug ?? runSlug(undefined, state.task))}\ntask:      ${plain(state.task)}\nstatus:    ${describeRun(state)}\n`,
      );
      // A state that is not as kodel left it is said below (integrity); the place is not guessed.
      const where = await run.location().catch(() => undefined);
      if (where) env.out(`workdir:   ${plain(where.path)}\n`);
      if (where?.branch) env.out(`branch:    ${plain(where.branch)}\n`);
      if (state.taskKey !== undefined) env.out(`tracker:   ${plain(state.taskKey)}\n`);
      const owner = await run.foreignRoot().catch(() => undefined);
      if (owner !== undefined) {
        env.out(
          `owner:     ${plain(owner)} (another checkout of this project; it is not continued here)\n`,
        );
      }
      env.out(`integrity: ${await run.integrityStatus()}\n`);
      env.out(`seal:      ${await run.sealStatusSettled()}\n`);
      env.out(`trail:     ${state.trail.map(plain).join(" > ")}\n`);
      for (const visit of describeVisits(state)) env.out(`active:    ${visit}\n`);
      for (const pause of describePauses(state)) env.out(`paused:    ${pause}\n`);
      if (failedBranches(state)) {
        env.out("branches:  a join was entered after branches of a fork had failed\n");
      }
      const pending = await pendingLine(run);
      if (pending) env.out(`pipeline:  ${pending}\n`);
      // A decision the agent made on the person's instruction is not one the person made: say so here.
      const report = await run.report().catch(() => undefined);
      for (const made of report?.agent_decisions ?? []) {
        const what =
          made.what === "gate"
            ? `gate ${plain(made.node ?? "?")} ${plain(made.decision ?? "")}`
            : made.what === "cancel"
              ? "run canceled"
              : "change of the pipeline accepted";
        env.out(`by agent:  ${what} (told: "${plain(made.instruction).slice(0, 120)}")\n`);
      }
      // A background worker that `kodel serve` saw gone (`worker_note`): the run waits for any agent.
      for (const gone of report?.workers_gone ?? []) {
        const open = state.status === "running" || state.status === "paused";
        env.out(`worker:    ${workerGoneLine(gone, plain, open)}\n`);
      }
      // Read-only: looking at a run must not restart its work or write anything. A state that
      // cannot be read as a step (it names a node that is not there) is said to be unreadable
      // rather than ending the command, since this is the command one uses to find out what is wrong.
      try {
        const next = await run.inspect();
        if ("waiting" in next) {
          env.out(`waiting:   ${plain(next.waiting.node_slug)} (${next.waiting.reason})\n`);
        }
        // The other decisions a person has to make: every gate and pause of a fork is named.
        const also =
          "waiting" in next
            ? next.waiting.also_waiting
            : "node" in next
              ? next.node.also_waiting
              : "running" in next
                ? next.running.also_waiting
                : undefined;
        for (const other of also ?? []) {
          env.out(`waiting:   ${plain(other.node_slug)} (${other.reason})\n`);
        }
        // A doomed fork is still worked: say why the run cannot end well and what it still waits for.
        // Only that part of the agent's note: the rest of it (the offer of `kodel wait`) is not for a person.
        const note = deadBranchNote(state.forks);
        if (note !== undefined) {
          env.out(`note:      ${plain(note)}\n`);
          const open =
            "node" in next
              ? (next.node.steps ?? [next.node]).map((s) => s.slug)
              : "running" in next
                ? next.running.active.map((a) => a.node_slug)
                : [];
          const decisions = [...("waiting" in next ? [next.waiting] : []), ...(also ?? [])].map(
            (w) => `${plain(w.node_slug)} (${w.reason})`,
          );
          const all = [...open.map(plain), ...decisions];
          if (all.length > 0) env.out(`waits for: ${all.join(", ")}\n`);
        }
      } catch {
        env.out("next:      cannot be worked out from this state (it is not readable as a run)\n");
      }
    });

  program
    .command("tui")
    .description("Open the terminal UI: the runs of this project, and what waits for you")
    .option("--demo", "show sample runs instead of this project's")
    .option("--mouse", "start with the mouse on (the m key turns it on and off)")
    .action(async (opts: { demo?: boolean; mouse?: boolean }) => {
      requireHuman();
      const { runTui } = await import("./tui/run");
      if (opts.demo) {
        const {
          demoAddComment,
          demoDeleteComment,
          demoDiff,
          demoGateDetail,
          demoRunningDetail,
          demoSessions,
        } = await import("./tui/demo");
        // One start time for the whole run, so the sample waits keep their identity and only age.
        const base = Date.now();
        const { decisionOptions } = await import("./tui/decide");
        await runTui(process.stdin, process.stdout, async () => demoSessions(base), "demo", {
          mouse: opts.mouse === true,
          ...decisionOptions("demo", undefined),
          loadDetail: async (runId) =>
            demoGateDetail(runId, base) ?? demoRunningDetail(runId, base),
          loadDiff: (_runId, path) => demoDiff(path),
          addComment: (runId, _node, _attempt, comment) => demoAddComment(runId, comment),
          deleteComment: (runId, _node, _attempt, index) => demoDeleteComment(runId, index),
          loadStats: async (pipeline) => (await import("./tui/demo-stats")).demoStats(pipeline),
          ...(await import("./tui/tasks-open")).tuiTaskOptions("demo", base),
        });
        return;
      }
      const { loadSessions } = await import("./tui/load");
      const { addComment, loadDiff, loadRunDetail, removeComment } = await import("./tui/gate");
      const { createStatsLoader } = await import("./tui/stats-load");
      const { createDecisionTools, decisionOptions } = await import("./tui/decide");
      const { openTasksForTui, tuiTaskOptions } = await import("./tui/tasks-open");
      const { createWorkerOptions } = await import("./tui/worker-start");
      const { createOpenWorker } = await import("./tui/worker-open");
      const { cancelOptions } = await import("./tui/cancel-flow");
      const h = await host();
      const { root, dataDir } = await project();
      const tasks = await openTasksForTui(dataDir, undefined, env.environment ?? process.env);
      const loadStats = createStatsLoader(h, hashSource);
      const tools = createDecisionTools(h, { hardStop: () => stopAndWait(h) });
      // The background agents (`s`): the records live where `kodel agent` keeps them, and the worker's
      // own server is this very build.
      const launcher = await openWorkerLauncher();
      const config = await loadConfig(dataDir).catch(() => undefined);
      const dialog = config?.decisions.dialog ?? false;
      const worktreesDir =
        config === undefined
          ? undefined
          : await worktreesDirOf({
              root,
              config: config.worktree,
              env: env.environment ?? process.env,
            });
      const place = servePlace({ base: resolveBase(env.environment ?? process.env), root });
      await runTui(process.stdin, process.stdout, () => loadSessions(h, Date.now()), "project", {
        mouse: opts.mouse === true,
        ...decisionOptions("project", tools),
        loadDetail: (runId, pick) => loadRunDetail(h, runId, Date.now(), pick),
        loadDiff: (runId, path) => loadDiff(h, runId, path),
        addComment: (runId, node, attempt, comment) => addComment(h, runId, node, attempt, comment),
        deleteComment: (runId, node, attempt, index) =>
          removeComment(h, runId, node, attempt, index),
        loadStats: (pipeline) => loadStats(pipeline),
        ...tuiTaskOptions(tasks),
        ...createWorkerOptions({
          host: h,
          tasks,
          launcher,
          dialog,
          root,
          version: pkg.version,
          // Read at each start: an edit of the limits applies to the next one.
          serve: main.manualServe,
          ...(worktreesDir === undefined ? {} : { worktreesDir }),
        }),
        // `x`: the very cancel of `kodel run cancel`.
        ...cancelOptions(cancelPorts),
        serve: () => readServeStatus(place, Date.now()),
        // `o`: the terminal of a run's agent, through `kodel agent attach` of this very build.
        openWorker: createOpenWorker({
          launcher,
          platform: env.platform ?? process.platform,
          bun: process.versions.bun !== undefined,
          self: env.sessionLauncher ?? {
            exec: process.execPath,
            args: [process.argv[1] ?? "kodel"],
          },
          root,
          environment: env.environment ?? process.env,
        }),
      });
    });

  // D-10: `kodel serve` and `kodel web` are replaced by the node; they start nothing and name it.
  program
    .command("serve")
    .description("Replaced by kodel daemon: says what to run instead and starts nothing")
    .allowUnknownOption()
    .allowExcessArguments()
    .option("--status", "replaced by kodel daemon status --project <id>")
    .action(async (opts: { status?: boolean }) => {
      env.err(
        opts.status
          ? "kodel: kodel serve was replaced by kodel daemon: its status is kodel daemon status --project <id> (kodel project ls lists the ids)\n"
          : "kodel: kodel serve was replaced by kodel daemon: run `kodel project add` here once, then `kodel daemon run` (status: kodel daemon status)\n",
      );
      exitCode = NODE_EXIT_REFUSED;
    });

  const web = program
    .command("web")
    .description(
      "Replaced by kodel daemon (which serves the web UI); pair, devices, revoke and token are here as before",
    )
    .allowUnknownOption()
    .allowExcessArguments()
    .option(
      "--url <address>",
      "the address the UI is opened at from outside, for the pairing code (kodel web pair)",
    )
    .action(async () => {
      env.err(
        "kodel: kodel web was replaced by kodel daemon: run `kodel project add` here once, then `kodel daemon run` (with --ask, --mcp, --port as before); kodel web pair|devices|revoke|token work as before\n",
      );
      exitCode = NODE_EXIT_REFUSED;
    });

  /** The scope of a registered project: its root is the registry's, never the command's folder. */
  const scopeOfEntry = (entry: Pick<RegistryEntry, "id" | "path">) =>
    scopeOf(
      () => findProjectRoot(entry.path, { explicit: entry.path, env: env.environment ?? {} }),
      entry.id,
    );

  /** The registered projects as the readiness check opens them (`node/readiness.ts`): the facts `agent doctor` reads. */
  const readinessProjects = async (
    base: string,
  ): Promise<import("./node/readiness").ReadinessProject[]> =>
    (await readRegistry(base)).projects.map((entry) => ({
      id: entry.id,
      open: async () => {
        const scope = scopeOfEntry(entry);
        const { root, dataDir } = await scope.project();
        const config = await loadConfig(dataDir);
        const worktreesDir = await worktreesDirOf({
          root,
          config: config.worktree,
          env: env.environment ?? process.env,
        });
        return {
          root,
          worktreesDir,
          preflight: async () => {
            const launcher = await scope.openWorkerLauncher();
            const found = await (await scope.host()).list();
            const problem = firstProblem(found.problems);
            return await launcher.preflight({
              dialog: config.decisions.dialog,
              taskLink: false,
              noTask: true,
              pipelines: found.pipelines.length,
              ...(problem === undefined ? {} : { pipelineProblem: problem }),
              worktreesDir,
              unattended: true,
            });
          },
        };
      },
    }));

  const daemon = program
    .command("daemon")
    .description(
      "The one kodel process of this user: it serves every registered project (the serve work, the web UI, the API, MCP with --mcp)",
    );

  daemon
    .command("run")
    .description(
      "Run the node until stopped: the serve work of each registered project whose serve is on, and the web UI and API of all of them",
    )
    .option("--port <port>", "the port to listen on", "4317")
    .option(
      "--host <address>",
      "the address to listen on (0.0.0.0 for every one, as Tailscale needs)",
      "127.0.0.1",
    )
    .option(
      "--url <address>",
      "the address the UI is opened at from outside (a TLS proxy, Tailscale Serve); it goes in the pairing code",
    )
    .option(
      "--ask",
      "let paired devices ask questions about a run to a read-only copy of its Claude Code session, in every project",
    )
    .option(
      "--mcp",
      "turn MCP access on (the node's manager at /v1/node/mcp, for clients with a token) until it is switched in the window",
    )
    .option("--demo", "serve sample runs on the page; reads and writes no registry and no record")
    .option(
      "--self-update <channel>",
      "let a paired device update this node's kodel from npm (alpha, beta or stable); only under a service manager that starts it again after exit 75",
    )
    .action(
      async (opts: {
        port: string;
        host: string;
        url?: string;
        ask?: boolean;
        mcp?: boolean;
        demo?: boolean;
        selfUpdate?: string;
      }) => {
        const environment = env.environment ?? process.env;
        const platform = (env.platform ?? process.platform) as NodeJS.Platform;
        const refuse = (message: string) => {
          env.err(`kodel: ${plain(message)}\n`);
          exitCode = NODE_EXIT_REFUSED;
        };
        // An agent cannot start a node of its own (Principle 6): the mark and the session say so.
        if (environment.KODEL_ENGINE !== undefined) {
          return refuse(
            "kodel daemon is for a person or a service manager; it will not run from a command the engine runs (KODEL_ENGINE is set)",
          );
        }
        if (env.insideSession?.() === "inside") return refuse(INSIDE_SESSION_REFUSAL);
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port < 0 || port > 65_535) {
          return refuse(`--port must be a port number (got ${opts.port})`);
        }
        if (opts.mcp === true && opts.demo === true) {
          return refuse("--mcp serves the projects' runs; it does not go with --demo");
        }
        const { isNodeChannel } = await import("./node/self-update");
        const selfUpdateChannel = opts.selfUpdate;
        if (selfUpdateChannel !== undefined) {
          if (!isNodeChannel(selfUpdateChannel)) {
            return refuse(`--self-update takes alpha, beta or stable (got ${selfUpdateChannel})`);
          }
          if (opts.demo === true) return refuse("--self-update does not go with --demo");
        }
        let base: string;
        try {
          base = resolveBase(environment);
        } catch (error) {
          return refuse(error instanceof Error ? error.message : String(error));
        }
        const { startNodeWeb, demoNodeSource, adminOnceReady } = await import("./web/node-web");
        const io = { out: env.out, err: env.err, interactive: env.interactive };
        const listen = {
          base,
          host: opts.host,
          port,
          ...(opts.url === undefined ? {} : { url: opts.url }),
          mcp: opts.mcp === true,
          interactive: env.interactive,
        };
        if (opts.demo === true) {
          // Sample runs only: no registry, no node record, no serve record is read or written.
          const signal = env.serveSignal ?? stopSignal();
          let started: Awaited<ReturnType<typeof startNodeWeb>>;
          try {
            started = await startNodeWeb(io, {
              ...listen,
              source: await demoNodeSource(Date.now()),
            });
          } catch (error) {
            return refuse(error instanceof Error ? error.message : String(error));
          }
          await new Promise<void>((done) =>
            signal.aborted
              ? done()
              : signal.addEventListener("abort", () => done(), { once: true }),
          );
          await started.close(NODE_DRAIN_MS);
          return;
        }
        const { runNode } = await import("./daemon-command");
        const { openProjectRuntime } = await import("./node/runtime");
        const webs = new Map<string, import("./web/node-web").NodeWebProject>();
        const auditFile = join(base, "web", "audit.log");
        const audit = (line: string) => {
          const stamped = `${new Date().toISOString()} ${plain(line)}`;
          void mkdir(join(base, "web"), { recursive: true, mode: 0o700 })
            .then(() => appendFile(auditFile, `${stamped}\n`, { mode: 0o600 }))
            .catch(() => undefined);
        };
        const started = Date.now();
        const build = `${BUILD.version}+${BUILD.commit}`;
        let url = "";
        // The host and its executor in this process: the queue shares the executor's places out to the projects,
        // and every start and stop of an agent of a project goes through the executor.
        let maxAgents = DEFAULT_MAX_AGENTS;
        const queue = new HostQueue(() => maxAgents);
        const { InProcessExecutor } = await import("./node/executor");
        const { probeEngines } = await import("./engine-probe");
        nodeHost = {
          queue,
          executor: new InProcessExecutor({
            maxAgents: () => maxAgents,
            engines: async () =>
              (await probeEngines({ environment, platform }))
                .filter((engine) => engine.found)
                .map((engine) => engine.name),
            queue,
            // The node owns its background runs and gives their agents one step at a time (decision V13).
            hostDrives: true,
          }),
        };
        exitCode = await runNode({
          queue: {
            queue,
            setMaxAgents: (max) => {
              maxAgents = max;
            },
          },
          base,
          build,
          platform,
          host: opts.host,
          port,
          ...(opts.url === undefined ? {} : { url: opts.url }),
          mcp: opts.mcp === true,
          ask: opts.ask === true,
          ...(selfUpdateChannel === undefined ? {} : { selfUpdate: selfUpdateChannel }),
          out: env.out,
          err: env.err,
          audit,
          ...(env.serveSignal === undefined ? {} : { signal: env.serveSignal }),
          open: (entry, log) =>
            openProjectRuntime({
              entry,
              scope: scopeOfEntry(entry),
              web: (scope) => projectWeb(scope, { base, ask: opts.ask === true }),
              platform,
              environment,
              base,
              launcher: env.sessionLauncher ?? {
                exec: process.execPath,
                args: [process.argv[1] ?? "kodel"],
              },
              version: pkg.version,
              log,
              webs,
              queue,
            }),
          startWeb: async (node) => {
            // The conversations with a manager of the node: built once, with the node. Not on Windows, which has no sessions.
            let managers: import("./manager-service").ManagerService | undefined;
            if (platform !== "win32") {
              const { createNodeManagers } = await import("./manager-engines");
              const { execChild } = await import("./worker-launcher-session");
              const { randomUUID } = await import("node:crypto");
              const self = env.sessionLauncher ?? {
                exec: process.execPath,
                args: [process.argv[1] ?? "kodel"],
              };
              managers = createNodeManagers({
                base,
                environment,
                self,
                sessions: pipesAdapter({
                  root: managerPlaceInput(base).root,
                  environment,
                  launcher: self,
                }),
                registry: () => readRegistry(base),
                exec: execChild,
                uuid: randomUUID,
              });
            }
            // The voice of manager conversations (`docs/voice.md`): the providers the person sets up in the window.
            const { createNodeVoice } = await import("./voice/node-voice");
            const { voiceTalks } = await import("./voice/talks");
            const voice = await createNodeVoice({
              base,
              secretsChanged: async () =>
                (await import("./web/plugins")).refreshWithheldVariables(base, environment),
            });
            const talks = voiceTalks(base, redactText);
            // The plugins developed on the node and the sessions that develop them (TASK-YX58).
            let pluginDev: import("./web/plugin-dev").NodePluginDev | undefined;
            if (platform !== "win32") {
              const { createPluginDevSessions } = await import("./plugin-dev-sessions");
              const { nodePluginDev } = await import("./web/plugin-dev");
              const { execChild } = await import("./worker-launcher-session");
              const { randomUUID } = await import("node:crypto");
              const self = env.sessionLauncher ?? {
                exec: process.execPath,
                args: [process.argv[1] ?? "kodel"],
              };
              pluginDev = nodePluginDev({
                base,
                sessions: createPluginDevSessions({
                  base,
                  environment,
                  self,
                  sessionsOf: (work) => pipesAdapter({ root: work, environment, launcher: self }),
                  exec: execChild,
                  uuid: randomUUID,
                }),
              });
            }
            const { agentsAtWorkOf, createNodeAdmin } = await import("./node/project-admin");
            /** The agents of a project at work, as `kodel agent ls` lists them: a delete of its files waits for none. */
            const agentsAtWork = async (root: string) =>
              platform === "win32"
                ? { names: [], unreadable: 0 }
                : agentsAtWorkOf(
                    await pipesAdapter({
                      root,
                      environment,
                      launcher: env.sessionLauncher ?? {
                        exec: process.execPath,
                        args: [process.argv[1] ?? "kodel"],
                      },
                    }).list(),
                  );
            const { createReadiness } = await import("./node/readiness");
            const { nodePlugins, refreshWithheldVariables } = await import("./web/plugins");
            const { nodeConnectors } = await import("./web/connectors");
            // The node withholds the variables of trusted plugins from every agent it starts (TASK-PC62).
            await refreshWithheldVariables(base, environment);
            const { createGitHubAccount, githubClientId } = await import("./node/github");
            // The node's sign-in to GitHub: its token is redacted like a project's secret from the moment it is kept.
            const github = createGitHubAccount({
              base,
              clientId: async () =>
                githubClientId(environment, await readRegistry(base).catch(() => undefined)),
              changed: () => refreshWithheldVariables(base, environment),
            });
            // A token renewed before it expires is redacted from then on, like the one it replaces.
            (await import("@kodel-ai/local")).onGitHubTokenRenewed(() =>
              refreshWithheldVariables(base, environment),
            );
            let selfUpdate: import("./node/self-update").SelfUpdate | undefined;
            if (selfUpdateChannel !== undefined && isNodeChannel(selfUpdateChannel)) {
              const { createSelfUpdate } = await import("./node/self-update");
              selfUpdate = createSelfUpdate({
                channel: selfUpdateChannel,
                current: BUILD.version,
                program: process.argv[1],
                fetch: globalThis.fetch,
                now: Date.now,
              });
            }
            const opened = await startNodeWeb(io, {
              ...listen,
              ...(selfUpdate === undefined ? {} : { selfUpdate }),
              // The node's record is held by now, so no other node is judging this socket; not on Windows.
              ...(platform === "win32" ? {} : { localSignIn: { platform } }),
              admin: adminOnceReady(
                createNodeAdmin({ base, platform, environment, github, agentsAtWork }),
                () => node() !== undefined,
              ),
              readiness: createReadiness({
                platform,
                environment,
                projects: () => readinessProjects(base),
                voice: async () => {
                  const r = await voice.settings();
                  const { voiceReadiness } = await import("./voice/node-voice");
                  return voiceReadiness(r.ok ? r.settings : undefined);
                },
              }),
              plugins: nodePlugins({
                base,
                env: environment,
                rootOf: async (id) =>
                  (await readRegistry(base).catch(() => undefined))?.projects.find(
                    (p) => p.id === id,
                  )?.path,
              }),
              voice,
              talks,
              connectors: nodeConnectors({
                base,
                env: environment,
                rootOf: async (id) =>
                  (await readRegistry(base).catch(() => undefined))?.projects.find(
                    (p) => p.id === id,
                  )?.path,
                secretsChanged: () => refreshWithheldVariables(base, environment),
              }),
              // MCP access (`/v1/node/mcp`): the node's manager for a client with a token, as far as the token allows.
              managerMcp: (() => {
                type Shared = Awaited<ReturnType<typeof managerNodeDeps>>;
                let shared: Promise<Shared> | undefined;
                const deps = (): Promise<Shared> =>
                  (shared ??= managerNodeDeps({ base, environment }).catch((error: unknown) => {
                    shared = undefined;
                    throw error;
                  }));
                return {
                  serverFor: async (token) => {
                    const { createManagerNodeServer } = await import("./manager-node-server");
                    const { connectorsNow, ...shared } = await deps();
                    // A connector granted or taken away since the node started is listed as it is now.
                    const connectors = (await connectorsNow?.()) ?? shared.connectors;
                    return createManagerNodeServer({
                      ...shared,
                      ...(connectors === undefined ? {} : { connectors }),
                      // The token is the right to call; there is no holder to be alive.
                      refusal: () => undefined,
                      token,
                    });
                  },
                  catalog: async () => {
                    const { MANAGER_NODE_TOOL_NAMES, rightOfTool } = await import(
                      "./manager-node-server"
                    );
                    const shared = await deps();
                    const connectorTools =
                      (await shared.connectorsNow?.())?.tools ?? shared.connectors?.tools ?? [];
                    return {
                      tools: [
                        ...MANAGER_NODE_TOOL_NAMES.flatMap((name) => {
                          const right = rightOfTool(name);
                          return right === undefined ? [] : [{ name, right }];
                        }),
                        ...connectorTools.map((tool) => ({
                          name: tool.name,
                          right: connectorRight(tool.connector),
                        })),
                      ],
                      connectors: [...new Set(connectorTools.map((tool) => tool.connector))].sort(),
                    };
                  },
                };
              })(),
              autostart: async (input) => {
                const paused = await setAutostartPause(base, input);
                // Held at once, by a cycle already going too: the next look would read it up to 5 s later.
                node()?.notePause({
                  ...(input.project === undefined ? {} : { project: input.project }),
                  ...(paused === undefined ? {} : { paused }),
                  at: input.at,
                });
                return paused;
              },
              announceLater: true,
              source: {
                projects: () => node()?.projects() ?? [],
                project: (id) =>
                  node()
                    ?.projects()
                    .some((p) => p.id === id)
                    ? webs.get(id)
                    : undefined,
                node: () => ({
                  pid: process.pid,
                  started,
                  build,
                  url,
                  mcp: opts.mcp === true,
                  ask: opts.ask === true,
                  ...(selfUpdate === undefined
                    ? {}
                    : { self_update: { channel: selfUpdate.channel } }),
                  ...(() => {
                    const shown = managers === undefined ? undefined : voice.summary();
                    return shown === undefined ? {} : { voice: shown };
                  })(),
                }),
                managers: () => managers,
                voice: () => voice,
                talks: () => talks,
                pluginDev: () => pluginDev,
                // The add and the remove are refused until the node is made (`adminOnceReady`).
                settle: (id, want) =>
                  node()?.settle(id, want) ??
                  Promise.resolve(want === "open" ? "opening" : "removing"),
              },
            });
            url = opened.url;
            return opened;
          },
        });
      },
    );

  daemon
    .command("status")
    .description(
      "Say whether the node runs and how each registered project stands; reads its record, needs no login and no network",
    )
    .option("--project <id>", "also the serve limits, start rules and queues of this project")
    .option(
      "--json",
      "one JSON object: the version, whether the node runs, its socket, address, port and self-update channel, the projects",
    )
    .action(async (opts: { project?: string; json?: boolean }) => {
      const base = resolveBase(env.environment ?? process.env);
      const platform = (env.platform ?? process.platform) as NodeJS.Platform;
      if (opts.json === true) {
        if (opts.project !== undefined) {
          throw new UserError(
            "--json does not go with --project: kodel daemon status --json lists every project",
          );
        }
        const { printNodeStatusJson } = await import("./daemon-command");
        await printNodeStatusJson({ base, platform, version: pkg.version, out: env.out });
        return;
      }
      const { printNodeStatus } = await import("./daemon-command");
      await printNodeStatus({
        base,
        platform,
        now: Date.now(),
        out: env.out,
        ...(opts.project === undefined ? {} : { project: opts.project }),
        printProject: async (entry) => {
          const scope = scopeOfEntry(entry);
          const { root, dataDir } = await scope.project();
          const { printServeStatus } = await import("./serve-command");
          await printServeStatus({
            root,
            dataDir,
            host: await scope.host(),
            launcher: await scope.openWorkerLauncher(),
            sessions: async () => {
              const { liveHandSessions } = await import("./host-limits");
              return liveHandSessions(await (await scope.sessionAdapter()).list());
            },
            place: servePlace({ base, root }),
            version: pkg.version,
            out: env.out,
            ...(env.platform === undefined ? {} : { platform: env.platform }),
          });
        },
      });
    });

  daemon
    .command("check")
    .description(
      "Say whether the node can work on its own here: git, the engines installed and signed in, and for each registered project git's access to its repository, the trust of its folder and whether an agent can start; only reads",
    )
    .action(async () => {
      const environment = env.environment ?? process.env;
      const platform = (env.platform ?? process.platform) as NodeJS.Platform;
      const base = resolveBase(environment);
      const { checkReadiness } = await import("./node/readiness");
      const { readinessLines } = await import("./node/server-unit");
      const readiness = await checkReadiness({
        platform,
        environment,
        projects: () => readinessProjects(base),
      });
      const colour = env.outIsTerminal === true && (environment.NO_COLOR ?? "") === "";
      for (const line of readinessLines(readiness, colour)) env.out(`${line}\n`);
      if (!readiness.ready) exitCode = 1;
    });

  daemon
    .command("unit")
    .description(
      "Print a systemd unit that runs the node on this machine (a server); writes nothing: put it in place yourself",
    )
    .option(
      "--system",
      "a unit of the machine's systemd, run as --user, instead of your own (systemctl --user)",
    )
    .option("--user <name>", "the account a --system unit runs as (you by default)")
    .option("--port <port>", "the port the node listens on", "4317")
    .option(
      "--host <address>",
      "the address it listens on (a Tailscale address, or 127.0.0.1 behind a proxy)",
    )
    .option(
      "--url <address>",
      "the address it is opened at from outside (a TLS proxy, Tailscale Serve)",
    )
    .option("--ask", "pass --ask to kodel daemon run")
    .option("--mcp", "pass --mcp to kodel daemon run")
    .option(
      "--self-update <channel>",
      "pass --self-update <channel> to kodel daemon run: alpha, beta or stable",
    )
    .action(
      async (opts: {
        system?: boolean;
        user?: string;
        port: string;
        host?: string;
        url?: string;
        ask?: boolean;
        mcp?: boolean;
        selfUpdate?: string;
      }) => {
        const environment = env.environment ?? process.env;
        const platform = (env.platform ?? process.platform) as NodeJS.Platform;
        if (platform !== "linux") {
          throw new UserError(
            "kodel daemon unit prints a systemd unit, which is for Linux; docs/daemon.md has a launchd one for macOS",
          );
        }
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port < 1 || port > 65_535) {
          throw new UserError(`--port must be a port number (got ${opts.port})`);
        }
        if (opts.user !== undefined && opts.system !== true) {
          throw new UserError("--user goes with --system: a unit of your own runs as you");
        }
        if (opts.selfUpdate !== undefined) {
          const { isNodeChannel } = await import("./node/self-update");
          if (!isNodeChannel(opts.selfUpdate)) {
            throw new UserError(
              `--self-update takes alpha, beta or stable (got ${opts.selfUpdate})`,
            );
          }
        }
        const { systemdUnit } = await import("./node/server-unit");
        const { probeEngines } = await import("./engine-probe");
        const { findOnPath } = await import("./worker-launcher-session");
        const { userInfo } = await import("node:os");
        const self = env.sessionLauncher ?? {
          exec: process.execPath,
          args: [resolve(process.argv[1] ?? "kodel")],
        };
        const git = await findOnPath("git", environment);
        const engines = (await probeEngines({ environment, platform }))
          .map((engine) => engine.path)
          .filter((path): path is string => path !== undefined);
        const stateDir = environment.KODEL_STATE_DIR;
        env.out(
          systemdUnit({
            exec: self.exec,
            args: self.args,
            scope: opts.system === true ? "system" : "user",
            ...(opts.system === true ? { user: opts.user ?? userInfo().username } : {}),
            ...(opts.host === undefined ? {} : { host: opts.host }),
            port,
            ...(opts.url === undefined ? {} : { url: opts.url }),
            ...(opts.mcp === true ? { mcp: true } : {}),
            ...(opts.ask === true ? { ask: true } : {}),
            ...(opts.selfUpdate === undefined ? {} : { selfUpdate: opts.selfUpdate }),
            ...(stateDir === undefined || stateDir === "" ? {} : { stateDir: resolve(stateDir) }),
            // The engines first: git's folder (often /usr/bin) may hold an older engine that would hide the one found.
            programs: [...engines, ...(git === undefined ? [] : [git])],
          }),
        );
      },
    );

  daemon
    .command("stop")
    .description("Stop the node of this state base, after a confirmation; the agents go on")
    .action(async () => {
      requireHuman();
      const { stopNode } = await import("./daemon-command");
      await stopNode({
        base: resolveBase(env.environment ?? process.env),
        platform: (env.platform ?? process.platform) as NodeJS.Platform,
        out: env.out,
        confirm: (question) => env.confirm(question),
        liveManagers: async () => {
          if ((env.platform ?? process.platform) === "win32") return 0;
          const base = resolveBase(env.environment ?? process.env);
          const rows = await pipesAdapter({
            root: managerPlaceInput(base).root,
            environment: env.environment ?? process.env,
            launcher: env.sessionLauncher ?? {
              exec: process.execPath,
              args: [process.argv[1] ?? "kodel"],
            },
          }).list();
          return rows.filter((row) => row.status.state === "running").length;
        },
      }).catch((error: unknown) => {
        throw new UserError(error instanceof Error ? error.message : String(error));
      });
    });

  const projects = program
    .command("project")
    .description(
      "The registry of the node: the projects kodel daemon serves (projects.yaml in the state base)",
    );

  /** Where the config of a project just added is, and what became of the checkout's. */
  const configLine = (added: AddedProject): string => {
    const file = plain(join(added.folder, "config.yaml"));
    if (added.config === "imported") {
      return `its config is now ${file}, taken from .kodel/config.yaml of the checkout (without storage and project_id); the checkout's file is not read any more: remove it from the repository`;
    }
    if (added.config === "kept") return `its config is ${file}, as it was there`;
    return `its config is ${file}`;
  };

  /** `kodel project repo`: the repositories of the project (TASK-WS); a project of several works in clones of them. */
  const repos = projects
    .command("repo")
    .description(
      "The repositories of this project: a project of several gets a workspace of clones of them",
    );

  repos
    .command("ls")
    .description("List the repositories of this project")
    .action(async () => {
      const { root } = await project();
      const identity = await readProjectIdentity(root, env.environment ?? process.env);
      const list = identity?.repositories ?? [];
      if (list.length === 0) {
        env.out("the project names no repository yet: it is its own checkout\n");
        return;
      }
      const lines = formatTable(
        ["NAME", "BRANCH", "URL"],
        list.map((r) => [
          `${plain(r.name)}${r.primary ? " (checkout)" : ""}`,
          plain(r.default_branch),
          plain(r.clone_url ?? "-"),
        ]),
        true,
      );
      env.out(`${lines.join("\n")}\n`);
    });

  repos
    .command("add <name> <url>")
    .description(
      "Add a repository to this project (a person's command); its runs then work in clones of all of them",
    )
    .option("--branch <branch>", "the branch the work starts from", "main")
    .option(
      "--lazy",
      "do not clone it when a workspace is made; add it to one that needs it (kodel workspace add-repo)",
    )
    .option(
      "--add <who>",
      "who adds it to a workspace that lacks it: ask (a person, the default) or agent (the run's agent)",
    )
    .action(
      async (name: string, url: string, opts: { branch: string; lazy?: boolean; add?: string }) => {
        requireHuman();
        if (opts.add !== undefined && opts.add !== "ask" && opts.add !== "agent") {
          throw new UserError("--add is ask or agent");
        }
        const { root } = await project();
        const identity = await addProjectRepository(
          root,
          {
            name,
            clone_url: url,
            default_branch: opts.branch,
            ...(opts.lazy === true ? { lazy: true } : {}),
            ...(opts.add === "ask" || opts.add === "agent" ? { add: opts.add } : {}),
          },
          env.environment ?? process.env,
        );
        env.out(
          `added ${plain(name)}: the project has ${identity.repositories.length} repositories, and its new runs and sessions work in clones of all of them\n`,
        );
      },
    );

  repos
    .command("rm <name>")
    .description(
      "Take a repository out of this project (a person's command); its clones in workspaces stay",
    )
    .action(async (name: string) => {
      requireHuman();
      const { root } = await project();
      await mustConfirm(`Take ${plain(name)} out of this project? New runs will not have it.`);
      const identity = await removeProjectRepository(root, name, env.environment ?? process.env);
      env.out(
        `removed ${plain(name)}: the project has ${identity.repositories.length} repositories\n`,
      );
    });

  /** What `project add` and the toggles say when no node runs for this state base. */
  const nodeLine = async (base: string): Promise<string | undefined> => {
    const read = await readNodeRecord(nodePlace({ base }), {
      platform: (env.platform ?? process.platform) as NodeJS.Platform,
    }).catch(() => undefined);
    if (read?.kind === "record" && read.alive) return undefined;
    return `no kodel daemon runs for this state base (${plain(base)}): start it with kodel daemon run\n`;
  };

  projects
    .command("add")
    .description("Register this project with the node of this user (a person's command)")
    .option(
      "--id <id>",
      "the id of the project in the registry and in the addresses (default: the folder's name)",
    )
    .action(async (opts: { id?: string }) => {
      requireHuman();
      const base = resolveBase(env.environment ?? process.env);
      const { root } = await project();
      const added = await addProject(base, {
        root,
        env: env.environment ?? process.env,
        ...(opts.id === undefined ? {} : { id: opts.id }),
      });
      const registry = await readRegistry(base).catch(() => undefined);
      env.out(
        `added ${plain(added.id)}: ${plain(added.path)}${registry !== undefined && !autostartOf(registry) ? " (autostart is off in projects.yaml: its tasks start by hand)" : " (the node starts its ready tasks by the serve.start rules; pause with kodel project pause)"}\n`,
      );
      env.out(`${configLine(added)}\n`);
      // D-14: a device or a token reaches every project of the node.
      const { webDir } = await import("./web/command");
      const { DeviceStore } = await import("./web/devices");
      const { TokenStore } = await import("./web/tokens");
      const devices = (await new DeviceStore(webDir(base)).list().catch(() => [])).length;
      const tokens = (await new TokenStore(webDir(base)).list().catch(() => [])).length;
      env.out(
        `${devices} paired device${devices === 1 ? "" : "s"} and ${tokens} token${tokens === 1 ? "" : "s"} can now reach this project (a device can decide and message its agents)\n`,
      );
      const line = await nodeLine(base);
      if (line !== undefined) env.out(line);
    });

  /** The entry a command names, or the one of the project of this folder. */
  const entryOf = async (base: string, id: string | undefined): Promise<RegistryEntry> => {
    const registry = await readRegistry(base);
    if (id !== undefined) {
      const found = registry.projects.find((p) => p.id === id);
      if (found === undefined) {
        throw new UserError(`no project "${id}" in the registry; see kodel project ls`);
      }
      return found;
    }
    const { root } = await project();
    const real = await canonicalRoot(root);
    const found = registry.projects.find((p) => p.path === real);
    if (found === undefined) {
      throw new UserError(`this project (${root}) is not in the registry: kodel project add`);
    }
    return found;
  };

  projects
    .command("rm [id]")
    .description(
      "Take a project out of the registry (this one by default): the node does nothing more there; its agents go on",
    )
    .action(async (id: string | undefined) => {
      requireHuman();
      const base = resolveBase(env.environment ?? process.env);
      const entry = await entryOf(base, id);
      await mustConfirm(`Take ${plain(entry.id)} (${plain(entry.path)}) out of the registry?`);
      await removeProject(base, entry.id);
      env.out(`removed ${plain(entry.id)}\n`);
    });

  projects
    .command("ls")
    .description("List the registered projects")
    .action(async () => {
      const registry = await readRegistry(resolveBase(env.environment ?? process.env));
      if (registry.projects.length === 0) {
        env.out("no project is registered: kodel project add, in a project\n");
        return;
      }
      const lines = formatTable(
        ["ID", "QUEUE", "PATH"],
        registry.projects.map((p) => [
          plain(p.id),
          p.paused === undefined ? "on" : `paused by ${plain(p.paused.by)}`,
          plain(p.path),
        ]),
        true,
      );
      env.out(`${lines.join("\n")}\n`);
      if (!autostartOf(registry))
        env.out("autostart is off in projects.yaml: no task starts on its own\n");
      else if (registry.paused !== undefined) {
        env.out(
          `the node's queue is paused by ${plain(registry.paused.by)}: kodel project resume --node\n`,
        );
      }
    });

  /** `kodel project pause|resume`: the queue of a project (this one by default), or of the whole node. */
  const queueCommand =
    (paused: boolean) => async (id: string | undefined, opts: { node?: boolean }) => {
      const base = resolveBase(env.environment ?? process.env);
      const entry = opts.node === true ? undefined : await entryOf(base, id);
      await setAutostartPause(base, {
        ...(entry === undefined ? {} : { project: entry.id }),
        paused,
        by: "terminal",
        at: Date.now(),
      });
      const what = entry === undefined ? "the node's queue" : `${plain(entry.id)}: the queue`;
      env.out(
        paused
          ? `${what} is paused: nothing new starts on its own; the runs go on and resume after your decisions\n`
          : `${what} is resumed: the ready tasks start on their own again${entry === undefined ? "" : " (a pause after dead workers is lifted too)"}\n`,
      );
      const line = await nodeLine(base);
      if (line !== undefined) env.out(line);
    };

  projects
    .command("pause [id]")
    .description(
      "Pause the queue of a project (this one by default) or, with --node, of every project: nothing new starts on its own; runs go on",
    )
    .option("--node", "the node's queue: every project")
    .action(async (id: string | undefined, opts: { node?: boolean }) => {
      requireHuman();
      await queueCommand(true)(id, opts);
    });

  projects
    .command("resume [id]")
    .description(
      "Resume the queue of a project (this one by default) or, with --node, of the node; also lifts a pause after dead workers",
    )
    .option("--node", "the node's queue: every project")
    .action(async (id: string | undefined, opts: { node?: boolean }) => {
      requireHuman();
      await queueCommand(false)(id, opts);
    });

  /** `kodel workspace`: the node's records of the folders runs and sessions work in (TASK-WS). */
  const workspaces = program
    .command("workspace")
    .description("The folders the node made for runs and sessions (workspaces)");

  workspaces
    .command("ls")
    .description(
      "List the workspaces of this project (--all: of every project), from the node's records",
    )
    .option("--all", "every project of this machine")
    .option("--json", "the records as JSON")
    .action(async (opts: { all?: boolean; json?: boolean }) => {
      const base = resolveBase(env.environment ?? process.env);
      const project = opts.all === true ? undefined : await realpath((await locateFromCwd()).root);
      const found = listWorkspaceRecords(base, project).filter((w) => w.status !== "deleted");
      if (opts.json === true) {
        env.out(`${JSON.stringify(found, null, 2)}\n`);
        return;
      }
      if (found.length === 0) {
        env.out("no workspace: a run or a session started in a worktree makes one\n");
        return;
      }
      const lines = formatTable(
        ["ID", "STATUS", "OWNER", "TASK", "USERS", "PATH"],
        found.map((w) => [
          w.id,
          w.status,
          workspaceUserLabel(w.owner),
          plain(w.task ?? "-"),
          String(w.users.length),
          plain(w.path),
        ]),
        true,
      );
      env.out(`${lines.join("\n")}\n`);
    });

  workspaces
    .command("rm <id>")
    .description(
      "Take a workspace away: its folder, and with --delete-branch its branch (a person's command)",
    )
    .option("--force", "even while a run or a session still works in it")
    .option("--delete-branch", "delete the branch kodel made for it too (its commits go with it)")
    .action(async (id: string, opts: { force?: boolean; deleteBranch?: boolean }) => {
      requireHuman();
      const base = resolveBase(env.environment ?? process.env);
      const record = readWorkspaceRecord(base, id);
      if (record === undefined || record.status === "deleted") {
        throw new UserError(`there is no workspace ${plain(id)}: kodel workspace ls`);
      }
      const { root } = await project();
      const { workspaceOccupants } = await import("./manager-workspaces");
      const occupants = workspaceOccupants({
        root,
        host: await host(),
        environment: env.environment ?? process.env,
        launcher: env.sessionLauncher ?? {
          exec: process.execPath,
          args: [process.argv[1] ?? "kodel"],
        },
        platform: env.platform ?? process.platform,
      });
      const liveUsers = async (r: WorkspaceRecord) => liveUsersAmong(r, await occupants());
      const live = await liveUsers(record);
      const branches = record.repos.map((r) => plain(r.branch.replace(/^refs\/heads\//, "")));
      await mustConfirm(
        `Remove workspace ${plain(id)} (${plain(record.path)})?${
          live.length > 0 ? ` ${live.map(workspaceUserLabel).join(", ")} still work there.` : ""
        } ${
          opts.deleteBranch === true
            ? `Its branch ${branches.join(", ")} is deleted too, with commits not pushed.`
            : `Its branch ${branches.join(", ")} stays.`
        }`,
      );
      const result = await removeWorkspace(base, id, {
        liveUsers,
        ...(opts.force === true ? { force: true } : {}),
        ...(opts.deleteBranch === true ? { deleteBranch: true } : {}),
      });
      if (!result.ok) {
        throw new UserError(
          `${plain(result.message)}${result.code === "in_use" ? " (--force)" : ""}`,
        );
      }
      env.out(`removed workspace ${plain(id)}\n`);
    });

  workspaces
    .command("add-repo <id> <name>")
    .description(
      "Add a repository of the project's catalog to a workspace of clones (a person's command)",
    )
    .option("--branch <branch>", "start it from this branch, not the catalog's")
    .action(async (id: string, name: string, opts: { branch?: string }) => {
      requireHuman();
      const { root } = await project();
      const record = await addRepositoryToWorkspace(root, id, name, {
        env: env.environment ?? process.env,
        ...(opts.branch === undefined ? {} : { base_branch: opts.branch }),
      });
      env.out(
        `added ${plain(name)} to workspace ${plain(id)} (${record.repos.length} repositories): a session started from now on writes it, one already going only reads it\n`,
      );
    });

  /** `kodel port`: the ports of workspaces the node forwards to a browser (TASK-WS). */
  const ports = program
    .command("port")
    .description("The ports of workspaces opened to a browser through the node");

  ports
    .command("ls")
    .description("List the forwarded ports of the node's workspaces (--all: closed ones too)")
    .option("--all", "closed and dead ones too")
    .action(async (opts: { all?: boolean }) => {
      const base = resolveBase(env.environment ?? process.env);
      const found = listForwards(base).filter((f) => opts.all === true || f.status === "open");
      if (found.length === 0) {
        env.out("no port is forwarded: an agent opens one with workspace_open_port\n");
        return;
      }
      const lines = formatTable(
        ["ID", "PORT", "WORKSPACE", "STATUS", "BY", "LABEL"],
        found.map((f) => [
          f.id,
          String(f.port),
          f.workspace,
          f.status,
          f.created_via,
          plain(f.label ?? "-"),
        ]),
        true,
      );
      env.out(`${lines.join("\n")}\n`);
    });

  ports
    .command("link <id>")
    .description(
      "A link that opens a forwarded port in a browser, good once for a minute (a person's command)",
    )
    .action(async (id: string) => {
      requireHuman();
      const base = resolveBase(env.environment ?? process.env);
      const { rememberedAddress, webDir } = await import("./web/command");
      const { forwardOrigin, LOGIN_PATH } = await import("./web/forwards");
      const address = await rememberedAddress(webDir(base));
      if (address === undefined) {
        throw new UserError("no kodel daemon runs for this state base: kodel daemon run");
      }
      if (new URL(address).protocol !== "http:") {
        throw new UserError(
          "a forwarded port is opened on the machine of the node, at its local address; this node is reached at an https address",
        );
      }
      const token = await makeLoginToken(base, id);
      if (token === undefined) {
        throw new UserError(`there is no open forward ${plain(id)}: kodel port ls`);
      }
      env.out(`${forwardOrigin(address, id)}${LOGIN_PATH}?t=${token}\n`);
    });

  ports
    .command("close <id>")
    .description("Close a forwarded port (a person's command)")
    .action(async (id: string) => {
      requireHuman();
      const base = resolveBase(env.environment ?? process.env);
      const done = await closeForward(base, id);
      if (done === undefined)
        throw new UserError(`there is no forward ${plain(id)}: kodel port ls`);
      env.out(`closed ${plain(id)} (port ${done.port})\n`);
    });

  ports
    .command("share <id>")
    .description(
      "Share a forwarded port with anyone who has the link, until unshare (a person's command)",
    )
    .action(async (id: string) => {
      requireHuman();
      const base = resolveBase(env.environment ?? process.env);
      const { rememberedAddress, webDir } = await import("./web/command");
      const { forwardOrigin, LOGIN_PATH } = await import("./web/forwards");
      const address = await rememberedAddress(webDir(base));
      if (address === undefined || new URL(address).protocol !== "http:") {
        throw new UserError(
          "a forwarded port is shared from the machine of the node, at its local address: kodel daemon run",
        );
      }
      await mustConfirm(
        `Share port forward ${plain(id)} with anyone who has the link? It works until kodel port unshare ${plain(id)}.`,
      );
      const token = await shareForward(base, id);
      if (token === undefined) {
        throw new UserError(`there is no open forward ${plain(id)}: kodel port ls`);
      }
      env.out(`${forwardOrigin(address, id)}${LOGIN_PATH}?s=${token}\n(shown once)\n`);
    });

  ports
    .command("unshare <id>")
    .description("Take back the share of a forwarded port (a person's command)")
    .action(async (id: string) => {
      requireHuman();
      const base = resolveBase(env.environment ?? process.env);
      const done = await unshareForward(base, id);
      if (done === undefined)
        throw new UserError(`there is no forward ${plain(id)}: kodel port ls`);
      env.out(`${plain(id)} is its owner's again; the browsers that came by the share are out\n`);
    });
  web
    .command("pair")
    .description(
      "Show a one-time code (and its QR) that pairs a phone or a browser with the web UI",
    )
    .action(async () => {
      requireHuman();
      const { pairCommand } = await import("./web/command");
      await pairCommand(env, resolveBase(env.environment ?? process.env), web.opts().url);
    });

  web
    .command("devices")
    .description("List the devices paired with the web UI")
    .action(async () => {
      const { formatDevices, webDir } = await import("./web/command");
      const { DeviceStore } = await import("./web/devices");
      const store = new DeviceStore(webDir(resolveBase(env.environment ?? process.env)));
      env.out(formatDevices(await store.list()));
    });

  web
    .command("revoke <device>")
    .description("Unpair a device: it can no longer open the web UI")
    .action(async (id: string) => {
      requireHuman();
      const { webDir } = await import("./web/command");
      const { DeviceStore } = await import("./web/devices");
      const store = new DeviceStore(webDir(resolveBase(env.environment ?? process.env)));
      if (!(await store.revoke(id)))
        throw new UserError(`no device "${id}"; see kodel web devices`);
      env.out(`Device ${id} is unpaired.\n`);
    });

  const token = web
    .command("token")
    .description(
      "The tokens MCP clients send to the node's MCP endpoint (/v1/node/mcp); the window's MCP access does the same",
    );

  token
    .command("add")
    .description("Make a token for one MCP client; it is shown once")
    .requiredOption("--name <name>", "what the client is, to know it again in the list")
    .option(
      "--allow <groups>",
      `what the client may do, comma-separated (${MCP_RIGHTS.join(", ")}, connector:<id>); everything by default, the tools a new kodel adds included`,
    )
    .option("--read-only", "let the client only see: the same as --allow see")
    .option("--project <ids>", "the projects it sees, comma-separated; every one by default")
    .action(
      async (opts: { name: string; allow?: string; readOnly?: boolean; project?: string }) => {
        requireHuman();
        const { tokenAddCommand } = await import("./web/command");
        const { cleanProjects, cleanRights } = await import("./web/tokens");
        const list = (text: string) =>
          text
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part !== "");
        if (opts.allow !== undefined && opts.readOnly === true)
          throw new UserError("--allow and --read-only say the same thing twice: give one");
        const rights =
          opts.readOnly === true
            ? ["see"]
            : opts.allow === undefined
              ? "all"
              : cleanRights(list(opts.allow));
        if (rights === undefined)
          throw new UserError(
            `--allow takes groups of ${MCP_RIGHTS.join(", ")} or connector:<id>, comma-separated`,
          );
        const projects = opts.project === undefined ? "all" : cleanProjects(list(opts.project));
        if (projects === undefined)
          throw new UserError("--project takes project ids, comma-separated");
        await tokenAddCommand(env, resolveBase(env.environment ?? process.env), {
          name: opts.name,
          rights,
          projects,
        });
      },
    );

  token
    .command("ls")
    .description("List the tokens of MCP clients")
    .action(async () => {
      const { formatTokens, webDir } = await import("./web/command");
      const { TokenStore } = await import("./web/tokens");
      const store = new TokenStore(webDir(resolveBase(env.environment ?? process.env)));
      env.out(formatTokens(await store.list()));
    });

  token
    .command("revoke <token>")
    .description("Take a token out: its client is refused at its next call")
    .action(async (id: string) => {
      requireHuman();
      const { webDir } = await import("./web/command");
      const { TokenStore } = await import("./web/tokens");
      const store = new TokenStore(webDir(resolveBase(env.environment ?? process.env)));
      if (!(await store.revoke(id)))
        throw new UserError(`no token "${id}"; see kodel web token ls`);
      env.out(`Token ${id} is revoked.\n`);
    });

  program
    .command("wait <run>")
    .description(
      "Stay until a run stops waiting for a person, print one line, and exit; it changes nothing",
    )
    .option(
      "--timeout <seconds>",
      `give up after this long with nothing decided (0: never); exit code ${WAIT_GAVE_UP}`,
      String(WAIT_TIMEOUT_S),
    )
    .option(
      "--json",
      "print one line of JSON: the outcome, whether the run is over and its last decision (what the holder of an sdk agent reads)",
    )
    .action(async (runId: string, opts: { timeout: string; json?: boolean }) => {
      const limitS = wholeSeconds(opts.timeout);
      const run = await openRun(await host(), runId);
      const pollMs = env.pollMs ?? 1000;
      const result = await watchRun(run, {
        limitS,
        pollMs,
        pause:
          env.betweenLooks ?? (() => new Promise<void>((resolve) => setTimeout(resolve, pollMs))),
        ...(env.onWatching === undefined ? {} : { onWatching: env.onWatching }),
      });
      env.out(
        opts.json === true
          ? `${JSON.stringify(waitJson(run.runId, result))}\n`
          : `${run.runId}: ${result.text}\n`,
      );
      if (result.outcome === "gave_up") exitCode = WAIT_GAVE_UP;
    });

  program
    .command("monitor")
    .description(
      "Print one line for each new thing that waits for a person and for each run that starts or ends; it changes nothing",
    )
    .option("--once", "exit after the first batch of events (the lines of about two quiet seconds)")
    .option("--initial", "first print one line with everything that waits now")
    .option("--since <cursor>", "tell only what the cursor of an earlier monitor has not told")
    .option(
      "--timeout <seconds>",
      `with --once: give up after this long with no event (0: never; default ${MONITOR_TIMEOUT_S}); exit code ${MONITOR_EXIT.gaveUp}`,
    )
    .option("--json", "print one JSON object per line")
    .action(
      async (opts: {
        once?: boolean;
        initial?: boolean;
        since?: string;
        timeout?: string;
        json?: boolean;
      }) => {
        const parsed = monitorFlags(opts);
        if (!parsed.ok) throw new UserError(parsed.message);
        const { root, dataDir } = await project();
        const h = await host();
        const environment = env.environment ?? process.env;
        const source = await openMonitorSource({
          host: h,
          root,
          dataDir,
          place: await storagePlace(),
          environment,
          launcher: env.sessionLauncher ?? {
            exec: process.execPath,
            args: [process.argv[1] ?? "kodel"],
          },
        });
        const stop = new AbortController();
        const onSignal = () => stop.abort();
        const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
        const given = env.monitor?.signal;
        if (given === undefined) for (const name of signals) process.on(name, onSignal);
        else if (given.aborted) stop.abort();
        else given.addEventListener("abort", onSignal, { once: true });
        const self = env.monitor?.self ?? process.argv[1];
        try {
          exitCode = await runMonitor({
            source,
            flags: parsed.flags,
            redact: (text) => h.historyRedact(text),
            write:
              env.write ??
              (async (text) => {
                env.out(text);
              }),
            err: env.err,
            now: Date.now,
            sleep: interruptibleSleep,
            signal: stop.signal,
            parent: env.monitor?.parent ?? (() => process.ppid),
            restart: restartProbe({
              configFile: monitorConfigFile(dataDir),
              ...(self === undefined ? {} : { selfFile: self }),
            }),
          });
        } finally {
          if (given === undefined) for (const name of signals) process.off(name, onSignal);
          else given.removeEventListener("abort", onSignal);
        }
      },
    );

  program
    .command("gate <decision> <run>")
    .description("Approve or reject the human step a run is waiting at")
    .option("--node <slug>", "the step, if more than one is waiting")
    .option(
      "--reason <text>",
      "why (required when rejecting, unless comments were recorded at the step)",
    )
    .option(
      "--with-comments",
      "when approving: send the comments recorded at the step to the next step's agent",
    )
    .option("--drop-comments", "when approving: drop the comments recorded at the step")
    .option(
      "--ignore-pending-change",
      "decide although a change of the pipeline is waiting for you",
    )
    .action(
      async (
        decision: string,
        runId: string,
        opts: {
          node?: string;
          reason?: string;
          ignorePendingChange?: boolean;
          withComments?: boolean;
          dropComments?: boolean;
        },
      ) => {
        requireHuman();
        if (decision !== "approve" && decision !== "reject") {
          throw new UserError(`the decision is "approve" or "reject", not "${decision}"`);
        }
        if (opts.withComments && opts.dropComments) {
          throw new UserError("--with-comments and --drop-comments do not go together");
        }
        if (decision === "reject" && (opts.withComments || opts.dropComments)) {
          throw new UserError(
            "--with-comments and --drop-comments are for an approval: a rejection always sends the comments back",
          );
        }
        const run = await openRun(await host(), runId);
        await warnIfForeign(run);
        const prepare = (comments: CommentsChoice | undefined) =>
          prepareGateDecision(run, {
            decision,
            ...(opts.node === undefined ? {} : { node: opts.node }),
            ...(opts.reason === undefined ? {} : { reason: opts.reason }),
            ...(opts.ignorePendingChange === undefined
              ? {}
              : { ignorePendingChange: opts.ignorePendingChange }),
            ...(comments === undefined ? {} : { comments }),
          });
        const given: CommentsChoice | undefined = opts.withComments
          ? "carry"
          : opts.dropComments
            ? "drop"
            : undefined;
        const prepared = await refusing(async () => {
          try {
            return await prepare(given);
          } catch (error) {
            // Comments at the step and no flag: the person is asked here, not chosen for.
            if (!(error instanceof DecisionRefused) || error.code !== "comments_undecided") {
              throw error;
            }
            const recorded = error.comments;
            const listed = recorded
              ? recorded.csv
                  .split("\n")
                  .map((line) => `  ${plain(line)}`)
                  .join("\n")
              : "";
            const carry = await env.confirm(
              `${recorded?.count ?? "Some"} comment(s) were recorded at this step:\n${listed}\nSend them to the agent of the next step? (no: they are dropped)`,
              true,
            );
            return prepare(carry ? "carry" : "drop");
          }
        });
        for (const question of prepared.questions) await mustConfirm(question);
        failIfRefused(await refusing(() => commitGateDecision(run, prepared, opts.reason)));
        const node = prepared.node;
        // What the decision led into is in the decided node's branch (a rejection sends the branch
        // back, an approval goes on in it or into the join): a sibling branch is not waited for,
        // whatever it entered while the person read the question.
        await afterDecision(run, [node]);
      },
    );

  program
    .command("answer <run>")
    .description(
      "Answer the question a step of a run asks you (or the engine asks after a check's last round)",
    )
    .option("--node <slug>", "the step, if more than one waits for an answer")
    .option(
      "--choice <answer>",
      "the option of a question, as Q-1=B (repeat it; a question left out takes its recommendation)",
      (value: string, all: string[] = []) => [...all, value],
    )
    .option(
      "--other <answer>",
      "your own answer to a question, in place of its options, as Q-1=text (repeat it)",
      (value: string, all: string[] = []) => [...all, value],
    )
    .option(
      "--reply <text>",
      "your answer to the message, in your words (for the engine's question: your words for the author)",
    )
    .action(
      async (
        runId: string,
        opts: { node?: string; choice?: string[]; other?: string[]; reply?: string },
      ) => {
        requireHuman();
        const run = await openRun(await host(), runId);
        await warnIfForeign(run);
        const state = await run.state();
        const waiting = state.active.filter(
          (v) => v.phase === "question" && v.question !== undefined,
        );
        if (waiting.length === 0) throw new UserError(`run ${runId} waits for no answer`);
        const visit =
          opts.node === undefined
            ? waiting.length === 1
              ? waiting[0]
              : undefined
            : waiting.find((v) => v.node === opts.node);
        if (visit?.question === undefined) {
          throw new UserError(
            opts.node === undefined
              ? `several steps wait for an answer (${waiting.map((v) => v.node).join(", ")}); say which with --node`
              : `step "${opts.node}" waits for no answer (waiting: ${waiting.map((v) => v.node).join(", ")})`,
          );
        }
        const journal = await run.journal();
        const asked = journal.find(
          (r) => r.event === "question_opened" && r.question === visit.question?.id,
        );
        const questions = (Array.isArray(asked?.questions) ? asked.questions : []) as Question[];
        env.out(
          `Run ${runId} waits for your answer at step ${visit.node} (attempt ${visit.attempt}).\n\n`,
        );
        if (typeof asked?.message === "string") env.out(`${plain(asked.message)}\n\n`);
        const pairs = (list: string[] | undefined, what: string) =>
          new Map(
            (list ?? []).map((item) => {
              const at = item.indexOf("=");
              if (at <= 0) throw new UserError(`${what} is Q-1=..., not "${item}"`);
              return [item.slice(0, at), item.slice(at + 1)] as const;
            }),
          );
        const choices = pairs(opts.choice, "--choice");
        const others = pairs(opts.other, "--other");
        const engineAsks = asked?.from === "engine";
        if (engineAsks && others.size > 0) {
          throw new UserError(
            "the engine's question takes one of its options; put your words for the author in --reply",
          );
        }
        const ask = env.readLine;
        const flagsOnly =
          opts.choice !== undefined || opts.other !== undefined || opts.reply !== undefined;
        for (const q of questions) {
          env.out(`${q.id}. ${plain(q.question)}\n`);
          if (q.context !== undefined) env.out(`   ${plain(q.context)}\n`);
          for (const o of q.options) {
            env.out(
              `  ${o.id}) ${plain(o.label)}${o.leads_to === undefined ? "" : ` — ${plain(o.leads_to)}`}${
                o.id === q.recommendation ? "   (recommended)" : ""
              }\n`,
            );
          }
          if (!flagsOnly && ask !== undefined) {
            // An option's id picks it; anything else is the person's own answer (not for the engine's question).
            const prompt = engineAsks
              ? `Your choice [${q.recommendation}]: `
              : `Your choice [${q.recommendation}], or your own answer: `;
            for (;;) {
              const typed = (await ask(prompt)).trim();
              if (typed === "") break;
              if (q.options.some((o) => o.id === typed)) {
                choices.set(q.id, typed);
                break;
              }
              if (!engineAsks) {
                others.set(q.id, typed);
                break;
              }
              env.out(
                `  there is no option ${plain(typed)}; type one of ${q.options.map((o) => o.id).join(", ")}\n`,
              );
            }
          }
          env.out("\n");
        }
        let reply = opts.reply;
        // The free answer: to the agent's message, or, at the engine's question, the words for the author of a
        // step that goes back (accepting the check sends nothing to the author).
        const engineChoice = choices.get(questions[0]?.id ?? "") ?? questions[0]?.recommendation;
        const wantsReply = engineAsks ? engineChoice !== "accept" : true;
        if (reply === undefined && !flagsOnly && ask !== undefined && wantsReply) {
          const typed = (
            await ask(
              engineAsks
                ? "Your words for the author (Enter to skip): "
                : questions.length === 0
                  ? "Your answer: "
                  : "Anything else for the agent, in your words (Enter to skip): ",
            )
          ).trim();
          if (typed !== "") reply = typed;
        }
        for (const key of [...choices.keys()].filter((k) => others.has(k))) {
          throw new UserError(`${key} is answered with --choice or with --other, not both`);
        }
        const answers = questions.map((q) => ({
          question: q.id,
          ...(choices.has(q.id) ? { option: choices.get(q.id) } : {}),
          ...(others.has(q.id) ? { other: others.get(q.id) } : {}),
        }));
        for (const key of [...choices.keys(), ...others.keys()]) {
          if (!questions.some((q) => q.id === key))
            throw new UserError(`there is no question ${key}`);
        }
        const decision = await run.answerQuestion({
          node: visit.node,
          question: visit.question.id,
          ...(reply === undefined ? {} : { reply }),
          answers,
        });
        failIfRefused(decision);
        env.out("Answer sent. The agent goes on from it.\n");
        await afterDecision(run, [visit.node]);
      },
    );

  program
    .command("resume <run>")
    .description(
      "Carry on a paused run (or a paused branch of a fork), with more attempts for the step that stopped it",
    )
    .option("--node <slug>", "the paused step, if more than one branch is paused")
    .option(
      "--ignore-pending-change",
      "resume although a change of the pipeline is waiting for you",
    )
    .action(async (runId: string, opts: { node?: string; ignorePendingChange?: boolean }) => {
      requireHuman();
      const run = await openRun(await host(), runId);
      const prepared = await refusing(() =>
        prepareResume(run, {
          ...(opts.node === undefined ? {} : { node: opts.node }),
          ...(opts.ignorePendingChange === undefined
            ? {}
            : { ignorePendingChange: opts.ignorePendingChange }),
        }),
      );
      await mustConfirm(prepared.question);
      const resumed = await commitResume(run, prepared);
      failIfRefused(resumed);
      // The session of an engine step whose outcome was unknown could not be judged: the person is told.
      if (resumed.warning !== undefined) env.err(`kodel: ${plain(resumed.warning)}\n`);
      // The paused node's branch: a fork held back before it fired, or the join, stands outside
      // every branch, so the resume waits for every head it entered. A stop lifted goes on at every
      // step the run held after.
      await afterDecision(run, prepared.stop ?? [prepared.node]);
    });

  program
    .command("migrate <run>")
    .description(
      "Upgrade a run to the newest stored format (one way): a run of an older format can then fork and be claimed",
    )
    .action(async (runId: string) => {
      requireHuman();
      const run = await openRun(await host(), runId);
      const owner = await run.foreignRoot().catch(() => undefined);
      if (owner !== undefined) {
        throw new UserError(
          `run ${plain(runId)} belongs to the checkout at ${plain(owner)}; it is upgraded from there`,
        );
      }
      const state = await run.state();
      await mustConfirm(
        `Upgrade run ${runId} from run-state format ${state.v} to the newest? This is one way: the older kodel will not read it afterwards. Close every older session working on this run first (also one waiting at a gate or in the middle of an agent step: they send no heartbeat). From then on a declared outcome is kept after a failed check.`,
      );
      let result: Awaited<ReturnType<typeof run.migrate>>;
      try {
        result = await run.migrate();
      } catch (error) {
        if (error instanceof KodelError) {
          throw new UserError(`${error.code}: ${plain(error.message)}`);
        }
        throw error;
      }
      if (result.status === "already_current") {
        env.out(`${runId}: already in the newest format, nothing was changed\n`);
      } else if (result.status === "marked") {
        env.out(`${runId}: already upgraded; the mark of the upgrade is now in the journal\n`);
      } else {
        env.out(`${runId}: upgraded from run-state format ${result.from} to ${result.to}\n`);
      }
    });

  program
    .command("ack <run>")
    .description("Accept the state of a run after you changed it by hand")
    .option("--note <text>", "what you changed")
    .action(async (runId: string, opts: { note?: string }) => {
      requireHuman();
      const run = await openRun(await host(), runId);
      await warnIfForeign(run);
      await mustConfirm(`Accept the state of run ${runId} as it is now?`);
      failIfRefused(await run.acknowledge(opts.note));
      env.out(`${runId}: accepted\n`);
    });

  const pipeline = withPlural(program.command("pipeline")).description(
    "Pipelines: a run's, and proposed ones",
  );
  const changes = pipeline
    .command("changes")
    .description(
      "Changes of the pipeline of a run: look at the one that waits, accept it, drop it, list the versions, put one back",
    );

  changes
    .command("show <run>", { isDefault: true })
    .description("The change that waits for you, if there is one")
    .action(async (runId: string) => {
      const run = await openRun(await host(), runId);
      await warnIfForeign(run);
      const found = await run.pendingChange();
      if (!found) {
        env.out(`${runId}: no change of the pipeline waits\n`);
        return;
      }
      env.out(`${await describePendingChange(run, found)}\n\n`);
      env.out(`To accept it: ${plain(found.info.apply)}\n`);
      env.out(`To drop it:   kodel pipeline changes discard ${runId}\n`);
    });

  changes
    .command("apply <run>")
    .description("Accept the change that waits: the run goes on with the new pipeline")
    .option("--reason <text>", "why, if the changes do not say it")
    .option("--from <source>", "which one to accept if there are two: proposal or file")
    .action(async (runId: string, opts: { reason?: string; from?: string }) => {
      requireHuman();
      if (opts.from !== undefined && opts.from !== "proposal" && opts.from !== "file") {
        throw new UserError('--from is "proposal" or "file"');
      }
      const run = await openRun(await host(), runId);
      await warnIfForeign(run);
      const state = await run.state();
      if (state.status !== "running" && state.status !== "paused") {
        throw new UserError(`run ${runId} is ${state.status}; its pipeline cannot change now`);
      }
      const found = await run.pendingChange(state, opts.from);
      if (!found) throw new UserError(`no change of the pipeline waits for run ${runId}`);
      if (found.info.refused !== undefined) {
        throw new UserError(`this change cannot be accepted: ${plain(found.info.refused)}`);
      }
      await mustConfirm(
        `${await describePendingChange(run, found)}\n\nAccept it for run ${plain(runId)}?`,
      );
      // What is accepted is what was shown: if the text moved while the person read, nothing is taken.
      const again = await run.pendingChange(undefined, found.info.source);
      if (!again || again.hash !== found.hash) {
        throw new UserError(
          `the change was modified while you were looking at it; nothing was accepted. Look at it again: kodel pipeline changes ${runId}`,
        );
      }
      // And what was shown is what the run was doing then: if it moved on while the person read, the
      // engine refuses and says to look again.
      failIfRefused(
        await run.acceptChange({
          source: found.info.source,
          text: found.text,
          standing: found.info.standing,
          ...(opts.reason === undefined ? {} : { reason: opts.reason }),
        }),
      );
      // Only the steps the change redid: the branches it left alone go on without this command.
      await afterDecision(
        run,
        found.info.effects.map((effect) => effect.node),
      );
      const after = await run.state();
      if (after.pauses.length > 0) {
        env.out(`The run is still paused; carry it on with: ${resumeHint(runId, after)}\n`);
      }
    });

  changes
    .command("discard <run>")
    .description("Drop the agent's proposal, or put the pipeline file back as the run has it")
    .action(async (runId: string) => {
      requireHuman();
      const run = await openRun(await host(), runId);
      await warnIfForeign(run);
      const found = await run.pendingChange();
      if (!found) {
        env.out(`${runId}: no change of the pipeline waits\n`);
        return;
      }
      if (found.info.source === "proposal") {
        await mustConfirm(`Drop the agent's proposal for run ${plain(runId)}?`);
        await run.discardProposal();
        env.out(`${runId}: the proposal is dropped\n`);
        return;
      }
      await mustConfirm(
        `The change is in ${plain(found.info.watched ?? "the pipeline file")}. Put the file back as run ${plain(runId)} has it?`,
      );
      const restored = await run.restoreFile();
      env.out(`${runId}: ${plain(restored.path)} is back as it was\n`);
    });

  changes
    .command("history <run>")
    .description("The versions of the pipeline the run has had")
    .action(async (runId: string) => {
      const run = await openRun(await host(), runId);
      const { versions, orphans } = await run.history();
      for (const [i, v] of versions.entries()) {
        const when = new Date(v.at).toISOString().replace("T", " ").slice(0, 19);
        const how =
          v.how === "started"
            ? "started with"
            : `accepted (${v.how === "proposal" ? "the agent's proposal" : "a change in the file"})`;
        const steps = v.nodes.map((n) => `${plain(n.slug)} (${n.changes.map(plain).join(", ")})`);
        const effects = v.effects.length > 0 ? `  then: ${formatEffects(v.effects, plain)}` : "";
        env.out(
          `${i + 1}  ${plain(v.hash)}  ${when}  ${how}${v.current ? "  <- now" : ""}${
            steps.length > 0 ? `\n     changed: ${steps.join(", ")}${effects}` : ""
          }${v.reason ? `\n     reason: ${plain(v.reason)}` : ""}\n`,
        );
      }
      for (const hash of orphans) {
        env.out(`?  ${plain(hash)}  kept, but the history does not say it was accepted\n`);
      }
    });

  changes
    .command("restore <run> [hash]")
    .description(
      "Write a version the run has had into the pipeline file (the one it is on, by default)",
    )
    .action(async (runId: string, hash: string | undefined) => {
      requireHuman();
      const run = await openRun(await host(), runId);
      await warnIfForeign(run);
      const state = await run.state();
      await mustConfirm(
        `Write ${hash ? `version ${plain(hash)}` : "the version the run is on"} into ${plain(state.pipelineFile ?? "the pipeline file")}?`,
      );
      try {
        const restored = await run.restoreFile(hash);
        env.out(`${runId}: ${plain(restored.path)} is now version ${restored.hash}\n`);
      } catch (error) {
        if (error instanceof KodelError)
          throw new UserError(`${error.code}: ${plain(error.message)}`);
        throw error;
      }
    });

  const proposals = pipeline
    .command("proposals")
    .description(
      "Pipelines the agent proposed outside a run, new or changed: look at them, accept one, drop one",
    );

  /** A proposal as a person sees it; a record that is there but cannot be read says how to drop it. */
  async function missingOr(h: LocalPipelineHost, name: string) {
    const view = await h.pipelineProposal(name);
    if (view) return view;
    if (await h.hasPipelineProposal(name)) {
      throw new UserError(
        `the record of "${plain(name)}" is damaged or was written by another kodel; drop it: kodel pipeline proposals discard ${plain(name)}`,
      );
    }
    throw new UserError(`no proposal of a pipeline named "${plain(name)}" waits`);
  }

  proposals
    .command("show [name]", { isDefault: true })
    .description("The proposals that wait, or one in full")
    .action(async (name: string | undefined) => {
      const h = await host();
      if (name === undefined) {
        const waiting = await h.pipelineProposals();
        if (waiting.length === 0) env.out("no pipeline proposal waits\n");
        for (const r of waiting) {
          env.out(`${plain(r.name)}  ${r.kind}  ${plain(r.summary).slice(0, 100)}\n`);
        }
        return;
      }
      const view = await missingOr(h, name);
      env.out(`${formatProposal(view, plain)}\n\n`);
      if (view.refused !== undefined) {
        env.out(`It cannot be accepted: ${plain(view.refused)}\n`);
        return;
      }
      env.out(`To accept it: kodel pipeline proposals apply ${plain(name)}\n`);
      env.out(`To drop it:   kodel pipeline proposals discard ${plain(name)}\n`);
    });

  proposals
    .command("apply <name>")
    .description("Accept a proposal: the pipeline file is written")
    .action(async (name: string) => {
      requireHuman();
      const h = await host();
      const view = await missingOr(h, name);
      if (view.refused !== undefined) {
        throw new UserError(`this proposal cannot be accepted: ${plain(view.refused)}`);
      }
      await mustConfirm(
        `${formatProposal(view, plain)}\n\nWrite it to ${plain(view.path)}? Its commands will run on this machine.`,
      );
      // What is accepted is what was shown: if the text moved while the person read, nothing is taken.
      const done = await h.acceptPipelineProposal(name, view.hash);
      if (!done.ok) throw new UserError(plain(done.message));
      env.out(`${plain(done.path)} is written.\n`);
      env.out(
        "It is not committed: commit it when you are happy with it. A run that was started before and works in the repository will notice the change and wait for you.\n",
      );
    });

  proposals
    .command("discard <name>")
    .description("Drop a proposal")
    .action(async (name: string) => {
      requireHuman();
      const h = await host();
      // Whether it can be read does not matter here: a damaged record is dropped the same way.
      if (!(await h.hasPipelineProposal(name))) {
        env.out(`no proposal of a pipeline named "${plain(name)}" waits\n`);
        return;
      }
      await mustConfirm(`Drop the proposal of the pipeline "${plain(name)}"?`);
      await h.discardPipelineProposal(name);
      env.out(`the proposal of ${plain(name)} is dropped\n`);
    });

  program
    .command("report [run]")
    .description("Where the time went and what was redone in a run (the latest, if none is named)")
    .option("--json", "print the report as JSON")
    .action(async (runId: string | undefined, opts: { json?: boolean }) => {
      const h = await host();
      // The latest run this kodel can report on: one whose state it cannot read (a newer format) is
      // skipped, and so is one kept before pipelines were versioned (meta format 1), which is listed only.
      const summaries = runId === undefined ? await h.runSummaries() : [];
      const id =
        runId ??
        summaries.filter((r) => r.state !== undefined && (r.meta.v as number) === 2).at(-1)?.meta
          .runId;
      if (!id) {
        if (summaries.length === 0) throw new UserError("there are no runs yet");
        const formats = [
          ...new Set(
            summaries.flatMap((r) =>
              r.unreadable?.format === undefined ? [] : [r.unreadable.format],
            ),
          ),
        ];
        throw new UserError(
          `no run this kodel can read: ${summaries.length === 1 ? "the one run is" : `all ${summaries.length} runs are`} ${
            formats.length > 0
              ? `in run-state format ${formats.join(", ")} (this kodel reads ${RECORD_VERSION}); upgrade kodel to report on them`
              : "unreadable or kept before pipelines were versioned (see kodel status)"
          }`,
        );
      }
      const run = await openRun(h, id);
      const report = await run.report();
      // The report is read from the run's own files, so it is only as good as they are: whether they
      // are as kodel last wrote them goes with it.
      const trust = { integrity: await run.integrityStatus(), seal: await run.sealStatusSettled() };
      env.out(
        opts.json
          ? `${JSON.stringify({ ...report, ...trust }, null, 2)}\n`
          : formatReport(report, plain, trust),
      );
    });

  const attachment = withPlural(program.command("attachment")).description(
    "The files a run keeps besides the project's: plans, notes, screenshots (read-only)",
  );

  attachment
    .command("ls <run> [name]")
    .description("The attachments of a run, or every version of one name")
    .action(async (runId: string, name: string | undefined) => {
      const run = await openRun(await host(), runId);
      const listed = await run.listAttachments(name === undefined ? {} : { name });
      if (listed.length === 0) {
        if (name !== undefined) {
          throw new UserError(`run ${plain(runId)} has no attachment "${plain(name)}"`);
        }
        env.out(`run ${plain(runId)} keeps no attachments\n`);
        return;
      }
      for (const info of listed) {
        const when = new Date(info.at).toISOString().replace("T", " ").slice(0, 19);
        env.out(`${attachmentLine(info)}, ${when}, sha256 ${plain(info.sha256.slice(0, 12))}\n`);
      }
    });

  attachment
    .command("show <run> <name>")
    .description("Print a text attachment, or say where an image is kept")
    .option("--version <n>", "the version (the latest if none)")
    // What `--version` is read as (`attachmentShowArgs`): the flag itself is the program's own.
    .addOption(new Option("--attachment-version <n>").hideHelp())
    .action(async (runId: string, name: string, opts: { attachmentVersion?: string }) => {
      let version: number | undefined;
      if (opts.attachmentVersion !== undefined) {
        version = Number(opts.attachmentVersion);
        if (!Number.isSafeInteger(version) || version < 1) {
          throw new UserError(
            `--version takes a number from 1, not "${plain(opts.attachmentVersion)}"`,
          );
        }
      }
      const run = await openRun(await host(), runId);
      const found = await run
        .readAttachment({ name, ...(version === undefined ? {} : { version }) })
        .catch((error: unknown) => {
          if (error instanceof KodelError) throw new UserError(plain(error.message));
          throw error;
        });
      const info = found.attachment;
      // What follows was written by an agent: every line goes through `plain`, and the facts go to
      // stderr so that stdout is the text and nothing else.
      env.err(`${attachmentLine(info)}\n`);
      if (info.state !== "ok") {
        throw new UserError(
          info.state === "missing"
            ? "the stored file of this version is missing"
            : "the stored file of this version was changed outside kodel; it is not shown",
        );
      }
      if (found.content !== undefined) {
        const text = found.content.split("\n").map(plain).join("\n");
        env.out(text.endsWith("\n") || text === "" ? text : `${text}\n`);
        return;
      }
      // An image: a person at a terminal is told where the stored file is. The path is a run file,
      // so a command the engine or an agent runs gets the facts only.
      if (env.interactive && env.environment?.KODEL_ENGINE === undefined && found.path) {
        env.out(`${plain(found.path)}\n`);
      } else {
        env.out("an image is not printed; a person at a terminal is told where it is kept\n");
      }
    });

  // ── run cancel (NE3N) ───────────────────────────────────────────────────────

  const runGroup = withPlural(program.command("run")).description(
    "A run as a whole (stop holds one after its current step, cancel ends one that will not go on, link ties one to a task)",
  );

  runGroup
    .command("stop <run>")
    .description(
      "Stop a run after its current step: the agent finishes the step and is told to stop, and the run holds until kodel resume (a person's command)",
    )
    .action(async (runId: string) => {
      requireHuman();
      const run = await openRun(await host(), runId);
      const owner = await run.foreignRoot().catch(() => undefined);
      if (owner !== undefined) {
        throw new UserError(
          `run ${plain(runId)} belongs to the checkout at ${plain(owner)}; it is stopped from there`,
        );
      }
      const seen = await run.state();
      if (seen.status !== "running" && seen.status !== "paused") {
        throw new UserError(`run ${plain(runId)} is over (${plain(seen.status)}); nothing to stop`);
      }
      if (seen.stopAfterStep !== undefined) {
        env.out(`${runId}: already marked to stop after its step; ${describeRun(seen)}\n`);
        return;
      }
      const named = seen.slug === undefined ? "" : ` (${plain(seen.slug)})`;
      await mustConfirm(
        `Stop run ${plain(runId)}${named} after its current step? The agent finishes the step it is on and stops; a gate or a pause that waits stays. kodel resume ${plain(runId)} lets it go on.`,
      );
      const decision = await run.stopAfterStep();
      if (!decision.ok)
        throw new UserError(`${decision.error.code}: ${plain(decision.error.message)}`);
      env.out(`${runId}: ${stopLine(decision.state)}\n`);
    });

  runGroup
    .command("link <run> <key>")
    .description(
      "Tie a run started without a task to a task afterwards: its history and reports go by the task, and the task lists the run (a person's command)",
    )
    .action(async (runId: string, typed: string) => {
      requireHuman();
      const run = await openRun(await host(), runId);
      const owner = await run.foreignRoot().catch(() => undefined);
      if (owner !== undefined) {
        throw new UserError(
          `run ${plain(runId)} belongs to the checkout at ${plain(owner)}; it is linked from there`,
        );
      }
      const seen = await run.state();
      if (seen.taskKey !== undefined) {
        if (seen.taskKey.toUpperCase() === typed.trim().toUpperCase()) {
          env.out(`${runId}: already tied to task ${plain(seen.taskKey)}\n`);
          return;
        }
        throw new UserError(
          `run ${plain(runId)} is already tied to task ${plain(seen.taskKey)}; a run belongs to one task`,
        );
      }
      const named = seen.slug === undefined ? "" : ` (${plain(seen.slug)})`;
      await mustConfirm(
        `Link run ${plain(runId)}${named} to task ${plain(typed)}? From now on its history and reports go by the task, and the task lists the run; a run belongs to one task, so this is not undone.`,
      );
      const out = await run.linkTask(typed, { by: "person" });
      if (!out.decision.ok) {
        throw new UserError(`${out.decision.error.code}: ${plain(out.decision.error.message)}`);
      }
      const key = plain(out.key ?? typed);
      env.out(
        `${runId}: ${out.decision.noop === true ? "already tied to" : "linked to"} task ${key}\n`,
      );
      if (out.warning !== undefined) env.out(`warning: ${plain(out.warning)}\n`);
    });

  runGroup
    .command("cancel <run>")
    .description(
      "End a run that will not go on as canceled; its task, branch and worktree stay (a person's command)",
    )
    .requiredOption("--reason <text>", "why the run is canceled (kept in its history)")
    .action(async (runId: string, opts: { reason: string }) => {
      requireHuman();
      const reasonError = checkReason(opts.reason);
      if (reasonError) throw new UserError(`${reasonError.code}: ${reasonError.message}`);
      // What the person is asked about, as far as it can be read; a run that cannot be read is
      // refused by the cancel itself, with its reason.
      const seen = await (await host())
        .open(runId)
        .then((run) => run?.state())
        .catch(() => undefined);
      const named = seen?.slug === undefined ? "" : ` (${plain(seen.slug)})`;
      const keeps =
        seen?.taskKey === undefined
          ? "its task, branch and worktree stay as they are"
          : `task ${plain(seen.taskKey)} stays open, and the branch and worktree stay`;
      await mustConfirm(`Cancel run ${plain(runId)}${named}? It ends for good; ${keeps}.`);
      const answer = await cancelRun(await cancelPorts(), { runId, reason: opts.reason });
      if (!answer.ok) {
        throw new UserError(`${answer.error.code}: ${plain(answer.error.message)}`);
      }
      env.out(`${cancelLines(answer).map(plain).join("\n")}\n`);
    });

  program
    .command("seal <run>")
    .description("Accept the files of a finished run after a deliberate change")
    .action(async (runId: string) => {
      requireHuman();
      const sealHost = await host();
      const sealed = await sealHost.open(runId).catch(() => undefined);
      if (sealed) await warnIfForeign(sealed);
      await mustConfirm(`Accept the files of finished run ${runId} as they are now?`);
      await sealHost.seal(runId).catch((error: unknown) => {
        if (error instanceof KodelError) throw error;
        throw new UserError(error instanceof Error ? error.message : String(error));
      });
      env.out(`${runId}: sealed\n`);
    });

  // ── feedback ────────────────────────────────────────────────────────────────
  // Goes to the Kodel inbox, not to the repository: it needs no run and no config.

  program
    .command("feedback [text]")
    .description("Send a bug report, an idea or a note to the Kodel developers")
    .option("--type <type>", "bug, feature or feedback", "feedback")
    .option("-m, --message <text>", 'the text (or pass it as the argument, or "-" for stdin)')
    .option(
      "-y, --yes",
      "send without asking (a person is asked first; a script or an agent must pass this)",
    )
    .option("--json", "print the answer as JSON")
    .addHelpText(
      "after",
      `
Examples:
  kodel feedback "gate refuses to run in tmux" --type bug
  echo "long description" | kodel feedback - --type feature --yes`,
    )
    .action(
      async (
        arg: string | undefined,
        opts: { type: string; message?: string; yes?: boolean; json?: boolean },
      ) => {
        if (!isFeedbackType(opts.type)) {
          throw new UserError(`--type is bug, feature or feedback, not "${plain(opts.type)}"`);
        }
        if (opts.message !== undefined && arg !== undefined) {
          throw new UserError("give the text as the argument or as --message, not both");
        }
        let text = opts.message ?? arg;
        if (text === "-") {
          // Both are a terminal only when a person typed the command, and then nothing is piped in.
          if (env.interactive)
            throw new UserError('"-" reads a pipe: echo "text" | kodel feedback -');
          text = await (env.readStdin?.() ?? Promise.resolve(""));
        }
        // The person or the agent may have pasted a log; what looks like a secret does not leave.
        text = text === undefined ? undefined : redactText(text.trim());
        if (!text) throw new UserError('a text is needed: kodel feedback "what went wrong"');
        if (text.length > FEEDBACK_MESSAGE_MAX) {
          throw new UserError(
            `the text is ${text.length} characters, the most is ${FEEDBACK_MESSAGE_MAX}`,
          );
        }
        const input = {
          type: opts.type,
          message: text,
          context: feedbackContext(pkg.version),
        };
        // What leaves the machine is shown before it leaves, and again to an agent that passes --yes;
        // with --json it goes to stderr so the answer on stdout stays one JSON document.
        (opts.json ? env.err : env.out)(`To ${FEEDBACK_ENDPOINT}:\n${safeJson(input)}\n`);
        if (!opts.yes) {
          if (!env.interactive) {
            throw new UserError("nothing was sent: no terminal to ask on, pass --yes to send it");
          }
          await mustConfirm("Send this?");
        }
        const id = await submitFeedback(env.fetch ?? fetch, input).catch((error: unknown) => {
          throw new UserError(error instanceof Error ? error.message : String(error));
        });
        // The id comes from the server, so it is cleaned like anything else shown to a person.
        env.out(opts.json ? `${safeJson({ id })}\n` : `sent: ${plain(id)}\n`);
      },
    );

  // ── tasks ───────────────────────────────────────────────────────────────────
  // The same service the MCP tools use, so a person and an agent get the same rules. Tasks carry no
  // trust decision, so (unlike `gate`) nothing here needs a terminal, except `task approve`.

  /**
   * A task made or changed from a script or a command the engine runs counts as an agent's: only a
   * person at a terminal makes a task `kodel serve` may start without `kodel task approve`.
   */
  function byPerson(): boolean {
    return env.interactive && env.environment?.KODEL_ENGINE === undefined;
  }

  async function tasksService(): Promise<TaskService> {
    return (await openedTasks()).service;
  }

  async function openedTasks(): Promise<Awaited<ReturnType<typeof openTaskService>>> {
    let opened: Awaited<ReturnType<typeof openTaskService>>;
    try {
      opened = await openTaskService({
        storeRoot: await storeRoot(),
        env: env.environment ?? process.env,
      });
    } catch (error) {
      if (error instanceof KodelError) {
        throw new UserError(`${error.code}: ${plain(error.message)}`);
      }
      throw error;
    }
    return opened;
  }

  /** The answer of the service, or a refusal as an error of the command. */
  function answered(result: ToolResult): Record<string, unknown> {
    if (!result.ok) throw new UserError(formatFailure(result, plain));
    return result;
  }

  const collect = (value: string, previous: string[] = []) => [...previous, value];

  function fieldsOf(pairs: string[] | undefined): Record<string, string> | undefined {
    if (!pairs?.length) return undefined;
    const fields: Record<string, string> = {};
    for (const pair of pairs) {
      const at = pair.indexOf("=");
      if (at < 1) throw new UserError(`--field takes name=value, not "${plain(pair)}"`);
      fields[pair.slice(0, at)] = pair.slice(at + 1);
    }
    return fields;
  }

  registerAgentCommands(program, withPlural, {
    cwd: env.cwd,
    out: env.out,
    environment: env.environment ?? {},
    root: async () => (await project()).root,
    fail: (message: string): never => {
      throw new UserError(message);
    },
    requireHuman,
    mustConfirm,
    ...(env.sessionLauncher ? { launcher: env.sessionLauncher } : {}),
    ...(env.ptyProbe ? { ptyProbe: env.ptyProbe } : {}),
    ...(env.terminalSize ? { terminalSize: env.terminalSize } : {}),
    ...(env.platform ? { platform: env.platform } : {}),
    ...(env.outIsTerminal ? { outIsTerminal: true } : {}),
    project: agentProject,
    ...(env.agent === undefined
      ? {}
      : (({ launcher: _launcher, engines: _engines, ...seams }) => seams)(env.agent)),
  });

  registerPluginCommands(program, {
    out: env.out,
    environment: env.environment ?? {},
    root: async () => (await project()).root,
    fail: (message: string): never => {
      throw new UserError(message);
    },
    requireHuman,
    mustConfirm,
    ...(env.readStdin ? { readStdin: env.readStdin } : {}),
    ...(env.readSecretLine ? { readSecretLine: env.readSecretLine } : {}),
  });

  registerConnectorCommands(program, {
    out: env.out,
    environment: env.environment ?? {},
    root: async () => (await project()).root,
    fail: (message: string): never => {
      throw new UserError(message);
    },
    requireHuman,
    mustConfirm,
  });

  const task = withPlural(program.command("task")).description(
    "The tasks of this project (where they are kept: docs/tasks.md)",
  );

  task
    .command("add <title>")
    .description("Create a task")
    .option("--body <text>", "what the problem is")
    .option("--priority <name>", "a priority of the tracker (see: task schema)")
    .option("--type <name>", "a task type of the tracker")
    .option("--comment <text>", "a note to add")
    .option("--run <id>", "the pipeline run the task was found in")
    .option("--parent <key>", "make it a subtask of this task")
    .option("--depends-on <key>", "a task it waits for; repeat for more", collect)
    .option("--conflicts-with <key>", "a task it must not run beside; repeat for more", collect)
    .option("--field <name=value>", "a tracker field; repeat for more", collect)
    .option("--source <name>", "the task source to create it in (tasks.default_create without it)")
    .action(async (title: string, opts: Record<string, string | string[] | undefined>) => {
      const service = await tasksService();
      const input: NewTask & { source?: string } = { title };
      if (typeof opts.source === "string") input.source = opts.source;
      if (typeof opts.body === "string") input.body = opts.body;
      if (typeof opts.priority === "string") input.priority = opts.priority;
      if (typeof opts.type === "string") input.type = opts.type;
      if (typeof opts.comment === "string") input.comment = opts.comment;
      if (typeof opts.run === "string") input.run = opts.run;
      if (typeof opts.parent === "string") input.parent = opts.parent;
      if (Array.isArray(opts.dependsOn)) input.depends_on = opts.dependsOn;
      if (Array.isArray(opts.conflictsWith)) input.conflicts_with = opts.conflictsWith;
      const fields = fieldsOf(opts.field as string[] | undefined);
      if (fields) input.fields = fields;
      if (!byPerson()) input.created_by = "agent";
      const made = answered(await service.create(input)).task as Task;
      env.out(`created ${plain(made.key)}: ${plain(made.title)}\n`);
    });

  task
    .command("list")
    .description("List the tasks; the unfinished ones unless --state says otherwise")
    .option("--state <states...>", "todo, progress, done (a list, or comma separated)")
    .option("--status <name>", "an exact status of the tracker")
    .option("--priority <name>", "a priority of the tracker")
    .option("--parent <key>", "only the subtasks of this task")
    .option("--top-level", "leave subtasks out")
    .option("--run <id>", "only tasks attached to this run")
    .option("--source <name>", "only the tasks of this source")
    .option("--limit <n>", "how many (default 50, at most 200)", (v) => Number.parseInt(v, 10))
    .option("--cursor <text>", "the `next` of a previous page")
    .option("--json", "print the answer as JSON")
    .option("--no-headers", "do not print the header row")
    .action(async (opts: Record<string, unknown>) => {
      const service = await tasksService();
      const filter: Partial<TaskFilter> & { source?: string } = {};
      if (typeof opts.source === "string") filter.source = opts.source;
      if (Array.isArray(opts.state)) {
        filter.state = opts.state.flatMap((s: string) =>
          s.split(",").map((x) => x.trim()),
        ) as TaskFilter["state"];
      }
      if (typeof opts.status === "string") filter.status = opts.status;
      if (typeof opts.priority === "string") filter.priority = opts.priority;
      if (typeof opts.parent === "string") filter.parent = opts.parent;
      if (opts.topLevel === true) filter.top_level = true;
      if (typeof opts.run === "string") filter.run = opts.run;
      if (typeof opts.limit === "number") filter.limit = opts.limit;
      if (typeof opts.cursor === "string") filter.cursor = opts.cursor;
      const answer = answered(await service.list(filter));
      if (opts.json) {
        env.out(`${safeJson(answer)}\n`);
        return;
      }
      const tasks = answer.tasks as TaskSummary[];
      if (tasks.length === 0) env.out("no tasks\n");
      if (tasks.length > 0) {
        for (const line of formatTaskTable(tasks, plain, opts.headers !== false))
          env.out(`${line}\n`);
      }
      if (typeof answer.next === "string") {
        // A cursor belongs to the filter it came from, so the hint repeats the filter.
        const again = [
          ...(Array.isArray(opts.state) ? ["--state", opts.state.join(",")] : []),
          ...(typeof opts.status === "string" ? ["--status", opts.status] : []),
          ...(typeof opts.priority === "string" ? ["--priority", opts.priority] : []),
          ...(typeof opts.parent === "string" ? ["--parent", opts.parent] : []),
          ...(opts.topLevel === true ? ["--top-level"] : []),
          ...(typeof opts.run === "string" ? ["--run", opts.run] : []),
          ...(typeof opts.source === "string" ? ["--source", opts.source] : []),
          ...(typeof opts.limit === "number" ? ["--limit", String(opts.limit)] : []),
          "--cursor",
          answer.next,
        ].map((a) => (/^[\w.,=-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`));
        env.out(`more: kodel task list ${again.join(" ")}\n`);
      }
      if (answer.truncated === true) env.out("the list may be incomplete\n");
      env.err(formatProblems(answer.problems as { message: string }[], plain));
    });

  task
    .command("show <key>")
    .description("Show a task in full")
    .option("--json", "print the answer as JSON")
    .action(async (key: string, opts: { json?: boolean }) => {
      const service = await tasksService();
      const answer = answered(await service.get({ key }));
      if (opts.json) {
        env.out(`${safeJson(answer)}\n`);
        return;
      }
      env.out(formatTask(answer.task as Task, answer.subtasks as SubtaskRef[], plain));
    });

  task
    .command("set <key>")
    .description("Change a task")
    .option("--status <name>", "the status to move it to")
    .option("--priority <name>", "a priority of the tracker")
    .option("--type <name>", "a task type of the tracker")
    .option("--title <text>", "a new title")
    .option("--body <text>", "a new text")
    .option("--comment <text>", "a note to add (it never replaces an earlier one)")
    .option("--add-run <id>", "attach a pipeline run")
    .option("--parent <key>", "move it under another task")
    .option("--depends-on <key>", "the tasks it waits for, as the whole list; repeat", collect)
    .option("--add-depends-on <key>", "a task it waits for; repeat for more", collect)
    .option("--remove-depends-on <key>", "a task it no longer waits for; repeat", collect)
    .option(
      "--conflicts-with <key>",
      "the tasks it must not run beside, as the whole list; repeat",
      collect,
    )
    .option("--add-conflicts-with <key>", "a task it must not run beside; repeat", collect)
    .option(
      "--remove-conflicts-with <key>",
      "a task it may run beside again (removed on both tasks); repeat",
      collect,
    )
    .option(
      "--clear <name>",
      "empty a field: body, priority, type, parent, depends_on, conflicts_with or fields.<name>",
      collect,
    )
    .option("--field <name=value>", "a tracker field; repeat for more", collect)
    .action(async (key: string, opts: Record<string, string | string[] | undefined>) => {
      const service = await tasksService();
      const patch: TaskPatch = {};
      if (typeof opts.status === "string") patch.status = opts.status;
      if (typeof opts.priority === "string") patch.priority = opts.priority;
      if (typeof opts.type === "string") patch.type = opts.type;
      if (typeof opts.title === "string") patch.title = opts.title;
      if (typeof opts.body === "string") patch.body = opts.body;
      if (typeof opts.comment === "string") patch.comment = opts.comment;
      if (typeof opts.addRun === "string") patch.add_run = opts.addRun;
      if (typeof opts.parent === "string") patch.parent = opts.parent;
      if (Array.isArray(opts.clear)) patch.clear = opts.clear;
      if (Array.isArray(opts.dependsOn)) patch.depends_on = opts.dependsOn;
      if (Array.isArray(opts.addDependsOn)) patch.add_depends_on = opts.addDependsOn;
      if (Array.isArray(opts.removeDependsOn)) patch.remove_depends_on = opts.removeDependsOn;
      if (Array.isArray(opts.conflictsWith)) patch.conflicts_with = opts.conflictsWith;
      if (Array.isArray(opts.addConflictsWith)) patch.add_conflicts_with = opts.addConflictsWith;
      if (Array.isArray(opts.removeConflictsWith)) {
        patch.remove_conflicts_with = opts.removeConflictsWith;
      }
      const fields = fieldsOf(opts.field as string[] | undefined);
      if (fields) patch.fields = fields;
      if (!byPerson()) patch.by_agent = true;
      const answer = answered(await service.update({ key, ...patch }));
      const changed = answer.task as Task;
      env.out(`updated ${plain(changed.key)}: ${plain(changed.status)}\n`);
      if (typeof answer.open_subtasks === "number") {
        env.out(`note: ${answer.open_subtasks} subtask(s) are still open\n`);
      }
    });

  task
    .command("approve <key>")
    .description(
      "Approve a task an agent made or changed, so that kodel daemon may start it (a person's command)",
    )
    .action(async (key: string) => {
      requireHuman();
      const service = await tasksService();
      const read = answered(await service.get({ key }));
      const shown = read.task as Task;
      env.out(formatTask(shown, read.subtasks as SubtaskRef[], plain));
      if (!needsApproval(shown)) {
        env.out(`${plain(shown.key)} does not wait for an approval\n`);
        return;
      }
      // What it would be started in (TASK-WS): the template its labels and type choose now. An agent's later change
      // of them waits for a new approval, so what is approved here is what starts.
      const { dataDir } = await project();
      let where: string;
      try {
        const chosen = chooseWorkspaceTemplate(
          resolveBase(env.environment ?? process.env),
          dataDir,
          {
            ...(shown.labels === undefined ? {} : { labels: shown.labels }),
            ...(shown.type === undefined ? {} : { type: shown.type }),
          },
        );
        where =
          chosen === undefined
            ? "no workspace template"
            : `workspace template ${plain(chosen.slug)}${chosen.post_setup.length > 0 ? ` (post_setup: ${chosen.post_setup.length} command(s))` : ""}${chosen.layer?.mode === undefined ? "" : `, sandbox ${chosen.layer.mode}`}${chosen.layer?.docker?.image === undefined ? "" : `, image ${plain(chosen.layer.docker.image)}`}`;
      } catch (error) {
        where = `the workspace template cannot be chosen: ${plain(error instanceof Error ? error.message : String(error))}`;
      }
      env.out(`${where}\n`);
      await mustConfirm(`Approve ${plain(shown.key)} as shown, so that kodel daemon may start it?`);
      const answer = answered(await service.approve({ key: shown.key, seen: shown.updated_at }));
      env.out(`approved ${plain((answer.task as Task).key)}\n`);
    });

  task
    .command("publish <key>")
    .description(
      "Publish a task to another task source: make it there, move its runs and close this one (a person's command)",
    )
    .requiredOption("--to <source>", "the task source to publish it to (see: task doctor)")
    .action(async (key: string, opts: { to: string }) => {
      requireHuman();
      const service = await tasksService();
      const read = answered(await service.get({ key }));
      const shown = read.task as Task;
      env.out(formatTask(shown, read.subtasks as SubtaskRef[], plain));
      await mustConfirm(
        `Publish ${plain(shown.key)} to ${plain(opts.to)}, move its runs there and close ${plain(shown.key)}?`,
      );
      const answer = answered(await service.publish({ key: shown.key, to: opts.to }));
      const made = answer.task as Task;
      const runs = answer.runs as string[];
      env.out(`published ${plain(shown.key)} as ${plain(made.key)}`);
      env.out(made.url === undefined ? "\n" : ` (${plain(made.url)})\n`);
      if (runs.length > 0) env.out(`runs moved: ${plain(runs.join(", "))}\n`);
      for (const left of (answer.left as string[] | undefined) ?? []) {
        env.out(`not carried: ${plain(left)}\n`);
      }
      for (const problem of (answer.problems as string[] | undefined) ?? []) {
        env.out(`problem: ${plain(problem)}\n`);
      }
    });

  task
    .command("schema [key]")
    .description("Show the statuses, priorities, types and fields of the tracker")
    .option("--type <name>", "the fields for creating this type")
    .option("--source <name>", "the task source to describe (tasks.default_create without it)")
    .option("--json", "print the answer as JSON")
    .action(
      async (key: string | undefined, opts: { type?: string; source?: string; json?: boolean }) => {
        const service = await tasksService();
        const query: { key?: string; type?: string; source?: string } = {};
        if (key !== undefined) query.key = key;
        if (opts.type !== undefined) query.type = opts.type;
        if (opts.source !== undefined) query.source = opts.source;
        const answer = answered(await service.schema(query));
        env.out(
          opts.json
            ? `${safeJson(answer)}\n`
            : formatSchema(answer as unknown as Parameters<typeof formatSchema>[0], plain),
        );
      },
    );

  task
    .command("doctor")
    .description("Check that the task adapter is set up and can be reached")
    .action(async () => {
      const opened = await openedTasks();
      const answer = answered(await opened.service.verify());
      const problems = answer.problems as { message: string }[];
      env.out(`adapter: ${plain(String(answer.adapter))}\n`);
      for (const source of opened.service.sourceInfo()) {
        if (opened.service.sources.length < 2) break;
        const marks = [
          source.kind,
          source.prefix,
          source.default_create ? "default" : undefined,
          `create: ${source.create}`,
          `transition: ${source.transition}`,
        ];
        env.out(
          `source: ${plain(source.name)} (${plain(marks.filter((m) => m !== undefined).join(", "))})\n`,
        );
      }
      // Where they are kept is the person's setting of the project on this machine (TASK-SCVH).
      env.out(`settings: ${plain(opened.home.file)}\n`);
      // The local source is always there: its files are.
      env.out(`tasks: ${plain(opened.folder)}\n`);
      if (problems.length === 0) {
        env.out("ok\n");
        return;
      }
      for (const p of problems) env.out(`problem: ${plain(p.message)}\n`);
      throw new UserError(`${problems.length} problem(s) found`);
    });

  try {
    await program.parseAsync(attachmentShowArgs(argv), { from: "user" });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof UserError || error instanceof KodelError) {
      env.err(`kodel: ${plain(error.message)}\n`);
      return 1;
    }
    throw error;
  }
}
