import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type EnginesAgainstHead,
  forgetName,
  managerPlaceInput,
  PipesSessionAdapter,
  type PlacedEntry,
  readMarker,
  resolveBase,
  type StartOptions,
  sessionDirOf,
  type UnattendedEngines,
  withManagerSessions,
} from "@kodel-ai/local";
import {
  type Caller,
  foldSessionName,
  isLocalSessionId,
  isSessionName,
  isTerminalState,
  leftoverInstruction,
  type RedactRule,
  type RunOrigin,
  type RunState,
  type SessionAdapter,
  SessionError,
  type SessionListEntry,
  type SessionSpec,
  type StartResult,
  stoppedByPerson,
  type TerminalSize,
} from "@kodel-ai/pipeline-core";
import { type Command, Option } from "commander";
import type { AgentProfile } from "./agent-profiles";
import {
  type AttachResult,
  type AttachTerminal,
  attachLine,
  processTerminal,
  runAttachClient,
  terminalSizeOf,
} from "./attach-client";
import type { Exec } from "./claude-worker";
import { plain } from "./plain";
import { type PtyProbe, probePty } from "./pty-loader";
import { formatTable } from "./table";
import type { WorkerLauncher } from "./worker-launcher";

/** Commands that refuse under `KODEL_ENGINE` (and need a terminal): the set a test walks. */
export const AGENT_HUMAN_COMMANDS = [
  "agent stop",
  "agent rm",
  "agent exec",
  "agent forget-name",
  "agent attach",
  "agent start",
  "agent prune",
  "agent login",
] as const;
/** Commands an agent may run: they only read. */
export const AGENT_READ_COMMANDS = ["agent ls", "agent logs", "agent doctor"] as const;

/** The local adapter as the commands use it: a start may take the place of a finished session. */
export type AgentSessions = SessionAdapter & {
  start(spec: SessionSpec, options?: StartOptions): Promise<StartResult>;
};

/** What `agent start`, `prune` and `doctor` read of the project config. */
export interface AgentProjectConfig {
  /** `decisions.dialog`. */
  dialog: boolean;
  /** The keys of `decisions.agent` that are on. */
  agentDecides: string[];
  /** The folder the worktrees of the runs are made in. */
  worktreesDir: string;
}

/** The part of the pipeline host those commands use; `LocalPipelineHost` fits it. */
export interface AgentHost {
  list(): Promise<{
    pipelines: { name: string }[];
    problems?: { file: string; message: string }[];
  }>;
  start(input: {
    pipeline: string;
    task: string;
    restart: boolean;
    task_key?: string;
    caller: Caller;
    origin?: RunOrigin;
  }): Promise<{
    status: "started" | "reused" | "terminal";
    run: { runId: string };
    workdir?: { path: string };
  }>;
  runSummaries(): Promise<
    { meta: { runId: string }; state: RunState | undefined; unreadable?: unknown }[]
  >;
  withWorkerStartLock?<T>(fn: () => Promise<T>): Promise<T>;
}

/** The project as `agent start`, `prune` and `doctor` need it; the CLI builds it, a test may. */
export interface AgentProject {
  root: string;
  version: string;
  /** Throws, with the reason, when the config cannot be read. */
  config(): Promise<AgentProjectConfig>;
  /** The `engines` block of the working copy against the committed one. */
  engines(): Promise<EnginesAgainstHead>;
  /** The one launcher of workers; `engines` replaces the committed block with one a person accepted. */
  launcher(engines?: () => Promise<UnattendedEngines>): Promise<WorkerLauncher>;
  host(): Promise<AgentHost>;
}

export interface AgentContext {
  cwd: string;
  out(text: string): void;
  environment: Record<string, string | undefined>;
  /** The project root and a way to fail with a message and no stack trace. */
  root(): Promise<string>;
  fail(message: string): never;
  requireHuman(opts?: { pipedInput?: boolean }): void;
  mustConfirm(question: string): Promise<void>;
  /** How to start the holder processes; the CLI's own entry by default. */
  launcher?: { exec: string; args: string[] };
  /** Whether a terminal session can be started here; the check of the PTY module by default. */
  ptyProbe?: () => PtyProbe;
  /** The terminal `attach` connects; this process's own by default. */
  attachTerminal?: () => AttachTerminal;
  /** The size a terminal session starts with: that of the terminal this process writes to, by default. */
  terminalSize?: () => TerminalSize | undefined;
  /** `process.platform` unless a test says another. */
  platform?: string;
  /** The project behind `agent start`, `prune` and `doctor`. */
  project?: () => Promise<AgentProject>;
  /** The session adapter, in place of the local one (tests). */
  sessions?: () => Promise<AgentSessions>;
  /** Runs the attach client; the real one by default. */
  attach?: typeof runAttachClient;
  /** For the probes of `start` and `doctor`: a child process, a program on PATH, a file, an id, the time. */
  exec?: Exec;
  which?: (name: string) => Promise<string | undefined>;
  readText?: (path: string) => Promise<string | undefined>;
  uuid?: () => string;
  now?: () => number;
  /** Whether `out` is a terminal: `doctor` colours its marks only there (and not under `NO_COLOR`). */
  outIsTerminal?: boolean;
  /** Whether this process runs under Bun (`doctor` says so); the real answer by default. */
  bun?: boolean;
  /** Runs an engine's own program in this terminal (`agent attach` on an sdk session it can join); `runNative` by default. */
  runNative?: (
    native: NativeJoin,
    environment: Record<string, string | undefined>,
  ) => Promise<number>;
}

