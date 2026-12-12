/**
 * The agents kodel can start as a program of their own (T-47): a table of profiles by name. A profile is
 * everything that is one agent's: its argv in a terminal and as a print process, how its conversation is
 * named and resumed, how it is pointed at its kodel server, its tool lists, and what the spike showed of
 * it. The launcher and the commands reach an agent through `agentProfile(name)` only, so another agent is
 * another entry and no branch: `claude` (`claude-worker.ts`), and `codex` (`codex-worker.ts`) and `opencode`
 * (`opencode-worker.ts`), each a worker by `worker: sdk` only.
 */
import {
  DEFAULT_WORKER_ENGINE,
  type WorkerMechanism,
  type WorkerPermissions,
  type WorkerSettings,
} from "@kodel-ai/local";
import type { Effort, RedactRule } from "@kodel-ai/pipeline-core";
import type { DigestOptions } from "./claude-stream";
import {
  type AuthProbe,
  claudeProfile,
  type Exec,
  type McpConfigInput,
  type TrustAnswer,
  type WorkerRecord,
} from "./claude-worker";
import { codexProfile } from "./codex-worker";
import { opencodeProfile } from "./opencode-worker";
import type { WorkerDecision } from "./worker-launcher";

/**
 * What an absent `worker:` key means: kodel drives the agent over the engine's own protocol, with no terminal.
 * It needs nothing in the project's config, so a project the node has just added can start an agent.
 */
export const DEFAULT_WORKER_MECHANISM: WorkerMechanism = "sdk";

/**
 * The line a project commits to keep its workers as print processes, where no terminal can run. The
 * refusal of a terminal start and `docs/changes.md` spell this same text.
 */
export const WORKER_PRINT_MIGRATION_LINE = "engines: { claude: { worker: print } }";

/** Why a terminal worker cannot be started here, with the one line that starts a print worker instead. */
export const terminalRefusal = (reason: string): string =>
  `${reason}; to start agents without a terminal, commit ${WORKER_PRINT_MIGRATION_LINE} in .kodel/config.yaml`;

export interface ProfileWorkerArgv {
  mechanism: WorkerMechanism;
  /** Last in a terminal argv, after `-p` in a print one; an sdk worker gets it over its input, never in its argv. */
  prompt: string;
  mcpConfig: string;
  allowed: readonly string[];
  denied: readonly string[];
  /** The first session: the id the launcher chose for the conversation. */
  sessionId?: string;
  /** A resumed session: the id of the conversation to continue. */
  resume?: string;
  /** `terminal.command` of the profile's config, for a terminal worker: the program and the flags the person added. */
  command?: readonly string[];
  /** `permissions` of the config: only an sdk worker takes it (`dontAsk` when absent). */
  permissions?: WorkerPermissions;
  /** `model` of the config: only an sdk worker takes it. */
  model?: string;
  /** How hard it reasons (a manager's conversation): only an sdk session takes it. */
  effort?: Effort;
}

export interface ProfileSessionArgv {
  /** Absent for a resumed conversation, which takes none. */
  prompt?: string;
  sessionId?: string;
  resume?: string;
  command?: readonly string[];
}

export interface AgentProfile {
  readonly name: string;
  /** The program, when the config's `terminal.command` names no other. Never a step `command`. */
  readonly program: string;
  /** The flags `terminal.command` may add; everything else there is refused. */
  readonly terminalFlags: readonly string[];
  /**
   * Whether a session that is idle, or stopped at a prompt of its own, keeps writing to its terminal.
   * `false`: a worker is stalled when it printed nothing and called nothing; `true`: by calls alone.
   */
  readonly idleWrites: boolean;
  /** Whether a conversation made by one mechanism is continued by the other. */
  readonly resumeAcrossModes: boolean;
  /** The mechanisms it can be a worker by (`worker:`); a profile with one continues every conversation by it. */
  readonly mechanisms: readonly WorkerMechanism[];
  /**
   * The engine names a new conversation itself (codex's thread): the starter writes no id, and the holder writes the
   * one the engine named (`source: observed`). Otherwise the launcher chooses it.
   */
  readonly namesConversation?: boolean;
  /** The id of a new conversation the launcher chooses, from a fresh uuid (the uuid itself when absent). */
  conversationId?(uuid: string): string;
  /** The commands a person runs to see whether it is signed in, and to sign in. */
  readonly auth: { readonly status: string; readonly login: string };
  /**
   * The oldest version a worker of `worker: sdk` runs on (a flag of its argv came later), and how to update it.
   * A start of an older one is refused before it fails on an unknown option.
   */
  readonly sdkMinVersion?: { readonly version: string; readonly update: string };
  /**
   * An engine that cannot say whether it is signed in: `kodel agent doctor` shows its sign-in row as unknown with these
   * words, and runs no probe.
   */
  readonly signIn?: { readonly value: string; readonly fix: string };
  /** What `kodel agent doctor` says this engine leaves open, a row each (always unknown: it judges nothing). */
  readonly gaps?: readonly {
    readonly check: string;
    readonly value: string;
    readonly fix: string;
  }[];
  /** How it waits for the person: it starts the wait command in the background and ends its turn. */
  readonly wait: "background";
  /**
   * A manager session of the node can run on this engine (stage 4): its closure is built and a real run of its
   * scenario, with the resume, is recorded in `docs/engines.md`. Off until both are there; the list of engines of
   * `GET /v1/managers/engines` never has an engine that is not ready.
   */
  readonly managerReady?: boolean;

