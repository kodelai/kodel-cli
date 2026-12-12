/**
 * The common Session interface (TASK-KDJS): start, own, observe and stop one long-running process.
 * Pure: no file system, process or clock access. An adapter (local pipes, local PTY, a remote runner)
 * implements `SessionAdapter`; `deriveStatus` is the one place that turns what is stored into a state.
 *
 * Session errors have their own code set, outside the MCP `ERROR_CODES` (which stay pinned).
 */

import { isStarted, type Started } from "./origin";
import { ENGINE_PROFILE_NAME } from "./registry";
import type { SandboxSettings } from "./sandbox";
import type { AttachStream, ByeMessage, SdkWelcome } from "./session-frames";
import { isTerminalSize } from "./session-frames";
import { EFFORTS, type Effort, type SessionEvent } from "./sessions/events";

export const SESSION_FORMAT_VERSION = 2;

export const SESSION_ERROR_CODES = [
  "UNKNOWN",
  "NOT_FOUND",
  "CANNOT_READ",
  "NEWER_FORMAT",
  "NAME_TAKEN",
  "NAME_USED",
  "SPEC_INVALID",
  "PLATFORM_UNSUPPORTED",
  "IDENTITY_UNKNOWN",
  "HOLDER_BOOT_FAILED",
  "STATE_UNWRITABLE",
  "NOT_RUNNING",
  "STILL_RUNNING",
  "UNSUPPORTED",
  "NOT_ATTACHABLE",
] as const;
export type SessionErrorCode = (typeof SESSION_ERROR_CODES)[number];

export class SessionError extends Error {
  readonly code: SessionErrorCode;
  constructor(code: SessionErrorCode, message: string) {
    super(message);
    this.name = "SessionError";
    this.code = code;
  }
}

/** The opaque grammar every adapter accepts: no `.`, `..`, separators or a leading dot. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The shape the local adapter makes (`a_<time base 36>_<random>`); it checks this before it builds a path. */
export const LOCAL_SESSION_ID_PATTERN = /^a_[0-9a-z]{9}_[0-9a-z]{4}$/;

export const isSessionId = (value: string): boolean => SESSION_ID_PATTERN.test(value);
export const isLocalSessionId = (value: string): boolean => LOCAL_SESSION_ID_PATTERN.test(value);

/** A session name: the deterministic handle a consumer finds a session again by. */
export const SESSION_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const isSessionName = (value: string): boolean => SESSION_NAME_PATTERN.test(value);
/** Names are case-folded before they become a marker: `Foo` and `foo` are one name on every file system. */
export const foldSessionName = (name: string): string => name.toLowerCase();

/**
 * `pipes` and `pty` run a program; `sdk` drives a coding agent over the engine's own protocol (TASK-FHXB): no
 * terminal, one stream of events (`sessions/events.ts`).
 */
export type SessionMode = "pipes" | "pty" | "sdk";
export const SESSION_MODES: readonly SessionMode[] = ["pipes", "pty", "sdk"];
export type SessionLifetime = "detached" | "with-starter";
export type SessionOrigin = "cli" | "host";

/**
 * The coding agent a session runs, as its starter knows it: the engine's profile name, the id of the agent's own
 * conversation (chosen by the starter, never read from what the agent prints) and the session whose conversation
 * this one continues. It names which conversation to continue, never whether anything is done.
 */
export interface SessionAgent {
  engine: string;
  session?: string;
  resumes?: string;
  /**
   * `host`: the agent works a run the host drives one step at a time (decision V13): no watcher in its holder, and
   * the host gives each step as a turn (`SessionAdapter.send` with `host`). Absent: the agent drives its run itself.
   */
  driver?: "host";
}

/** An engine's profile name, as the `engines` block spells it. */
export const AGENT_ENGINE_PATTERN = ENGINE_PROFILE_NAME;
/** The id of an agent's conversation: one word an argv can carry, never a flag. */
export const AGENT_SESSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Why an `agent` is refused, or `undefined`. Shared by the spec and by the record that stores it. */
export const agentProblem = (agent: unknown): string | undefined => {
  if (typeof agent !== "object" || agent === null || Array.isArray(agent)) {
    return "agent is not an object";
  }
  const { engine, session, resumes, driver, ...rest } = agent as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) return `agent.${unknown} is not known`;
  if (typeof engine !== "string" || !AGENT_ENGINE_PATTERN.test(engine)) {
    return "agent.engine is not a profile name";
  }
  if (
    session !== undefined &&
    (typeof session !== "string" || !AGENT_SESSION_PATTERN.test(session))
  ) {
    return "agent.session is not valid";
  }
  if (resumes !== undefined && (typeof resumes !== "string" || !isSessionId(resumes))) {
    return "agent.resumes is not a session id";
  }
  if (driver !== undefined && driver !== "host") return "agent.driver is not host";
  return undefined;
};