/** Runs the engine's own program in this terminal, with the person's environment and the session's variables. */
export function runNative(
  native: NativeJoin,
  environment: Record<string, string | undefined>,
): Promise<number> {
  return new Promise((resolve) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(environment)) {
      if (value !== undefined && !key.startsWith("KODEL_")) env[key] = value;
    }
    const child = spawn(native.program, native.argv, {
      env: { ...env, ...native.env },
      stdio: "inherit",
      ...(native.cwd === undefined ? {} : { cwd: native.cwd }),
    });
    child.once("error", () => resolve(127));
    child.once("close", (code, signal) => resolve(code ?? (signal === null ? 1 : 128)));
  });
}

/** How a reason the adapter records reads to a person; a reason this build does not know is shown as it is, spaced. */
const REASON_WORDS: Record<string, string> = {
  timeout: "timeout",
  start_late: "started too late",
  rules_unknown: "a redaction rule cannot be used",
  holder_error: "could not start",
  holder_gone: "holder gone",
  no_status: "no answer",
};
/** How a stop that came through a manager's server or the web page reads beside the state. */
const VIA_WORDS = {
  manager: "by a manager",
  web: "from the web page",
  local: "over the local socket",
} as const;
const reasonWords = (reason: string): string => REASON_WORDS[reason] ?? reason.replace(/_/g, " ");

/**
 * What a person reads as the state, with the detail in brackets: how it ended, or why it is not known. A session
 * that `stop` ended is "stopped", not "killed"; so is one a person stopped after its holder had recorded another
 * end (the person ended what was left of it), with that end after it: `stopped (after timeout)`. A process that is still alive after the session is over is said so
 * in whatever state it is, because the person (or a step) must not take that session for finished.
 */
export const stateLabel = (entry: SessionListEntry): string => {
  if (entry.problem === "FOREIGN") return "unknown (another machine)";
  if (entry.problem === "NEWER_FORMAT") return "unknown (newer kodel)";
  if (entry.problem) return "unknown (cannot be read)";
  const s = entry.status;
  const detail: string[] = [];
  let word: string = s.state;
  const stoppedAfter =
    s.stoppedBy === "person" &&
    s.reason !== "stopped" &&
    (s.state === "killed" || s.state === "lost");
  switch (s.state) {
    case "exited":
      if (s.exitCode !== undefined) detail.push(String(s.exitCode));
      break;
    case "killed":
      if (s.reason === "stopped") {
        word = "stopped";
      } else if (stoppedAfter) {
        word = "stopped";
        if (s.reason !== undefined || s.signal !== undefined) {
          detail.push(`after ${reasonWords(s.reason ?? (s.signal as string))}`);
        }
      } else if (
        s.reason === "holder_error" ||
        s.reason === "rules_unknown" ||
        s.reason === "start_late"
      ) {
        word = "failed";
        detail.push(reasonWords(s.reason));
      } else if (s.reason !== undefined || s.signal !== undefined) {
        detail.push(reasonWords(s.reason ?? (s.signal as string)));
      }
      break;
    case "lost":
      if (stoppedAfter) word = "stopped";
      if (s.reason !== undefined) {
        detail.push(`${stoppedAfter ? "after " : ""}${reasonWords(s.reason)}`);
      }
      break;
    default:
      break;
  }
  if (s.childAlive && s.state !== "running" && s.state !== "starting")
    detail.push("child still runs");
  if (s.stoppedVia !== undefined && s.stoppedBy === "person") {
    detail.unshift(
      word === "stopped" ? VIA_WORDS[s.stoppedVia] : `stopped ${VIA_WORDS[s.stoppedVia]}`,
    );
  }
  return detail.length > 0 ? `${word} (${detail.join(", ")})` : word;
};

/** The `AGENT` column: the engine, as the `agent` record names it. */
/** Who started a session: the manager's name when its record is there, else its id marked gone. */
export const startedByOf = (parent: string, rows: readonly SessionListEntry[]): string => {
  const found = rows.find((row) => row.id === parent);
  return found === undefined ? `${parent} (gone)` : (found.name ?? found.id);
};

export const agentLabel = (entry: SessionListEntry): string => entry.agent?.engine ?? "-";

const CONVERSATION_WIDTH = 36;

/**
 * The `CONVERSATION` column: the id of the agent's own conversation. An id of the usual form (a UUID)
 * is whole; a longer one is cut, and `--json` has all of it.
 */
export const conversationLabel = (entry: SessionListEntry): string => {
  const id = entry.agent?.session;
  if (id === undefined || id === "") return "-";
  const chars = [...id];
  return chars.length > CONVERSATION_WIDTH
    ? `${chars.slice(0, CONVERSATION_WIDTH - 1).join("")}…`
    : id;
};