  /** The argv of a worker of a run. Throws when `command` is not a `terminal.command` this profile takes. */
  workerArgv(input: ProfileWorkerArgv): string[];
  /** The argv of a person's own session: no kodel server of ours, no permission flag. */
  sessionArgv(input: ProfileSessionArgv): string[];
  /**
   * Reads a built worker argv back: why it must not be started, or nothing. Every element is the
   * program, one of kodel's own fixed elements, or an allowed flag with its value.
   */
  workerArgvProblem(
    argv: readonly string[],
    expected: { mechanism: WorkerMechanism; program: string },
  ): string | undefined;

  mcpConfig(input: McpConfigInput): string;
  waitCommand(input: Omit<McpConfigInput, "waitCommand">): string;
  waitCommandProblem(
    input: Omit<McpConfigInput, "waitCommand">,
    denied: readonly string[],
  ): string | undefined;
  allowlist(served: readonly string[]): string[];
  denylist(root: string, stateBase: string, options?: { terminal?: boolean }): string[];
  env(base: Record<string, string | undefined>): Record<string, string>;
  startPrompt(runId: string, title: string, workdir: string): string;
  resumePrompt(runId: string, decision: WorkerDecision, rules?: readonly RedactRule[]): string;
  /** The id of a conversation from the argv of older records (those with no `agent` record). */
  sessionIdOf(records: readonly WorkerRecord[]): string | undefined;
  authProbe(exec: Exec, clock: () => number, timeoutMs?: number): Promise<AuthProbe>;
  /**
   * Whether the agent, started in a terminal in `dir`, would first ask to trust the folder. It only reads
   * (the agent's own files, through `readText`) and answers `unknown` for anything it does not know.
   */
  trustProbe(
    dir: string,
    environment: Record<string, string | undefined>,
    readText: (path: string) => Promise<string | undefined>,
  ): Promise<TrustAnswer>;
  /**
   * What `kodel agent attach` says of an sdk session of this agent, which has no terminal: how a person takes the
   * conversation over. `session` is the id of the conversation, `workdir` the folder it runs in.
   */
  attachHint(input: { name: string; session?: string; workdir?: string }): string;
  /** A few lines of what a print worker did, from the tail of its output. */
  digest(tail: string, options?: DigestOptions): string[];
}

export const AGENT_PROFILES: Readonly<Record<string, AgentProfile>> = {
  claude: claudeProfile,
  codex: codexProfile,
  opencode: opencodeProfile,
};

/** The profile of an agent by name; nothing for a name that has no entry. */
export function agentProfile(name: string): AgentProfile | undefined {
  return Object.hasOwn(AGENT_PROFILES, name) ? AGENT_PROFILES[name] : undefined;
}

/**
 * The engines a new agent of a run can be started with under this `engines` block: every profile of the table whose
 * mechanism (the block's `worker:`, else the default) is one of its own, the default engine first. An engine that is a
 * worker only by `worker: sdk` is offered only where its profile says so.
 */
export function workerEngines(
  engines: Readonly<Record<string, WorkerSettings>>,
  profiles: Readonly<Record<string, AgentProfile>> = AGENT_PROFILES,
): string[] {
  const usable = Object.values(profiles)
    .filter((p) => p.mechanisms.includes(workerMechanismOf(settingsFor(engines, p.name))))
    .map((p) => p.name);
  return [
    ...usable.filter((name) => name === DEFAULT_WORKER_ENGINE),
    ...usable.filter((name) => name !== DEFAULT_WORKER_ENGINE).sort(),
  ];
}

/** The settings of one engine in an `engines` block, or nothing. */
export const settingsFor = (
  engines: Readonly<Record<string, WorkerSettings>>,
  name: string,
): WorkerSettings | undefined => (Object.hasOwn(engines, name) ? engines[name] : undefined);

/**
 * How the workers of this project are started: the profile's `worker:` key; a profile that gives a
 * `terminal` block and no key means a terminal; else the default.
 */
export function workerMechanismOf(settings: WorkerSettings | undefined): WorkerMechanism {
  if (settings?.worker !== undefined) return settings.worker;
  return settings?.terminal !== undefined ? "terminal" : DEFAULT_WORKER_MECHANISM;
}

/**
 * The program of a worker: `terminal.command[0]` for a terminal worker that has one, else the profile's
 * own. A step `command` on the same profile name is the program of engine steps and is never read here.
 */
export function workerProgramOf(
  profile: AgentProfile,
  settings: WorkerSettings | undefined,
  mechanism: WorkerMechanism,
): string {
  const given = mechanism === "terminal" ? settings?.terminal?.command?.[0] : undefined;
  return given ?? profile.program;
}

/** Whether `version` (as `--version` printed it) is older than `min`; `undefined` when it cannot be read. */
export function versionOlder(version: string, min: string): boolean | undefined {
  const parse = (v: string) =>
    /^(\d+)\.(\d+)(?:\.(\d+))?/
      .exec(v.trim())
      ?.slice(1)
      .map((n) => Number(n ?? 0));
  const a = parse(version);
  const b = parse(min);
  if (a === undefined || b === undefined) return undefined;
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}