/**
 * What a session started by hand, with no run, is about (`worker.json`, the web UI's Worker mode): kept in a record
 * of its own, never in the stored spec. `title` is already redacted by the starter.
 */
export interface SessionWorker {
  task?: string;
  title: string;
  branch: string;
  shared: boolean;
  /** `task` was given afterwards (TS5): who tied the session to it, and when. A continuation keeps it. */
  linked?: { by: "person" | "agent"; at: number };
}

/** Why a `worker` is refused, or `undefined`. */
export const workerProblem = (worker: unknown): string | undefined => {
  if (typeof worker !== "object" || worker === null || Array.isArray(worker)) {
    return "worker is not an object";
  }
  const { task, title, branch, shared, linked, ...rest } = worker as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) return `worker.${unknown} is not known`;
  if (task !== undefined && (typeof task !== "string" || task === "" || task.length > 100)) {
    return "worker.task is not valid";
  }
  if (typeof title !== "string" || title.length > 200) return "worker.title is not valid";
  if (typeof branch !== "string" || branch === "" || branch.length > 300) {
    return "worker.branch is not valid";
  }
  if (typeof shared !== "boolean") return "worker.shared is not a boolean";
  if (linked !== undefined) {
    const { by, at, ...more } = (linked ?? {}) as Record<string, unknown>;
    if (
      typeof linked !== "object" ||
      linked === null ||
      Object.keys(more).length > 0 ||
      (by !== "person" && by !== "agent") ||
      typeof at !== "number" ||
      !Number.isInteger(at) ||
      at < 0 ||
      task === undefined
    ) {
      return "worker.linked is not valid";
    }
  }
  return undefined;
};

/** How an engine of an sdk session may act without asking (D-1): what it still asks is refused by the holder. */
export type SdkPermissions = "dontAsk" | "auto";

/**
 * What an sdk session (`mode: sdk`) needs beyond its argv. It goes to the holder on its stdin and is never
 * stored: the prompt, the environment of the watcher and its command stay out of every file.
 */
export interface SessionSdk {
  /** The engine's profile name: which adapter of the holder drives the program. */
  engine: string;
  permissions: SdkPermissions;
  model?: string;
  /** How hard it reasons; none: the engine's own default. */
  effort?: Effort;
  /**
   * The engine may write nothing (a manager of the node): where it has a sandbox of its own, every turn runs in it
   * read-only and without the network.
   */
  readOnly?: true;
  /** The text of the first turn. */
  prompt: string;
  /**
   * What the person said in the first turn, when the prompt is more than that (a manager's rules and recap come first):
   * the feed's `message.person` of that turn is this, not the prompt. Never stored beside the spec.
   */
  personText?: string;
  /**
   * Kodel's own words that come first in the prompt (the notes of a manager's cards gathered while it slept): the feed
   * shows them as kodel's (`message.kodel`), before the person's. Never stored beside the spec.
   */
  kodelText?: string;
  /** A new conversation with this id (the starter chose it), or one to continue; neither for an engine that names its own. */
  session?: string;
  resume?: string;
  /**
   * The watcher (`kodel wait <run> --json --timeout 600`): started by the holder, again and again, to tell the
   * agent of a person's decision. Absent: nobody is told.
   */
  wake?: {
    argv: string[];
    env: Record<string, string>;
    /**
     * `children`: the watcher of a manager session of the node, which tells it of the agents it started (the look is
     * `argv`, the audit line names `name`). Absent: the watcher of a run's agent, `kodel wait`.
     */
    kind?: "children";
    name?: string;
  };
  /**
   * The prompt is the words of a person (a session started by hand): the holder shows it in the feed as the
   * person's message and begins the turn as theirs. An input of the holder, never stored.
   */
  person_first?: boolean;
  /**
   * The holder ends the session when nothing has happened in it for this long after a turn (no message, no turn, and,
   * for a manager, no agent it started that still works): the process is freed, and the next message continues the
   * conversation in a new session (`resume`). The end is `exited` with code 0, and no stop record. Absent: never.
   */
  idle_stop_ms?: number;
  /**
   * The worker's MCP server, which the HOLDER runs outside the engine and serves to it over HTTP with a token of the
   * session (TASK-M4CA): the engine never starts kodel's server itself. Absent: the engine's argv says what it starts.
   */
  mcp?: { argv: string[]; env: Record<string, string> };
}

