/**
 * The launcher that starts real sessions (TASK-9PNS, T-47): a worker is the agent of a profile
 * (`agent-profiles.ts`), started the way the profile's `worker:` key says (in a terminal of its own, or
 * as a print process), held by a kodel session record named `kw-<run>` (`kw-<run>-d<seq>` after a
 * decision). Nothing switches between the two by itself: where the chosen one cannot run the start is
 * refused. The records are read
 * through this binary as a child (`kodel agent ls --json`, `kodel agent logs`), because the adapter's
 * `list()` is synchronous and asks the process table; starting and stopping go through the adapter.
 * Everything with a side effect is injected, so the tests run it with fakes.
 */

import { execFile } from "node:child_process";
import { access, constants, readFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  type CommittedRuleEngines,
  DEFAULT_WORKER_ENGINE,
  engineSignedIn,
  engineStartEnv,
  ruleEngineProblem,
  type UnattendedEngines,
  type WorkerMechanism,
  type WorkerSettings,
  workspaceSandboxSettings,
} from "@kodel-ai/local";
import type {
  SandboxSettings,
  SessionAdapter,
  SessionListEntry,
  SessionState,
  SessionWorker,
  Started,
  StopAsker,
  StopVia,
} from "@kodel-ai/pipeline-core";
import {
  agentProblem,
  isLocalSessionId,
  type RedactRule,
  redactText,
  SessionError,
  stoppedByPerson,
} from "@kodel-ai/pipeline-core";
import { ENDED_BY_SIGNAL, HOST_DRIVES_NOTE } from "@kodel-ai/pipeline-core/serve";
import { stateLabel } from "./agent-commands";
import {
  AGENT_PROFILES,
  type AgentProfile,
  agentProfile,
  settingsFor,
  terminalRefusal,
  versionOlder,
  workerEngines,
  workerMechanismOf,
  workerProgramOf,
} from "./agent-profiles";
import { DIGEST_LINES, DIGEST_TAIL_BYTES } from "./claude-stream";
import { type Exec, type WorkerRecord, workerWatchArgv, workerWatchEnv } from "./claude-worker";
import { plain } from "./plain";
import { type PtyProbe, probePty } from "./pty-loader";
import { sessionIdleStopMs } from "./session-idle";
import {
  type AskInput,
  type ContinueSessionInput,
  type PreflightInput,
  type PreflightResult,
  type RestartInput,
  type ResumeInput,
  type StartInput,
  type StartSessionInput,
  WORKER_TERMINAL_TIMEOUT_MS,
  WORKER_TIMEOUT_MS,
  type WorkerLauncher,
  type WorkerProgress,
  type WorkerStatus,
  workerNameOf,
  workerRunOf,
  workerSessionNameOf,
} from "./worker-launcher";

/** How long a read of the records (a child of this process) may take. */
export const WORKER_READ_TIMEOUT_MS = 10_000;

/** The real `Exec`: one child, its output as text, killed at the timeout. Never throws for an exit code. */
export const execChild: Exec = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ stdout, stderr, code: 0 });
        } else if (error.killed) {
          // The timeout: the child was killed before it answered.
          resolve({ stdout, stderr, code: null });
        } else if (typeof error.code === "number") {
          resolve({ stdout, stderr, code: error.code });
        } else {
          // Not an exit code (`ENOENT`, say): the program could not be run at all.
          reject(error);
        }
      },
    );
  });