/**
 * Why a `stop` signalled nothing of a process group it could not call the session's, or nothing to say. A group
 * without its leader is never signalled: the note names its processes and says what the person does.
 */
export const groupNote = (
  group: SessionListEntry["status"]["group"],
  id = "<agent>",
  leftover: NonNullable<SessionListEntry["status"]["leftover"]> = [],
): string | undefined =>
  group === "unread"
    ? "the process table could not be read: a process this agent left behind a wrapper that died would not be seen, and none was signalled"
    : group === "stranger"
      ? "the number of its process group belongs to another process now: nothing of this agent is left, and nothing was signalled"
      : group === "leaderless"
        ? `nothing was signalled: ${leftoverInstruction(id, leftover)}`
        : undefined;

/**
 * The word `agent stop` prints. A session whose holder had recorded another end, and whose leftover the stop
 * ended, is stopped too; one whose group has no leader was not signalled, whatever its stop record makes of it.
 */
export const stopLabel = (status: SessionListEntry["status"]): string =>
  status.group === "leaderless" && status.childAlive === true
    ? "not stopped (its process is gone, others are in its group)"
    : (status.state === "killed" && status.reason === "stopped") ||
        (status.stoppedBy === "person" &&
          (status.state === "killed" || status.state === "lost") &&
          status.childAlive !== true)
      ? status.stoppedVia === undefined
        ? "stopped"
        : `stopped (${VIA_WORDS[status.stoppedVia]})`
      : `${status.state}${status.reason ? ` (${status.reason})` : ""}`;

/** The flags of `kodel agent start`. */
export interface StartFlags {
  pipeline?: string;
  /** The engine of the agent; the default (claude) without it. */
  engine?: string;
  name?: string;
  resume?: string;
  bg?: boolean;
}

const WORKER_NAME = /^kw-r_[0-9a-z]+_[0-9a-z]+(?:-d[1-9][0-9]*)?$/;
/** A session a person started by hand from the web page, with no run (`kx-<wid>`). */
const HAND_SESSION_NAME = /^kx-w[0-9a-z]{8}$/;
const ENGINE_STEP_NAME = /^ke-/;

/** The engines whose conversation `kodel agent start --resume` can continue. */
export const RESUMABLE_ENGINES: readonly string[] = ["claude"];

/** The ends of a terminal session at which the agent never worked or cannot have waited: nothing resumes it. */
const NEVER_AT_A_WAIT: readonly string[] = ["start_late", "rules_unknown"];

/**
 * Who goes on with the agent of a run (`kw-<run>`), by the rule of `resumeVerdict`: one that still runs
 * needs nobody; one the person stopped is never resumed by the daemon, and by `s` in the TUI only when the
 * stop found it at a wait; one kodel ended because its run was over is resumed by nobody; one that ended in
 * another way where it may have waited is resumed by the daemon too; any other end is a death, and nothing
 * resumes it. Whether it did end at a wait, and whether the run still goes, is the run's to say and is not
 * read here, so the text says "if".
 */
function runAgentProblem(entry: SessionListEntry, ref: string): string {
  const head = `${ref} is the agent of a run`;
  const { state, reason, childAlive, stoppedBy } = entry.status;
  const terminal = entry.mode === "pty";
  // An sdk session stays alive at a wait like one in a terminal, and has no terminal to attach to.
  const staysAtWait = terminal || entry.mode === "sdk";
  if (state === "starting" || state === "running") {
    return terminal
      ? `${head} and still runs: kodel agent attach ${ref}`
      : `${head} and still runs: kodel agent logs ${ref}`;
  }
  if (childAlive === true) {
    return `${head}, and its process still runs without a holder; stop it: kodel agent stop ${entry.id}`;
  }
  // Kodel ended it itself, and only ever when its run was over.
  if (stoppedBy === "finish") {
    return `${head} that kodel ended when the run was over: nothing resumes it`;
  }
  const mayHaveWaited = staysAtWait
    ? !(state === "killed" && reason !== undefined && NEVER_AT_A_WAIT.includes(reason))
    : state === "exited";
  // A print worker never waits alive: a stop of one found it at work, like any other kill.
  if (mayHaveWaited && entry.status.stoppedVia === "manager" && stoppedByPerson(entry.status)) {
    return `${head} that a manager stopped: kodel daemon leaves it to you; if it was at a wait and the run still goes, s in kodel tui resumes it after your decision. kodel agent start --resume does not continue it`;
  }
  if (mayHaveWaited && staysAtWait && stoppedByPerson(entry.status)) {
    return `${head} that you stopped: kodel daemon leaves it to you; if it was at a wait and the run still goes, s in kodel tui resumes it after your decision`;
  }
  return mayHaveWaited
    ? `${head}: if it ended at a wait and the run still goes, kodel daemon or s in kodel tui resumes it after your decision`
    : `${head} that did not end at a wait: nothing resumes it; any agent continues the run if it still goes`;
}