/** The sandbox a session's engine runs in (TASK-M4CA). An input of the holder, never stored. */
export interface SessionSandbox {
  /** The person's settings with the mode in force (`KODEL_SANDBOX` already applied by the starter). */
  settings: SandboxSettings;
  /** The node's state base: closed to the engine, but for its private home and its engine's sign-in folder. */
  stateBase: string;
  /** The working copy the engine may write. */
  area: string;
  /** The person's home folder, closed to the engine; the holder's own `HOME` when absent. */
  homeDir?: string;
}

/** The shortest and the longest `idle_stop_ms`: a minute, a week. */
export const IDLE_STOP_LIMITS = { min: 60_000, max: 7 * 24 * 3_600_000 } as const;

const sdkProblem = (sdk: unknown): string | undefined => {
  if (typeof sdk !== "object" || sdk === null || Array.isArray(sdk)) return "sdk is not an object";
  const {
    engine,
    permissions,
    model,
    effort,
    readOnly,
    prompt,
    personText,
    kodelText,
    session,
    resume,
    wake,
    person_first,
    idle_stop_ms,
    mcp,
    ...rest
  } = sdk as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) return `sdk.${unknown} is not known`;
  if (typeof engine !== "string" || !AGENT_ENGINE_PATTERN.test(engine)) {
    return "sdk.engine is not a profile name";
  }
  if (permissions !== "dontAsk" && permissions !== "auto") return "sdk.permissions is not valid";
  if (model !== undefined && (typeof model !== "string" || model === "" || model.length > 256)) {
    return "sdk.model is not valid";
  }
  if (effort !== undefined && !(EFFORTS as readonly unknown[]).includes(effort)) {
    return "sdk.effort is not valid";
  }
  if (readOnly !== undefined && readOnly !== true) return "sdk.readOnly is not valid";
  if (typeof prompt !== "string") return "sdk.prompt is not a string";
  if (personText !== undefined && typeof personText !== "string") {
    return "sdk.personText is not a string";
  }
  if (kodelText !== undefined && typeof kodelText !== "string") {
    return "sdk.kodelText is not a string";
  }
  if (person_first !== undefined && typeof person_first !== "boolean") {
    return "sdk.person_first is not a boolean";
  }
  if (
    idle_stop_ms !== undefined &&
    (typeof idle_stop_ms !== "number" ||
      !Number.isInteger(idle_stop_ms) ||
      idle_stop_ms < IDLE_STOP_LIMITS.min ||
      idle_stop_ms > IDLE_STOP_LIMITS.max)
  ) {
    return "sdk.idle_stop_ms is not a whole number of milliseconds between a minute and a week";
  }
  for (const [key, id] of [
    ["session", session],
    ["resume", resume],
  ] as const) {
    if (id !== undefined && (typeof id !== "string" || !AGENT_SESSION_PATTERN.test(id))) {
      return `sdk.${key} is not valid`;
    }
  }
  if (session !== undefined && resume !== undefined)
    return "give at most one of sdk.session or sdk.resume";
  if (mcp !== undefined) {
    const { argv, env } = (typeof mcp === "object" && mcp !== null ? mcp : {}) as {
      argv?: unknown;
      env?: unknown;
    };
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== "string")) {
      return "sdk.mcp.argv is not valid";
    }
    if (
      typeof env !== "object" ||
      env === null ||
      Object.entries(env).some(([k, v]) => !ENV_NAME.test(k) || typeof v !== "string")
    ) {
      return "sdk.mcp.env is not valid";
    }
  }
  if (wake !== undefined) {
    if (typeof wake !== "object" || wake === null) return "sdk.wake is not an object";
    const { argv, env, kind, name } = wake as {
      argv?: unknown;
      env?: unknown;
      kind?: unknown;
      name?: unknown;
    };
    if (kind !== undefined && kind !== "children") return "sdk.wake.kind is not known";
    if (name !== undefined && (typeof name !== "string" || name.length > 64)) {
      return "sdk.wake.name is not valid";
    }
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== "string")) {
      return "sdk.wake.argv is not valid";
    }
    if (
      typeof env !== "object" ||
      env === null ||
      Object.entries(env).some(([k, v]) => !ENV_NAME.test(k) || typeof v !== "string")
    ) {
      return "sdk.wake.env is not valid";
    }
  }
  return undefined;
};