/** The first `name` on `PATH` that can be run, or nothing. */
export async function findOnPath(
  name: string,
  environment: Record<string, string | undefined>,
): Promise<string | undefined> {
  const dirs = (environment.PATH ?? "").split(delimiter).filter((d) => d !== "");
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** The first size of a worker's terminal when the starter has none of its own (the daemon). */
export const WORKER_TERMINAL_SIZE = { cols: 120, rows: 40 } as const;

/**
 * The profile a new worker is started from when the start names no engine (`--engine`, the TUI's question, a
 * `serve.start` rule). A resume takes the engine its record names (`agent.engine`), so a run keeps the engine it
 * started with while that record is there.
 */
export const WORKER_PROFILE = DEFAULT_WORKER_ENGINE;

export interface SessionLauncherDeps {
  adapter: SessionAdapter;
  /** This process, so the children and the worker's server are this very build. */
  self: { exec: string; args: readonly string[] };
  root: string;
  /** The state base the records live under (`resolveBase`), for the deny list. */
  stateBase: string;
  /** The TUI's own environment: the worker's is made from it, and the children get it. */
  environment: Record<string, string | undefined>;
  /** The project's redaction rules: given to the adapter for the record, and to the digest. */
  rules: RedactRule[];
  /**
   * The names of the kodel tools the worker's server serves (without `mcp__kodel__`). A function is
   * asked at the preflight and again just before each start and resume, so the list is what the config
   * says at that moment; it throws (`CONFIG_INVALID`) when the set does not resolve (an unusable `mcp`
   * block), and then nothing is spawned: a worker whose server would not start has no kodel tool.
   */
  servedTools: readonly string[] | (() => Promise<readonly string[]>);
  /** The connectors' tools of the project (`<connector>__<tool>`), approved and granted (TASK-YX58). */
  connectorTools?: () => Promise<readonly string[]>;
  /** Finds a program on PATH. */
  which: (name: string) => Promise<string | undefined>;
  exec: Exec;
  platform: string;
  clock: () => number;
  uuid: () => string;
  probeTimeoutMs?: number;
  readTimeoutMs?: number;
  /** The default engine's profile; the `claude` entry of the table unless a test gives another. */
  profile?: AgentProfile;
  /** The table of profiles an engine is looked up in; `AGENT_PROFILES` unless a test gives another. */
  profiles?: Readonly<Record<string, AgentProfile>>;
  /**
   * The engines the `serve.start` rules name as committed, for a start whose engine a rule chose. Without it only the
   * default engine is started by a rule.
   */
  ruleEngines?: () => Promise<CommittedRuleEngines>;
  /**
   * The `engines` block as a start nobody watches may use it (only as committed). Read once for each
   * start and each resume, by a caller that holds the start lock. Without it no profile is configured.
   */
  engines?: () => Promise<UnattendedEngines>;
  /** Whether a terminal session can be started here; the check of the PTY module by default. */
  ptyProbe?: () => PtyProbe;
  /** The starter's own terminal size, for the first size of a worker's terminal. */
  terminalSize?: () => { cols: number; rows: number } | undefined;
  /** Reads a text file, or nothing when it cannot be read: the agent's own files, for the trust probe. */
  readText?: (path: string) => Promise<string | undefined>;
  /**
   * The sandbox of the agents (TASK-M4CA): the registry's `executor.sandbox` with the mode in force, read at every
   * start and resume. Without it nothing is sandboxed.
   */
  sandbox?: () => Promise<SandboxSettings>;
}

/** The worker's MCP server as the holder runs it (TASK-M4CA): the `kodel` entry of the config the profile built. */
export function workerMcpServerOf(mcpConfig: string): {
  argv: string[];
  env: Record<string, string>;
} {
  const parsed = JSON.parse(mcpConfig) as {
    mcpServers?: { kodel?: { command?: unknown; args?: unknown; env?: unknown } };
  };
  const server = parsed.mcpServers?.kodel;
  if (server === undefined || typeof server.command !== "string" || !Array.isArray(server.args)) {
    throw new Error("the kodel server of the agent is not given");
  }
  const env = isObject(server.env)
    ? Object.fromEntries(Object.entries(server.env).map(([k, v]) => [k, String(v)]))
    : {};
  return { argv: [server.command, ...server.args.map(String)], env };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const STATES: readonly SessionState[] = ["starting", "running", "exited", "killed", "lost"];

/** The `agent` of an entry, if it is one the starter could have written; else nothing. */
function parseAgent(raw: unknown): SessionListEntry["agent"] {
  if (!isObject(raw)) return undefined;
  const { source, ...agent } = raw;
  if (agentProblem(agent) !== undefined) return undefined;
  if (source !== undefined && source !== "chosen" && source !== "observed") return undefined;
  return {
    engine: agent.engine as string,
    ...(typeof agent.session === "string" ? { session: agent.session } : {}),
    ...(source === undefined ? {} : { source }),
    ...(typeof agent.resumes === "string" ? { resumes: agent.resumes } : {}),
    ...(agent.driver === "host" ? { driver: "host" as const } : {}),
  };
}

/** One entry of `kodel agent ls --json`, if it has the shape; the output of a child is not trusted. */
export function parseEntry(raw: unknown): SessionListEntry | undefined {
  if (!isObject(raw) || typeof raw.id !== "string" || !isObject(raw.status)) return undefined;
  const state = raw.status.state;
  if (typeof state !== "string" || !(STATES as readonly string[]).includes(state)) return undefined;
  const status: SessionListEntry["status"] = { state: state as SessionState };
  if (typeof raw.status.exitCode === "number") status.exitCode = raw.status.exitCode;
  if (typeof raw.status.signal === "string") status.signal = raw.status.signal;
  if (typeof raw.status.reason === "string") {
    status.reason = raw.status.reason as SessionListEntry["status"]["reason"];
  }
  if (raw.status.stoppedBy === "person" || raw.status.stoppedBy === "finish") {
    status.stoppedBy = raw.status.stoppedBy;
  }
  if (
    raw.status.stoppedVia === "manager" ||
    raw.status.stoppedVia === "web" ||
    raw.status.stoppedVia === "local"
  ) {
    status.stoppedVia = raw.status.stoppedVia;
  }
  if (raw.status.childAlive === true) status.childAlive = true;
  if (typeof raw.status.since === "number") status.since = raw.status.since;
  if (typeof raw.status.lastOutputAt === "number") status.lastOutputAt = raw.status.lastOutputAt;
  if (
    raw.status.group === "unread" ||
    raw.status.group === "stranger" ||
    raw.status.group === "leaderless"
  ) {
    status.group = raw.status.group;
  }
  const entry: SessionListEntry = { id: raw.id, status };
  if (typeof raw.name === "string") entry.name = raw.name;
  if (typeof raw.command === "string") entry.command = raw.command;
  if (raw.mode === "pipes" || raw.mode === "pty" || raw.mode === "sdk") entry.mode = raw.mode;
  const agent = parseAgent(raw.agent);
  if (agent !== undefined) entry.agent = agent;
  if (typeof raw.parent === "string" && isLocalSessionId(raw.parent)) entry.parent = raw.parent;
  if (
    raw.problem === "CANNOT_READ" ||
    raw.problem === "NEWER_FORMAT" ||
    raw.problem === "FOREIGN"
  ) {
    entry.problem = raw.problem;
  }
  return entry;
}

/** A local session id is `a_<start in base 36>_<random>`: the start is read out of it. */
export function startedOf(id: string): number {
  const time = Number.parseInt(id.slice(2, 11), 36);
  return Number.isFinite(time) ? time : 0;
}

const defaultProfile = (): AgentProfile => {
  const profile = agentProfile(WORKER_PROFILE);
  if (profile === undefined) throw new Error(`there is no agent profile ${WORKER_PROFILE}`);
  return profile;
};

interface NamedRecord {
  entry: SessionListEntry;
  name: { runId: string; decisionSeq?: number };
}

/** Whether `a` is a later record of a run than `b`: by its decision, then, for one name, by when it started. */
function newer(a: NamedRecord, b: NamedRecord): boolean {
  const seq = (a.name.decisionSeq ?? -1) - (b.name.decisionSeq ?? -1);
  if (seq !== 0) return seq > 0;
  const at = startedOf(a.entry.id) - startedOf(b.entry.id);
  return at !== 0 ? at > 0 : a.entry.id > b.entry.id;
}

/**
 * The id of the conversation of a run's worker. It is the one the launcher chose and the starter wrote
 * into the `agent` record: the newest record that has one names it. The argv of such a record is never
 * read (in a terminal the prompt comes last and may hold anything). Only records from before the `agent`
 * record existed are read by their argv, which the launcher wrote. Nothing an agent printed is an id.
 */
function conversationOf(
  records: readonly NamedRecord[],
  profile: AgentProfile,
): string | undefined {
  const newestFirst = [...records].sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0));
  for (const { entry } of newestFirst) {
    if (entry.agent?.engine === profile.name && entry.agent.session !== undefined) {
      return entry.agent.session;
    }
  }
  return profile.sessionIdOf(
    records
      .filter((r) => r.entry.agent === undefined)
      .map(
        (r): WorkerRecord => ({
          name: r.entry.name ?? "",
          ...(r.entry.command === undefined ? {} : { command: r.entry.command }),
          ...(r.name.decisionSeq === undefined ? {} : { decisionSeq: r.name.decisionSeq }),
        }),
      ),
  );
}

/** How a record ended, for the rule: the reason it names, or that only a signal is named. */
const endedByOf = (status: SessionListEntry["status"]): string | undefined =>
  status.reason ??
  (status.state === "killed" && status.signal !== undefined ? ENDED_BY_SIGNAL : undefined);