/**
 * What a person stopping or removing a session started by hand is told of its worktree: the path (kodel never
 * removes one), the branch, and the open run that works in it, when there is one. Nothing for another session.
 */
export async function worktreeNotes(
  entry: SessionListEntry | undefined,
  project: (() => Promise<AgentProject>) | undefined,
): Promise<string[]> {
  if (entry?.worker === undefined || entry.cwd === undefined) return [];
  const { worker, cwd } = entry;
  const lines = [
    worker.shared
      ? `its worktree ${cwd} (branch ${worker.branch}) belongs to a run, not to this session`
      : `its worktree ${cwd} (branch ${worker.branch}) stays: kodel does not remove it`,
  ];
  if (project !== undefined) {
    try {
      const open = (await (await project()).host().then((h) => h.runSummaries())).filter(
        (s) =>
          s.state?.workdir === cwd &&
          s.state.status !== "completed" &&
          s.state.status !== "failed" &&
          s.state.status !== "canceled",
      );
      for (const run of open) lines.push(`the open run ${run.meta.runId} works in it`);
    } catch {
      // the runs could not be read: the path is said all the same
    }
  }
  return lines;
}

/**
 * Why `kodel agent start --resume` does not continue the conversation of this session, or nothing. One
 * rule for the command and for the hint of `agent ls`.
 */
export function resumeProblem(entry: SessionListEntry): string | undefined {
  const ref = entry.name ?? entry.id;
  if (entry.problem !== undefined) return `the records of agent ${ref} cannot be read`;
  if (entry.name !== undefined && WORKER_NAME.test(entry.name)) {
    return runAgentProblem(entry, ref);
  }
  if (entry.name !== undefined && HAND_SESSION_NAME.test(entry.name)) {
    return `${ref} is a session started by hand from the web page: a command does not continue it`;
  }
  if (entry.name !== undefined && ENGINE_STEP_NAME.test(entry.name)) {
    return `${ref} is the session of an engine step: the engine starts those`;
  }
  const { state, childAlive } = entry.status;
  if (state === "starting" || state === "running") {
    return `agent ${ref} still runs: kodel agent attach ${ref}`;
  }
  if (childAlive === true) {
    return `${ref}: its process still runs without a holder; stop it: kodel agent stop ${entry.id}`;
  }
  if (entry.mode !== "pty") {
    return `agent ${ref} ran without a terminal: it has no conversation to continue in one`;
  }
  if (entry.agent === undefined || entry.agent.session === undefined) {
    return `the id of the conversation of agent ${ref} is not known`;
  }
  if (!RESUMABLE_ENGINES.includes(entry.agent.engine)) {
    return `agent ${ref} is ${entry.agent.engine}: only ${RESUMABLE_ENGINES.join(", ")} can be resumed in this version`;
  }
  return undefined;
}

/**
 * The lines under the table of `agent ls`: for each finished agent whose conversation can be continued,
 * the command that does it. The newest record of a name only, and never one that was resumed already.
 */
export function resumeHints(rows: readonly SessionListEntry[]): string[] {
  const resumed = new Set(rows.map((row) => row.agent?.resumes).filter((id) => id !== undefined));
  const newest = new Map<string, SessionListEntry>();
  for (const row of rows) {
    const key = row.name ?? row.id;
    const best = newest.get(key);
    if (best === undefined || row.id > best.id) newest.set(key, row);
  }
  return [...newest.values()]
    .filter((row) => !resumed.has(row.id) && resumeProblem(row) === undefined)
    .map((row) => {
      const ref = row.name ?? row.id;
      return `${ref} can be continued: kodel agent start --resume ${ref}`;
    });
}

/**
 * The local session adapter as the CLI builds it: the holder is this program (`session-holder`), and the
 * base is the state base of the environment. One place, for `kodel agent` and for engine steps.
 */
export function pipesAdapter(options: {
  root: string;
  environment?: Record<string, string | undefined>;
  launcher: { exec: string; args: string[] };
  rules?: RedactRule[];
  bootTimeoutMs?: number;
  ptyProbe?: () => PtyProbe;
}): PipesSessionAdapter {
  const { launcher } = options;
  return new PipesSessionAdapter({
    base: resolveBase(options.environment),
    root: options.root,
    ...(options.environment === undefined ? {} : { baseEnv: options.environment }),
    holder: { exec: launcher.exec, args: [...launcher.args, "session-holder", "holder"] },
    intermediate: { exec: launcher.exec, args: [...launcher.args, "session-holder"] },
    ...(options.rules === undefined ? {} : { rules: options.rules }),
    ...(options.bootTimeoutMs === undefined ? {} : { bootTimeoutMs: options.bootTimeoutMs }),
    // The starter's side of "can a terminal session run here"; the holder checks again when it loads the module.
    ptyProbe: options.ptyProbe ?? probePty,
  });
}

/**
 * The session a person means by an id or by a name. A name may have been used by several sessions over time:
 * the one that runs is meant, then the newest.
 */