export interface SessionSpec {
  /** One of `command` (run through a shell) or `argv` (no shell). */
  command?: string;
  argv?: string[];
  /** Absolute. The holder's own working directory never leaks into the child. */
  cwd: string;
  env?: Record<string, string>;
  inheritEnv?: boolean;
  /** Keep the child's stdin open for `send` (off by default: a program that reads stdin would wait for it). */
  input?: boolean;
  timeoutMs?: number;
  name?: string;
  mode?: SessionMode;
  /** The first size of the terminal of a `pty` session (only `pty`). Never stored: the size is the attached terminal's. */
  size?: { cols: number; rows: number };
  lifetime?: SessionLifetime;
  origin?: SessionOrigin;
  parent?: string;
  /** Kept in a record of its own (`agent.json`), never in the stored spec. */
  agent?: SessionAgent;
  /** Who started the session, as a kind; kept at the top level of `session.json` (`startedBy`), never in the stored spec. */
  startedBy?: Started;
  /** A session a person started by hand, with no run: kept in a record of its own (`worker.json`), never in the stored spec. */
  worker?: SessionWorker;
  /** Only with `mode: sdk`, and needed by it. Never stored. */
  sdk?: SessionSdk;
  /** The sandbox of the child (TASK-M4CA); only with `mode: sdk`. Never stored. */
  sandbox?: SessionSandbox;
}

/** The longest timer a process can set (Node fires at once above it). */
export const MAX_SESSION_TIMEOUT_MS = 2 ** 31 - 1;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;

const isAbsoluteCwd = (cwd: string): boolean => cwd.startsWith("/") || WINDOWS_ABSOLUTE.test(cwd);

/** Why a spec is refused, or `undefined` when it is valid. Never throws. */
export const validateSpec = (spec: SessionSpec): string | undefined => {
  const hasCommand = typeof spec.command === "string" && spec.command.length > 0;
  const hasArgv = Array.isArray(spec.argv);
  if (hasCommand === hasArgv) return "give exactly one of command or argv";
  if (hasArgv) {
    const argv = spec.argv ?? [];
    if (argv.length === 0 || argv[0] === "") return "argv is empty";
    if (argv.some((a) => typeof a !== "string")) return "argv holds a non-string";
  }
  if (typeof spec.cwd !== "string" || !isAbsoluteCwd(spec.cwd)) return "cwd must be absolute";
  if (spec.timeoutMs !== undefined) {
    if (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0) {
      return "timeoutMs must be a positive number";
    }
    if (spec.timeoutMs > MAX_SESSION_TIMEOUT_MS) return "timeoutMs is longer than 24 days";
  }
  if (spec.env !== undefined) {
    for (const [key, value] of Object.entries(spec.env)) {
      if (typeof value !== "string") return `env ${key} is not a string`;
      if (!ENV_NAME.test(key)) return `env name ${key} is not valid`;
      if (key.startsWith("KODEL_")) return `env ${key} is reserved`;
    }
  }
  if (spec.input !== undefined && typeof spec.input !== "boolean") return "input must be a boolean";
  if (spec.name !== undefined && !isSessionName(spec.name)) return "name is not valid";
  if (spec.parent !== undefined && !isLocalSessionId(spec.parent))
    return "parent is not a session id";
  if (spec.startedBy !== undefined && !isStarted(spec.startedBy)) return "startedBy is not valid";
  if (spec.agent !== undefined) {
    const problem = agentProblem(spec.agent);
    if (problem !== undefined) return problem;
  }
  if (spec.worker !== undefined) {
    const problem = workerProblem(spec.worker);
    if (problem !== undefined) return problem;
  }
  if (spec.mode !== undefined && !SESSION_MODES.includes(spec.mode)) return "mode is not valid";
  if (spec.mode === "sdk") {
    if (spec.sdk === undefined) return "mode sdk needs sdk";
    const problem = sdkProblem(spec.sdk);
    if (problem !== undefined) return problem;
    if (!hasArgv) return "mode sdk needs argv";
    if (spec.input) return "mode sdk takes no input: messages go over its socket";
    if (spec.agent !== undefined && spec.agent.engine !== spec.sdk.engine) {
      return "sdk.engine is not agent.engine";
    }
  } else if (spec.sdk !== undefined) return "sdk needs mode sdk";
  if (spec.sandbox !== undefined && spec.mode !== "sdk") return "a sandbox needs mode sdk";
  if (spec.size !== undefined) {
    if (spec.mode !== "pty") return "size needs mode pty";
    if (!isTerminalSize(spec.size)) return "size is not valid";
  }
  if (
    spec.lifetime !== undefined &&
    spec.lifetime !== "detached" &&
    spec.lifetime !== "with-starter"
  ) {
    return "lifetime is not valid";
  }
  if (spec.origin !== undefined && spec.origin !== "cli" && spec.origin !== "host") {
    return "origin is not valid";
  }
  if (spec.inheritEnv !== undefined && typeof spec.inheritEnv !== "boolean") {
    return "inheritEnv must be a boolean";
  }
  // A session started for a host outlives its starter, so it must end by itself.
  if (spec.origin === "host" && spec.lifetime !== "with-starter" && spec.timeoutMs === undefined) {
    return "a host session needs timeoutMs";
  }
  return undefined;
};