/** The records of one run grouped into what the screen knows of its worker. */
export function workerStatusOf(
  entries: readonly SessionListEntry[],
  profile: AgentProfile = defaultProfile(),
  profiles: Readonly<Record<string, AgentProfile>> = AGENT_PROFILES,
): WorkerStatus | undefined {
  const records = entries
    .map((entry) => ({
      entry,
      name: entry.name === undefined ? undefined : workerRunOf(entry.name),
    }))
    .filter((r): r is NamedRecord => r.name !== undefined);
  if (records.length === 0) return undefined;
  const resumed = [
    ...new Set(
      records.map((r) => r.name.decisionSeq).filter((seq): seq is number => seq !== undefined),
    ),
  ].sort((a, b) => a - b);
  // Of two records with one name (a restart takes over its name), the newer one is the latest.
  const latest = records.reduce((best, r) => (newer(r, best) ? r : best));
  const { entry } = latest;
  // The conversation is the one of the engine the latest record names: a run keeps its engine.
  const engine = entry.agent?.engine;
  const own =
    engine === undefined || engine === profile.name
      ? profile
      : ((Object.hasOwn(profiles, engine) ? profiles[engine] : undefined) ?? profile);
  const sessionId = conversationOf(records, own);
  const unknown = entry.problem !== undefined;
  const terminal = !unknown && entry.mode === "pty";
  // Alive at a wait: a terminal of its own, or an sdk session whose holder tells it of the decision.
  const staysAtWait = terminal || (!unknown && entry.mode === "sdk");
  return {
    id: entry.id,
    name: entry.name ?? "",
    state: unknown ? "unknown" : entry.status.state,
    label: stateLabel(entry),
    ...(entry.status.exitCode === undefined ? {} : { exitCode: entry.status.exitCode }),
    started: startedOf(entry.id),
    ...(entry.status.since === undefined ? {} : { since: entry.status.since }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(entry.parent === undefined ? {} : { parent: entry.parent }),
    resumed,
    resumes: resumed.length,
    ...(latest.name.decisionSeq === undefined ? {} : { decisionSeq: latest.name.decisionSeq }),
    ...(unknown || entry.status.lastOutputAt === undefined
      ? {}
      : { lastOutputAt: entry.status.lastOutputAt }),
    ...(!unknown && stoppedByPerson(entry.status) ? { stopped: true as const } : {}),
    ...(!unknown && stoppedByPerson(entry.status) && entry.status.stoppedVia !== undefined
      ? { stoppedVia: entry.status.stoppedVia }
      : {}),
    ...(!unknown && entry.status.childAlive === true ? { childAlive: true as const } : {}),
    ...(terminal ? { terminal: true as const } : {}),
    ...(staysAtWait ? { staysAtWait: true as const } : {}),
    ...(unknown || entry.mode === undefined ? {} : { mode: entry.mode }),
    ...(engine === undefined ? {} : { engine }),
    ...(unknown || endedByOf(entry.status) === undefined
      ? {}
      : { endedBy: endedByOf(entry.status) }),
    // Only a terminal is written to while idle; an sdk session's output is the events of its turns.
    ...(terminal && own.idleWrites ? { idleWrites: true as const } : {}),
    ...(!unknown && entry.status.group === "unread" ? { groupUnread: true as const } : {}),
    ...(!unknown && entry.mode === "sdk" && entry.agent?.driver === "host"
      ? { hostDriven: true as const }
      : {}),
  };
}

/** The TUI's environment as a child gets it: every string value, `KODEL_STATE_DIR` among them. */
function childEnv(environment: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) if (value !== undefined) out[key] = value;
  return out;
}

const readTextFile = (path: string): Promise<string | undefined> =>
  readFile(path, "utf8").catch(() => undefined);

const isLive = (status: WorkerStatus): boolean =>
  status.state === "starting" || status.state === "running";