export async function resolveSession(
  adapter: SessionAdapter,
  ref: string,
): Promise<{ id: string; name?: string }> {
  const all = await adapter.list();
  const rows = all.filter((row) => row.problem === undefined);
  const byId = rows.find((row) => row.id === ref);
  const wanted = isSessionName(ref) ? foldSessionName(ref) : undefined;
  const named = rows
    .filter((row) => wanted !== undefined && row.name === wanted)
    .sort((a, b) => (a.id < b.id ? 1 : -1));
  const found = byId ?? named.find((row) => row.status.state === "running") ?? named[0];
  if (!found) {
    // A session that is there but cannot be judged is not "not found": the reason is the answer.
    const unread = all.find(
      (row) =>
        row.problem !== undefined &&
        (row.id === ref || (wanted !== undefined && row.name === wanted)),
    );
    if (unread?.problem === "NEWER_FORMAT") {
      throw new SessionError(
        "NEWER_FORMAT",
        `agent ${JSON.stringify(ref)} was written by a newer kodel; upgrade kodel`,
      );
    }
    if (unread?.problem !== undefined) {
      throw new SessionError(
        "CANNOT_READ",
        unread.problem === "FOREIGN"
          ? `agent ${JSON.stringify(ref)} belongs to another machine`
          : `the records of agent ${JSON.stringify(ref)} cannot be read`,
      );
    }
    throw new SessionError("NOT_FOUND", `no agent ${JSON.stringify(ref)}`);
  }
  return { id: found.id, ...(found.name !== undefined ? { name: found.name } : {}) };
}

/**
 * The session `stop`, `rm` and `logs` act on: a name or an id, as `attach` takes them. An id that is
 * listed is taken as it is, also when its records cannot be judged: the adapter answers for those itself.
 */
export async function resolveTarget(
  adapter: SessionAdapter,
  ref: string,
): Promise<{ id: string; name?: string }> {
  const exact = (await adapter.list()).find((row) => row.id === ref);
  if (exact !== undefined) {
    return { id: exact.id, ...(exact.name !== undefined ? { name: exact.name } : {}) };
  }
  return resolveSession(adapter, ref);
}

/** How a question or an answer names the session found: its name with its id, or the id alone. */
export const targetLabel = (target: { id: string; name?: string }): string =>
  target.name === undefined ? target.id : `${target.name} (${target.id})`;

/**
 * What `kodel agent attach` says of a session kodel drives over its agent's own protocol (`worker: sdk`): it has
 * no terminal, and how a person takes the conversation over, in the words of the agent's profile. Nothing for a
 * session of another mode.
 */
export async function sdkHandover(
  sessions: SessionAdapter,
  ref: string,
): Promise<string | undefined> {
  const said = await sdkAttach(sessions, ref, { native: false });
  return said === undefined || "text" in said ? said?.text : undefined;
}

/** How a person's own program of an engine joins its sdk session beside the holder. */
export interface NativeJoin {
  program: string;
  argv: string[];
  env: Record<string, string>;
  cwd?: string;
}

/**
 * What `kodel agent attach` does with an sdk session: nothing for a session of another mode; the engine's own program
 * joined beside the holder, where the engine's `nativeAttach` is live and its holder says how (opencode: its TUI on
 * the session's server); else the words of the handover.
 */
export async function sdkAttach(
  sessions: SessionAdapter,
  ref: string,
  options: { native?: boolean } = {},
): Promise<{ text: string } | { native: NativeJoin } | undefined> {
  const found = await resolveSession(sessions, ref);
  const entry = (await sessions.list()).find((row) => row.id === found.id);
  if (entry?.mode !== "sdk") return undefined;
  const name = plain(found.name ?? found.id);
  if ((entry as PlacedEntry).manager) {
    const engine = plain(entry.agent?.engine ?? "its engine");
    return {
      text: `${name} is driven by kodel over ${engine}'s own protocol: no terminal; read it in the window or \`kodel agent logs ${name}\``,
    };
  }
  // Loaded here: the profiles import this module's lists.
  const { agentProfile } = await import("./agent-profiles");
  const profile = entry.agent === undefined ? undefined : agentProfile(entry.agent.engine);
  if (
    options.native !== false &&
    profile !== undefined &&
    entry.status.state === "running" &&
    sessions.nativeLaunch !== undefined
  ) {
    // The holder says whether its engine's own program can join, and how; a refusal falls back to the words.
    const launch = await sessions.nativeLaunch(found.id).catch(() => undefined);
    if (launch !== undefined) {
      return {
        native: {
          program: profile.program,
          argv: launch.argv,
          env: launch.env,
          ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
        },
      };
    }
  }
  const text = handoverText(profile, entry, name);
  return { text };
}

function handoverText(
  profile: AgentProfile | undefined,
  entry: SessionListEntry,
  name: string,
): string {
  if (profile === undefined) {
    return `${name} is driven by kodel over its agent's own protocol (worker: sdk): it has no terminal to connect. kodel agent logs ${name} shows what it does`;
  }
  const session = entry.agent?.session;
  return profile.attachHint({
    name,
    ...(session === undefined ? {} : { session: plain(session) }),
    ...(entry.cwd === undefined ? {} : { workdir: plain(entry.cwd) }),
  });
}