export type SessionState = "starting" | "running" | "exited" | "killed" | "lost";
export const TERMINAL_STATES: readonly SessionState[] = ["exited", "killed", "lost"];
export const isTerminalState = (state: SessionState): boolean => TERMINAL_STATES.includes(state);

export type KilledReason = "stopped" | "timeout" | "start_late" | "rules_unknown" | "holder_error";

/**
 * Who asked for a stop: a person (`kodel agent stop`), or kodel itself when the run of the session was over
 * (`finish`). A stop record that does not say is a person's: nobody else may be taken for the person's word.
 */
export type StopAsker = "person" | "finish";
/**
 * A note on a person's stop: it came through a manager's server (`manager`), the web page (`web`) or the node's
 * local socket (`local`). Decides nothing; a reader that does not know it reads the person's stop.
 */
export type StopVia = "manager" | "web" | "local";
export const STOP_VIAS: readonly StopVia[] = ["manager", "web", "local"];
/** The `by` of a stop record, per asker. `stop` is what every record said before the askers were told apart. */
export const STOP_BY: Readonly<Record<StopAsker, string>> = { person: "stop", finish: "finish" };
export const stopAskerOf = (by: string): StopAsker => (by === STOP_BY.finish ? "finish" : "person");

export interface SessionStatus {
  state: SessionState;
  exitCode?: number;
  signal?: string;
  reason?: KilledReason | "no_status" | "holder_gone";
  /**
   * Somebody asked for the session to be stopped, and who (the stop record). It is read beside whatever the
   * record says of the end: a stop that ended only what a holder left behind (a record that was final already)
   * changes no `reason`, and is a stop all the same. Never set while the session is live.
   */
  stoppedBy?: StopAsker;
  /** The note on the stop record (`manager`); it changes no reading of `stoppedBy`. */
  stoppedVia?: StopVia;
  /** True when the child still runs although the session is over (a consumer treats it as unfinished). */
  childAlive?: boolean;
  lastOutputAt?: number;
  since?: number;
  /**
   * Only for a session whose holder went away without recording its child's end, with the recorded child gone:
   * what is left of the child's process group could not be looked at (`unread`: the process table, the boot
   * time, or whether the process that has the group's number is the recorded child; `childAlive` is then about the recorded child alone), or the group's number belongs to another
   * process now (`stranger`: nothing of the session is left), or processes are in the group with no leader
   * (`leaderless`: they may be the session's or, the number given out again, another program's; `childAlive` is
   * set, `leftover` names them, and kodel never signals them). Absent when the group is empty, or need not be
   * looked at.
   */
  group?: "unread" | "stranger" | "leaderless";
  /** With `group: "leaderless"`: the processes of the group; `command` is there when it was asked for and read. */
  leftover?: LeftoverProcess[];
}

/** A process of a session's group that kodel does not signal: a person looks at it and ends it. */
export interface LeftoverProcess {
  pid: number;
  command?: string;
}

/**
 * What a person is told of a group without its leader: kodel signalled nothing, which processes are there,
 * and what to do. One text for `agent stop`, `agent rm` and `agent prune`.
 */
export const leftoverInstruction = (id: string, leftover: readonly LeftoverProcess[]): string => {
  const pids = leftover.map((p) =>
    p.command === undefined ? `${p.pid}` : `${p.pid} (${p.command})`,
  );
  return (
    `the process kodel started for ${id} is gone, and its process group still has ` +
    `${pids.length === 0 ? "processes" : pids.join(", ")}. kodel cannot tell whether they are this agent's or ` +
    "another program's (the group's number may have been given out again), so it signals none of them. " +
    "Look at each (`ps -o pid,lstart,command -p <pid>`), end the ones that are this agent's yourself " +
    `(\`kill <pid>\`), then run \`kodel agent stop ${id}\`: it settles the record once none is left`
  );
};