export function createSessionWorkerLauncher(deps: SessionLauncherDeps): WorkerLauncher {
  const readTimeoutMs = deps.readTimeoutMs ?? WORKER_READ_TIMEOUT_MS;
  const profile = deps.profile ?? defaultProfile();
  const profiles = deps.profiles ?? AGENT_PROFILES;
  const defaultName = profile.name;
  const defaultOwn = profile;
  const ptyProbe = deps.ptyProbe ?? probePty;
  const stateDir = deps.environment.KODEL_STATE_DIR;
  const server = {
    exec: deps.self.exec,
    args: deps.self.args,
    root: deps.root,
    ...(stateDir === undefined || stateDir === "" ? {} : { stateDir }),
  };
  const served = async (): Promise<readonly string[]> =>
    typeof deps.servedTools === "function" ? deps.servedTools() : deps.servedTools;
  /**
   * What is one mechanism's: the server's arguments and the deny list. Only a terminal worker watches its run
   * itself; a print worker ends at a wait, and an sdk worker's holder watches the run for it (`kodel wait` stays
   * denied to both, and their server offers no wait command).
   */
  const partsOf = (p: AgentProfile, mechanism: WorkerMechanism, srv: typeof server = server) =>
    mechanism === "terminal"
      ? {
          mcpConfig: p.mcpConfig({ ...srv, waitCommand: p.waitCommand(srv) }),
          denied: p.denylist(deps.root, deps.stateBase, { terminal: true }),
        }
      : {
          // The person of an sdk agent decides its gates in the window, where the agent's words are shown.
          mcpConfig: p.mcpConfig(mechanism === "sdk" ? { ...srv, decideInWindow: true } : srv),
          denied: p.denylist(deps.root, deps.stateBase),
        };
  /** The profile of an engine a record names: the launcher's own, or the table's entry; never another one. */
  const profileFor = (engine: string | undefined): AgentProfile => {
    if (engine === undefined || engine === profile.name) return profile;
    const found = Object.hasOwn(profiles, engine) ? profiles[engine] : undefined;
    if (found === undefined) {
      throw new Error(
        `the run's agent is ${engine}, and this build of kodel has no profile for it`,
      );
    }
    return found;
  };
  /** The latest read of the records, so `progress`, `logs` and `stop` know the latest record of a run. */
  let known = new Map<string, WorkerStatus>();

  const kodel = (args: readonly string[]) =>
    deps.exec(deps.self.exec, [...deps.self.args, "--root", deps.root, ...args], {
      timeoutMs: readTimeoutMs,
      env: childEnv(deps.environment),
    });

  const listAll = async (): Promise<SessionListEntry[]> => {
    const result = await kodel(["agent", "ls", "--json"]);
    if (result.code !== 0) {
      throw new Error(
        `kodel agent ls failed (${result.code ?? "killed"}): ${result.stderr.trim()}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new Error("kodel agent ls printed no JSON");
    }
    if (!Array.isArray(parsed)) throw new Error("kodel agent ls printed no list");
    return parsed.map(parseEntry).filter((e): e is SessionListEntry => e !== undefined);
  };

  const statuses = async (runIds: readonly string[]): Promise<Map<string, WorkerStatus>> => {
    const wanted = new Set(runIds);
    const byRun = new Map<string, SessionListEntry[]>();
    for (const entry of await listAll()) {
      const run = entry.name === undefined ? undefined : workerRunOf(entry.name)?.runId;
      if (run === undefined || !wanted.has(run)) continue;
      byRun.set(run, [...(byRun.get(run) ?? []), entry]);
    }
    const out = new Map<string, WorkerStatus>();
    for (const [run, entries] of byRun) {
      const status = workerStatusOf(entries, profile, profiles);
      if (status) out.set(run, status);
    }
    known = out;
    return out;
  };

  const latestOf = async (runId: string): Promise<WorkerStatus> => {
    const found = known.get(runId) ?? (await statuses([runId])).get(runId);
    if (!found) throw new Error(`run ${runId} has no agent of the TUI`);
    return found;
  };

  /** The profile's settings as a start nobody watches may use them, or why it may not. */
  const settingsNow = async (
    p: AgentProfile = profile,
  ): Promise<
    | {
        ok: true;
        settings: WorkerSettings | undefined;
        engines: Record<string, WorkerSettings>;
        note?: string;
      }
    | { ok: false; reason: string }
  > => {
    if (deps.engines === undefined) return { ok: true, settings: undefined, engines: {} };
    let found: UnattendedEngines;
    try {
      found = await deps.engines();
    } catch (error) {
      return {
        ok: false,
        reason: `the engines block cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!found.ok) return found;
    return {
      ok: true,
      settings: settingsFor(found.engines, p.name),
      engines: found.engines,
      ...(found.note === undefined ? {} : { note: found.note }),
    };
  };

  /** The profile a new agent is started from: the engine asked for, else the default. Throws for one with no profile. */
  const chosenProfile = (engine: string | undefined): AgentProfile => {
    if (engine === undefined || engine === profile.name) return profile;
    const found = Object.hasOwn(profiles, engine) ? profiles[engine] : undefined;
    if (found === undefined) {
      throw new Error(
        `${engine} cannot be the agent of a run: this build of kodel has no profile for it`,
      );
    }
    return found;
  };

  /** Why a start by the rules named must not start `engine` (a rule's engine is used only as committed), or nothing. */
  const ruleProblem = async (
    rules: readonly number[],
    engine: string,
  ): Promise<string | undefined> => {
    if (rules.length === 0) return undefined;
    let committed: CommittedRuleEngines;
    try {
      committed =
        deps.ruleEngines === undefined
          ? { ok: false, reason: "the committed rules are not read here" }
          : await deps.ruleEngines();
    } catch (error) {
      committed = { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    for (const n of rules) {
      const problem = ruleEngineProblem(committed, n, engine);
      if (problem !== undefined) return problem;
    }
    return undefined;
  };

  /** Why a worker of this mechanism cannot be started here, or nothing. Nothing is tried in the other one. */
  const cannotRun = (p: AgentProfile, mechanism: WorkerMechanism): string | undefined => {
    if (!p.mechanisms.includes(mechanism)) {
      return `${p.name} cannot be a worker with worker: ${mechanism}`;
    }
    // An sdk session needs no terminal module and watches nothing itself: its holder runs the watcher.
    if (mechanism !== "terminal") return undefined;
    const probe = ptyProbe();
    if (!probe.ok) return terminalRefusal(probe.reason);
    return p.waitCommandProblem(server, partsOf(p, "terminal").denied);
  };

  const launch = async (input: {
    profile: AgentProfile;
    /** The run the agent works; none for a session a person started by hand (it is watched by no one: no wake). */
    runId?: string;
    name: string;
    workdir: string;
    prompt: string;
    mechanism: WorkerMechanism;
    settings: WorkerSettings | undefined;
    allowed: readonly string[];
    /** A new conversation (with the id the launcher chose, or none for an engine that names its own), or one to continue. */
    conversation: { sessionId?: string } | { resume: string; resumes: string };
    startedBy?: Started;
    /** The session that started this run's agent; a resume carries the previous record's. */
    parent?: string;
    /** The prompt is a person's own message (a session started by hand, a question at a gate). */
    personFirst?: boolean;
    /** What the feed shows of that first message, when the prompt wraps the person's words. */
    personText?: string;
    worker?: SessionWorker;
    /** The finished session whose name this one takes (a continued conversation). */
    takeName?: string;
    /** The host drives the run one step at a time (decision V13); taken by an sdk agent only. */
    driver?: "host";
  }) => {
    const { profile: p, mechanism, settings, conversation } = input;
    // The connectors' tools the project's server may serve (TASK-YX58): the server lists only those of the run's
    // steps and checks every call; an engine with an allow list must still name them.
    const connectorNames = (await deps.connectorTools?.().catch(() => [])) ?? [];
    const allowed =
      connectorNames.length === 0
        ? input.allowed
        : [...new Set([...input.allowed, ...p.allowlist(connectorNames)])];
    const refused = cannotRun(p, mechanism);
    if (refused !== undefined) throw new Error(refused);
    const terminal = mechanism === "terminal";
    const sdk = mechanism === "sdk";
    // Only an sdk agent takes turns from the host; a terminal or print agent drives its run itself.
    const hostDrives = sdk && input.runId !== undefined && input.driver === "host";
    const command = terminal ? settings?.terminal?.command : undefined;
    // A session started by hand (no run) has the server of one: it knows the task it was started on (TS4).
    const manual =
      input.runId === undefined && input.personFirst === true
        ? { ...(input.worker?.task === undefined ? {} : { task: input.worker.task }) }
        : undefined;
    // The run the agent works: its server serves and checks the connectors of that run's steps (TASK-YX58).
    const runServer = input.runId === undefined ? server : { ...server, run: input.runId };
    const { mcpConfig, denied } = hostDrives
      ? {
          ...partsOf(p, mechanism, runServer),
          mcpConfig: p.mcpConfig({ ...runServer, hostDrives: true, decideInWindow: true }),
        }
      : manual !== undefined
        ? {
            ...partsOf(p, mechanism),
            mcpConfig: p.mcpConfig({ ...server, manual, ...(sdk ? { decideInWindow: true } : {}) }),
          }
        : partsOf(p, mechanism, runServer);
    const prompt = hostDrives ? `${input.prompt} ${HOST_DRIVES_NOTE}` : input.prompt;
    const id: string | undefined =
      "resume" in conversation ? conversation.resume : conversation.sessionId;
    const permissions = settings?.permissions ?? "dontAsk";
    const model = sdk ? settings?.model : undefined;
    const argv = p.workerArgv({
      mechanism,
      prompt,
      mcpConfig,
      allowed,
      denied,
      ...(id === undefined ? {} : "resume" in conversation ? { resume: id } : { sessionId: id }),
      ...(command === undefined ? {} : { command }),
      ...(sdk ? { permissions } : {}),
      ...(model === undefined ? {} : { model }),
    });
    // The argv is read back before anything is started: the person's flags are beside kodel's own.
    const problem = p.workerArgvProblem(argv, {
      mechanism,
      program: workerProgramOf(p, settings, mechanism),
    });
    if (problem !== undefined) throw new Error(`the agent's command was not started: ${problem}`);
    // The environment of the moment: a PATH or an auth changed since the start is the resume's.
    const nodeSandbox = deps.sandbox === undefined ? undefined : await deps.sandbox();
    // A workspace the node made keeps the sandbox of its template (TASK-WS).
    const sandbox =
      nodeSandbox === undefined
        ? undefined
        : workspaceSandboxSettings(deps.stateBase, input.workdir, nodeSandbox);
    const boxed = sandbox !== undefined && sandbox.mode !== "none";
    if (boxed && !sdk) {
      throw new Error(
        `the agent's command was not started: the sandbox (executor.sandbox.mode: ${sandbox.mode}) runs sdk agents only, and this start asks for a ${mechanism} one; set the engine's worker to sdk, or the sandbox mode to none`,
      );
    }
    // Under a sandbox the engine signs in with what the person gave it for the sandbox (`kodel agent login`), not
    // with their own sign-in in the home folder it cannot read (TASK-M4CA).
    const env = {
      ...p.env(deps.environment),
      ...(boxed ? engineStartEnv(deps.stateBase, p.name) : {}),
    };
    if (boxed && !engineSignedIn(deps.stateBase, p.name, env) && p.name !== "opencode") {
      throw new Error(
        `the agent's command was not started: ${p.name} is not signed in for the sandbox; run \`kodel agent login ${p.name}\` once on this machine`,
      );
    }
    const started = await deps.adapter.start(
      {
        argv,
        cwd: input.workdir,
        name: input.name,
        origin: "cli",
        ...(input.parent === undefined ? {} : { parent: input.parent }),
        ...(input.startedBy === undefined ? {} : { startedBy: input.startedBy }),
        ...(input.worker === undefined ? {} : { worker: input.worker }),
        // A worker that stays alive at a wait lives as long as its wait may last.
        timeoutMs: terminal || sdk ? WORKER_TERMINAL_TIMEOUT_MS : WORKER_TIMEOUT_MS,
        inheritEnv: false,
        env,
        ...(terminal
          ? { mode: "pty" as const, size: deps.terminalSize?.() ?? { ...WORKER_TERMINAL_SIZE } }
          : {}),
        // An sdk worker gets its prompt over its input, from the holder, and the holder watches the run for it:
        // neither the prompt nor the watcher is in the argv or in any file.
        ...(sdk
          ? {
              mode: "sdk" as const,
              sdk: {
                engine: p.name,
                permissions,
                ...(model === undefined ? {} : { model }),
                prompt,
                ...(id === undefined
                  ? {}
                  : "resume" in conversation
                    ? { resume: id }
                    : { session: id }),
                ...(input.personFirst === true ? { person_first: true } : {}),
                ...(input.personText === undefined ? {} : { personText: input.personText }),
                // kodel's server runs in the holder, outside the engine and its sandbox (TASK-M4CA).
                mcp: workerMcpServerOf(mcpConfig),
                // A session with no run waits for a person: idle, it frees its process, and a message continues it.
                ...(input.runId === undefined
                  ? { idle_stop_ms: sessionIdleStopMs(deps.environment) }
                  : {}),
                // A session with no run watches nothing: no one is told of a decision. Nor does one the host
                // drives: the host gives it every step, the one after a decision too.
                ...(input.runId === undefined || hostDrives
                  ? {}
                  : {
                      wake: {
                        argv: workerWatchArgv(server, input.runId),
                        env: workerWatchEnv(env, stateDir),
                      },
                    }),
              },
            }
          : {}),
        ...(sdk && boxed
          ? {
              sandbox: {
                settings: sandbox,
                stateBase: deps.stateBase,
                area: input.workdir,
                ...(deps.environment.HOME ? { homeDir: deps.environment.HOME } : {}),
              },
            }
          : {}),
        // The id is the launcher's choice and the starter writes it down: nothing the agent prints is read for it. An
        // engine that names its conversation itself gets none: its holder writes the one it named (`source: observed`).
        agent: {
          engine: p.name,
          ...(id === undefined ? {} : { session: id }),
          ...("resumes" in conversation ? { resumes: conversation.resumes } : {}),
          ...(hostDrives ? { driver: "host" as const } : {}),
        },
      },
      input.takeName === undefined ? undefined : { takeName: input.takeName },
    );
    return { name: input.name, id: started.id };
  };

  const start = async (input: StartInput) => {
    // The run's engine is chosen here, once: every resume takes the one its record names.
    const p = chosenProfile(input.engine);
    // Before anything is spawned, and not from the preflight's answer: that one may be a minute old.
    const allowed = p.allowlist(await served());
    const found = await settingsNow(p);
    if (!found.ok) throw new Error(found.reason);
    const refused = await ruleProblem(input.rule === undefined ? [] : [input.rule], p.name);
    if (refused !== undefined) throw new Error(refused);
    return launch({
      profile: p,
      runId: input.runId,
      name: workerNameOf(input.runId),
      workdir: input.workdir,
      prompt: p.startPrompt(input.runId, input.title, input.workdir),
      mechanism: workerMechanismOf(found.settings),
      settings: found.settings,
      allowed,
      conversation:
        p.namesConversation === true
          ? {}
          : { sessionId: p.conversationId?.(deps.uuid()) ?? deps.uuid() },
      ...(input.startedBy === undefined ? {} : { startedBy: input.startedBy }),
      ...(input.parent === undefined ? {} : { parent: input.parent }),
      ...(input.driver === undefined ? {} : { driver: input.driver }),
    });
  };

  const resume = async (input: ResumeInput) => {
    // First: a worker whose server would not start has no kodel tool, and nothing is read or spawned for it.
    const names = await served();
    // The records are read again here, by a caller that holds the start lock: one live agent a run,
    // whatever mechanism started it, and the conversation the records name and no other.
    const latest = (await statuses([input.runId])).get(input.runId);
    if (latest === undefined) throw new Error("the record of the run's agent is gone");
    if (latest.state === "unknown") throw new Error("the record of the run's agent cannot be read");
    // The run keeps the engine its agent started with, whatever the config says now.
    const own = profileFor(latest.engine);
    const allowed = own.allowlist(names);
    const found = await settingsNow(own);
    if (!found.ok) throw new Error(found.reason);
    if (latest.childAlive === true) {
      throw new Error(
        `${latest.name}: its process still runs without a holder; stop it: kodel agent stop ${latest.id}`,
      );
    }
    if (isLive(latest)) {
      throw new SessionError("NAME_TAKEN", `the agent ${latest.name} of the run is alive`);
    }
    if (latest.sessionId === undefined || latest.sessionId !== input.sessionId) {
      throw new Error("the id of the agent's conversation is not known");
    }
    // A profile with one mechanism continues by it; else a conversation is continued by the mechanism that
    // wrote it, unless the profile says it crosses (then by the config of this moment).
    const [only, ...more] = own.mechanisms;
    const mechanism: WorkerMechanism =
      only !== undefined && more.length === 0
        ? only
        : own.resumeAcrossModes
          ? workerMechanismOf(found.settings)
          : latest.mode === "sdk"
            ? "sdk"
            : latest.terminal === true
              ? "terminal"
              : "print";
    return launch({
      profile: own,
      runId: input.runId,
      name: workerNameOf(input.runId, input.decision.seq),
      workdir: input.workdir,
      prompt: own.resumePrompt(input.runId, input.decision, deps.rules),
      mechanism,
      settings: found.settings,
      allowed,
      conversation: { resume: latest.sessionId, resumes: latest.id },
      // the link survives a resume by a person's decision: the manager is woken by this run still
      ...(latest.parent === undefined ? {} : { parent: latest.parent }),
      // A run the host drove stays the host's to drive.
      ...(latest.hostDriven === true || input.driver === "host" ? { driver: "host" as const } : {}),
    });
  };

  const restart = async (input: RestartInput) => {
    const names = await served();
    // Read again by a caller that holds the start lock: one live agent a run.
    const latest = (await statuses([input.runId])).get(input.runId);
    if (latest === undefined) throw new Error("the run has no agent of kodel to start again");
    if (latest.state === "unknown") throw new Error("the record of the run's agent cannot be read");
    if (latest.childAlive === true) {
      throw new Error(
        `${latest.name}: its process still runs without a holder; stop it: kodel agent stop ${latest.id}`,
      );
    }
    if (isLive(latest)) {
      throw new SessionError("NAME_TAKEN", `the agent ${latest.name} of the run is alive`);
    }
    // The run keeps the engine its agent started with, and the mechanism it ran by, as a resume does.
    const own = profileFor(latest.engine);
    const allowed = own.allowlist(names);
    const found = await settingsNow(own);
    if (!found.ok) throw new Error(found.reason);
    const [only, ...more] = own.mechanisms;
    const mechanism: WorkerMechanism =
      only !== undefined && more.length === 0
        ? only
        : latest.mode === "sdk"
          ? "sdk"
          : latest.terminal === true
            ? "terminal"
            : "print";
    // A new conversation: the one that ended may never have begun (an engine that refused its flags), and the run
    // itself says where it stands to an agent that calls pipeline_next_step.
    return launch({
      profile: own,
      runId: input.runId,
      name: latest.name,
      takeName: latest.id,
      workdir: input.workdir,
      prompt: own.startPrompt(input.runId, input.title, input.workdir),
      mechanism,
      settings: found.settings,
      allowed,
      conversation:
        own.namesConversation === true
          ? {}
          : { sessionId: own.conversationId?.(deps.uuid()) ?? deps.uuid() },
      ...(input.startedBy === undefined ? {} : { startedBy: input.startedBy }),
      ...(latest.parent === undefined ? {} : { parent: latest.parent }),
      ...(latest.hostDriven === true ? { driver: "host" as const } : {}),
    });
  };

  /**
   * A person's question at a gate to the agent of a run whose session ended there (decision V13: the host drives it,
   * and a session may end at a wait): its conversation continued under the name of its latest record, with the
   * question as a person's first turn. A person's turn never ends a session, so the agent answers and stays at the
   * gate, idle, as one that waits does: its watcher (when it has one) tells it of the decision, or the host gives it
   * the next step. The same engine, an sdk session only.
   */
  const ask = async (input: AskInput) => {
    const names = await served();
    // Read again by a caller that holds the start lock: one live agent a run.
    const latest = (await statuses([input.runId])).get(input.runId);
    if (latest === undefined) throw new Error("the run has no agent of kodel");
    if (latest.state === "unknown") throw new Error("the record of the run's agent cannot be read");
    if (latest.childAlive === true) {
      throw new Error(
        `${latest.name}: its process still runs without a holder; stop it: kodel agent stop ${latest.id}`,
      );
    }
    if (isLive(latest)) {
      throw new SessionError("NAME_TAKEN", `the agent ${latest.name} of the run is alive`);
    }
    if (latest.mode !== "sdk") {
      throw new Error(
        `${latest.name} is not driven over its engine's protocol: it takes no question`,
      );
    }
    if (latest.sessionId === undefined)
      throw new Error("the id of the agent's conversation is not known");
    const own = profileFor(latest.engine);
    const allowed = own.allowlist(names);
    const found = await settingsNow(own);
    if (!found.ok) throw new Error(found.reason);
    return launch({
      profile: own,
      runId: input.runId,
      name: latest.name,
      takeName: latest.id,
      workdir: input.workdir,
      prompt: input.text,
      personFirst: true,
      personText: input.shown,
      mechanism: "sdk",
      settings: found.settings,
      allowed,
      conversation: { resume: latest.sessionId, resumes: latest.id },
      startedBy: { by: "person", via: input.via },
      ...(latest.parent === undefined ? {} : { parent: latest.parent }),
      ...(latest.hostDriven === true ? { driver: "host" as const } : {}),
    });
  };

  /**
   * The agent of a session a person asked for by hand (the web UI's Worker mode): no run, so no wake and no watcher.
   * Its settings are the ones the caller compared with the commit and had confirmed, and nothing here reads the file
   * again. The checks are the ones the agent of a run meets (the platform, the program on PATH, the engine's login,
   * a redaction rule with a function), and a refusal is thrown before anything is spawned.
   */
  const startSession = async (input: StartSessionInput): Promise<{ id: string; name: string }> => {
    if (deps.platform === "win32") throw new Error("agents are not supported on Windows yet");
    const p = chosenProfile(input.engine);
    // Asked now, as for a run: a config whose `mcp` block does not resolve gives the agent no kodel server at all.
    const allowed = p.allowlist(await served());
    const mechanism = workerMechanismOf(input.settings);
    if (mechanism !== "sdk") {
      throw new Error(`${p.name} is not set to worker: sdk in the engines block of the config`);
    }
    const refused = cannotRun(p, mechanism);
    if (refused !== undefined) throw new Error(refused);
    if (deps.rules.some((rule) => rule.replace !== undefined)) {
      throw new Error("a project redaction rule cannot be given to a background agent");
    }
    const program = workerProgramOf(p, input.settings, mechanism);
    if (!program.includes("/") && (await deps.which(program)) === undefined) {
      throw new Error(`${program} was not found on PATH`);
    }
    const auth = await p.authProbe(deps.exec, deps.clock, deps.probeTimeoutMs);
    if (auth.known && !auth.loggedIn) {
      throw new Error(`${p.name} is not signed in (${p.auth.status}): run ${p.auth.login}`);
    }
    return launch({
      profile: p,
      name: workerSessionNameOf(input.wid),
      workdir: input.workdir,
      prompt: input.text,
      mechanism,
      settings: input.settings,
      allowed,
      conversation:
        p.namesConversation === true
          ? {}
          : { sessionId: p.conversationId?.(deps.uuid()) ?? deps.uuid() },
      startedBy: input.startedBy ?? { by: "person", via: "web" },
      ...(input.parent === undefined ? {} : { parent: input.parent }),
      personFirst: true,
      worker: input.worker,
    });
  };

  /**
   * A session started by hand, continued: a new session that takes the name of the one before and resumes the engine's
   * conversation, with the person's message as its first turn. The engine is the one the session started with; its
   * settings are the config's of this moment, held to sdk as a start is.
   */
  const continueSession = async (
    input: ContinueSessionInput,
  ): Promise<{ id: string; name: string }> => {
    if (deps.platform === "win32") throw new Error("agents are not supported on Windows yet");
    const p = profileFor(input.previous.engine);
    const allowed = p.allowlist(await served());
    const found = await settingsNow(p);
    if (!found.ok) throw new Error(found.reason);
    if (workerMechanismOf(found.settings) !== "sdk") {
      throw new Error(`${p.name} is not set to worker: sdk in the engines block of the config`);
    }
    if (deps.rules.some((rule) => rule.replace !== undefined)) {
      throw new Error("a project redaction rule cannot be given to a background agent");
    }
    const auth = await p.authProbe(deps.exec, deps.clock, deps.probeTimeoutMs);
    if (auth.known && !auth.loggedIn) {
      throw new Error(`${p.name} is not signed in (${p.auth.status}): run ${p.auth.login}`);
    }
    return launch({
      profile: p,
      name: workerSessionNameOf(input.wid),
      workdir: input.workdir,
      prompt: input.text,
      mechanism: "sdk",
      settings:
        input.model === undefined ? found.settings : { ...found.settings, model: input.model },
      allowed,
      conversation: { resume: input.previous.conversation, resumes: input.previous.id },
      startedBy: input.startedBy ?? { by: "person", via: "web" },
      ...(input.parent === undefined ? {} : { parent: input.parent }),
      personFirst: true,
      worker: input.worker,
      takeName: input.previous.id,
    });
  };

  const preflight = async (input: PreflightInput): Promise<PreflightResult> => {
    const refuse = (reason: string): PreflightResult => ({ ok: false, reason });
    if (deps.platform === "win32") return refuse("agents are not supported on Windows yet");
    // First of the project's own conditions: a worker whose server would not start has no kodel tool.
    try {
      await served();
    } catch (error) {
      return refuse(
        `the agent's kodel server would not start: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (input.dialog) {
      return refuse(
        "the project asks decisions in a dialog (decisions.dialog); a background agent cannot answer one. Turn it off, or wait for TASK-8EP9",
      );
    }
    let chosen: AgentProfile;
    try {
      chosen = chosenProfile(input.engine);
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
    const profile = chosen;
    const found = await settingsNow(profile);
    if (!found.ok) return refuse(found.reason);
    const ruled = await ruleProblem(input.rules ?? [], profile.name);
    if (ruled !== undefined) return refuse(ruled);
    const mechanism = workerMechanismOf(found.settings);
    const refused = cannotRun(profile, mechanism);
    if (refused !== undefined) return refuse(refused);
    const program = workerProgramOf(profile, found.settings, mechanism);
    // A program given by its path is the person's committed choice; a bare name is looked up.
    if (!program.includes("/") && (await deps.which(program)) === undefined) {
      return refuse(`${program} was not found on PATH`);
    }
    const tooOld = await sdkVersionProblem(profile, mechanism, program, deps.exec);
    if (tooOld !== undefined) return refuse(tooOld);
    const auth = await profile.authProbe(deps.exec, deps.clock, deps.probeTimeoutMs);
    if (auth.known && !auth.loggedIn) {
      return refuse(
        `${profile.name} is not signed in (${profile.auth.status}): run ${profile.auth.login}`,
      );
    }
    if (!input.taskLink && input.noTask !== true) {
      return refuse("tasks.on_run.mode is disabled, or the tracker cannot attach runs");
    }
    if (deps.rules.some((rule) => rule.replace !== undefined)) {
      return refuse("a project redaction rule cannot be given to a background agent");
    }
    if (input.pipelines === 0) {
      return refuse(
        input.pipelineProblem === undefined
          ? "no pipeline loads"
          : `no pipeline loads: ${input.pipelineProblem}`,
      );
    }
    const notes = found.note === undefined ? [] : [found.note];
    // Only a session in a terminal asks whether the folder is trusted, and nobody is there to answer.
    if (mechanism === "terminal" && input.worktreesDir !== undefined) {
      const trust = await profile.trustProbe(
        input.worktreesDir,
        deps.environment,
        deps.readText ?? readTextFile,
      );
      const where = `${profile.name} in ${input.worktreesDir}`;
      if (trust === "will_ask") {
        const ask = `${where} will first ask whether the folder is trusted`;
        if (input.unattended === true) {
          return refuse(
            `${ask}, and nobody is there to answer: start ${profile.program} in the project root once and accept, or start the task yourself`,
          );
        }
        notes.push(`${ask}: open the agent and answer it`);
      } else if (trust === "unknown" && input.unattended === true) {
        notes.push(
          `whether ${where} asks to trust the folder is not known; if it does, the agent waits at that question`,
        );
      }
    }
    // The engines a person may choose among; the default one first, whatever this preflight asked about.
    const offered = workerEngines(found.engines, { ...profiles, [defaultName]: defaultOwn });
    // Only the engines this machine has: the default one is checked above, the others are looked up here.
    const engines: string[] = [];
    for (const name of offered) {
      const program = name === defaultName ? undefined : profiles[name]?.program;
      if (
        program === undefined ||
        program.includes("/") ||
        (await deps.which(program)) !== undefined
      ) {
        engines.push(name);
      }
    }
    return {
      ok: true,
      ...(notes.length === 0 ? {} : { note: notes.join("; ") }),
      ...(engines.length > 1 ? { engines } : {}),
    };
  };

  const progress = async (runId: string): Promise<WorkerProgress> => {
    const latest = await latestOf(runId);
    if (latest.terminal === true || latest.mode === "sdk") {
      // A terminal has no event stream: its last lines, redacted and stripped again for the card. An sdk
      // session's tail is the readable lines of its feed (D-13), redacted by its holder and again here.
      const tail = await deps.adapter.tail(latest.id, DIGEST_TAIL_BYTES, "both");
      const lines = tail.text
        .split("\n")
        .map((line) => plain(redactText(line, [...deps.rules])).trimEnd())
        .filter((line) => line.trim() !== "");
      return { lines: lines.slice(-DIGEST_LINES) };
    }
    const result = await kodel([
      "agent",
      "logs",
      latest.id,
      "--stdout",
      "--bytes",
      String(DIGEST_TAIL_BYTES),
    ]);
    if (result.code !== 0) {
      throw new Error(
        `kodel agent logs failed (${result.code ?? "killed"}): ${result.stderr.trim()}`,
      );
    }
    // The command's own closing line is not the agent's.
    const tail = result.stdout.replace(/\n?\[earlier output omitted\]\n?$/, "");
    const resumed =
      latest.decisionSeq === undefined
        ? undefined
        : {
            session: latest.resumes + 1,
            ...(latest.sessionId === undefined ? {} : { sessionId: latest.sessionId }),
          };
    return {
      lines: profile.digest(tail, {
        rules: deps.rules,
        ...(resumed === undefined ? {} : { resumed }),
      }),
    };
  };

  const stopRecord = async (id: string, by: StopAsker, via?: StopVia) => {
    try {
      await deps.adapter.stop(id, { by, ...(via === undefined ? {} : { via }) });
    } catch (error) {
      const gone =
        error instanceof SessionError &&
        (error.code === "NOT_RUNNING" || error.code === "NOT_FOUND");
      if (!gone) throw error;
    }
  };

  return {
    preflight,
    start,
    resume,
    restart,
    ask,
    startSession,
    continueSession,
    statuses,
    progress,
    async logs(runId, bytes) {
      const latest = await latestOf(runId);
      return (await deps.adapter.tail(latest.id, bytes, "both")).text;
    },
    async stop(runId, via) {
      // Read again, not from the cache: a resume by the daemon may have made a newer record since.
      const latest = (await statuses([runId])).get(runId);
      if (latest === undefined) throw new Error(`run ${runId} has no agent of the TUI`);
      await stopRecord(latest.id, "person", via);
    },
    async finish(runId) {
      // Read again: the caller holds the start lock, and only a record that is live now is stopped.
      // Every record of the run, not only the latest (NE3N): a session of an earlier decision that
      // is still alive, or one whose holder is gone while its child runs on, works for a run that is
      // over all the same.
      const records = (await listAll()).filter(
        (entry) =>
          entry.problem === undefined &&
          entry.name !== undefined &&
          workerRunOf(entry.name)?.runId === runId &&
          (entry.status.state === "starting" ||
            entry.status.state === "running" ||
            entry.status.childAlive === true),
      );
      // Not the person's stop: the stop record says kodel ended it because the run was over. One stop
      // that fails does not leave the others running; every one that failed is named at the end.
      const failed: string[] = [];
      for (const entry of records) {
        try {
          await stopRecord(entry.id, "finish");
        } catch (error) {
          failed.push(
            `${entry.name ?? entry.id} (${entry.id}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (failed.length > 0) {
        throw new Error(`could not stop ${failed.join("; ")}`);
      }
    },
    async turn(runId, text) {
      // Read again, not from the cache: the turn goes to the record that is live now.
      const latest = (await statuses([runId])).get(runId);
      if (latest === undefined) throw new Error(`run ${runId} has no agent of kodel`);
      if (latest.hostDriven !== true) {
        throw new Error(`${latest.name} drives its run itself; the host gives it no turn`);
      }
      if (!isLive(latest)) return false;
      if (deps.adapter.send === undefined)
        throw new Error("this build cannot give an agent a turn");
      const sent = await deps.adapter.send(latest.id, text, { host: true });
      return sent.bytes > 0;
    },
    async attachable(runId) {
      const latest = (await statuses([runId])).get(runId);
      if (latest === undefined) return { ok: false, reason: `run ${runId} has no agent of kodel` };
      if (latest.mode === "sdk") {
        return {
          ok: false,
          reason: `${latest.name} has no terminal (worker: sdk): kodel agent logs ${latest.name}`,
        };
      }
      if (latest.terminal !== true) {
        return {
          ok: false,
          reason: `${latest.name} runs without a terminal (worker: print): kodel agent logs ${latest.name}`,
        };
      }
      if (deps.adapter.attachable === undefined) {
        return { ok: false, reason: "this build cannot connect a terminal to an agent" };
      }
      const answer = await deps.adapter.attachable(latest.id);
      return answer.ok ? { ok: true, id: latest.id } : answer;
    },
  };
}

/**
 * Why the engine is too old for a worker of `worker: sdk`, or nothing: its `--version` is older than the profile's
 * `sdkMinVersion`. A version it does not print, or that cannot be read, lets the start go on.
 */
export async function sdkVersionProblem(
  profile: AgentProfile,
  mechanism: WorkerMechanism,
  program: string,
  exec: Exec,
): Promise<string | undefined> {
  const min = profile.sdkMinVersion;
  if (mechanism !== "sdk" || min === undefined) return undefined;
  const printed = await exec(program, ["--version"], { timeoutMs: 5_000 }).catch(() => undefined);
  const version =
    printed === undefined ? undefined : /\d+\.\d+(?:\.\d+)?/.exec(printed.stdout)?.[0];
  if (version === undefined || versionOlder(version, min.version) !== true) return undefined;
  return `${profile.name} ${version} is older than ${min.version}, which a background agent (worker: sdk) needs: run \`${min.update}\` on the node`;
}