/**
 * Connects a terminal to the session a person named and stays until they detach or it ends. The one way a
 * command attaches: `agent attach`, `agent exec --pty --attach` and `agent start` all come through here.
 */
export async function attachSession(
  ctx: Pick<AgentContext, "attach" | "attachTerminal">,
  sessions: SessionAdapter,
  ref: string,
  options: { keepScreen?: boolean } = {},
): Promise<AttachResult> {
  const found = await resolveSession(sessions, ref);
  if (sessions.attach === undefined) {
    throw new SessionError("NOT_ATTACHABLE", "this build cannot connect a terminal to an agent");
  }
  const stream = await sessions.attach(found.id);
  return (ctx.attach ?? runAttachClient)({
    stream,
    terminal: (ctx.attachTerminal ?? processTerminal)(),
    name: found.name ?? found.id,
    ...(options.keepScreen ? { keepScreen: true } : {}),
  });
}

export function registerAgentCommands(
  program: Command,
  withPlural: (c: Command) => Command,
  ctx: AgentContext,
): void {
  const launcher = ctx.launcher ?? { exec: process.execPath, args: [process.argv[1] ?? "kodel"] };
  const adapter = async (): Promise<PipesSessionAdapter> =>
    pipesAdapter({
      root: await ctx.root(),
      environment: ctx.environment,
      launcher,
      ...(ctx.ptyProbe ? { ptyProbe: ctx.ptyProbe } : {}),
    });

  /** The sessions of the managers of the node (`manager-home`), beside those of the project. */
  const managerAdapter = (): PipesSessionAdapter =>
    pipesAdapter({
      root: managerPlaceInput(resolveBase(ctx.environment), undefined).root,
      environment: ctx.environment,
      launcher,
      ...(ctx.ptyProbe ? { ptyProbe: ctx.ptyProbe } : {}),
    });
  const projectSessions = async (): Promise<AgentSessions> =>
    ctx.sessions ? ctx.sessions() : adapter();
  const sessions = async (): Promise<AgentSessions> =>
    ctx.sessions ? ctx.sessions() : withManagerSessions(await adapter(), managerAdapter());
  const project = async (): Promise<AgentProject> => {
    if (ctx.project === undefined) ctx.fail("this command needs a project");
    return ctx.project();
  };

  // Before anything else, also before the check for a person: the answer on Windows is the same for everyone.
  const platform = (): void => {
    if ((ctx.platform ?? process.platform) === "win32")
      ctx.fail("PLATFORM_UNSUPPORTED: agents are not supported on Windows yet");
  };

  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof SessionError) ctx.fail(`${error.code}: ${plain(error.message)}`);
      throw error;
    }
  };

  /**
   * Connects to a session this command has just started. One that ended before the terminal could be
   * connected is no failure: the line a person would have read at its end is printed.
   */
  const attachStarted = async (all: SessionAdapter, started: StartResult): Promise<void> => {
    let result: AttachResult;
    try {
      result = await attachSession(ctx, all, started.id);
    } catch (error) {
      if (!(error instanceof SessionError) || error.code !== "NOT_ATTACHABLE") throw error;
      const status = await all.status(started.id).catch(() => undefined);
      if (status === undefined || !isTerminalState(status.state)) {
        ctx.fail(`${error.code}: ${plain(error.message)}`);
      }
      const end =
        status.state === "exited"
          ? {
              how: "ended" as const,
              ...(status.exitCode === undefined ? {} : { exitCode: status.exitCode }),
            }
          : { how: "killed" as const };
      ctx.out(`${attachLine(started.name ?? started.id, end)}\n`);
      return;
    }
    if (result.problem !== undefined) ctx.fail(result.problem);
  };

  const agent = withPlural(program.command("agent")).description(
    "Agents the project runs in the background (long-running processes)",
  );

  agent
    .command("ls")
    .description("List the agents of this project")
    .option("--json", "print the list as JSON")
    .option("--no-headers", "do not print the header row")
    .action(async (opts: { json?: boolean; headers?: boolean }) => {
      platform();
      const everyRow = await guard(async () => (await sessions()).list());
      const managerRows = everyRow.filter((row) => (row as PlacedEntry).manager);
      const rows = everyRow.filter((row) => !(row as PlacedEntry).manager);
      if (opts.json) {
        ctx.out(`${JSON.stringify(everyRow, null, 2)}\n`);
        return;
      }
      if (rows.length === 0 && managerRows.length === 0) {
        ctx.out("no agents\n");
        return;
      }
      const tableOf = (list: SessionListEntry[]): string[][] =>
        list.map((r) => [
          plain(r.id),
          plain(r.name ?? "-"),
          plain(stateLabel(r)),
          plain(r.mode ?? "-"),
          plain(agentLabel(r)),
          plain(conversationLabel(r)),
        ]);
      // The command a session runs is in `--json`: in the table it was cut short and said little.
      const printTable = (list: SessionListEntry[]): void => {
        for (const line of formatTable(
          ["ID", "NAME", "STATE", "MODE", "AGENT", "CONVERSATION"],
          tableOf(list),
          opts.headers !== false,
        )) {
          ctx.out(`${line}\n`);
        }
      };
      if (rows.length > 0) printTable(rows);
      else ctx.out("no agents\n");
      if (managerRows.length > 0) {
        ctx.out("\nmanager sessions of the node:\n");
        printTable(managerRows);
      }
      for (const line of resumeHints(rows)) ctx.out(`${plain(line)}\n`);
    });

  agent
    .command("stop <agent>")
    .description("Stop an agent and the processes it started, by name or id")
    .action(async (ref: string) => {
      platform();
      ctx.requireHuman();
      const all = await sessions();
      // Before the question: an unknown name fails at once, and the question names the session found.
      const target = await guard(() => resolveTarget(all, ref));
      const id = target.id;
      for (const line of await worktreeNotes(
        (await all.list()).find((r) => r.id === id),
        ctx.project,
      )) {
        ctx.out(`${plain(line)}\n`);
      }
      await ctx.mustConfirm(`Stop agent ${plain(targetLabel(target))}?`);
      const status = await guard(() => all.stop(id));
      // A session whose holder had recorded another end, and whose leftover this stop ended, is stopped too.
      const label = stopLabel(status);
      ctx.out(`${plain(id)}: ${label}\n`);
      const note = groupNote(status.group, id, status.leftover);
      // a command line is another program's text: it must not move the cursor in the person's terminal
      if (note !== undefined) ctx.out(`${plain(id)}: ${plain(note)}\n`);
    });

  agent
    .command("logs <agent>")
    .description("Print the end of what an agent wrote, by name or id (secrets are redacted)")
    .option("--stdout", "only standard output")
    .option("--stderr", "only standard error")
    .option("--bytes <n>", "how many bytes at most (default 65536)", (v) => Number.parseInt(v, 10))
    .action(async (ref: string, opts: { stdout?: boolean; stderr?: boolean; bytes?: number }) => {
      platform();
      if (opts.stdout && opts.stderr) ctx.fail("give --stdout or --stderr, not both");
      if (opts.bytes !== undefined && !(Number.isInteger(opts.bytes) && opts.bytes > 0)) {
        ctx.fail("--bytes is a positive whole number");
      }
      const stream = opts.stdout ? "stdout" : opts.stderr ? "stderr" : "both";
      const all = await sessions();
      const tail = await guard(async () =>
        all.tail((await resolveTarget(all, ref)).id, opts.bytes, stream),
      );
      // line by line: what an agent printed must not move the cursor or fake a line in the person's terminal
      ctx.out(
        `${tail.text.replace(/\r/g, "").split("\n").map(plain).join("\n")}${tail.text.endsWith("\n") ? "" : "\n"}`,
      );
      if (!tail.complete) ctx.out("[earlier output omitted]\n");
    });

  agent
    .command("rm <agent>")
    .description("Remove a finished agent, by name or id")
    .action(async (ref: string) => {
      platform();
      ctx.requireHuman();
      const all = await sessions();
      const target = await guard(async () => {
        try {
          return await resolveTarget(all, ref);
        } catch (error) {
          // A folder with no record is not listed; its id still removes it, as before.
          if (error instanceof SessionError && error.code === "NOT_FOUND" && isLocalSessionId(ref))
            return { id: ref };
          throw error;
        }
      });
      const id = target.id;
      for (const line of await worktreeNotes(
        (await all.list()).find((r) => r.id === id),
        ctx.project,
      )) {
        ctx.out(`${plain(line)}\n`);
      }
      await ctx.mustConfirm(`Remove agent ${plain(targetLabel(target))}?`);
      await guard(() => all.remove(id));
      ctx.out(`${plain(id)}: removed\n`);
    });

  agent
    .command("exec <command...>", { hidden: true })
    .description("Run a command as an agent (for trying the sessions by hand)")
    .option("--name <name>", "a name to find it again by")
    .option("--pty", "run it in a terminal of its own (kodel agent attach connects to it)")
    .option(
      "--attach",
      "with --pty: connect this terminal to it at once (Ctrl+\\ detaches); -a before the command is the same",
    )
    .allowUnknownOption()
    .action(async (words: string[], opts: { name?: string; pty?: boolean; attach?: boolean }) => {
      platform();
      ctx.requireHuman();
      if (opts.name !== undefined && !isSessionName(opts.name)) ctx.fail("the name is not valid");
      // `-a` is `--attach` only before the command; after its first word it is the command's own (`ls -a`).
      const short = words[0] === "-a";
      // The parser leaves the `--` that followed a word it does not know.
      const command = short ? words.slice(words[1] === "--" ? 2 : 1) : words;
      if (short) opts.attach = true;
      if (opts.attach && !opts.pty) {
        ctx.fail("--attach needs --pty: only an agent in a terminal of its own can be attached to");
      }
      if (command.length === 0) ctx.fail("exec needs a command");
      const size = opts.pty
        ? (ctx.terminalSize ?? (() => terminalSizeOf(process.stdout)))()
        : undefined;
      const all = await sessions();
      const started = await guard(() =>
        all.start({
          argv: command,
          cwd: ctx.cwd,
          origin: "cli" as const,
          ...(opts.name !== undefined ? { name: opts.name } : {}),
          ...(opts.pty ? { mode: "pty" as const, ...(size ? { size } : {}) } : {}),
        }),
      );
      ctx.out(`started ${plain(started.id)}${started.name ? ` (${plain(started.name)})` : ""}\n`);
      if (opts.attach) {
        await attachStarted(all, started);
      } else if (opts.pty) {
        ctx.out(`attach with: kodel agent attach ${plain(started.name ?? started.id)}\n`);
      }
    });

  agent
    .command("attach <name>")
    .description(
      "Connect this terminal to an agent that runs in a terminal of its own, by name or id (Ctrl+\\ detaches)",
    )
    // The TUI's `o` starts this command on its own alternate screen and takes the screen back after it.
    .addOption(new Option("--keep-screen").hideHelp())
    .action(async (ref: string, opts: { keepScreen?: boolean }) => {
      platform();
      ctx.requireHuman();
      const all = await sessions();
      const sdk = await guard(() => sdkAttach(all, ref));
      if (sdk !== undefined && "text" in sdk) ctx.fail(sdk.text);
      if (sdk !== undefined) {
        // The engine's own program, in this terminal, beside the holder: it ends when the person leaves it, and the
        // agent goes on. Its variables (opencode's password) are given to that process only.
        const code = await (ctx.runNative ?? runNative)(sdk.native, ctx.environment);
        if (code !== 0) ctx.fail(`${sdk.native.program} ended with exit code ${code}`);
        return;
      }
      const result = await guard(() =>
        attachSession(ctx, all, ref, opts.keepScreen ? { keepScreen: true } : {}),
      );
      if (result.problem !== undefined) ctx.fail(result.problem);
    });

  agent
    .command("start [prompt...]")
    .description(
      "Start the coding agent in a terminal of its own and connect to it (Ctrl+\\ detaches); with --pipeline, as the agent of a new run",
    )
    .option("--pipeline <name>", "make a run of this pipeline with the prompt as its task")
    .option("--engine <name>", "the engine of the agent (claude unless given)")
    .option("--name <name>", "a name to find the agent again by")
    .option("--resume <agent>", "continue the conversation of a finished agent, under its name")
    .option("--bg", "do not connect this terminal to it")
    .action(async (words: string[], opts: StartFlags) => {
      platform();
      ctx.requireHuman();
      const { runAgentStart } = await import("./agent-start");
      await guard(async () =>
        runAgentStart(
          {
            ctx,
            sessions: await sessions(),
            project: await project(),
            attachStarted,
          },
          opts,
          words,
        ),
      );
    });

  agent
    .command("prune")
    .description("Remove the finished agents (never one that runs, nor the agent of an open run)")
    .option("--older-than <days>", "only those that ended at least this many days ago")
    .option("--dry-run", "say what would be removed and remove nothing")
    .action(async (opts: { olderThan?: string; dryRun?: boolean }) => {
      platform();
      ctx.requireHuman();
      const { runAgentPrune } = await import("./agent-prune");
      await guard(async () =>
        runAgentPrune({ ctx, sessions: await projectSessions(), project: await project() }, opts),
      );
    });

  agent
    .command("login <engine>")
    .description(
      "Sign an engine in for the sandbox of the agents on this machine: claude, codex or opencode (a person's command)",
    )
    .option("--token-stdin", "claude: read a token made by `claude setup-token` from stdin")
    .action(async (engine: string, opts: { tokenStdin?: boolean }) => {
      platform();
      ctx.requireHuman(opts.tokenStdin === true ? { pipedInput: true } : {});
      const { runAgentLogin } = await import("./agent-login");
      await guard(async () => runAgentLogin(ctx, engine, opts));
    });

  agent
    .command("doctor")
    .description("Say whether a background agent can start here, and why not (it only reads)")
    .action(async () => {
      const { runAgentDoctor } = await import("./agent-doctor");
      const ok = await runAgentDoctor({ ctx, project: await project() });
      if (!ok) ctx.fail("a worker cannot start here (see above)");
    });

  agent
    .command("forget-name <name>", { hidden: true })
    .description("Free a name that a finished agent still holds (a retry may run again)")
    .action(async (name: string) => {
      platform();
      ctx.requireHuman();
      if (!isSessionName(name)) ctx.fail("the name is not valid");
      await ctx.mustConfirm(
        `Free the name ${plain(name)}? A step that is retried under it may run its command again.`,
      );
      const place = (await adapter()).place;
      const marker = readMarker(join(place.namesDir, `${foldSessionName(name)}.json`));
      if (marker === "newer") ctx.fail("the marker was written by a newer kodel; upgrade kodel");
      if (typeof marker !== "string" && existsSync(sessionDirOf(place, marker.id))) {
        ctx.fail(`the session ${plain(marker.id)} still exists; remove it first (kodel agent rm)`);
      }
      const freed = forgetName(place.namesDir, foldSessionName(name));
      ctx.out(freed ? `${plain(name)}: freed\n` : `${plain(name)}: was not used\n`);
    });
}