/** What an adapter hands to `deriveStatus`: facts only, read once. */
export interface SessionSnapshot {
  exists: boolean;
  session: "missing" | "unreadable" | { v: number; started: number };
  status:
    | "missing"
    | "unreadable"
    | { state: SessionState; exitCode?: number; signal?: string; reason?: SessionStatus["reason"] };
  holderAlive: boolean;
  childAlive: boolean;
  /** The stop record: who asked, when it is there and can be read. */
  stop: "missing" | "unreadable" | StopAsker;
  /** The note on the stop record, when it is there and is one this build knows. */
  stopVia?: StopVia;
}

/**
 * Whether a person stopped the session. The stop record says so for any end the status record names (a holder
 * that had recorded its own end before the person stopped what was left is stopped by the person too). A status
 * that says `stopped` and names no asker (an adapter that keeps no stop record) is the person's.
 */
export const stoppedByPerson = (status: SessionStatus): boolean =>
  status.stoppedBy === "person" || (status.reason === "stopped" && status.stoppedBy === undefined);

export type DerivedStatus =
  | { ok: true; status: SessionStatus }
  | { ok: false; code: "UNKNOWN" | "CANNOT_READ" | "NEWER_FORMAT" };

/** The default time a session may stay `starting` without a `status.json`. */
export const DEFAULT_START_GRACE_MS = 30_000;

/**
 * The one decision table. Order matters: it is the order of the plan's design (no directory,
 * unreadable record, newer format, no status yet, terminal, running). Every answer for a session that is
 * over goes through `over`: the stop record is read for each of them, whatever the status record says, so
 * no end hides who asked for a stop; one that cannot be read is `CANNOT_READ`, never "nobody asked".
 */
export const deriveStatus = (
  snap: SessionSnapshot,
  now: number,
  graceMs: number = DEFAULT_START_GRACE_MS,
): DerivedStatus => {
  if (!snap.exists) return { ok: false, code: "UNKNOWN" };
  if (snap.session === "missing" || snap.session === "unreadable") {
    return { ok: false, code: "CANNOT_READ" };
  }
  if (snap.session.v > SESSION_FORMAT_VERSION) return { ok: false, code: "NEWER_FORMAT" };
  if (snap.status === "unreadable") return { ok: false, code: "CANNOT_READ" };
  const over = (status: SessionStatus): DerivedStatus => {
    if (snap.stop === "unreadable") return { ok: false, code: "CANNOT_READ" };
    if (snap.stop !== "missing") status.stoppedBy = snap.stop;
    if (snap.stop !== "missing" && snap.stopVia !== undefined) status.stoppedVia = snap.stopVia;
    return { ok: true, status };
  };
  if (snap.status === "missing") {
    if (now - snap.session.started < graceMs) return { ok: true, status: { state: "starting" } };
    return over({ state: "lost", reason: "no_status", childAlive: snap.childAlive });
  }
  const recorded = snap.status;
  if (isTerminalState(recorded.state)) {
    const status: SessionStatus = { state: recorded.state };
    if (recorded.exitCode !== undefined) status.exitCode = recorded.exitCode;
    if (recorded.signal !== undefined) status.signal = recorded.signal;
    if (recorded.reason !== undefined) status.reason = recorded.reason;
    if (snap.childAlive) status.childAlive = true;
    return over(status);
  }
  if (snap.holderAlive) return { ok: true, status: { state: recorded.state } };
  // The holder went away without recording the end: a stop record says it was stopped, else it is lost.
  if (recorded.state === "running" && snap.stop !== "missing") {
    return over({ state: "killed", reason: "stopped", childAlive: snap.childAlive });
  }
  return over({ state: "lost", reason: "holder_gone", childAlive: snap.childAlive });
};

/**
 * Bytes a `send` writes for a PTY session. A bracketed paste only while the program has DEC mode 2004 on;
 * Enter is a separate write after a pause (the caller sleeps `SEND_PASTE_GAP_MS` between the two).
 */
export const SEND_PASTE_GAP_MS = 200;
export const PASTE_START = "\u001b[200~";
export const PASTE_END = "\u001b[201~";

export interface SendPlan {
  paste: string;
  submit: string;
}

export const planSend = (text: string, bracketedPaste: boolean, submit = "\r"): SendPlan => {
  // A pasted ESC[201~ would end the paste early and run the rest as typed keys.
  const safe = text.split(PASTE_END).join("");
  return { paste: bracketedPaste ? `${PASTE_START}${safe}${PASTE_END}` : safe, submit };
};

const DEC_SWITCH_START = "\u001b[?";
const isModeChar = (char: string | undefined): boolean =>
  char !== undefined && ((char >= "0" && char <= "9") || char === ";");

/**
 * Follows the program's own DEC mode 2004 switches in its output; the last one wins. A switch may set several
 * modes at once (`ESC[?1049;2004h`).
 */
export const trackBracketedPaste = (output: string, current: boolean): boolean => {
  let on = current;
  let lastSwitch = -1;
  for (
    let at = output.indexOf(DEC_SWITCH_START);
    at >= 0;
    at = output.indexOf(DEC_SWITCH_START, at + 1)
  ) {
    let end = at + DEC_SWITCH_START.length;
    while (isModeChar(output[end])) end++;
    const final = output[end];
    if (final !== "h" && final !== "l") continue;
    const modes = output.slice(at + DEC_SWITCH_START.length, end).split(";");
    if (modes.includes("2004")) {
      on = final === "h";
      lastSwitch = at;
    }
  }
  // A full reset (RIS) after the last switch turns the mode off, as a program that crashed and was `reset` leaves it.
  if (output.lastIndexOf("\u001bc") > lastSwitch) on = false;
  return on;
};

/** The state `trackBracketedPasteChunk` carries from one chunk of output to the next. */
export interface PasteTrack {
  on: boolean;
  carry: string;
}

/** A switch that names more modes than fit in this is not followed across a chunk border. */
const PASTE_SWITCH_CARRY = 64;

/** The start of a switch that `text` ends in, to be finished by the next chunk. */
const openSwitch = (text: string): string => {
  const at = text.lastIndexOf("\u001b");
  if (at < 0 || text.length - at > PASTE_SWITCH_CARRY) return "";
  const tail = text.slice(at);
  if (DEC_SWITCH_START.startsWith(tail)) return tail;
  if (!tail.startsWith(DEC_SWITCH_START)) return "";
  for (let i = DEC_SWITCH_START.length; i < tail.length; i++) {
    if (!isModeChar(tail[i])) return "";
  }
  return tail;
};

/** `trackBracketedPaste` for output that arrives in chunks: a switch cut in two by a chunk border counts. */
export const trackBracketedPasteChunk = (
  chunk: string,
  previous: PasteTrack = { on: false, carry: "" },
): PasteTrack => {
  const text = previous.carry + chunk;
  return { on: trackBracketedPaste(text, previous.on), carry: openSwitch(text) };
};

export type Attachable = { ok: true } | { ok: false; reason: string };

export interface SessionCapabilities {
  pty: boolean;
  send: boolean;
  attach: boolean;
  lastOutputAt: boolean;
  /**
   * `tail` can give stdout and stderr apart. It is about the adapter, not a session: a terminal session of an
   * adapter that says `true` still has one stream and answers `UNSUPPORTED` for one of the two.
   */
  streams: boolean;
  /** The adapter can start a session of mode `sdk` (an engine driven over its protocol). */
  sdk: boolean;
}

export interface StartResult {
  id: string;
  name?: string;
}

/** `both` is the interleaved output; `stdout` and `stderr` need `capabilities().streams`. */
export type TailStream = "both" | "stdout" | "stderr";

export interface TailResult {
  text: string;
  /** False when more output was written than the ring kept. */
  complete: boolean;
}

export interface SessionListEntry {
  id: string;
  name?: string;
  /** The command as the starter gave it, redacted (a shell command, or the argv joined by spaces). */
  command?: string;
  status: SessionStatus;
  /** `pipes`, `pty` or `sdk`, as the record says; absent for an entry that could not be read. */
  mode?: SessionMode;
  /** The folder an sdk session runs in: the handover of `kodel agent attach` names it. Absent for other modes. */
  cwd?: string;
  /** The session's `agent` record, when it has one (an older session has none). Never a prompt or an argv. */
  agent?: SessionAgent & { source?: "chosen" | "observed" };
  /** The id of the session that started this one (`spec.parent`): a link, never a cascade. */
  parent?: string;
  /** The session's `worker` record: a session a person started by hand, with no run. Absent for every other session. */
  worker?: SessionWorker;
  /** The entry could not be read (`CANNOT_READ`), was written by a newer kodel (`NEWER_FORMAT`) or by another machine (`FOREIGN`); its status is not real. */
  problem?: "CANNOT_READ" | "NEWER_FORMAT" | "FOREIGN";
}

export interface SessionAdapter {
  capabilities(): SessionCapabilities;
  /**
   * `takeName`: the id of a finished session whose name the new one takes (a continued conversation); an adapter that
   * cannot move a name refuses it.
   */
  start(spec: SessionSpec, options?: { takeName?: string }): Promise<StartResult>;
  status(id: string): Promise<SessionStatus>;
  /** Resolves when the session is terminal, or with `timedOut` at the bound. */
  wait(
    id: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<SessionStatus & { timedOut?: boolean }>;
  tail(id: string, bytes?: number, stream?: TailStream): Promise<TailResult>;
  /**
   * `by` says who asks (a person, when absent). A person's stop is never replaced by a `finish`, and it
   * replaces one: the stop record keeps the person's word.
   */
  stop(id: string, opts?: { by?: StopAsker; via?: StopVia }): Promise<SessionStatus>;
  remove(id: string): Promise<void>;
  list(filter?: { name?: string }): Promise<SessionListEntry[]>;
  /** Only with `capabilities().send`. Returns the bytes written; promises nothing about a program that does not read. */
  send?(
    id: string,
    text: string,
    /**
     * `host`: the host's turn to an sdk session it drives (decision V13): taken only when no turn runs and none
     * waits, else `bytes: 0` and nothing is queued. It is begun as a turn of kodel's, not a person's.
     */
    opts?: { submit?: boolean; host?: boolean; shown?: string },
  ): Promise<{ bytes: number }>;
  /**
   * Only with `capabilities().attach`. A byte stream that speaks the attach frames (`session-frames.ts`) with the
   * session's holder; `NOT_ATTACHABLE` when the session does not run, has no terminal or cannot be reached.
   */
  attach?(id: string): Promise<AttachStream>;
  /** Whether `attach` would connect now, with the reason when not. Never throws for a session that exists. */
  attachable?(id: string): Promise<Attachable>;
  /** Only with `capabilities().sdk`, for an sdk session: ends the turn that runs (nothing when none does). */
  interrupt?(id: string): Promise<void>;
  /**
   * Only with `capabilities().sdk`, for an sdk session whose engine declares `setModel`: the model of the turns from the
   * next one on (`MODEL_NAME`). The holder says it in the feed (`session.model`).
   */
  setModel?(id: string, model: string): Promise<void>;
  /**
   * Only with `capabilities().sdk`, for an sdk session whose engine declares `setEffort`: the effort of the turns from
   * the next one on. The holder says it in the feed (`session.effort`).
   */
  setEffort?(id: string, effort: Effort): Promise<void>;
  /**
   * Only with `capabilities().sdk`: the live stream of an sdk session that runs, after `from` (the events the
   * feed kept, then the text an open stream has released so far, then each new event as it comes).
   */
  subscribe?(id: string, opts?: { from?: number; native?: boolean }): Promise<SdkSubscription>;
  /** Only with `capabilities().sdk`, for an sdk session: the events its feed kept after `from` (what a reader gets after the session ended). */
  feed?(id: string, from?: number): Promise<SessionEvent[]>;
  /**
   * Only with `capabilities().sdk`, for an sdk session of an engine whose `nativeAttach` is live: how a person's own
   * program of the engine joins it beside the holder (`NativeLaunch`); `NOT_ATTACHABLE` when the holder refuses.
   */
  nativeLaunch?(id: string): Promise<{ argv: string[]; env: Record<string, string> }>;
  /**
   * Ties a session started by hand with no task (its `worker` record) to a task afterwards (TS5): the record gets the
   * key and who linked it. `NOT_FOUND` for a session without such a record; `UNSUPPORTED` for one tied to another task.
   */
  linkTask?(id: string, task: string, by: "person" | "agent"): Promise<SessionWorker>;
}

/** A reader of the live stream of an sdk session. */
export interface SdkSubscription {
  welcome: SdkWelcome;
  onEvent(listener: (event: SessionEvent) => void): void;
  /** Called once: the holder said `BYE` (its reason), or the connection closed (no reason). */
  onEnd(listener: (bye?: ByeMessage) => void): void;
  close(): void;
}
