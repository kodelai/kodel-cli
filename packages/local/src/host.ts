/**
 * The local host: carries out the effects of the core state machine with real adapters (file store,
 * git snapshots, shell commands) and saves the state after every decision.
 *
 * Engine work (commands and checks) runs as tasks inside this process. Nothing waits for it: the
 * caller gets the next answer and asks again later. If the process dies, a later `tick` finds the
 * work without a heartbeat and restarts it; the state on disk is all that is needed for that.
 */
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  type AddRepoOutcome,
  type AgentDecision,
  type AgentStep,
  type AgentsConfig,
  ATTACHMENT_LIMITS,
  type AttachmentContent,
  type AttachmentInfo,
  type AttachmentRecord,
  type AttachmentWriteInput,
  type AttachmentWritten,
  attachmentAnswer,
  attachmentHistory,
  attachmentInfoOf,
  attachmentLimitProblem,
  attachmentNameProblem,
  attachmentRecords,
  attachmentRef,
  attachmentsFingerprint,
  attachmentTypeOfName,
  type Caller,
  type ChangeSet,
  type ChangesRef,
  type CheckHandler,
  type CheckVerdict,
  CURRENT_RECORD_VERSION,
  cannotHoldError,
  cannotHoldMessage,
  canonicalPipeline,
  capabilitiesOf,
  checkIdOf,
  cleanExecutorText,
  clientOf,
  countLines,
  DEFAULT_AGENTS,
  DEFAULT_COMMAND_TIMEOUT_S,
  type DecidedVia,
  type Decision,
  type DecisionToWrite,
  decide,
  defaultRegistry,
  describeEffects,
  diffPipelines,
  type Effect,
  type EffectExecutor,
  ENGINE_RESULT_READ_BYTES,
  ENGINE_STEPS_OFF,
  type EngineOptions,
  type EngineOutcome,
  type EngineResolver,
  type ExecutorRecord,
  effectsOf,
  engineOutcome,
  evaluateAttachment,
  type FindingReply,
  foldSessionName,
  type GateAttachments,
  type HistoryConfig,
  hasEngineSteps,
  hasModelSteps,
  inOwnBranch,
  isRunEnd,
  isSessionVisit,
  isTreeId,
  type JournalRecord,
  KodelError,
  type CheckFacts as LoopCheckFacts,
  type Clock as LoopClock,
  labelsOf,
  latestAttachments,
  liveClaim,
  MAX_ATTACHMENTS_SHOWN,
  measurePatch,
  mergeReports,
  modelMarks,
  type NextStep,
  type NextStepOptions,
  type NextStepRequest,
  nextStep,
  type OutputRef,
  onlyForeignInVisit,
  type PendingChange,
  type PipelineChange,
  type PipelineSpec,
  type PortForward,
  type ProcessSandbox,
  type ProjectIdentity,
  type ProposeOutcome,
  parsePipeline,
  proposalNameProblem,
  type Question,
  type QuestionAnswer,
  type RecordStamp,
  type RecordVersion,
  type RedactRule,
  type RefusedFollowUp,
  type Registry,
  type ResultReport,
  type RunEvent,
  type RunFacts,
  type RunHostEffect,
  RunLoop,
  type RunOrigin,
  type RunReport,
  type RunState,
  type RunStore,
  type RunTaskLink,
  redactDeep,
  redactText,
  renderContextOf,
  renderDeep,
  requestedModelOf,
  resolveMode,
  runSlug,
  type ServedSurface,
  type SessionAdapter,
  SessionError,
  type SessionStatus,
  type SnapshotKey,
  START_ERROR_OUTCOME,
  type StartWorkspace,
  type StepResult,
  type SubagentsDeclaration,
  standingOf,
  summarizeRun,
  type TakeOutcome,
  type TaskSourcePolicy,
  TELL_ATTACHMENTS,
  TELL_CHANGES_NOTE,
  unheldCheckFeature,
  unknownReason,
  validateReport,
  versionOfVisit,
  visitStartSeq,
  type WaitScope,
  type WorkerGoneReason,
  type WorkspaceRecord,
  withAttachmentKinds,
} from "@kodel-ai/pipeline-core";
import { type AgentLogRun, AgentLogWriter } from "./agent-log";
import type { AgentLogTickers } from "./agent-log-ticker";
import {
  type AttachmentHooks,
  decodeText,
  diffTexts,
  readWorkdirFile,
  typeProblem,
} from "./attachments";
import { type CommandOptions, type CommandResult, runCommand } from "./command";
import { loadAgentHints, loadConfig, type WorktreeConfig } from "./config";
import { configEngineResolver, launchHash, literalRules } from "./engines";
import { ENGINES_ONLY_AS_COMMITTED, enginesAgainstHead } from "./engines-head";
import {
  type BuildInfo,
  type ExecutorContext,
  engineRecord,
  observeExecutor,
  SESSION_ENV,
  UNKNOWN_BUILD,
} from "./executor";
import {
  closeForward,
  type ForwardRecord,
  ForwardRefused,
  forwardTarget,
  listForwards,
  openForward,
} from "./forwards";
import {
  checkTreeId,
  DeadlineError,
  deadlineIn,
  type FileStat,
  FULL_CONTEXT,
  GitSnapshotter,
  readHead,
  readRunCommits,
  repoPrefix,
  type Snapshotter,
} from "./git";
import {
  type AgentLogEntry,
  type AgentReport,
  agentLog,
  lastAgentReport,
} from "./history/claude-code/report";
import { defaultIntegrityDir, FileIntegrity, type IntegrityStore } from "./integrity";
import { MultiSnapshotter } from "./multi-snapshotter";
import { nodeProjectOfFolder } from "./node-roots";
import { MAX_PATCH_KB, PATCH_READ_MARGIN } from "./patch-text";
import { pipelinePlace, withPipelineLock } from "./pipeline-store";
import { ensureProjectIdentity, newUuid, readProjectIdentity } from "./project-identity";
import {
  addRepositoryToWorkspace,
  clonesOf,
  type ProjectClones,
  repoAddCommand,
} from "./project-repositories";
import { readAgentLimits } from "./project-settings";
import { realPath } from "./real-path";
import {
  builtinReviewerCommand,
  copyOfTree,
  DEFAULT_REVIEW_TIMEOUT_S,
  engineOfClient,
  extractReport,
  extractUsage,
  MAX_REVIEW_OUTPUT_BYTES,
  MAX_REVIEW_PATCH_BYTES,
  MAX_REVIEW_PROMPT_BYTES,
  numberRows,
  personAnswersOf,
  profileReviewerCommand,
  REVIEW_DIR,
  REVIEWER_ENGINES,
  type ReviewerEngine,
  readReviewAnswer,
  readRoundReport,
  reviewPrompt,
  reviewReportName,
  writeReviewFile,
} from "./reviewer";
import { commandSandbox } from "./sandbox";
import { fitServed, promptHashOf, type ServedNode, servedKeyOf } from "./served";
import { suppliedIn, withheldIn } from "./session-env";
import { RunStartCache } from "./session-finder";
import { resolveBase, type StoragePlace, scrubHome } from "./storage-paths";
import { artifactFileName, FileStore, META_VERSION, type RunMeta } from "./store";
import { projectTaskMoves } from "./tasks/move-store";
import { ToolCallsWriter } from "./tool-calls";
import { UsageWriter } from "./usage";
import { mirrorOf, REPO_NAME } from "./workspace-clones";
import { workspaceHead, workspaceHeads } from "./workspace-heads";
import { workspaceOfFolder } from "./workspace-records";
import { chooseWorkspaceTemplate } from "./workspace-templates";
import { GitWorktreeProvider, type Workdir, type WorkdirProvider } from "./worktree";

export interface CommandContext {
  runId: string;
  node: string;
  attempt: number;
  /** `node`: the node's own command. `check`: a `command` check. */
  source: "node" | "check";
  checkIndex?: number;
  /** True when this is a restart after the process running it stopped answering. */
  restart: boolean;
}

/** How commands are run. Tests replace it; it is never replaced in production. */
export type RunCommandFn = (
  command: string,
  options: CommandOptions,
  context: CommandContext,
) => Promise<CommandResult>;

export type RunCheckEffect = Extract<Effect, { type: "run_check" }>;

export interface CheckContext {
  runId: string;
  signal: AbortSignal;
  store: FileStore;
  /** The run's own: it looks at the run's working directory, not at the root (every repository of a workspace). */
  snapshotter: Snapshotter;
  /** The run's working directory, checked just now. */
  cwd: string;
}

/** How a kind of check gathers its facts and reaches a verdict. Plugin kinds add one. */
export type CheckRunner = (
  effect: RunCheckEffect,
  context: CheckContext,
) => Promise<CheckVerdict & KeptOutput>;

/** What a check that ran a command tells the event beyond its verdict. */
export interface KeptOutput {
  command?: string;
  output?: OutputRef;
  output_error?: string;
}

/** Where a `run_host` operation works: the run, its directory and branch, and the commit its work began at. */
export interface RunHostContext {
  runId: string;
  /** The directory the run's commands run in. */
  cwd: string;
  /** The branch the host made for the run; absent when the run works in the repository root. */
  branch?: string;
  /** The commit the run's work began at; absent without a repository or a commit. */
  baseCommit?: string;
  /** The task the run was started with: the title of a pull request that names none. */
  task?: string;
  /**
   * The repositories of a workspace of clones (TASK-WS): each clone, its address in the project's catalog and the node's
   * mirror the node publishes from. Absent for a run in one repository.
   */
  repos?: {
    name: string;
    clone: string;
    url: string;
    mirror: string;
    branch: string;
    baseCommit?: string;
  }[];
  /** The heads of each repository an approved id names, as the node kept them (a workspace of clones). */
  headsOf?: (id: string) => Record<string, string> | undefined;
  /**
   * The pull requests the run's code-host steps answered with, newest first (`repo` in a workspace of clones): where a
   * restarted step looks for what its interrupted attempt may have done already. Only hints: each is read again from
   * the host and checked there.
   */
  pullRequests?: { repo?: string; number: number }[];
  /** Aborted when the work is stopped or its time is up. */
  signal: AbortSignal;
}

/** What a code-host operation answers: one of the node's labels, and what it found, for the journal. */
export interface RunHostAnswer {
  outcome: string;
  result?: Record<string, unknown>;
  /** Why, for a failure label: shown to the agent that works the step it leads to. */
  reason?: string;
}

/** Does the operation of a `pr`, `ci` or `merge` node on the code host of the run's repository. */
export type RunHostOp = (effect: RunHostEffect, ctx: RunHostContext) => Promise<RunHostAnswer>;

const prNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/** The pull requests a run's journal names in what its code-host steps answered, newest first, each once. */
export function pullRequestsOf(
  journal: readonly JournalRecord[],
): NonNullable<RunHostContext["pullRequests"]> {
  const out: NonNullable<RunHostContext["pullRequests"]> = [];
  const seen = new Set<string>();
  const add = (number: number | undefined, repo?: string) => {
    if (number === undefined || out.length >= 50) return;
    const key = `${repo ?? ""}#${number}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...(repo === undefined ? {} : { repo }), number });
  };
  for (const record of [...journal].reverse()) {
    if (record.event !== "command_finished") continue;
    const result = record.result as Record<string, unknown> | undefined;
    if (result === null || typeof result !== "object") continue;
    add(prNumber(result.number));
    const many = Array.isArray(result.prs) ? result.prs : [];
    for (const one of many as unknown[]) {
      if (one === null || typeof one !== "object") continue;
      const { repo, number } = one as { repo?: unknown; number?: unknown };
      if (typeof repo === "string") add(prNumber(number), repo);
    }
  }
  return out;
}

/** What an agent may ask of the checks of its run's head (`pipeline_ci_logs`, `pipeline_ci_rerun`). */
export interface RunCodeTools {
  failedLogs(
    ctx: RunHostContext,
    sha: string,
  ): Promise<{ name: string; url?: string; log: string }[]>;
  rerunFailed(ctx: RunHostContext, sha: string): Promise<{ rerun: number }>;
}

/** How many times an agent may run the failed checks of one head commit of its run again. */
export const CI_RERUN_LIMIT = 2;
const portOf = (f: ForwardRecord): PortForward => ({
  id: f.id,
  port: f.port,
  ...(f.label === undefined ? {} : { label: f.label }),
  visibility: f.visibility,
  status: f.status,
  created_via: f.created_via,
  ...(f.reason === undefined ? {} : { reason: f.reason }),
});

/** The most repositories the agent of one run adds to its workspace (`workspace_add_repo`). */
const ADD_REPO_LIMIT = 8;
const ADD_REPO_BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;

export interface HostOptions {
  /** The working directory commands run in; usually the repository root. */
  root: string;
  /** Where runs are kept; defaults to `<root>/.kodel`. */
  storeRoot?: string;
  /**
   * What the server serves the agent to decide on a person's instruction (`decisions.agent` of the
   * config, as read when the server started). The texts of the waiting answers name a tool only
   * when it is here, so they never name one the server does not offer.
   */
  agentDecisions?: {
    gate?: boolean;
    pipelineChange?: boolean;
    startTask?: boolean;
    stopAgent?: boolean;
  };
  /**
   * The names of the tools the server serves (5M9D), so that an answer never names one it does not:
   * the note about a task the engine does not close says `task_update` only where it is served.
   * Absent: every tool.
   */
  servedTools?: readonly string[];
  /**
   * The hints the waiting answers carry, over the `agent_hints` block of the config: a server that
   * serves an agent whose turn must end at a wait (`kodel mcp --no-wait-hint`) passes `wait: false`
   * whatever the project says; what is not set here is read from the config at each answer.
   */
  agentHints?: { wait?: boolean };
  rules?: RedactRule[];
  engine?: EngineOptions;
  clock?: () => number;
  runCommand?: RunCommandFn;
  /**
   * Does the work of the nodes on the code host (`pr`, `ci`, `merge`). Absent: such a node fails with a
   * reason that says this host has none.
   */
  runHostOp?: RunHostOp;
  /** The agent's reads of the checks of its run (`pipeline_ci_logs`, `pipeline_ci_rerun`); absent: no such tools. */
  codeTools?: RunCodeTools;
  snapshotter?: Snapshotter;
  /** Makes and checks the directories runs work in; by default git worktrees of `root`. */
  workdirs?: WorkdirProvider;
  checkRunners?: Record<string, CheckRunner>;
  /** How often running engine work sends a heartbeat; 0 turns the timer off (tests). */
  heartbeatMs?: number;
  /** How long the end of a step waits for the lock on copying the agent's log; 5 s by default (tests). */
  agentLogStepWaitMs?: number;
  maxTailBytes?: number;
  /** Where the trusted hash of a run's state is kept; by default a file outside the repository. */
  integrity?: IntegrityStore;
  /** The directory for those files; defaults to `defaultIntegrityDir()`. */
  integrityDir?: string;
  /**
   * Where runs, proposals made outside a run and `start.lock` are kept. Absent: under `storeRoot`
   * (the `project` place). The CLI and the MCP server always pass the place the config names.
   */
  storage?: StoragePlace;
  /** The YAML the pipeline was read from; a copy is kept with each run so the run is pinned to it. */
  source?: string;
  /** The pipeline file, relative to `root` with `/` separators; kept in the run's state. */
  pipelineFile?: string;
  /** How this process is named as the owner of engine work; `<host>:<pid>` by default. */
  ownerId?: string;
  /** Whether an owner is still alive. Tests replace it; by default a process id on this machine is looked up. */
  isOwnerAlive?: (owner: string) => boolean;
  /**
   * Ties a run to the task it was started for; absent when tasks are off or the mode is `disabled`.
   * A function is asked on first use, so a host that never meets a task never reads the task config.
   */
  runTaskLink?: RunTaskLink | (() => Promise<RunTaskLink | undefined>);
  /** The program that serves the runs, for the `engine` record; absent: `unknown`. */
  build?: BuildInfo;
  /** The environment the session id is read from; this process's by default (tests replace it). */
  environment?: NodeJS.ProcessEnv;
  /**
   * The project the runs are written for and the epoch this host holds. By default read from the project's
   * settings under the state base, and made there the first time (`ensureProjectIdentity`).
   */
  project?: { uuid: string; epoch: number };
  /**
   * What copies the agent's log into the runs. One per process: the hosts of a process share it, so that a run
   * opened through two of them is copied by one. A host makes its own when not given one.
   */
  agentLog?: AgentLogWriter;
  /** What counts the agent's token use at the end of each step. One per process, like `agentLog`. */
  usage?: UsageWriter;
  /** What records the agent's tool calls at the end of each step. One per process, like `usage`. */
  toolCalls?: ToolCallsWriter;
  /**
   * The timers that copy the agent's log while runs go: present only in the process that serves the MCP tools, so
   * that a command a person runs (`status`, `report`, `wait`, `gate`) never starts one.
   */
  agentLogTickers?: AgentLogTickers;
  /**
   * Told when the run's lock is taken and let go by this host (tests watch what happens under it:
   * engine work never runs there, and a decision's snapshots stay within their bound).
   */
  lockHooks?: { entered?(runId: string): void; left?(runId: string): void };
  /** How long one snapshot taken under the lock may take; `SNAPSHOT_DEADLINE_MS` by default. */
  snapshotDeadlineMs?: number;
  /** How long all the snapshots of one decision may take together; `DISPATCH_DEADLINE_MS` by default. */
  dispatchDeadlineMs?: number;
  /** The bound of the git facts read when a run ends (`RUN_FACTS_DEADLINE_MS`); tests make it short. */
  runFactsDeadlineMs?: number;
  /**
   * Turns an engine step's request into a launch (T-42); by default the `engines:` profiles of the
   * live project config and the allow-listed environment of this process.
   */
  engineResolver?: EngineResolver;
  /**
   * Makes the session adapter an engine step starts, joins, reads and looks up with: one per start, so
   * that the literal values of its environment are redacted with the project's rules. Absent: this host
   * cannot start or look up a session, and an engine step it would start fails as such.
   */
  engineSessions?: EngineSessionFactory;
  /** Tests step into a write of an attachment: after the named file is opened, after the stored file is made. */
  attachmentHooks?: AttachmentHooks;
  /** The platform engine steps are judged for; this process's by default (tests inject another). */
  platform?: NodeJS.Platform;
  /** Why this host does not run engine steps, when the caller knows a reason beyond the build's flag. */
  engineStepsOffReason?: string;
}

type WorkFinished = Extract<RunEvent, { type: "work_finished" }>;
type Finished = (
  passed: boolean,
  reason: string,
  extra?: Pick<WorkFinished, "exit" | "duration_ms" | "output" | "output_error">,
) => WorkFinished;
type Unknown = (why: string, session: { id?: string }, newer?: boolean) => RunEvent;

/** How much of a failed engine step's output is kept, and how much of it goes into its reason. */
const FAILED_OUTPUT_BYTES = 64 * 1024;
const FAILED_REASON_CHARS = 1_000;

/** Makes the session adapter of one start (its redaction rules, its bound on the holder's boot). */
export type EngineSessionFactory = (options: {
  rules: RedactRule[];
  bootTimeoutMs: number;
}) => SessionAdapter;

/**
 * The bound on the holder's boot for an engine step: the start runs under the run's lock, and a lock
 * is waited for 10 s, so the boot gets half of that.
 */
export const ENGINE_BOOT_TIMEOUT_MS = 5_000;

/**
 * Why a pipeline with an engine step cannot be started, proposed or accepted on this host, before
 * anything is written; `undefined` when it can (or has no engine step).
 */
export function engineStepsRefusal(
  spec: PipelineSpec,
  host: {
    engine: EngineOptions;
    rules: RedactRule[];
    platform: NodeJS.Platform;
    offReason?: string | undefined;
  },
): KodelError | undefined {
  if (!hasEngineSteps(spec, host.engine.registry ?? defaultRegistry())) return undefined;
  if (host.engine.engineSteps === undefined) {
    return new KodelError(
      "PIPELINE_INVALID",
      host.offReason === undefined ? ENGINE_STEPS_OFF : `${ENGINE_STEPS_OFF} (${host.offReason})`,
    );
  }
  if (host.platform === "win32") {
    return new KodelError(
      "PIPELINE_INVALID",
      "this pipeline has a step with engine, and engine steps run on macOS and Linux only for now; nothing was written",
    );
  }
  if (host.rules.some((rule) => rule.replace !== undefined)) {
    return new KodelError(
      "PIPELINE_INVALID",
      "this pipeline has a step with engine, and the project's redaction rules include one with a function, which a session cannot apply; nothing was written",
    );
  }
  return undefined;
}

/**
 * The environment of a command the engine runs: this process's, except that no `KODEL_*` variable
 * is passed on (a switch meant for kodel or for its tests must not reach the project's own commands:
 * a `bun test` that saw the switch of the real-agent tests started them again), and the command is
 * told it is run by the engine, for which run, node and attempt.
 */
export function engineEnv(
  step: { runId: string; node: string; attempt: number; workdir?: string },
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  const drop = withheldIn(step.workdir);
  for (const [key, value] of Object.entries(base)) {
    if (!key.startsWith("KODEL_") && !drop.has(key)) env[key] = value;
  }
  Object.assign(env, suppliedIn(step.workdir));
  env.KODEL_ENGINE = "1";
  env.KODEL_RUN_ID = step.runId;
  env.KODEL_NODE = step.node;
  env.KODEL_ATTEMPT = String(step.attempt);
  if (step.workdir !== undefined) env.KODEL_WORKDIR = step.workdir;
  return env;
}

/**
 * What a person should know at a gate about the reviews of the run (TASK-F8Y4): the findings the author rejected,
 * the last reply to each standing, and the checks a person accepted after their last round.
 */
export function reviewNotes(
  journal: readonly JournalRecord[],
): { check_id: string; finding?: string; note: string }[] {
  const rejected = new Map<string, { check_id: string; finding: string; note: string }>();
  const engineQuestions = new Map<string, string>();
  const accepted: { check_id: string; note: string }[] = [];
  // Finding ids start over in every visit of a step: a reply is matched to a rejection of the same visit only.
  const visitOf = new Map<string, number>();
  for (const record of journal) {
    if (record.event === "node_entered" && typeof record.node === "string") {
      if (typeof record.visit === "number") visitOf.set(record.node, record.visit);
    } else if (record.event === "agent_completed" && Array.isArray(record.replies)) {
      const visit = typeof record.node === "string" ? visitOf.get(record.node) : undefined;
      for (const reply of record.replies as Record<string, unknown>[]) {
        if (typeof reply.check !== "string" || typeof reply.finding !== "string") continue;
        const key = `${visit ?? "?"} ${reply.check} ${reply.finding}`;
        if (reply.status === "rejected") {
          rejected.set(key, {
            check_id: reply.check,
            finding: reply.finding,
            note: `rejected by the author: ${String(reply.reason ?? "")}`,
          });
        } else rejected.delete(key);
      }
    } else if (record.event === "question_opened" && record.from === "engine") {
      if (typeof record.check_id === "string")
        engineQuestions.set(String(record.question), record.check_id);
    } else if (record.event === "question_answered" && record.from === "engine") {
      const check = engineQuestions.get(String(record.question));
      const option = Array.isArray(record.answers)
        ? (record.answers[0] as { option?: unknown } | undefined)?.option
        : undefined;
      if (check !== undefined && option === "accept") {
        accepted.push({
          check_id: check,
          note: "accepted by the person after its last round, with findings open",
        });
      }
    }
  }
  return [...rejected.values(), ...accepted];
}

/** What an agent says about the rounds of the checks judged in them when it hands a step in (TASK-F8Y4). */
export interface StepRounds {
  recheck?: boolean;
  replies?: FindingReply[];
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `<host>:<pid>` of this process. */
export const processOwnerId = (): string => `${hostname()}:${process.pid}`;

/**
 * The part of a step that is the step's own: what is recorded as served, and what a worker is handed.
 * Who else works the run (`steps`, `taken_by`, `also_waiting`, the mode) is left out, so the record
 * of a step is the same whatever its siblings do.
 */
export function servedPart(
  step: AgentStep,
  change?: PipelineChange,
): AgentStep & { pipeline_change?: PipelineChange } {
  const out: AgentStep & { pipeline_change?: PipelineChange } = {
    slug: step.slug,
    kind: step.kind,
    attempt: step.attempt,
    prompt: step.prompt,
  };
  // A change of the run's pipeline that waits is shown with every step, and is part of what was shown.
  if (change !== undefined) out.pipeline_change = change;
  if (step.name !== undefined) out.name = step.name;
  if (step.reentry_feedback !== undefined) out.reentry_feedback = step.reentry_feedback;
  if (step.result_spec !== undefined) out.result_spec = step.result_spec;
  if (step.execution !== undefined) out.execution = { instruction: step.execution.instruction };
  if (step.outcomes !== undefined) out.outcomes = step.outcomes;
  if (step.workdir !== undefined) out.workdir = step.workdir;
  return out;
}

/**
 * Whether the process behind an owner id is alive. Only an owner on this machine can be judged;
 * for any other the answer is "alive" and the heartbeat timeout decides.
 */
export function processIsAlive(owner: string): boolean {
  const split = owner.lastIndexOf(":");
  if (split < 0 || owner.slice(0, split) !== hostname()) return true;
  const pid = Number(owner.slice(split + 1));
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export { DEFAULT_COMMAND_TIMEOUT_S };

/**
 * How long recording the changes of a hand-in may take (snapshot and patch together). The agent waits
 * for the call, and the engine then waits for the checks up to its own budget, so this is kept
 * short: a hand-in that cannot be recorded in time is handed in without a patch, and says why.
 */
export const HAND_IN_DEADLINE_MS = 20_000;

/** The same for the end of the run; nobody waits for it on the agent's call. */
export const END_DEADLINE_MS = 120_000;

/** After this many hand-ins in a row that ran out of time, the next ones are not tried. */
const DEADLINE_BACKOFF = 2;

/**
 * The snapshots a decision asks for (the baseline of a `diff` check, the tree at a gate) are taken
 * under the run's lock, so another process waits for them: each gets this long, and all of one
 * decision together get `DISPATCH_DEADLINE_MS`, both far below the time after which a lock counts as
 * abandoned (60 s). A snapshot that does not fit is recorded as missing, never waited for.
 */
export const SNAPSHOT_DEADLINE_MS = 10_000;
export const DISPATCH_DEADLINE_MS = 20_000;
/** How long the git facts of a run's end (HEAD, the commits) may take; they are read under the lock. */
export const RUN_FACTS_DEADLINE_MS = 10_000;

/**
 * `work`, unless `ms` pass first: then what `late` makes is thrown. The work is not stopped (the git
 * calls under it carry deadlines of their own); the caller only stops waiting for it.
 */
async function within<T>(work: Promise<T>, ms: number, late: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(late()), Math.max(ms, 0));
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** What the record says when other branches of a fork wrote to the same tree. */
export const SHARED_TREE_NOTE =
  "other branches of the fork were active meanwhile: the files are one tree, so this may include their writes";

/** The real path of a folder, or the same text when it cannot be told. */
const realpathOrSame = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** An error as text for a person or an agent; the code of the engine's own errors goes first. */
const describeError = (error: unknown): string =>
  error instanceof KodelError
    ? `${error.code}: ${error.message}`
    : error instanceof Error
      ? error.message
      : String(error);

/**
 * What changed in the files, as far as it can be told. `no_repo`: there is no git here, so there is
 * nothing to compare with. `unavailable`: there should be a comparison and there is none, which is
 * different from "nothing changed" and has to be said so.
 */
export type ChangeReport =
  | {
      kind: "changes";
      files: ChangeSet;
      /** Other branches of a fork were active since the step was reached: the list may hold their writes. */
      note?: string;
    }
  | { kind: "unavailable"; reason: string }
  | { kind: "no_repo" };

/** A step of the run and the try at it: `<node>:<attempt>`. */
export interface StepRef {
  node: string;
  attempt: number;
}

/** How a file's diff is read: from where the run reached the gate `since` (its start when absent), whole (`full`). */
export interface DiffOptions {
  since?: StepRef;
  /** Every line of the file as context: the diff then holds the whole new text too. */
  full?: boolean;
}

/**
 * The files one window of the run changed: from the tree of `since` (the run's start when absent) to the tree of
 * `node`/`attempt`. For a gate the window ends where the run reached it, for an attempt at its hand-in. `files` is
 * absent when the window cannot be told, and `unavailable` says why; it is never shown as "nothing changed".
 */
export interface ChangeWindow extends StepRef {
  since?: StepRef;
  files?: FileStat[];
  unavailable?: string;
  /** Other branches of a fork worked in the same tree: the list may hold their writes. */
  note?: string;
}

/**
 * The windows of a run: one per gate the run reached (since the gate before), one per agent hand-in (only where the
 * run keeps the patches of its hand-ins, `history.changes`).
 */
export interface RunChangeWindows {
  gates: ChangeWindow[];
  attempts: ChangeWindow[];
}

/** Numstats between two trees, by `<from>..<to>`: a tree never changes, so neither does its answer. */
const numstatMemo = new Map<string, FileStat[]>();
const NUMSTAT_MEMO_MAX = 512;

/** The most files a gate answer lists; the rest are only counted. */
export const MAX_CHANGES_SHOWN = 200;

/** The files with the most lines changed, up to `MAX_CHANGES_SHOWN`, and how many were left out. */
export function capChanges(files: ChangeSet): { shown: ChangeSet; omitted: number } {
  const all = Object.entries(files).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return {
    shown: Object.fromEntries(all.slice(0, MAX_CHANGES_SHOWN)),
    omitted: Math.max(0, all.length - MAX_CHANGES_SHOWN),
  };
}

/** The hash a run is pinned to: of the pipeline's source text. */
export function hashSource(source: string): string {
  return createHash("sha256").update(source).digest("hex").slice(0, 16);
}

/** The hash older runs are pinned to: of the parsed pipeline (it changes when the parser does). */
export function hashSpec(spec: PipelineSpec): string {
  return createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 16);
}

/** The journal events that say a node did work (and may have written to the tree). */
const MOVING_EVENTS = new Set([
  "node_entered",
  "node_finished",
  "agent_completed",
  "command_finished",
  "check_finished",
]);

/**
 * Whether a node other than `node` is active and can write to the tree: an agent step, a command or
 * its checks. A gate that waits for a person writes nothing, so two gates open at once share nothing.
 */
function writingElsewhere(state: RunState, node: string): boolean {
  return state.active.some((v) => v.node !== node && v.phase !== "human");
}

/** Which nodes of the journal can write: every node but a gate (a node that waited for a person). */
function writerOf(
  journal: readonly { event: string; node?: unknown }[],
): (node: string) => boolean {
  const gates = new Set(
    journal.filter((r) => r.event === "gate_waiting").map((r) => String(r.node)),
  );
  return (node) => !gates.has(node);
}

/**
 * The kinds of the local host: the built-in ones and the `attachment` check, which only a host that
 * keeps attachments has (T-45). A new registry each time: nobody registers into a shared one.
 */
export function localRegistry(): Registry {
  return withAttachmentKinds(defaultRegistry());
}

/** The check kinds a registry has beyond the built-in ones: what a kept pipeline is read with besides. */
export function extraChecksOf(registry: Registry): CheckHandler[] {
  const builtin = defaultRegistry();
  return registry
    .checkKinds()
    .filter((kind) => builtin.check(kind) === undefined)
    .flatMap((kind) => registry.check(kind) ?? []);
}

export class LocalHost {
  readonly store: FileStore;
  readonly snapshotter: Snapshotter;
  readonly clock: () => number;
  readonly engine: EngineOptions;
  readonly runner: RunCommandFn;
  readonly rules: RedactRule[];
  readonly checkRunners: Record<string, CheckRunner>;
  readonly heartbeatMs: number;
  readonly agentLogStepWaitMs: number;
  readonly maxTailBytes: number | undefined;
  private readonly outputSettingsCache = new Map<
    string,
    { enabled: boolean; maxKb: number } | null
  >();
  readonly integrity: IntegrityStore;
  readonly ownerId: string;
  readonly isOwnerAlive: (owner: string) => boolean;
  readonly agentLog: AgentLogWriter;
  /**
   * What the agent last said of itself (`subagents`) per run. Only `pipeline_next_step` carries it;
   * the answers of a completion or a take are worked out without it, and must not flip the mode.
   */
  readonly declaredSubagents = new Map<string, SubagentsDeclaration>();
  readonly usage: UsageWriter;
  readonly toolCalls: ToolCallsWriter;
  /** What the writers of this host found about where a run begins in a log: searched once, not once per writer. */
  readonly runStarts = new RunStartCache();
  readonly platform: NodeJS.Platform;
  readonly engineResolver: EngineResolver;

  private identity: Promise<{ uuid: string; epoch: number }> | undefined;

  /**
   * What every record this host writes is stamped with: the project's uuid, the epoch held, and a new uuid per
   * record. Read once per host; a failure is not kept, so the next decision tries again.
   */
  async recordStamp(): Promise<RecordStamp> {
    const given = this.options.project;
    if (given === undefined && this.identity === undefined) {
      // The state base is this process's, as for the trusted hashes: `environment` is what an agent's session
      // id is read from, and a test gives it alone.
      const stateDir = this.options.environment?.KODEL_STATE_DIR;
      const reading = ensureProjectIdentity(this.options.root, {
        ...process.env,
        ...(stateDir === undefined ? {} : { KODEL_STATE_DIR: stateDir }),
      });
      this.identity = reading;
      reading.catch(() => {
        if (this.identity === reading) this.identity = undefined;
      });
    }
    const { uuid, epoch } =
      given ?? (await (this.identity as Promise<{ uuid: string; epoch: number }>));
    return { project: uuid, epoch, newId: () => newUuid() };
  }

  /** The options of the engine for one decision, with the stamp of the records it writes. */
  async engineFor(): Promise<EngineOptions> {
    return { ...this.engine, stamp: await this.recordStamp() };
  }

  /** Why a pipeline with an engine step cannot be used here, before anything is written. */
  engineRefusal(spec: PipelineSpec): KodelError | undefined {
    return engineStepsRefusal(spec, {
      engine: this.engine,
      rules: this.rules,
      platform: this.platform,
      offReason: this.options.engineStepsOffReason,
    });
  }

  /** The adapter an engine step starts or reads its session with; `undefined` when this host has none. */
  engineAdapter(extra: RedactRule[] = []): SessionAdapter | undefined {
    const make = this.options.engineSessions;
    if (make === undefined) return undefined;
    return make({
      rules: [...this.rules.filter((rule) => rule.replace === undefined), ...extra],
      bootTimeoutMs: ENGINE_BOOT_TIMEOUT_MS,
    });
  }

  constructor(
    readonly spec: PipelineSpec,
    readonly options: HostOptions,
  ) {
    this.rules = options.rules ?? [];
    const storeRoot = options.storeRoot ?? `${options.root}/.kodel`;
    const registry = options.engine?.registry ?? localRegistry();
    this.store = new FileStore({
      root: storeRoot,
      rules: this.rules,
      extraChecks: extraChecksOf(registry),
      ...(options.storage === undefined ? {} : { place: options.storage }),
      taskMoves: projectTaskMoves(options.root, options.environment ?? process.env),
    });
    this.agentLog =
      options.agentLog ??
      new AgentLogWriter({
        store: this.store,
        root: options.root,
        rules: this.rules,
        env: () => options.environment ?? process.env,
        now: options.clock ?? Date.now,
      });
    this.usage =
      options.usage ??
      new UsageWriter({
        root: options.root,
        rules: this.rules,
        env: () => options.environment ?? process.env,
        now: options.clock ?? Date.now,
        runStarts: this.runStarts,
      });
    this.toolCalls =
      options.toolCalls ??
      new ToolCallsWriter({
        root: options.root,
        rules: this.rules,
        env: () => options.environment ?? process.env,
        now: options.clock ?? Date.now,
        runStarts: this.runStarts,
      });
    this.integrity =
      options.integrity ??
      new FileIntegrity(
        options.integrityDir ?? defaultIntegrityDir(),
        storeRoot,
        options.storage?.hashKey,
      );
    this.snapshotter = options.snapshotter ?? new GitSnapshotter(options.root);
    this.clock = options.clock ?? Date.now;
    this.ownerId = options.ownerId ?? processOwnerId();
    const steps = options.engine?.engineSteps;
    this.engine = {
      fingerprint: hashSource,
      ...options.engine,
      registry,
      // The host that starts a session waits for it; the visit names it, so another process joins
      // only once it is gone.
      ...(steps === undefined ? {} : { engineSteps: { owner: this.ownerId, ...steps } }),
    };
    this.platform = options.platform ?? process.platform;
    this.engineResolver =
      options.engineResolver ??
      configEngineResolver(
        async () => (await loadConfig(storeRoot)).engines,
        () => options.environment ?? process.env,
      );
    // The commands and checks of a run served to a background agent (this server runs in its session, outside the
    // engine) run in the node's sandbox (TASK-M4CA); a person's own server runs them as before.
    const environment = options.environment ?? process.env;
    // Made at the first command: a state base that cannot be resolved refuses the command, not the server.
    let made: ((area?: string) => ProcessSandbox) | undefined;
    const sandboxed =
      environment.KODEL_ENGINE === "1"
        ? (area: string) => {
            made ??= commandSandbox({
              stateBase: resolveBase(environment),
              env: { KODEL_SANDBOX: process.env.KODEL_SANDBOX, ...environment },
            });
            return made(area);
          }
        : undefined;
    this.runner =
      options.runCommand ??
      ((command, opts) =>
        runCommand(
          command,
          sandboxed === undefined
            ? opts
            : { ...opts, sandbox: () => ({ sandbox: sandboxed(opts.cwd), area: opts.cwd }) },
        ));
    this.heartbeatMs =
      options.heartbeatMs ?? Math.max(1_000, (options.engine?.staleMs ?? 30_000) / 3);
    this.agentLogStepWaitMs = options.agentLogStepWaitMs ?? 5_000;
    this.maxTailBytes = options.maxTailBytes;
    this.isOwnerAlive = options.isOwnerAlive ?? processIsAlive;
    this.checkRunners = { ...builtinCheckRunners(), ...options.checkRunners };
  }

  /**
   * What the run recorded for `history.output` when it started, or undefined for a run that recorded
   * nothing (an older run, a test host): then no output is kept. Read once per run; the recorded value
   * is the one in force, so editing the config mid-run changes nothing.
   */
  async outputSettings(runId: string): Promise<{ enabled: boolean; maxKb: number } | undefined> {
    const cached = this.outputSettingsCache.get(runId);
    if (cached !== undefined) return cached ?? undefined;
    const started = (await this.store.readJournal(runId)).find((r) => r.event === "run_started");
    const output = (
      started?.history as { output?: { enabled?: unknown; max_kb?: unknown } } | undefined
    )?.output;
    const settings =
      output &&
      typeof output.enabled === "boolean" &&
      typeof output.max_kb === "number" &&
      output.max_kb >= 1
        ? { enabled: output.enabled, maxKb: output.max_kb }
        : null;
    this.outputSettingsCache.set(runId, settings);
    return settings ?? undefined;
  }

  /** The tail limit for a command of this run: the injected one (tests), else the recorded one. */
  async tailLimit(runId: string): Promise<number | undefined> {
    if (this.maxTailBytes !== undefined) return this.maxTailBytes;
    // A journal that cannot be read must not change the verdict of a command: the default limit
    // applies here, and `keepOutput` records the same failure as `output_error` instead of a file.
    const settings = await this.outputSettings(runId).catch(() => undefined);
    return settings?.enabled ? settings.maxKb * 1024 : undefined;
  }

  /**
   * Keep what a command printed when the run asks for it. A write that fails is reported, never
   * thrown: the verdict of the command stands, whatever happens to the file.
   */
  async keepOutput(
    runId: string,
    node: string,
    attempt: number,
    part: string,
    result: Pick<CommandResult, "tail" | "truncated">,
  ): Promise<{ output?: OutputRef; output_error?: string }> {
    try {
      const settings = await this.outputSettings(runId);
      if (!settings?.enabled) return {};
      const kept = await this.store.writeArtifact(runId, node, attempt, part, result.tail);
      return { output: { ...kept, truncated: result.truncated } };
    } catch (error) {
      // Short and without the folder: the journal is read by people and by other tools.
      return {
        output_error: redactText(
          scrubHome(describeError(error).replaceAll(this.options.root, "."), this.options.storage),
          this.rules,
        ).slice(0, 200),
      };
    }
  }

  /**
   * The active run for this task, or a new one. If the task already ran to its end, that run comes
   * back with `terminal: true` and nothing new starts, unless `restart` says the user wants another.
   */
  async start(
    task: string,
    options: {
      restart?: boolean;
      /** The run's slug, validated by the service; absent: made from the task text. */
      title?: string;
      cwd?: string;
      worktree?: WorktreeConfig;
      /** The effective `history` settings of the project config; omitted: not recorded and no git needed for them. */
      history?: HistoryConfig;
      /** A pipeline file to put into the run's directory, when the last commit does not have it as it should be. */
      pipelineCopy?: { path: string; text: string };
      /** The key of the task the run is for, already resolved by the tracker. */
      taskKey?: string;
      /** The task's labels and type, which choose the template of a new workspace (TASK-WS). */
      taskFacts?: { labels?: string[]; type?: string };
      /** The task's own workspace (`task`, the default for a run of a task) or a new one (`new`). */
      workspace?: StartWorkspace;
      /** Who the transport says is calling. */
      caller?: Caller;
      /** The coding agent that will drive the run, when the starter knows it; else the caller's client name says. */
      driverEngine?: string;
      /** What the agent was given when it connected, for the `engine` record. */
      surface?: ServedSurface;
      /** How the run is started, as the path of the call sets it; written to `run_started` as it is, bounded and redacted. */
      origin?: RunOrigin;
    } = {},
  ): Promise<{ run: LocalRun; reused: boolean; terminal: boolean; workdir?: Workdir }> {
    const registry = this.engine.registry ?? defaultRegistry();
    const { history } = options;
    // The engine of a check of kind agent that names none is the one that drives the run (D-6); a start that
    // cannot tell which it is is refused before anything is made (D-10), naming the checks.
    const driverEngine = options.driverEngine ?? engineOfClient(options.caller?.name);
    if (driverEngine === undefined) {
      const unnamed = this.spec.nodes.flatMap((n) =>
        n.checks.flatMap((c, i) =>
          c.kind === "agent" && typeof c.params.engine !== "string"
            ? [checkIdOf(n, i) ?? `${n.slug}/agent#${i + 1}`]
            : [],
        ),
      );
      if (unnamed.length > 0) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `the reviewer of ${unnamed.join(", ")} is the engine that drives the run, and this client (${options.caller?.name || "unnamed"}) is not one kodel starts (claude, codex, opencode): give each of these checks an engine:`,
        );
      }
    }
    const needsDiffGit = this.spec.nodes.some((n) =>
      n.checks.some((c) => registry.check(c.kind)?.baseline?.(c.params)),
    );
    const recordsChanges = history?.changes.enabled === true;
    // Only a start that would make a new run needs git: a run that exists is picked up as it is, so
    // this runs inside the start lock after the reuse branches, and before anything is created.
    const requireGit = async () => {
      if (!(needsDiffGit || recordsChanges) || (await this.snapshotter.isRepo())) return;
      // `isRepo` is false for no git binary, a bare repository and a directory outside a repository
      // alike, so the message names the ways out instead of guessing which it was.
      const setting = recordsChanges
        ? `; history.changes.enabled also needs git: set it to false in .kodel/config.yaml, or run kodel inside a git repository`
        : "";
      throw new KodelError(
        "GIT_REQUIRED",
        needsDiffGit
          ? `this pipeline has a diff check, which needs a git repository, and ${this.options.root} is not inside one${setting}`
          : `${this.options.root} is not inside a git work tree (or git is not installed), and this run records changes: set history.changes.enabled to false in .kodel/config.yaml, or run kodel inside a git repository`,
      );
    };
    // Spaces at the ends or doubled are not a different task; otherwise a changed space would
    // slip past the run that is waiting for a person.
    const redactedTask = normalizeTask(task, this.rules);
    // A title is stored and put into paths like the task, so it goes through the same redaction; one
    // that redaction would change is refused, otherwise the slug would not be what the agent chose.
    if (options.title !== undefined && redactText(options.title, this.rules) !== options.title) {
      throw new KodelError("INVALID_ARGUMENTS", "title looks like a secret and cannot be used", [
        { path: ["title"], message: "looks like a secret" },
      ]);
    }
    const slug = runSlug(options.title, redactedTask);
    // Before the start lock and before any folder: a run the host cannot carry is never made.
    const refusal = this.engineRefusal(this.spec);
    if (refusal) throw refusal;
    const started = await this.store.withStartLock(async () => {
      const existing = await this.store.findActive(this.spec.name, redactedTask);
      if (existing) {
        return { run: new LocalRun(this, existing.meta.runId), reused: true, terminal: false };
      }
      if (options.restart !== true) {
        const latest = await this.store.findLatest(this.spec.name, redactedTask);
        if (latest) {
          return { run: new LocalRun(this, latest.meta.runId), reused: false, terminal: true };
        }
      }

      await requireGit();
      const now = this.clock();
      // The folder is taken now, so an id a clone has already taken is never used twice.
      const runId = await this.store.reserveRunId(now);
      // Of the text the pipeline was read from, when it is known: that is what a copy is checked
      // against, and it does not change when the parser learns a new field.
      const specHash = this.specHash;
      // The directory first, then the run: a failure after this point takes the directory away
      // again, so no half-made run is left behind.
      const provider =
        this.options.workdirs ??
        (options.worktree
          ? new GitWorktreeProvider(this.options.root, options.worktree, {
              stateBase: this.nodeStateBase(),
              ...(await this.projectClones()),
              ...(await this.projectBaseBranch()),
              env: {
                KODEL_SANDBOX: process.env.KODEL_SANDBOX,
                ...(this.options.environment ?? process.env),
              },
              redact: (text) => redactText(text, this.rules),
            })
          : undefined);
      let workdir: Workdir | undefined;
      try {
        // The template of a new workspace: chosen by the task and the pipeline; a project of the node only.
        const template =
          provider === undefined || this.options.storeRoot === undefined
            ? undefined
            : chooseWorkspaceTemplate(this.nodeStateBase(), this.options.storeRoot, {
                ...options.taskFacts,
                pipeline: this.spec.name,
              });
        // A run of a task works in the task's workspace when it is free, unless the start or the template says new.
        const placement = options.workspace ?? (template?.workspace === "per_run" ? "new" : "task");
        workdir = await provider?.prepare({
          runId,
          ...(options.cwd === undefined ? {} : { callerCwd: options.cwd }),
          ...(options.taskKey === undefined ? {} : { task: options.taskKey }),
          ...(template === undefined ? {} : { template }),
          ...(placement === "task"
            ? { reuse: { busy: (record) => this.workspaceBusy(record) } }
            : {}),
        });
      } catch (error) {
        await this.store.removeRun(runId).catch(() => undefined);
        throw error;
      }
      try {
        // The copy is part of the start: if it cannot be made the directory is taken away again.
        if (workdir && options.pipelineCopy) {
          const target = join(workdir.path, await this.projectRel(), options.pipelineCopy.path);
          await mkdir(dirname(target), { recursive: true });
          const copy = options.pipelineCopy;
          await this.withPipelineFileLock(this.spec.name, () =>
            this.store.replaceFile(target, copy.text),
          );
        }
        const meta: RunMeta = {
          v: META_VERSION,
          runId,
          pipeline: this.spec.name,
          task: redactedTask,
          slug,
          specHash,
          createdAt: now,
          ...(workdir ? { workdir: workdir.path } : {}),
          // The branch only when kodel made it: it is what the hint at the end offers to delete.
          ...(workdir?.branch === undefined ? {} : { branch: workdir.branch }),
        };
        await this.store.createRun(meta);
        if (this.options.source !== undefined)
          await this.store.writeSpec(runId, specHash, this.options.source);
        const run = new LocalRun(this, runId);
        const recordsExecutor = history?.executor.enabled === true;
        const executor = recordsExecutor
          ? await observeExecutor(options.caller, {
              root: this.options.root,
              ...(this.options.storage === undefined
                ? {}
                : { indexPath: this.options.storage.sessionsPath }),
              dirs: [...(workdir ? [workdir.path] : []), this.options.root],
              rules: this.rules,
              // A new run starts in the current format.
              withRole: capabilitiesOf(CURRENT_RECORD_VERSION).executorRole,
              ...(this.options.environment === undefined ? {} : { env: this.options.environment }),
            })
          : undefined;
        // None without a repository or before the first commit.
        const baseCommit = workdir
          ? (workdir.base ?? (await readHead(workdir.path)))
          : await readHead(this.options.root);
        const baseBranch = workdir?.baseBranch;
        const result = await run.apply({
          type: "start",
          runId,
          task: redactedTask,
          slug,
          specHash,
          ...(workdir ? { workdir: workdir.path } : {}),
          ...(workdir?.branch === undefined ? {} : { branch: workdir.branch }),
          ...(this.options.pipelineFile === undefined
            ? {}
            : { pipelineFile: this.options.pipelineFile }),
          ...(options.taskKey === undefined ? {} : { taskKey: options.taskKey }),
          ...(driverEngine === undefined ? {} : { driverEngine }),
          ...(history === undefined ? {} : { history }),
          ...(executor === undefined
            ? {}
            : {
                executor,
                engine: engineRecord(this.options.build ?? UNKNOWN_BUILD, options.surface),
              }),
          ...(options.origin === undefined ? {} : { origin: options.origin }),
          ...(baseCommit === undefined ? {} : { baseCommit }),
          ...(baseBranch === undefined ? {} : { baseBranch }),
        });
        if (!result.ok) throw result.error;
        return { run, reused: false, terminal: false, ...(workdir ? { workdir } : {}) };
      } catch (error) {
        await this.store.removeRun(runId).catch(() => undefined);
        if (workdir) await provider?.discard(workdir).catch(() => undefined);
        throw error;
      }
    });
    // Where the files stood when the run began, so a person at a gate can be shown what changed.
    // Taken once the run exists and the start lock is let go (it reads the whole working tree), and
    // only if a check did not already take it. It may fail without failing the start; what is then
    // missing is said at the gate, not hidden.
    if (!started.reused && !started.terminal) await started.run.recordRunBaseline();
    return started;
  }

  private linkPromise: Promise<RunTaskLink | undefined> | undefined;

  /** The tie between runs and tasks, when there is one. */
  taskLink(): Promise<RunTaskLink | undefined> {
    const given = this.options.runTaskLink;
    if (typeof given !== "function") return Promise.resolve(given);
    this.linkPromise ??= given();
    return this.linkPromise;
  }

  private rel: Promise<string> | undefined;

  /**
   * Where the project is inside the repository (empty when it is the repository's top, or when the
   * directories come from a provider of the caller's). A worktree is of the whole repository, and a
   * run of a project in a subfolder works in that same subfolder of its worktree.
   */
  projectRel(): Promise<string> {
    this.rel ??= this.options.workdirs ? Promise.resolve("") : repoPrefix(this.options.root);
    return this.rel;
  }

  /**
   * The repositories a workspace of this project is made of when it has several (TASK-WS): a run and a session then work
   * in clones of all of them. Nothing for a project of one, or one whose settings name no identity yet.
   */
  projectCloneRepos(): Promise<{ clones?: ProjectClones }> {
    return this.projectClones();
  }

  private async projectClones(): Promise<{ clones?: ProjectClones }> {
    let identity: ProjectIdentity | undefined;
    try {
      identity = await readProjectIdentity(
        this.options.root,
        this.options.environment ?? process.env,
      );
    } catch {
      return {};
    }
    const clones = clonesOf(identity, await realPath(this.options.root));
    return clones === undefined ? {} : { clones };
  }

  /**
   * A write of a run into a pipeline file, under the lock a save or an accepted proposal of the same pipeline takes
   * (`withPipelineLock`), so none of them slips between another's check and its write. A name no save can take needs
   * no lock.
   */
  async withPipelineFileLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    if (proposalNameProblem(name) !== undefined) return fn();
    const storeRoot = this.options.storeRoot ?? `${this.options.root}/.kodel`;
    const folder = await pipelinePlace(this.options.root, {
      env: this.options.environment ?? process.env,
      dataDir: storeRoot,
    }).then(
      (place) => place.folder,
      () => storeRoot,
    );
    return withPipelineLock(folder, name, fn);
  }

  /**
   * The main branch a new worktree of a project of the node starts from (`docs/workspaces.md`): the catalog's
   * `default_branch` of its one repository. A project of several works in clones from each one's branch, and a
   * checkout no node serves starts from its own HEAD.
   */
  private async projectBaseBranch(): Promise<{ baseBranch?: string }> {
    if (this.options.storeRoot === undefined) return {};
    if ((await nodeProjectOfFolder(this.options.storeRoot)) === undefined) return {};
    let identity: ProjectIdentity | undefined;
    try {
      identity = await readProjectIdentity(
        this.options.root,
        this.options.environment ?? process.env,
      );
    } catch {
      return {};
    }
    const [only, ...more] = identity?.repositories ?? [];
    if (only === undefined || more.length > 0 || only.primary !== true) return {};
    return { baseBranch: only.default_branch };
  }

  /** Whether a run that has not ended works in a workspace (TASK-WS): it is then not the task's to reuse. */
  private async workspaceBusy(record: WorkspaceRecord): Promise<boolean> {
    for (const user of record.users) {
      if (user.kind !== "run") continue;
      let status: string;
      try {
        status = (await this.open(user.runId).state()).status;
      } catch (error) {
        // A run that is not there (its start failed) holds nothing; one that cannot be read may still be working.
        if (error instanceof KodelError && error.code === "UNKNOWN_RUN") continue;
        return true;
      }
      if (!["completed", "failed", "canceled"].includes(status)) return true;
    }
    return false;
  }

  /**
   * The node's state base, where the records of workspaces are kept (TASK-WS): this process's, as for the project's
   * identity; `environment` only names one for a test.
   */
  nodeStateBase(): string {
    const stateDir = this.options.environment?.KODEL_STATE_DIR;
    return resolveBase({
      ...process.env,
      ...(stateDir === undefined ? {} : { KODEL_STATE_DIR: stateDir }),
    });
  }

  /** Throws `WORKDIR_MISSING` or `WORKDIR_INVALID` unless `workdir` is still the run's own directory. */
  verifyWorkdir(workdir: string): Promise<void> {
    return (
      this.options.workdirs ??
      new GitWorktreeProvider(this.options.root, undefined, { stateBase: this.nodeStateBase() })
    ).verify(workdir);
  }

  /** The hash a run started with this pipeline is pinned to. */
  get specHash(): string {
    return this.options.source !== undefined
      ? hashSource(this.options.source)
      : hashSpec(this.spec);
  }

  /** A handle on a run that is already on disk (after a restart, or from another process). */
  open(runId: string): LocalRun {
    return new LocalRun(this, runId);
  }

  /**
   * Accept the current files of a finished run after a deliberate change: the change is journaled
   * as a manual edit and the seal is made again.
   */
  async seal(runId: string): Promise<void> {
    const state = await this.store.readState(runId);
    if (!state) throw new Error(`there is no run ${runId}`);
    if (state.status === "running" || state.status === "paused") {
      throw new Error(`run ${runId} is still ${state.status}; only a finished run can be sealed`);
    }
    const result = await this.open(runId).acknowledge("sealed after a manual change");
    if (!result.ok) throw result.error;
  }
}

/**
 * A task as it is kept and compared: spaces at the ends or doubled are not a different task, and
 * what redaction takes out is gone before anything is compared or stored.
 */
/** The time of this process for the loop of a run: `now` is the host's clock, the waits are real. */
function systemClock(now: () => number): LoopClock {
  return {
    now,
    stopwatch: () => {
      const started = Date.now();
      return () => Date.now() - started;
    },
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        }
        signal?.addEventListener("abort", done, { once: true });
      }),
    every: (ms, fn) => {
      const timer = setInterval(fn, ms);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}

export function normalizeTask(task: string, rules: RedactRule[]): string {
  return redactText(task.trim().replace(/\s+/g, " "), rules);
}

/** The largest pipeline an agent may propose. */
const MAX_PROPOSAL_BYTES = 256 * 1024;

/** A change of the pipeline that waits, with the text it came as (for `acceptChange`). */
export interface PendingFound {
  info: PendingChange;
  text: string;
  hash: string;
  spec: PipelineSpec;
}

export class LocalRun {
  /** The loop of the core this run is driven by: the same for every host. */
  readonly loop: RunLoop;
  private readonly refusedListeners: ((refused: RefusedFollowUp) => void)[] = [];
  /** Engine sessions this process waits for, by task key; what a person is told to stop when it leaves. */
  private readonly waitedSessions = new Map<
    string,
    { node: string; attempt: number; name: string; id?: string }
  >();
  /** Starts whose job ended before it read the record under the lock; the next tick issues them again. */
  private readonly retryStarts = new Map<string, Extract<Effect, { type: "run_engine_step" }>>();
  /** The jobs that record the patch of the run after it ended (also in `pending`). */
  private readonly endJobs = new Set<Promise<void>>();
  /** The job that records the patch of the run gave up (the files changed, the state could not be read). */
  private endPatchGaveUp = false;

  private recorded: Promise<RunMeta | undefined> | undefined;

  constructor(
    private readonly host: LocalHost,
    readonly runId: string,
  ) {
    this.loop = new RunLoop({
      runId,
      store: this.runStore(),
      executor: this.executor(),
      clock: systemClock(host.clock),
      owners: { self: host.ownerId, isAlive: (owner) => host.isOwnerAlive(owner) },
      redactor: { rules: host.rules },
      pipeline: (state, event) => this.pipelineFor(state, event),
      engine: () => host.engineFor(),
      facts: (state) => this.runFacts(state),
      registry: host.engine.registry ?? defaultRegistry(),
      heartbeatMs: host.heartbeatMs,
      startsSessions: host.engine.engineSteps?.start === true,
      describeError: (error) => scrubHome(describeError(error), host.options.storage),
      hooks: {
        // After the lock is let go: the tracker may be slow, and it must not hold up the run's files.
        // The end job is started before the tracker is asked, so the end tree is not taken after a
        // slow call, and not awaited: nobody who ends a run waits for a whole-tree snapshot.
        afterApply: async (decision) => {
          this.startEndJob(decision);
          await this.tieEnd(decision);
        },
        beforeTick: () => this.engineTick(),
        followUpRefused: (refused) => {
          for (const listener of this.refusedListeners) listener(refused);
        },
      },
    });
  }

  /** The kinds this host knows: every pipeline text of the run is read with them. */
  private get registry(): Registry {
    return this.host.engine.registry ?? localRegistry();
  }

  /** The run's folder when the history is kept under `~/.kodel` (`storage: home`); none in the project. */
  homeFolder(): string | undefined {
    return this.host.options.storage?.mode === "home"
      ? this.host.store.runDir(this.runId)
      : undefined;
  }

  /**
   * The root of another checkout that made this run, when it is not ours: clones of one project
   * share a `home` history, and each continues only its own runs. Advisory, like the `root` it
   * reads (the agent can rewrite `meta.json`).
   */
  async foreignRoot(): Promise<string | undefined> {
    const meta = await this.meta();
    return meta && this.host.store.isForeign(meta) ? meta.root : undefined;
  }

  private async assertOurs(): Promise<void> {
    const root = await this.foreignRoot();
    if (root === undefined) return;
    throw new KodelError(
      "WORKDIR_INVALID",
      `run ${this.runId} belongs to the checkout at ${root}; this checkout does not continue it (start the task here for a run of its own)`,
    );
  }

  /** The run's record of where it works (its `meta.json`); read once, it does not change. */
  private meta(): Promise<RunMeta | undefined> {
    if (!this.recorded) {
      this.recorded = this.host.store.readMeta(this.runId);
      // A read that failed is tried again next time, not remembered.
      this.recorded.catch(() => {
        this.recorded = undefined;
      });
    }
    return this.recorded;
  }

  /**
   * Where the run works, if that is not the repository root: the worktree made for it, or one it was
   * started in. The path is read from the run's state and held against the trusted hash like every
   * other read of it: `meta.json` can be rewritten by the agent, and a path taken from it would send
   * commands wherever the agent liked, or, with the field deleted, to the root. Only the branch (for
   * the hint at the end) comes from `meta.json`.
   */
  async location(): Promise<{ path: string; branch?: string } | undefined> {
    const raw = await this.host.store.readStateRaw(this.runId);
    if (raw && (await this.host.integrity.trusts(this.runId, raw.hash)) === false) {
      throw new KodelError(
        "STATE_MODIFIED_EXTERNALLY",
        `the state of run ${this.runId} was changed outside kodel; look at what changed, then accept it with "kodel ack ${this.runId}"`,
      );
    }
    const path = raw?.state.workdir;
    if (!path) return undefined;
    const branch = (await this.meta())?.branch;
    return { path, ...(branch === undefined ? {} : { branch }) };
  }

  /** The same, for a display that must not fail because the files are not as kodel left them. */
  private async locationForDisplay(): Promise<{ path: string; branch?: string } | undefined> {
    return this.location().catch(() => undefined);
  }

  /**
   * The directory commands, checks and snapshots of this run work in, checked just now: a worktree
   * that was removed or swapped since the last command is refused (`WORKDIR_MISSING`,
   * `WORKDIR_INVALID`), never replaced by the root.
   */
  private async cwd(): Promise<string> {
    const where = await this.location();
    if (!where) return this.host.options.root;
    await this.host.verifyWorkdir(where.path);
    return this.inProject(where.path);
  }

  /** The place of the project inside a worktree of the repository. */
  async inProject(worktree: string): Promise<string> {
    // A workspace of several repositories is worked from its folder: the project is all of them (TASK-WS).
    const found = workspaceOfFolder(this.host.nodeStateBase(), worktree);
    if (found?.isolation === "clone" && found.path === worktree) return worktree;
    return join(worktree, await this.host.projectRel());
  }

  private async snapshotter(): Promise<Snapshotter> {
    const cwd = await this.cwd();
    if (this.host.options.snapshotter) return this.host.options.snapshotter;
    if (cwd === this.host.options.root) return this.host.snapshotter;
    // A workspace of several repositories: its changes are those of every clone, by the node's record (TASK-WS).
    const stateBase = this.host.nodeStateBase();
    const record = workspaceOfFolder(stateBase, cwd);
    if (record?.isolation === "clone") return new MultiSnapshotter(stateBase, record);
    return new GitSnapshotter(cwd);
  }

  async state(): Promise<RunState> {
    const state = await this.host.store.readState(this.runId);
    if (!state) throw new Error(`run ${this.runId} has no state`);
    return state;
  }

  /**
   * The hints (whether waiting answers offer the agent `kodel wait`) and the `agents` block of the
   * project config, read at each answer so an edit of the config applies to the next one. A config
   * that cannot be read leaves the defaults, so a bad value never fails `pipeline_next_step` or a
   * worker's claim for a run that is going; the commands that need the config say what is wrong.
   */
  private async hints(): Promise<{ wait: boolean; agents: AgentsConfig }> {
    const { options } = this.host;
    const storeRoot = options.storeRoot ?? `${options.root}/.kodel`;
    const forced = options.agentHints?.wait;
    // The steps of a fork held at once are the person's setting at the host, not the repository's: settings that
    // cannot be read leave the default, as a bad config does.
    const { limits } = await readAgentLimits(options.root, options.environment ?? process.env);
    try {
      const config = await loadConfig(storeRoot);
      return {
        wait: forced ?? config.agent_hints.wait,
        agents: { ...config.agents, max_parallel: limits.max_parallel },
      };
    } catch {
      // Only what failed falls back: a valid `agent_hints` block is kept beside a bad `agents` value.
      return {
        wait: forced ?? (await loadAgentHints(storeRoot)).wait,
        agents: { ...DEFAULT_AGENTS, max_parallel: limits.max_parallel },
      };
    }
  }

  /** The options of an answer that depend on the config and on the request. */
  private async answerOptions(request: NextStepRequest, state: RunState): Promise<NextStepOptions> {
    const hints = await this.hints();
    if (request.subagents !== undefined) {
      this.host.declaredSubagents.set(this.runId, request.subagents);
    }
    const declared = request.subagents ?? this.host.declaredSubagents.get(this.runId);
    const mode = resolveMode(hints.agents, declared);
    const where = state.workdir === undefined ? undefined : await this.inProject(state.workdir);
    return {
      waitHint: hints.wait,
      agentDecisions: this.agentDecisions(),
      agents: {
        mode,
        maxParallel: hints.agents.max_parallel,
        undeclared: hints.agents.subagents === "auto" && declared === undefined,
      },
      ...(where === undefined ? {} : { workdir: where }),
      ...(request.nodeSlug === undefined ? {} : { nodeSlug: request.nodeSlug }),
      ...(request.completionOf === undefined ? {} : { completionOf: request.completionOf }),
      ...(request.worker === true ? { worker: true } : {}),
      ...(request.atCompletion === true ? { atCompletion: true } : {}),
      ...(request.waitCommand === undefined ? {} : { waitCommand: request.waitCommand }),
    };
  }

  private agentDecisions(): { gate: boolean; pipelineChange: boolean } {
    const { agentDecisions } = this.host.options;
    return {
      gate: agentDecisions?.gate === true,
      pipelineChange: agentDecisions?.pipelineChange === true,
    };
  }

  /** The run's journal, as it is on disk; read-only. */
  journal(): Promise<JournalRecord[]> {
    return this.host.store.readJournal(this.runId);
  }

  private readonly versions = new Map<string, PipelineSpec>();

  /**
   * The pipeline of a version the run has had, read from the copy kept with it and held against its
   * hash. The run's state names the version it is on, so what a run does follows what was accepted,
   * not what this process happened to be started with.
   */
  async specFor(hash: string, introducing = false): Promise<PipelineSpec> {
    if (hash === this.host.specHash) return this.host.spec;
    const known = this.versions.get(hash);
    if (known) return known;
    const text = await this.host.store.readSpec(this.runId, hash);
    if (text === undefined || hashSource(text) !== hash) {
      throw new KodelError(
        "STATE_MODIFIED_EXTERNALLY",
        `the pipeline of run ${this.runId} is not the one it is pinned to (its kept copy was changed or is missing); restore it before going on`,
      );
    }
    const spec = await this.host.store.parseKept(this.runId, hash, text, { introducing });
    this.versions.set(hash, spec);
    return spec;
  }

  /** Whether the step in the pipeline in force asks for a model: only such a step's worker log is looked for. */
  private async asksForModel(slug: string): Promise<boolean> {
    try {
      const spec = await this.currentSpec();
      const found = spec.nodes.find((n) => n.slug === slug);
      return (
        found !== undefined &&
        requestedModelOf(this.host.engine.registry ?? defaultRegistry(), found) !== undefined
      );
    } catch {
      return false;
    }
  }

  /** The pipeline the run is on now. */
  async currentSpec(state?: RunState): Promise<PipelineSpec> {
    return this.specFor((state ?? (await this.state())).specHash);
  }

  /**
   * The file the run's own pipeline is kept in, or none: for a run in a worktree that is the copy
   * there (a change in it reaches only this run, and the other runs after a merge), otherwise the
   * file in the repository. The path comes from the run's state, never from `meta.json`, and has to
   * stay inside the directory it is relative to, links followed.
   */
  private async watched(state: RunState): Promise<{ path: string; relative: string } | undefined> {
    if (state.pipelineFile === undefined) return undefined;
    const base =
      state.workdir === undefined ? this.host.options.root : await this.inProject(state.workdir);
    const path = join(base, state.pipelineFile);
    const inside = (from: string, to: string) => {
      const rel = relative(from, to);
      return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    };
    if (!inside(base, path)) return undefined;
    try {
      if (!inside(await realPath(base), await realPath(path))) return undefined;
    } catch {
      return undefined;
    }
    return { path, relative: state.pipelineFile };
  }

  /**
   * A change of the pipeline that waits for a person: the run's own file no longer says what the run
   * is pinned to. Only what the pipeline means counts, not comments or layout, and a file that is
   * not a pipeline is not a change. The text and hash come along for `acceptChange`.
   */
  async pendingChange(
    state?: RunState,
    only?: "file" | "proposal",
  ): Promise<PendingFound | undefined> {
    const now = state ?? (await this.state());
    if (now.status !== "running" && now.status !== "paused") return undefined;
    const current = await this.currentSpec(now);
    // The agent's proposal comes first; a change made in the file is looked at when there is none.
    if (only !== "file") {
      const proposal = await this.host.store.readProposal(this.runId);
      if (proposal !== undefined) {
        const found = this.describeChange("proposal", proposal, undefined, now, current);
        if (found) return found;
      }
    }
    if (only === "proposal") return undefined;
    const where = await this.watched(now);
    if (!where) return undefined;
    let text: string;
    try {
      text = await readFile(where.path, "utf8");
    } catch {
      return undefined;
    }
    return this.describeChange("file", text, where.relative, now, current);
  }

  /** Drop the agent's proposal. A person's act; it is journaled like the agent taking it back. */
  async discardProposal(): Promise<boolean> {
    const carried = this.host.engineRefusal(await this.currentSpec());
    if (carried) throw carried;
    const had = await this.host.store.removeProposal(this.runId);
    if (had) {
      await this.apply({
        type: "change_proposed",
        hash: "",
        summary: "dropped by a person",
        withdrawn: true,
      });
    }
    return had;
  }

  /**
   * Every version of the pipeline the run has had, oldest first, from the journal (which says when,
   * and what a person accepted), and the kept copies that the journal knows nothing about (an `apply`
   * that did not finish).
   */
  async history(): Promise<{
    versions: {
      hash: string;
      at: number;
      how: "started" | "proposal" | "file";
      nodes: { slug: string; changes: string[] }[];
      /** What the run did about the change, per step it stood at; empty when nothing was redone. */
      effects: { kind: string; node: string }[];
      reason?: string;
      current: boolean;
    }[];
    orphans: string[];
  }> {
    const state = await this.state();
    const journal = await this.host.store.readJournal(this.runId);
    const out: Awaited<ReturnType<LocalRun["history"]>>["versions"] = [];
    for (const record of journal) {
      if (record.event === "run_started") {
        out.push({
          hash: String(record.spec),
          at: record.ts,
          how: "started",
          nodes: [],
          effects: [],
          current: false,
        });
      } else if (record.event === "pipeline_accepted") {
        out.push({
          hash: String(record.to),
          at: record.ts,
          how: record.source === "proposal" ? "proposal" : "file",
          nodes: (record.nodes as { slug: string; changes: string[] }[] | undefined) ?? [],
          effects: effectsOf(record.effects),
          ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
          current: false,
        });
      }
    }
    const last = out.at(-1);
    if (last) last.current = last.hash === state.specHash;
    const known = new Set(out.map((v) => v.hash));
    const orphans = (await this.host.store.listSpecs(this.runId)).filter((h) => !known.has(h));
    return { versions: out, orphans };
  }

  /**
   * Write a version the run has had (the one it is on, by default) into the run's own pipeline file.
   * A version the run could not be moved to now is refused before anything is written, so the file is
   * never left in a state that only gets in the way.
   */
  async restoreFile(hash?: string): Promise<{ path: string; hash: string }> {
    const state = await this.state();
    // Like every write of a run with an engine step: refused first on a host that does not run them.
    const carried = this.host.engineRefusal(await this.currentSpec(state));
    if (carried) throw carried;
    const target = hash ?? state.specHash;
    const where = await this.watched(state);
    if (!where) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `run ${this.runId} has no pipeline file of its own`,
      );
    }
    const spec = await this.specFor(target);
    if (target !== state.specHash) {
      const diff = diffPipelines(await this.currentSpec(state), spec, state);
      if (diff.refused !== undefined) throw new KodelError("PIPELINE_CHANGE_REFUSED", diff.refused);
    }
    const text = await this.host.store.readSpec(this.runId, target);
    if (text === undefined) throw new KodelError("UNKNOWN_RUN", `no kept version ${target}`);
    await this.host.withPipelineFileLock(spec.name, () =>
      this.host.store.replaceFile(where.path, text),
    );
    return { path: where.relative, hash: target };
  }

  private describeChange(
    source: "file" | "proposal",
    text: string,
    watched: string | undefined,
    now: RunState,
    current: PipelineSpec,
  ): PendingFound | undefined {
    const hash = hashSource(text);
    if (hash === now.specHash) return undefined;
    let spec: PipelineSpec;
    try {
      spec = parsePipeline(text, { registry: this.registry });
    } catch (error) {
      if (error instanceof KodelError) return undefined;
      throw error;
    }
    if (canonicalPipeline(spec) === canonicalPipeline(current)) return undefined;
    const diff = diffPipelines(current, spec, now);
    return {
      text,
      hash,
      spec,
      info: {
        source,
        ...(watched === undefined ? {} : { watched }),
        changes: diff.nodes,
        effects: diff.effects,
        redo: describeEffects(diff.effects),
        standing: standingOf(now),
        ...(diff.refused === undefined ? {} : { refused: diff.refused }),
        apply: `kodel pipeline changes apply ${this.runId}`,
        hash,
        blocking: diff.refused === undefined,
      },
    };
  }

  /** The pipeline the run is on, as the text it was kept as. */
  async pinnedPipeline(): Promise<{ yaml: string; spec: PipelineSpec; hash: string }> {
    const state = await this.state();
    const spec = await this.currentSpec(state);
    const yaml = await this.host.store.readSpec(this.runId, state.specHash);
    if (yaml === undefined) {
      throw new KodelError("STATE_MODIFIED_EXTERNALLY", `run ${this.runId} has no kept pipeline`);
    }
    return { yaml, spec, hash: state.specHash };
  }

  /**
   * Every version of the pipeline the run has had, as it was kept, oldest name first. A version that
   * cannot be read is left out: this is for looking at what was, not for running anything.
   */
  async keptVersions(): Promise<PipelineSpec[]> {
    const specs: PipelineSpec[] = [];
    for (const hash of await this.host.store.listSpecs(this.runId)) {
      const text = await this.host.store.readSpec(this.runId, hash);
      if (text === undefined) continue;
      try {
        // By the rules of the format the version was written in: a snapshot of an older run may hold
        // what today's rules reject (two equal edges), and it is still a version the run had.
        specs.push(await this.host.store.parseKept(this.runId, hash, text));
      } catch (error) {
        if (!(error instanceof KodelError)) throw error;
      }
    }
    return specs;
  }

  /**
   * The agent proposes another version of the pipeline. Nothing about the run changes: the proposal
   * is checked, kept apart, and journaled, and a person accepts it or not. What would be refused at
   * the person's command is refused here, so the agent hears it at once.
   */
  async proposeChange(input: { yaml: string; summary: string }): Promise<ProposeOutcome> {
    await this.assertOurs();
    const { store, rules } = this.host;
    const state = await this.state();
    if (state.status !== "running" && state.status !== "paused") {
      return { ok: false, code: "NODE_NOT_RUNNING", message: `the run is ${state.status}` };
    }
    // A run whose pipeline this host cannot carry (an engine step it does not run) is not written to at all.
    const carried = this.host.engineRefusal(await this.currentSpec(state));
    if (carried) return { ok: false, code: carried.code, message: carried.message };
    if (input.yaml.trim() === "") {
      const had = await store.removeProposal(this.runId);
      if (had) {
        await this.apply({
          type: "change_proposed",
          hash: "",
          summary: input.summary,
          withdrawn: true,
        });
      }
      return { ok: true, status: had ? "withdrawn" : "none" };
    }
    if (Buffer.byteLength(input.yaml) > MAX_PROPOSAL_BYTES) {
      return { ok: false, code: "INVALID_ARGUMENTS", message: "the pipeline is too large" };
    }
    // A proposal is the agent's text and is kept as it is, so it may not hold what redaction would
    // take out of anything else the agent writes.
    if (redactText(input.yaml, rules) !== input.yaml) {
      return {
        ok: false,
        code: "INVALID_ARGUMENTS",
        message:
          "the pipeline contains something that looks like a secret (a key, a token, a password); leave it out",
      };
    }
    let spec: PipelineSpec;
    try {
      spec = parsePipeline(input.yaml, { registry: this.registry });
    } catch (error) {
      if (error instanceof KodelError) {
        return { ok: false, code: error.code, message: error.message };
      }
      throw error;
    }
    // Refused here, not only when the person accepts it: a proposal the run's format cannot hold
    // would stop the run at the end of its step for a change nobody could apply.
    if (
      spec.nodes.some((n) => n.join !== undefined) &&
      !capabilitiesOf(state.v).pipelineFeatures.includes("join")
    ) {
      return {
        ok: false,
        code: "UNSUPPORTED_FORMAT_FEATURE",
        message: cannotHoldMessage(state.v, "a pipeline with a fork and a join", this.runId),
      };
    }
    const engineProblem = this.engineProblem(spec, state);
    if (engineProblem)
      return { ok: false, code: engineProblem.code, message: engineProblem.message };
    const current = await this.currentSpec(state);
    if (canonicalPipeline(spec) === canonicalPipeline(current)) {
      return {
        ok: false,
        code: "PIPELINE_CHANGE_REFUSED",
        message: "this is what the run is already on; nothing differs",
      };
    }
    const diff = diffPipelines(current, spec, state);
    if (diff.refused !== undefined) {
      return { ok: false, code: "PIPELINE_CHANGE_REFUSED", message: diff.refused };
    }
    await store.writeProposal(this.runId, input.yaml);
    const logged = await this.apply({
      type: "change_proposed",
      hash: hashSource(input.yaml),
      summary: input.summary,
    });
    if (!logged.ok) return { ok: false, code: logged.error.code, message: logged.error.message };
    const pending = await this.pendingChange();
    const { blocking: _blocking, ...change } = pending?.info ?? {};
    return {
      ok: true,
      status: "proposed",
      ...(pending ? { change: change as PipelineChange } : {}),
    };
  }

  /**
   * Why a pipeline with an engine step cannot be proposed or accepted for this run, before anything is
   * written: this host does not run them, or the run's format cannot hold one, or the outcome of the
   * run's engine step is unknown (a person resumes first).
   */
  private engineProblem(
    spec: PipelineSpec,
    state: RunState,
    accepting = false,
  ): KodelError | undefined {
    const registry = this.host.engine.registry ?? defaultRegistry();
    // A step that asks for a model needs no host support, only a format that can keep it: the kept copy
    // of such a pipeline is one the engine that wrote a format-1 run refuses.
    if (
      hasModelSteps(spec, registry) &&
      !capabilitiesOf(state.v).pipelineFeatures.includes("model")
    ) {
      return cannotHoldError(state.v, "a pipeline with a step that asks for a model", this.runId);
    }
    // A check that reads what the run's format has no record of (an `attachment` check in format 1).
    const lacking = unheldCheckFeature(spec, registry, capabilitiesOf(state.v));
    if (lacking !== undefined) return cannotHoldError(state.v, lacking, this.runId);
    if (hasEngineSteps(spec, registry)) {
      const refusal = this.host.engineRefusal(spec);
      if (refusal) return refusal;
      if (!capabilitiesOf(state.v).pipelineFeatures.includes("engine")) {
        return cannotHoldError(state.v, "a pipeline with a step with engine", this.runId);
      }
    }
    const open = state.engineSession;
    if (
      accepting &&
      open !== undefined &&
      state.pauses.some((p) => p.reason === "consecutive" && p.node === open.node)
    ) {
      return new KodelError(
        "PIPELINE_CHANGE_REFUSED",
        `the outcome of the engine step "${open.node}" is unknown (session ${open.id ?? open.name}); resume the run first (kodel resume), then change the pipeline`,
      );
    }
    return undefined;
  }

  /**
   * Take another version of the pipeline for this run: keep it with the run, then let the machine
   * move the run onto it. A person decides this (`kodel pipeline changes apply`), never the agent.
   * A proposal is also written into the run's pipeline file, so the change is in what the person
   * commits and reaches the next runs with it.
   */
  async acceptChange(input: {
    source: "file" | "proposal";
    text: string;
    reason?: string;
    byAgent?: AgentDecision;
    /** The `standing` of the change as it was shown; the engine refuses once the run has moved on. */
    standing?: string;
  }): Promise<Decision> {
    const state = await this.state();
    const before = await this.currentSpec(state);
    const to = hashSource(input.text);
    let proposed: PipelineSpec;
    try {
      proposed = parsePipeline(input.text, { registry: this.registry });
    } catch (error) {
      if (error instanceof KodelError) return { ok: false, error };
      throw error;
    }
    // Before the new version is kept with the run: the format of the run must be able to hold it, or
    // nothing is written (the machine refuses the same later, but by then the copy would be on disk).
    if (
      proposed.nodes.some((n) => n.join !== undefined) &&
      !capabilitiesOf(state.v).pipelineFeatures.includes("join")
    ) {
      return {
        ok: false,
        error: cannotHoldError(state.v, "a pipeline with a fork and a join", this.runId),
      };
    }
    const engineProblem =
      this.engineProblem(proposed, state, true) ?? this.engineProblem(before, state);
    if (engineProblem) return { ok: false, error: engineProblem };
    await this.host.store.writeSpec(this.runId, to, input.text);
    if (input.source === "proposal") {
      const where = await this.watched(state);
      if (where) {
        await this.host.withPipelineFileLock(before.name, () =>
          this.host.store.replaceFile(where.path, input.text),
        );
      }
    }
    const decision = await this.apply({
      type: "pipeline_accepted",
      from: state.specHash,
      to,
      source: input.source,
      before,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.byAgent === undefined ? {} : { byAgent: input.byAgent }),
      ...(input.standing === undefined ? {} : { standing: input.standing }),
    });
    if (decision.ok) await this.host.store.removeProposal(this.runId).catch(() => undefined);
    return decision;
  }

  /**
   * Apply one event under the run's lock, save the result and start the work it asks for.
   * If the state file is not what kodel last wrote, nothing is applied (`STATE_MODIFIED_EXTERNALLY`);
   * `trust` skips that check and is only for a human accepting the change.
   */
  apply(
    event: RunEvent,
    options: {
      trust?: boolean;
      /** Looked at under the run's lock, right before the event is decided: an error refuses it. */
      guard?: () => Promise<KodelError | undefined>;
    } = {},
  ): Promise<Decision> {
    return this.loop.apply(event, options);
  }

  /**
   * Journal that a background worker of this run is gone (TASK-G8KM, T-44). The name must be this
   * run's (`kw-<run>` or `kw-<run>-d<n>`): the engine checks only the shape, the tie of a name to a run
   * is the local launcher's convention. Once per record id (without an id, per name and reason), looked
   * up under the run's lock so two daemons cannot both write it. `written` is false for a repeat;
   * `dropped` says the engine did not take a note that is no repeat (a run that ended, a format with no
   * place for it, a field out of bounds such as a time ahead of the clock), so a caller can say so once.
   */
  noteWorker(input: {
    worker: string;
    id?: string;
    reason: WorkerGoneReason;
    exit_code?: number;
    at?: number;
  }): Promise<{ written: boolean; dropped?: true }> {
    const own = new RegExp(`^kw-${this.runId.replace(/[^A-Za-z0-9_]/g, "")}(?:-d[1-9][0-9]*)?$`);
    if (!own.test(input.worker)) {
      return Promise.reject(
        new KodelError(
          "INVALID_ARGUMENTS",
          `"${input.worker}" is not the name of a worker of run ${this.runId}`,
        ),
      );
    }
    const step = this.loop.serial(async () => {
      const journal = await this.host.store.readJournal(this.runId);
      const repeat = journal.some(
        (r) =>
          r.event === "worker_note" &&
          (input.id !== undefined
            ? r.session_id === input.id
            : r.session_id === undefined && r.worker === input.worker && r.reason === input.reason),
      );
      if (repeat) return { written: false };
      const decision = await this.loop.decideHeld(
        {
          type: "worker_note",
          what: "gone",
          worker: input.worker,
          ...(input.id === undefined ? {} : { id: input.id }),
          reason: input.reason,
          ...(input.exit_code === undefined ? {} : { exit_code: input.exit_code }),
          ...(input.at === undefined ? {} : { at: input.at }),
        },
        false,
      );
      if (!decision.ok) throw decision.error;
      return decision.noop ? { written: false, dropped: true as const } : { written: true };
    });
    return step;
  }

  /**
   * Journal that an agent stopped the run's agent through a manager's server (Q-1 A of the plan). The
   * words are the agent's and go through the redaction like any text. `written` is false when the run
   * is over or its format has no place for the event: the stop is not this event's to refuse, so a caller
   * says so in its answer instead.
   */
  noteAgentStopped(input: { instruction?: string } = {}): Promise<{ written: boolean }> {
    const step = this.loop.serial(async () => {
      const decision = await this.loop.decideHeld(
        {
          type: "agent_stopped",
          ...(input.instruction === undefined ? {} : { instruction: input.instruction }),
        },
        false,
      );
      if (!decision.ok) throw decision.error;
      return { written: !decision.noop };
    });
    return step;
  }

  /**
   * Journal that a manager ran a command in this run's worktree (TASK-WSPC). The command line goes through the
   * redaction like any text. `written` is false when the run is over or its format has no place for the event.
   */
  noteManagerCommand(input: {
    kind: "named" | "exec";
    name?: string;
    command: string;
    exit: number;
    timedOut: boolean;
    durationMs: number;
  }): Promise<{ written: boolean }> {
    const step = this.loop.serial(async () => {
      const decision = await this.loop.decideHeld(
        {
          type: "manager_command",
          kind: input.kind,
          ...(input.name === undefined ? {} : { name: input.name }),
          command: input.command,
          exit: input.exit,
          timed_out: input.timedOut,
          duration_ms: input.durationMs,
        },
        false,
      );
      if (!decision.ok) throw decision.error;
      return { written: !decision.noop };
    });
    return step;
  }

  /** The `history.changes` settings the run recorded when it started; none when it keeps no patches. */
  private async changesSettings(): Promise<{ maxKb: number; exclude: string[] } | undefined> {
    const changes = (await this.state().catch(() => undefined))?.history?.changes;
    // The state is read before anything checks it: a value edited into it is clamped, not believed.
    const maxKb = Math.min(Math.max(Math.trunc(Number(changes?.max_kb)) || 512, 1), MAX_PATCH_KB);
    return changes?.enabled === true
      ? { maxKb, exclude: Array.isArray(changes.exclude) ? changes.exclude : [] }
      : undefined;
  }

  /** An error of the patch machinery as a short, redacted text without the repository's path. */
  private changesErrorText(error: unknown): string {
    // Longest first: the root is often inside the temporary folder or the home folder. Git prints the
    // real path of a folder, which on macOS is not the one `tmpdir()` gives.
    // This runs in the `catch` of code that must never throw: a missing home folder (a container with
    // no `HOME` and no passwd entry makes `homedir()` throw) is not a reason to lose the record.
    const safely = (find: () => string): string => {
      try {
        return find();
      } catch {
        return "";
      }
    };
    const root = this.host.options.root;
    const places: [string, string][] = [
      [root, "."],
      [safely(() => realpathOrSame(root)), "."],
      [safely(tmpdir), "<tmp>"],
      [safely(() => realpathOrSame(tmpdir())), "<tmp>"],
      [safely(homedir), "~"],
    ];
    // Git for Windows prints `C:/Users/x` where Node says `C:\Users\x`: both are named.
    for (const [place, name] of [...places]) {
      if (place.includes("\\")) places.push([place.replaceAll("\\", "/"), name]);
    }
    // Longest first, whichever way they were listed: `/private/var/x` contains `/var/x`.
    places.sort((a, b) => b[0].length - a[0].length);
    // The places are named before the text is redacted: a long path looks like a secret to the entropy
    // rule and would be wiped whole. A place of a few characters (a `HOME` of `/`) would mangle every
    // path and word, so it is left as it is.
    let text = describeError(error);
    for (const [place, name] of places) if (place.length >= 4) text = text.replaceAll(place, name);
    return redactText(text, this.host.rules).slice(0, 200);
  }

  /**
   * Whether the patch of the run is still being written, here or in another process (`kodel gate`
   * ends a run in its own). Another process says it is done in the journal; one that was killed never
   * does, so the wait ends after the time the job is allowed to take.
   */
  private async endPatchPending(state: RunState): Promise<boolean> {
    if (this.endJobs.size > 0) return true;
    if (this.endPatchGaveUp) return false;
    if (state.history?.changes?.enabled !== true) return false;
    const journal = await this.host.store.readJournal(this.runId).catch(() => []);
    if (journal.some((r) => r.event === "changes_recorded")) return false;
    return this.host.clock() - (state.finishedAt ?? 0) < END_DEADLINE_MS + 30_000;
  }

  /**
   * When this event ended the run, record the patch of the whole run in the background. The job is
   * in `pending`, so `settle()` covers it, and in `endJobs`, so the answer that says the run is done
   * does not tell the person to delete the worktree while the end tree is still being read.
   */
  private startEndJob(decision: Decision): void {
    if (!decision.ok || decision.noop) return;
    if (!isRunEnd(decision.state.status)) return;
    if (!decision.journal.some((r) => r.event === "run_finished")) return;
    // A state a person accepted after editing may have no `changes`: not a reason to fail the call.
    if (decision.state.history?.changes?.enabled !== true) return;
    const job = this.recordRunPatch().catch(() => undefined);
    this.loop.track(job);
    this.endJobs.add(job);
    void job.finally(() => this.endJobs.delete(job));
  }

  /** The patch of the run, start tree to now, and the note in the journal that says what came of it. */
  private async recordRunPatch(): Promise<void> {
    const settings = await this.changesSettings();
    if (!settings) {
      this.endPatchGaveUp = true; // nothing will be written, so nothing is waited for
      return;
    }
    const { store } = this.host;
    // A patch that was recorded is not replaced by one taken against a later tree.
    const journal = await store.readJournal(this.runId).catch(() => []);
    if (journal.some((r) => r.event === "changes_recorded")) return;
    // Writing the note seals the run again: a run whose files were changed since it ended gets no note
    // (and no file), so that change is still seen as one.
    // Under the lock, like the check in `applyLocked`: the note of the task is written at the same
    // moment, in three steps (state, journal, seal), and a look in between is not a change.
    const seal = await store
      .withLock(this.runId, () => this.sealStatus())
      .catch(() => "modified" as const);
    if (seal !== "sealed") {
      this.endPatchGaveUp = true;
      return;
    }
    let event: RunEvent;
    try {
      const snapshots = await store.readSnapshots(this.runId);
      const start = snapshots.run;
      if (!isTreeId(start)) {
        const why = snapshots["run!"];
        throw new Error(`the start of the run was not recorded${why ? ` (${why})` : ""}`);
      }
      const snapshotter = await this.snapshotter();
      const deadline = deadlineIn(END_DEADLINE_MS);
      const end = await snapshotter.snapshot(deadline);
      const out = await snapshotter.patchBetween(start, end, {
        exclude: settings.exclude,
        maxBytes: settings.maxKb * 1024 + PATCH_READ_MARGIN,
        deadline,
      });
      const kept = await store.writeChanges(this.runId, "run", out.patch, {
        cutByGit: out.cut,
        maxKb: settings.maxKb,
      });
      event = { type: "changes_recorded", changes: kept };
    } catch (error) {
      event = { type: "changes_recorded", changesError: this.changesErrorText(error) };
    }
    const dropFile = async () => {
      if (event.type === "changes_recorded" && event.changes) {
        await store.deleteChanges(this.runId, event.changes.ref);
      }
    };
    try {
      const decision = await this.apply(event);
      if (!decision.ok) {
        // Refused (the files changed while the patch was made): nothing points to the file.
        this.endPatchGaveUp = true;
        await dropFile();
      }
    } catch (error) {
      // The lock could not be had, or the seal could not be read: the same, and the wait ends.
      this.endPatchGaveUp = true;
      await dropFile();
      throw error;
    }
  }

  /**
   * What to put on the `agent_completed` event about the work since the previous hand-in. It runs
   * before the checks, so what a check changes is not in this attempt's patch. It never throws and
   * never decides anything: a failure becomes `changesError`, and the hand-in goes on without a patch.
   */
  private async recordHandIn(
    node: string,
    attempt: number,
  ): Promise<{ changes?: ChangesRef; changesError?: string; tree?: string; changesNote?: string }> {
    const settings = await this.changesSettings();
    if (!settings) return {};
    // Whether another branch of a fork is active: the tree is shared, so the patch of this hand-in may
    // hold a sibling's work, and a hand-in slowed down by a sibling's snapshot must not switch the
    // patches off for the rest of the run.
    let shared = false;
    try {
      // Only a step that is waiting for this hand-in; anything else is left to `apply` to refuse.
      const state = await this.state();
      const visit = state.active.find((v) => v.node === node && v.attempt === attempt);
      if (visit?.phase !== "agent") return {};
      shared = await this.otherBranchesMovedSinceEntry(state, node, attempt);
    } catch {
      return {};
    }
    const noted = <T extends object>(out: T): T & { changesNote?: string } =>
      shared ? { ...out, changesNote: SHARED_TREE_NOTE } : out;
    const { store } = this.host;
    try {
      const earlier = (await store.readJournal(this.runId)).filter(
        (r) => r.event === "agent_completed",
      );
      // A skipped hand-in counts too: the back-off holds for the rest of the run, not for one hand-in.
      const timedOut = (r: JournalRecord) =>
        typeof r.changes_error === "string" &&
        (r.changes_error.startsWith("deadline:") || r.changes_error.startsWith("skipped:"));
      if (
        !shared &&
        earlier.length >= DEADLINE_BACKOFF &&
        earlier.slice(-DEADLINE_BACKOFF).every(timedOut)
      ) {
        return { changesError: "skipped: earlier hand-ins ran out of time recording the changes" };
      }
      // The base is the tree of the hand-in just before this one, whatever node it was; the start of
      // the run only for the first. A hand-in before this one that has no tree (its snapshot failed,
      // or it was made before patches existed) leaves no base, never an older one: a patch from an
      // older tree would hold that node's work.
      let base: string | undefined;
      if (earlier.length === 0) {
        const start = (await store.readSnapshots(this.runId)).run;
        base = isTreeId(start) ? start : undefined;
      } else {
        const previous = earlier[earlier.length - 1]?.tree;
        base = isTreeId(previous) ? previous : undefined;
      }
      const snapshotter = await this.snapshotter();
      const deadline = deadlineIn(HAND_IN_DEADLINE_MS);
      // Checked here: core would drop a bad one without a word, and the chain would break unexplained.
      const tree = checkTreeId(await snapshotter.snapshot(deadline), "the snapshot");
      if (base === undefined) return noted({ tree, changesError: "no recorded start" });
      try {
        const out = await snapshotter.patchBetween(base, tree, {
          exclude: settings.exclude,
          maxBytes: settings.maxKb * 1024 + PATCH_READ_MARGIN,
          deadline,
        });
        const changes = await store.writeChanges(
          this.runId,
          `${artifactFileName(node)}-${attempt}`,
          out.patch,
          { cutByGit: out.cut, maxKb: settings.maxKb },
        );
        return noted({ changes, tree });
      } catch (error) {
        // The tree was taken: the next hand-in can start from it whatever happened to the patch.
        return noted({ tree, changesError: this.changesErrorText(error) });
      }
    } catch (error) {
      return noted({ changesError: this.changesErrorText(error) });
    }
  }

  /** HEAD and the commits of the run, from its directory; whatever cannot be read is left out. */
  private async runFacts(state: RunState): Promise<RunFacts> {
    // Read under the run's lock: a hung git must not hold it, so the whole read has a bound, and
    // a read that does not fit leaves the facts out as one that failed does.
    const deadline = deadlineIn(this.host.options.runFactsDeadlineMs ?? RUN_FACTS_DEADLINE_MS);
    const read = async (): Promise<RunFacts> => {
      const dir =
        state.workdir === undefined ? this.host.options.root : await this.inProject(state.workdir);
      const started = (await this.host.store.readJournal(this.runId)).find(
        (r) => r.event === "run_started",
      );
      const since = Math.floor(state.startedAt / 1000);
      // A workspace of several repositories (TASK-WS): each clone from the commit it started at, and the run's head
      // as a gate shows it, the id of the map of their heads.
      const stateBase = this.host.nodeStateBase();
      const record = workspaceOfFolder(stateBase, dir);
      if (record?.isolation === "clone" && record.path === dir) {
        const repos: NonNullable<RunFacts["repos"]> = {};
        for (const repo of record.repos) {
          const found = await readRunCommits(
            join(dir, repo.clone_path),
            repo.base_commit,
            since,
            deadline,
          );
          repos[repo.clone_path] = {
            ...(found.head === undefined ? {} : { head: found.head }),
            ...(found.commits === undefined ? {} : { commits: found.commits }),
            ...(found.truncated === true ? { commitsTruncated: true } : {}),
          };
        }
        const head = await workspaceHead(stateBase, record);
        return { ...(head === undefined ? {} : { head }), repos };
      }
      const base = typeof started?.base_commit === "string" ? started.base_commit : undefined;
      const found = await readRunCommits(dir, base, since, deadline);
      return {
        ...(found.head === undefined ? {} : { head: found.head }),
        ...(found.commits === undefined ? {} : { commits: found.commits }),
        ...(found.truncated === true ? { commitsTruncated: true } : {}),
      };
    };
    try {
      return await within(read(), deadline.remainingMs(), () => new DeadlineError());
    } catch {
      return {};
    }
  }

  /** The pipeline `event` is decided with: the run's own version, or the one it moves the run to. */
  private pipelineFor(state: RunState | undefined, event: RunEvent): Promise<PipelineSpec> {
    if (!state) return Promise.resolve(this.host.spec);
    return event.type === "pipeline_accepted"
      ? this.specFor(event.to, true)
      : this.specFor(state.specHash);
  }

  /** The run's files as the loop of the core keeps them (`RunStore`). */
  private runStore(): RunStore {
    const { store } = this.host;
    return {
      withLock: (fn) => this.locked(fn),
      read: () => store.readState(this.runId),
      load: (event, trust) => this.loadFor(event, trust),
      commit: (decision) => this.commit(decision),
      keepOutput: (step, output) =>
        this.host.keepOutput(this.runId, step.node, step.attempt, step.part, output),
      readReport: (node, attempt) => store.readReport(this.runId, node, attempt),
      writeServed: async (ref, record) => {
        try {
          await store.writeServed(this.runId, ref, fitServed(record));
        } catch (error) {
          // Short and without the folder, like `output_error`: the journal is read by people and tools.
          throw new Error(
            scrubHome(
              describeError(error).replaceAll(this.host.options.root, "."),
              this.host.options.storage,
            ),
          );
        }
      },
    };
  }

  /**
   * The state an event is decided over, read under the lock: refused when it is not as kodel last
   * wrote it (unless a person accepts it, `trust`), and for the notes that seal a finished run again,
   * when its files are not as the run left them.
   */
  private async loadFor(
    event: RunEvent,
    trust: boolean,
  ): Promise<{ ok: true; state: RunState | undefined } | { ok: false; error: KodelError }> {
    const { store, integrity } = this.host;
    let state: RunState | undefined;
    if (event.type !== "start") {
      let raw: Awaited<ReturnType<typeof store.readStateRaw>>;
      try {
        raw = await store.readStateRaw(this.runId);
      } catch (error) {
        // A state this kodel cannot read, or one that is not as it was written: the event is
        // refused with that, so a caller (a cancel, a decision) gets the reason and not a crash.
        if (
          error instanceof KodelError &&
          (error.code === "STATE_MODIFIED_EXTERNALLY" || error.code === "UNSUPPORTED_FORMAT")
        ) {
          return { ok: false, error };
        }
        throw error;
      }
      state = raw?.state;
      if (raw && !trust) {
        const trusted = await integrity.trusts(this.runId, raw.hash);
        if (trusted === undefined) {
          // First time this machine sees the run (a fresh clone, say): take it as it is.
          await integrity.set(this.runId, raw.hash);
        } else if (!trusted) {
          const error = new KodelError(
            "STATE_MODIFIED_EXTERNALLY",
            `the state of run ${this.runId} was changed outside kodel; look at what changed, then accept it with "kodel ack ${this.runId}"`,
          );
          return { ok: false, error };
        }
      }
    }
    // The note of the run's patch is written long after the run was sealed, and writing it seals the
    // run again over whatever the files are by then: it must not make a change of the journal look
    // like the run's own. Under the lock, so nothing is written between the look and the write.
    // A link to a task seals a finished run again as well: refused over files that are not as the run left them.
    if (event.type === "task_linked" && !trust && (await this.sealStatus()) === "modified") {
      const error = new KodelError(
        "STATE_MODIFIED_EXTERNALLY",
        `the files of run ${this.runId} are not as the run left them; look at what changed, then accept it with "kodel seal ${this.runId}" before you link it`,
      );
      return { ok: false, error };
    }
    if (event.type === "changes_recorded" && !trust && (await this.sealStatus()) !== "sealed") {
      const error = new KodelError(
        "STATE_MODIFIED_EXTERNALLY",
        `the files of run ${this.runId} are not as the run left them; the patch was not recorded`,
      );
      return { ok: false, error };
    }
    return { ok: true, state };
  }

  /** Write a decision: the state with its expected hash, the journal, and the seal of a run that ended. */
  private async commit(decision: DecisionToWrite): Promise<void> {
    const { store, clock, integrity } = this.host;
    // The expected hash is recorded before the file changes and confirmed after, so a crash
    // between the two leaves a state that is still accepted, not one that looks tampered with.
    const { encoded } = decision;
    const hash = await store.writeState(this.runId, encoded.state, (next) =>
      integrity.stage(this.runId, next),
    );
    await integrity.set(this.runId, hash);
    await store.appendJournal(this.runId, encoded.journal);
    if (["completed", "failed", "canceled"].includes(decision.state.status)) {
      this.host.options.agentLogTickers?.stop(this.runId);
      this.host.agentLog.forget(this.runId);
      this.host.usage.forget(this.runId);
      this.host.toolCalls.forget(this.runId);
      this.host.runStarts.forget(this.runId);
      const sealHash = await store.writeSeal(this.runId, clock());
      await integrity.set(`${this.runId}.seal`, sealHash);
    }
  }

  /** How the work of the run is done here: git snapshots, processes, the code host, sessions. */
  private executor(): EffectExecutor {
    return {
      snapshot: (keys) => this.snapshotKeys(keys),
      command: (effect, context) => this.runNodeCommand(effect, context.signal),
      check: (effect, context) => this.checkFacts(effect, context.signal),
      host: (effect, context) => this.runHostWork(effect, context.signal),
      engineStep: (effect, context) => this.engineStep(effect, context.signal),
    };
  }

  /** The run's lock, with the hooks a test watches it through. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const hooks = this.host.options.lockHooks;
    return this.host.store.withLock(this.runId, async () => {
      hooks?.entered?.(this.runId);
      try {
        return await fn();
      } finally {
        hooks?.left?.(this.runId);
      }
    });
  }

  /**
   * The run has just ended: tell its task, and note in the journal what came of it. The note is an
   * ordinary event on a finished run, so the state is sealed again with it. If the process dies
   * between the end of the run and the note, the task stays as it was. This never fails the run.
   */
  private async tieEnd(decision: Decision): Promise<void> {
    if (!decision.ok || decision.noop) return;
    const key = decision.state.taskKey;
    const status = decision.state.status;
    if (key === undefined || !isRunEnd(status)) return;
    if (!decision.journal.some((r) => r.event === "run_finished")) return;
    try {
      const link = await this.host.taskLink();
      if (!link) return;
      const out = await link.end(key, this.runId, status);
      await this.apply({
        type: "task_note",
        what: out.what,
        task: key,
        ...(out.note === undefined ? {} : { note: out.note }),
      });
    } catch {
      // The tracker is not the run's business: what could not be noted is only lost from the journal.
    }
  }

  /** Whether the state file is what kodel last wrote. `unknown`: kodel has not seen this run yet. */
  async integrityStatus(): Promise<"ok" | "modified" | "unknown"> {
    // A format this kodel does not read is not a modified state; that error is passed on as it is.
    const raw = await this.host.store.readStateRaw(this.runId).catch((error: unknown) => {
      if (error instanceof KodelError && error.code === "UNSUPPORTED_FORMAT") throw error;
      return undefined;
    });
    if (!raw) return "modified";
    const trusted = await this.host.integrity.trusts(this.runId, raw.hash);
    if (trusted === undefined) return "unknown";
    return trusted ? "ok" : "modified";
  }

  /**
   * Whether a finished run is as it was when it finished, judged against the seal hash kept outside
   * the repository. `open`: the run has not finished, so there is no seal yet.
   */
  async sealStatus(): Promise<"sealed" | "modified" | "unsealed" | "open"> {
    const state = await this.state();
    if (state.status === "running" || state.status === "paused") return "open";
    const trusted = await this.host.integrity.get(`${this.runId}.seal`);
    return this.host.store.checkSeal(this.runId, trusted);
  }

  /**
   * The same, for a caller that is not inside the run's lock (`status`, `report`, the next step): a
   * note written after the end of the run rewrites the state, the journal and the seal one after
   * the other, and a look in between would call the run changed. Never from inside `apply`.
   */
  sealStatusSettled(): Promise<"sealed" | "modified" | "unsealed" | "open"> {
    return this.host.store
      .withLock(this.runId, () => this.sealStatus())
      .catch(() => this.sealStatus()); // a busy lock, or a folder that cannot be written: look without it
  }

  /**
   * What to do next, read-only: nothing is written and no work is restarted, so it is safe for a
   * command that only looks (`kodel status`).
   */
  async inspect(): Promise<NextStep> {
    const state = await this.state();
    const pending = await this.pendingChange(state);
    return nextStep(
      await this.currentSpec(state),
      state,
      this.host.clock(),
      this.host.engine.registry ?? defaultRegistry(),
      {
        // As the agent is answered (`nextStep`): the same cap and mode, so `kodel status` and
        // `kodel wait` say what the agent is handed.
        ...(await this.answerOptions({}, state)),
        ...(pending ? { pending: pending.info } : {}),
      },
    );
  }

  /** Take the working tree as it is, once, as the baseline of the whole run (not an error if it fails). */
  async recordRunBaseline(): Promise<void> {
    const { store } = this.host;
    try {
      const snapshotter = await this.snapshotter();
      if (!(await snapshotter.isRepo())) return;
      if ((await store.readSnapshots(this.runId)).run !== undefined) return; // a check took it
      await store.writeSnapshot(this.runId, "run", await snapshotter.snapshot());
    } catch (error) {
      // Kept in snapshots.json and shown at the gate, like the failure of any other snapshot.
      await store
        .writeSnapshot(this.runId, "run!", this.changesErrorText(error))
        .catch(() => undefined);
    }
  }

  /**
   * What changed in the files since the run reached this human step: a person approving should know
   * if the agent kept working after the checks passed. When that cannot be told (the baseline is
   * missing, or git fails now), that is said as it is, never as "nothing changed": whoever makes git
   * fail must not get an approval that looks clean.
   */
  async changesSinceGate(node: string): Promise<ChangeReport> {
    const state = await this.state();
    const visit = state.active.find((v) => v.node === node && v.phase === "human");
    if (!visit) return { kind: "unavailable", reason: `the run is not waiting at "${node}"` };
    const snapshots = await this.host.store.readSnapshots(this.runId);
    const tree = snapshots[`gate:${node}:${visit.attempt}`];
    if (tree === undefined) {
      if (snapshots.run === undefined && snapshots["run!"] === undefined)
        return { kind: "no_repo" };
      const why = snapshots[`gate:${node}:${visit.attempt}!`];
      return {
        kind: "unavailable",
        reason: `the files were not recorded when the run reached this step${why ? ` (${why})` : ""}`,
      };
    }
    try {
      const files = await (await this.snapshotter()).changesSince(tree);
      const shared = await this.otherBranchesActiveSince(state, node, visit.attempt);
      return { kind: "changes", files, ...(shared ? { note: SHARED_TREE_NOTE } : {}) };
    } catch (error) {
      return {
        kind: "unavailable",
        reason: scrubHome(describeError(error), this.host.options.storage),
      };
    }
  }

  /**
   * The unified diff of one changed file, from where the run began to the files as they are now.
   * Read-only; the secrets the rules know are taken out. The path must be one the change list named.
   */
  async diffOf(
    path: string,
    options: DiffOptions = {},
  ): Promise<{ text: string; truncated: boolean } | undefined> {
    const { since, full } = options;
    const snapshots = await this.host.store.readSnapshots(this.runId);
    // From where the run reached a gate (`since`), when asked: what changed after the person last looked there.
    const tree = since ? snapshots[`gate:${since.node}:${since.attempt}`] : snapshots.run;
    if (tree === undefined) return undefined;
    // Redacted before it is cut, so that no part of a secret is shown at the cut.
    return (await this.snapshotter()).patchSince(
      tree,
      path,
      (text) => redactText(text, this.host.rules),
      full ? FULL_CONTEXT : undefined,
    );
  }

  /**
   * Where the agent's logs of this run are read: the sessions the engine copied the log of, when it did,
   * else the sessions that began in the run's directory. What is read has the project's secrets taken out.
   */
  private async logOptions(state: RunState) {
    return {
      root: this.host.options.root,
      workdir: await this.cwd(),
      sessionIds: Object.keys(state.agentLog?.sessions ?? {}),
      rules: this.host.rules,
    };
  }

  /** What the agent last wrote in the run's sessions at or after `since`: the report it gives at a gate. */
  async agentReport(since: number): Promise<AgentReport | undefined> {
    return lastAgentReport({ ...(await this.logOptions(await this.state())), since });
  }

  /** What the agent said and which tools it called while the run went on, when its logs can be read. */
  async agentLog(): Promise<AgentLogEntry[] | undefined> {
    const state = await this.state();
    return agentLog({
      ...(await this.logOptions(state)),
      from: state.startedAt,
      to: state.finishedAt ?? this.host.clock(),
    });
  }

  /**
   * Whether another node was active while this gate waited, or is now: then what changed since the
   * gate was reached is not only what this branch's agent did after its checks, and the person is
   * told so. The tree is one, so no more than that can be said (a limit recorded in T-40).
   */
  private async otherBranchesActiveSince(
    state: RunState,
    node: string,
    attempt: number,
  ): Promise<boolean> {
    if (writingElsewhere(state, node)) return true;
    const journal = await this.host.store.readJournal(this.runId).catch(() => []);
    const reached = journal.find(
      (r) => r.event === "gate_waiting" && r.node === node && r.attempt === attempt,
    );
    if (!reached) return false;
    const writes = writerOf(journal);
    return journal.some(
      (r) =>
        r.seq > reached.seq &&
        MOVING_EVENTS.has(r.event) &&
        typeof r.node === "string" &&
        r.node !== node &&
        writes(r.node),
    );
  }

  /**
   * Whether another node is active now, or a node of another branch of a fork moved at any time in the
   * run: the window of `changesSinceStart`, the list a gate's answer gives the agent.
   */
  private async otherBranchesMovedInRun(state: RunState, node: string): Promise<boolean> {
    if (writingElsewhere(state, node)) return true;
    if (state.forks === undefined) return false;
    const journal = await this.host.store.readJournal(this.runId).catch(() => []);
    const writes = writerOf(journal);
    return journal.some(
      (r) =>
        MOVING_EVENTS.has(r.event) &&
        typeof r.node === "string" &&
        r.node !== node &&
        writes(r.node) &&
        !inOwnBranch(state, node, r.node),
    );
  }

  /**
   * Whether another node is active now, or a node of another branch moved since this attempt of the
   * step was entered: a command branch that wrote files and arrived before this hand-in left its
   * writes in the shared tree, so in this step's patch, though nothing else is active any more.
   */
  private async otherBranchesMovedSinceEntry(
    state: RunState,
    node: string,
    attempt: number,
  ): Promise<boolean> {
    if (writingElsewhere(state, node)) return true;
    if (state.forks === undefined) return false;
    const journal = await this.host.store.readJournal(this.runId).catch(() => []);
    const entered = journal.findLast(
      (r) => r.event === "node_entered" && r.node === node && r.attempt === attempt,
    );
    if (!entered) return false;
    const writes = writerOf(journal);
    return journal.some(
      (r) =>
        r.seq > entered.seq &&
        MOVING_EVENTS.has(r.event) &&
        typeof r.node === "string" &&
        r.node !== node &&
        writes(r.node) &&
        !inOwnBranch(state, node, r.node),
    );
  }

  /** Accept the files of this finished run after a deliberate change, and seal them again. */
  seal(): Promise<void> {
    return this.host.seal(this.runId);
  }

  /** A human accepts the files as they are now; this is journaled as a manual edit. */
  acknowledge(note?: string, source?: DecidedVia): Promise<Decision> {
    return this.apply(
      {
        type: "acknowledge",
        ...(note === undefined ? {} : { note }),
        ...(source === undefined ? {} : { source }),
      },
      { trust: true },
    );
  }

  /**
   * The snapshots of one decision, taken under the lock before its work starts (`RunLoop`). One
   * snapshot of the tree serves every key the decision asks for (a fork asks once per branch), each
   * snapshot has a deadline and the whole set a bound, and a snapshot that fails or does not fit is
   * recorded as missing under its key instead of failing the decision (a `diff` check against a
   * missing baseline fails its branch and says so; a gate says it cannot tell what changed).
   */
  private async snapshotKeys(keys: SnapshotKey[]): Promise<void> {
    const { options, store } = this.host;
    const total = deadlineIn(options.dispatchDeadlineMs ?? DISPATCH_DEADLINE_MS);
    const each = options.snapshotDeadlineMs ?? SNAPSHOT_DEADLINE_MS;
    let tree: string | undefined;
    let failure: string | undefined;
    // Where the files stood when the person was asked, or where a check starts from: a gate in a
    // directory without git has nothing to record and nothing to say, a check has. A gate beside
    // a check is still asked about git on its own: a tree is only the gate's when it has one.
    let repo: boolean | undefined;
    try {
      // Finding the directory (and the worktree check behind it) is under the bound too: a hung
      // git must not hold the lock past it, whatever it was asked.
      const ranOut = () => new Error("the time for recording the files of this decision ran out");
      if (total.remainingMs() <= 0) throw ranOut();
      const snapshotter = await within(this.snapshotter(), total.remainingMs(), ranOut);
      if (keys.some((k) => k.gate)) {
        if (total.remainingMs() <= 0) throw ranOut();
        repo = await snapshotter.isRepo(Math.max(total.remainingMs(), 1));
      }
      if (keys.some((k) => !k.gate) || repo === true) {
        const left = total.remainingMs();
        if (left <= 0) throw ranOut();
        tree = await snapshotter.snapshot(deadlineIn(Math.min(each, left)));
      }
    } catch (error) {
      // Kept in snapshots.json and shown at the gate: git's text is history, so it is redacted.
      failure = this.changesErrorText(error);
    }
    for (const { key, gate } of keys) {
      // A gate in a directory without git keeps nothing: it says so (`no_repo`), not "unavailable".
      if (gate && repo === false) continue;
      if (tree !== undefined) {
        await store.writeSnapshot(this.runId, key, tree).catch(() => undefined);
      } else if (failure !== undefined) {
        await store.writeSnapshot(this.runId, `${key}!`, failure).catch(() => undefined);
      }
    }
  }

  // engine steps (sessions, T-42)

  /**
   * The session of an engine step, as the loop starts or joins it in a job of this process. The job
   * takes the run's lock itself (after the decision that issued it has let it go). A start whose job
   * ended before it read the record under the lock is issued again by this process's next tick.
   */
  private async engineStep(
    effect: Extract<Effect, { type: "run_engine_step" }>,
    signal: AbortSignal,
  ): Promise<RunEvent | undefined> {
    const key = `${effect.node}#${effect.attempt}#session`;
    this.retryStarts.delete(key);
    this.waitedSessions.set(key, { node: effect.node, attempt: effect.attempt, name: effect.name });
    let reached = false;
    try {
      return await this.runEngineStep(effect, signal, () => {
        reached = true;
      });
    } catch (error) {
      if (effect.mode === "start" && !reached) this.retryStarts.set(key, effect);
      throw error;
    } finally {
      if (!signal.aborted) this.waitedSessions.delete(key);
    }
  }

  /** The state, read again under the lock; a read that fails is tried twice more, then thrown. */
  private async readStateRetrying(): Promise<RunState | undefined> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.host.store.readState(this.runId);
      } catch (error) {
        if (attempt >= 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
  }

  /** What `apply` does after a decision is written: the end of the run's patch, the task's tie. */
  private async afterWritten(decisions: Decision[]): Promise<void> {
    for (const decision of decisions) {
      this.startEndJob(decision);
      await this.tieEnd(decision);
    }
  }

  /** The record, the visit and the pauses still say this attempt's session is ours to start. */
  private startable(
    state: RunState | undefined,
    effect: { node: string; attempt: number; name: string },
  ) {
    const record = state?.engineSession;
    return (
      state !== undefined &&
      (state.status === "running" || state.status === "paused") &&
      record !== undefined &&
      record.node === effect.node &&
      record.attempt === effect.attempt &&
      record.name === effect.name &&
      record.id === undefined &&
      state.active.some(
        (v) => v.node === effect.node && v.attempt === effect.attempt && v.phase === "engine",
      ) &&
      !state.pauses.some((p) => p.node === effect.node)
    );
  }

  /**
   * The work of an engine step: resolve the launch, start the session under the run's lock (or find it
   * again by its id or name), wait, and turn what is proven into an event. An outcome that cannot be
   * proven is `work_unknown`; nothing here ever starts a session twice or removes one. `reached` is
   * called once the record was read again under the lock (from then on the start is decided).
   */
  private async runEngineStep(
    effect: Extract<Effect, { type: "run_engine_step" }>,
    signal: AbortSignal,
    reached: () => void,
  ): Promise<RunEvent | undefined> {
    const step = { node: effect.node, attempt: effect.attempt };
    const finished: Finished = (passed, reason, extra = {}) => ({
      type: "work_finished",
      ...step,
      passed,
      reason,
      ...(effect.spec === undefined ? {} : { specHash: effect.spec }),
      ...extra,
    });
    const unknown: Unknown = (why, session, newer = false) => ({
      type: "work_unknown",
      ...step,
      reason: unknownReason(
        why,
        { ...(session.id === undefined ? {} : { id: session.id }), name: effect.name },
        newer,
      ),
    });
    const key = `${effect.node}#${effect.attempt}#session`;
    const written: Decision[] = [];
    const write = async (event: RunEvent): Promise<Decision> => {
      const decision = await this.loop.decideHeld(event, false);
      written.push(decision);
      return decision;
    };

    let id: string | undefined;
    let literal: RedactRule[] = [];
    if (effect.mode === "start") {
      const cwd = await this.cwd();
      const resolved = await this.host.engineResolver.resolve(effect.request, { cwd });
      if (!resolved.ok) {
        reached();
        return finished(false, resolved.reason);
      }
      const { launch } = resolved;
      literal = literalRules(launch.secrets);
      const adapter = this.host.engineAdapter(literal);
      if (adapter === undefined) {
        reached();
        return finished(false, "this kodel cannot start sessions, so it cannot run an engine step");
      }
      // Under the lock, after reading the record again: only the record's own attempt, with no id yet,
      // still active and not paused, is started, and the lock is held through `start()` and the write
      // of the id, so a joiner never classifies a record whose start is under way. A state that cannot
      // be read throws out of here before anything is decided (the start is issued again).
      const outcome = await this.locked(async (): Promise<"started" | undefined> => {
        const state = await this.readStateRetrying();
        reached();
        if (!this.startable(state, effect)) {
          // This process issued the record and has not called `start()`: if the record is still
          // that one, it goes, so no later look takes a start that never happened for an unknown one.
          const record = state?.engineSession;
          if (
            record !== undefined &&
            record.id === undefined &&
            record.node === effect.node &&
            record.attempt === effect.attempt &&
            record.name === effect.name
          ) {
            await write({ type: "engine_start_abandoned", ...step, name: effect.name });
          }
          return undefined;
        }
        try {
          const started = await adapter.start({
            argv: launch.argv,
            cwd: launch.cwd,
            env: launch.env,
            inheritEnv: false,
            timeoutMs: launch.timeoutMs,
            name: effect.name,
            origin: "host",
          });
          id = started.id;
        } catch (error) {
          const code = error instanceof SessionError ? error.code : undefined;
          const message = redactText(error instanceof Error ? error.message : String(error), [
            ...this.host.rules.filter((r) => r.replace === undefined),
            ...literal,
          ]);
          const event =
            code !== undefined && START_ERROR_OUTCOME[code] === "unknown"
              ? unknown(`the start answered ${code}: ${message}`, {})
              : await this.afterFailedStart(adapter, effect.name, code, message, finished, unknown);
          await write(event);
          return undefined;
        }
        this.waitedSessions.set(key, { ...step, name: effect.name, id });
        const done = await write({
          type: "engine_session_started",
          ...step,
          name: effect.name,
          id,
          launch: launchHash(launch, [...this.host.rules, ...literal]),
        });
        return done.ok ? "started" : undefined;
      });
      await this.afterWritten(written);
      if (outcome !== "started" || id === undefined) return undefined;
    } else {
      reached();
      const adapter = this.host.engineAdapter();
      if (adapter === undefined) return undefined;
      const found = await this.locked(async (): Promise<string | RunEvent | undefined> => {
        const state = await this.readStateRetrying();
        const record = state?.engineSession;
        if (
          record === undefined ||
          record.node !== effect.node ||
          record.attempt !== effect.attempt
        ) {
          return undefined;
        }
        if (record.id !== undefined) return record.id;
        // A record without an id, whose start is not under way (that holds the lock): the session is
        // found by its name in one full list, or its outcome is unknown.
        let entries: Awaited<ReturnType<SessionAdapter["list"]>>;
        try {
          entries = await adapter.list();
        } catch {
          return unknown("the sessions cannot be listed", {});
        }
        if (entries.some((e) => e.problem !== undefined)) {
          return unknown(
            "a session record cannot be read, so it cannot be told whether it is this one",
            {},
          );
        }
        const mine = entries.find((e) => e.name === foldSessionName(effect.name));
        if (mine === undefined)
          return unknown("its start was issued and no session of its name is listed", {});
        // The joiner did not build the launch, so the journal says so instead of a hash.
        await write({
          type: "engine_session_started",
          ...step,
          name: effect.name,
          id: mine.id,
          launch: "unknown",
        });
        return mine.id;
      });
      await this.afterWritten(written);
      if (found === undefined) return undefined;
      if (typeof found !== "string") return found;
      id = found;
      this.waitedSessions.set(key, { ...step, name: effect.name, id });
    }
    return this.awaitSession(id, effect, signal, literal, finished, unknown);
  }

  /** After `start()` threw: a full list decides between a known failure and an unknown outcome. */
  private async afterFailedStart(
    adapter: SessionAdapter,
    name: string,
    code: string | undefined,
    message: string,
    finished: Finished,
    unknown: Unknown,
  ): Promise<RunEvent> {
    const said = `the session could not be started (${code ?? "error"}: ${message})`;
    try {
      const entries = await adapter.list();
      if (entries.some((e) => e.problem !== undefined || e.name === foldSessionName(name))) {
        return unknown(`${said}, and a session that may be it is listed`, {});
      }
    } catch {
      return unknown(`${said}, and the sessions cannot be listed`, {});
    }
    return finished(false, said);
  }

  /** Wait for the session and turn its end into an event; a detached wait (`stop`, shutdown) gives none. */
  private async awaitSession(
    id: string,
    effect: Extract<Effect, { type: "run_engine_step" }>,
    signal: AbortSignal,
    literal: RedactRule[],
    finished: Finished,
    unknown: Unknown,
  ): Promise<RunEvent | undefined> {
    const adapter = this.host.engineAdapter(literal);
    if (adapter === undefined) return undefined;
    const waitedFrom = Date.now();
    let status: SessionStatus & { timedOut?: boolean };
    try {
      status = await adapter.wait(id, { signal });
    } catch (error) {
      // Nothing a read that failed says proves an outcome: every code is unknown.
      return error instanceof SessionError
        ? unknown(`it cannot be read (${error.code})`, { id }, error.code === "NEWER_FORMAT")
        : unknown("it cannot be read", { id });
    }
    if (signal.aborted || status.timedOut === true) return undefined;
    const durationMs = Date.now() - waitedFrom;
    let output: { text: string; complete: boolean } | undefined;
    if (status.state === "exited" && status.exitCode === 0 && status.childAlive !== true) {
      try {
        output = await adapter.tail(id, ENGINE_RESULT_READ_BYTES, "stdout");
      } catch {
        output = undefined;
      }
    }
    // Every read is redacted again with the project's rules and the step's literal values.
    const rules = [...this.host.rules.filter((r) => r.replace === undefined), ...literal];
    const outcome: EngineOutcome = engineOutcome(
      status,
      output === undefined ? undefined : { text: output.text, complete: output.complete },
    );
    if (outcome.kind === "running") return unknown("it still runs after its wait ended", { id });
    if (outcome.kind === "unknown") return unknown(outcome.reason, { id });
    // A failed step keeps what it printed on both streams (the end of it), so the person and the
    // retry's prompt see more than a code.
    if (outcome.kind === "failed" && output === undefined) {
      try {
        output = await adapter.tail(id, FAILED_OUTPUT_BYTES, "both");
      } catch {
        output = undefined;
      }
    }
    const text = output === undefined ? undefined : redactText(output.text, rules);
    // A code only for a session that exited: a killed one has none to report.
    const exit = status.state === "exited" ? status.exitCode : undefined;
    const kept =
      text === undefined
        ? {}
        : await this.host.keepOutput(this.runId, effect.node, effect.attempt, "command", {
            tail: text,
            truncated: output?.complete === false,
          });
    const facts = { ...(exit === undefined ? {} : { exit }), duration_ms: durationMs, ...kept };
    if (outcome.kind === "failed" && text !== undefined && text.trim() !== "") {
      const end = text.trim();
      const shown =
        end.length > FAILED_REASON_CHARS ? `...${end.slice(-FAILED_REASON_CHARS)}` : end;
      return finished(false, `${outcome.reason}; it printed: ${shown}`, facts);
    }
    if (outcome.kind === "failed") return finished(false, outcome.reason, facts);
    return finished(true, redactText(outcome.summary, rules), facts);
  }

  // engine work

  private commandOptions(
    signal: AbortSignal,
    timeout: number | undefined,
    step: { node: string; attempt: number },
    cwd: string,
    maxTailBytes: number | undefined,
  ): CommandOptions {
    const { rules } = this.host;
    return {
      cwd,
      // Told only to a run that works somewhere other than the root: for the rest nothing changes.
      env: engineEnv({
        runId: this.runId,
        ...step,
        ...(cwd === this.host.options.root ? {} : { workdir: cwd }),
      }),
      inheritEnv: false,
      signal,
      redact: (text) => redactText(text, rules),
      // A command with no limit of its own gets a long one: it may never hang the run for good.
      timeoutMs: (timeout ?? DEFAULT_COMMAND_TIMEOUT_S) * 1000,
      ...(maxTailBytes === undefined ? {} : { maxTailBytes }),
    };
  }

  private async runNodeCommand(
    effect: Extract<Effect, { type: "run_command" }>,
    signal: AbortSignal,
  ): Promise<CommandResult> {
    const cwd = await this.cwd();
    return this.host.runner(
      effect.command,
      this.commandOptions(
        signal,
        effect.timeout,
        effect,
        cwd,
        await this.host.tailLimit(this.runId),
      ),
      {
        runId: this.runId,
        node: effect.node,
        attempt: effect.attempt,
        source: "node",
        restart: effect.restart,
      },
    );
  }

  /**
   * The commit the run's worktree is at: what a person approves at a gate. None without a repository or a commit. For a
   * workspace of several repositories, the id of the map of each one's head, which the node keeps (TASK-WS).
   */
  async head(): Promise<string | undefined> {
    const cwd = await this.cwd();
    const stateBase = this.host.nodeStateBase();
    const record = workspaceOfFolder(stateBase, cwd);
    if (record?.isolation === "clone" && record.path === cwd)
      return workspaceHead(stateBase, record);
    return readHead(cwd);
  }

  /** Where an operation on the code host works for this run: its directory, branch, first commit and task. */
  private async hostContext(signal: AbortSignal): Promise<RunHostContext> {
    const cwd = await this.cwd();
    const where = await this.location();
    const journal = await this.host.store.readJournal(this.runId);
    const base = journal.find((r) => r.event === "run_started")?.base_commit;
    const task = (await this.meta())?.task;
    const pullRequests = pullRequestsOf(journal);
    return {
      runId: this.runId,
      cwd,
      ...(where?.branch === undefined ? {} : { branch: where.branch }),
      ...(typeof base === "string" ? { baseCommit: base } : {}),
      ...(task === undefined || task === "" ? {} : { task }),
      ...(pullRequests.length === 0 ? {} : { pullRequests }),
      ...(await this.cloneRepos(cwd)),
      signal,
    };
  }

  /**
   * The repositories of the run's workspace of clones (TASK-WS), by the node's record and the project's catalog: what a
   * code-host step publishes, each from the node's mirror. Nothing for a run in one repository.
   */
  private async cloneRepos(cwd: string): Promise<{
    repos?: NonNullable<RunHostContext["repos"]>;
    headsOf?: RunHostContext["headsOf"];
  }> {
    const stateBase = this.host.nodeStateBase();
    const record = workspaceOfFolder(stateBase, cwd);
    if (record?.isolation !== "clone") return {};
    const { clones } = await this.host.projectCloneRepos();
    if (clones === undefined)
      throw new Error("the project's catalog names no repositories for this workspace");
    return {
      repos: record.repos.map((r) => {
        const entry = clones.repos.find((c) => c.name === r.clone_path);
        if (entry === undefined) {
          throw new Error(`the repository ${r.clone_path} is no longer in the project's catalog`);
        }
        return {
          name: r.clone_path,
          clone: join(record.path, r.clone_path),
          url: entry.url,
          mirror: mirrorOf(stateBase, clones.project, r.clone_path),
          branch: r.branch.replace(/^refs\/heads\//, ""),
          ...(r.base_commit === undefined ? {} : { baseCommit: r.base_commit }),
        };
      }),
      headsOf: (id: string) => workspaceHeads(stateBase, record.id, id),
    };
  }

  /**
   * The commit the agent's CI tools are about: the head the latest `ci` step looked at, else the run's `HEAD`.
   */
  private async ciHead(cwd: string): Promise<string> {
    const journal = await this.host.store.readJournal(this.runId);
    const spec = await this.specFor((await this.state()).specHash).catch(() => undefined);
    const ciNodes = new Set((spec?.nodes ?? []).filter((n) => n.kind === "ci").map((n) => n.slug));
    const last = journal.findLast(
      (r) =>
        r.event === "command_finished" &&
        typeof r.node === "string" &&
        ciNodes.has(r.node) &&
        typeof (r.result as { head_sha?: unknown } | undefined)?.head_sha === "string",
    );
    const fromCi = (last?.result as { head_sha?: string } | undefined)?.head_sha;
    if (fromCi !== undefined && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(fromCi)) return fromCi;
    const head = await readHead(cwd);
    if (head === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        "the run's worktree has no commit, so it has no checks",
      );
    }
    return head;
  }

  /** The tail of the log of each failed check of the run's head, redacted (`pipeline_ci_logs`). */
  async ciLogs(): Promise<{
    head_sha: string;
    logs: { name: string; url?: string; log: string }[];
  }> {
    const tools = this.host.options.codeTools;
    if (!tools) throw new KodelError("INVALID_ARGUMENTS", "this server reaches no code host");
    const ctx = await this.hostContext(AbortSignal.timeout(120_000));
    const head = await this.ciHead(ctx.cwd);
    const logs = await tools.failedLogs(ctx, head);
    return {
      head_sha: head,
      logs: logs.map((l) => ({
        name: redactText(l.name, this.host.rules),
        ...(l.url === undefined ? {} : { url: l.url }),
        log: redactText(l.log, this.host.rules),
      })),
    };
  }

  /**
   * Runs the failed checks of the run's head again (`pipeline_ci_rerun`), at most `CI_RERUN_LIMIT` times per head
   * commit; the count is kept with the run, so another server of the run counts the same.
   */
  async ciRerun(): Promise<{ head_sha: string; rerun: number; used: number; limit: number }> {
    const tools = this.host.options.codeTools;
    if (!tools) throw new KodelError("INVALID_ARGUMENTS", "this server reaches no code host");
    const ctx = await this.hostContext(AbortSignal.timeout(120_000));
    const head = await this.ciHead(ctx.cwd);
    return this.host.store.withCiReruns(this.runId, async (counts) => {
      const used = counts[head] ?? 0;
      if (used >= CI_RERUN_LIMIT) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `the failed checks of ${head.slice(0, 12)} were run again ${used} times already (the limit is ${CI_RERUN_LIMIT} per commit): fix the cause and commit`,
        );
      }
      const { rerun } = await tools.rerunFailed(ctx, head);
      counts[head] = used + 1;
      return { head_sha: head, rerun, used: used + 1, limit: CI_RERUN_LIMIT };
    });
  }

  /**
   * Adds a repository of the project's catalog to the run's workspace of clones (`workspace_add_repo`, TASK-WS): when the
   * catalog lets the agent (`add: agent`), the node adds it and journals it; else the answer names the person's command.
   * At most `ADD_REPO_LIMIT` additions per run.
   */
  async addRepo(input: { name: string; base_branch?: string }): Promise<AddRepoOutcome> {
    const refuse = (message: string): never => {
      throw new KodelError("INVALID_ARGUMENTS", message);
    };
    if (!REPO_NAME.test(input.name))
      refuse(`"${input.name.slice(0, 80)}" is not a repository name`);
    const base = input.base_branch;
    if (base !== undefined && (!ADD_REPO_BRANCH.test(base) || base.includes(".."))) {
      refuse(`"${base.slice(0, 80)}" is not a branch name`);
    }
    const cwd = await this.cwd();
    const stateBase = this.host.nodeStateBase();
    const record = workspaceOfFolder(stateBase, cwd);
    if (record?.isolation !== "clone" || record.path !== cwd) {
      return refuse("this run works in one repository: it has no workspace of several to add to");
    }
    const env = this.host.options.environment ?? process.env;
    const identity = await readProjectIdentity(this.host.options.root, env);
    const names = identity?.repositories.map((r) => r.name) ?? [];
    const entry = identity?.repositories.find((r) => r.name === input.name);
    if (entry === undefined) {
      return refuse(
        `the project's catalog names no repository ${input.name} (it has ${names.join(", ")}): only a person adds one to the catalog`,
      );
    }
    if (record.repos.some((r) => r.clone_path === input.name)) {
      return refuse(`${input.name} is in the workspace already, at ${input.name}/`);
    }
    const journal = await this.host.store.readJournal(this.runId);
    const added = journal.filter((r) => r.event === "repo_added").length;
    if (added >= ADD_REPO_LIMIT) {
      refuse(`this run added ${added} repositories already (the limit is ${ADD_REPO_LIMIT})`);
    }
    if (entry.add !== "agent") {
      // Written down once, so that the inbox shows the person what the agent waits for.
      const asked = journal.some((r) => r.event === "repo_requested" && r.name === input.name);
      if (!asked && journal.filter((r) => r.event === "repo_requested").length < ADD_REPO_LIMIT) {
        await this.loop.serial(async () => {
          const decision = await this.loop.decideHeld(
            {
              type: "repo_requested",
              name: input.name,
              workspace: record.id,
              ...(base === undefined ? {} : { base_branch: base }),
            },
            false,
          );
          if (!decision.ok) throw decision.error;
        });
      }
      return {
        added: false,
        command: repoAddCommand(record.id, input.name, base),
      };
    }
    const updated = await addRepositoryToWorkspace(this.host.options.root, record.id, input.name, {
      env,
      ...(base === undefined ? {} : { base_branch: base }),
    });
    const repo = updated.repos.find((r) => r.clone_path === input.name);
    await this.loop.serial(async () => {
      const decision = await this.loop.decideHeld(
        {
          type: "repo_added",
          name: input.name,
          ...(base === undefined ? {} : { base_branch: base }),
          ...(repo?.base_commit === undefined ? {} : { base_commit: repo.base_commit }),
        },
        false,
      );
      if (!decision.ok) throw decision.error;
    });
    return { added: true, repos: updated.repos.map((r) => r.clone_path) };
  }

  /** The node's workspace the run works in, for its ports; refused for a run that works in no workspace of the node. */
  private async portWorkspace(): Promise<{ stateBase: string; id: string }> {
    const cwd = await this.cwd();
    const stateBase = this.host.nodeStateBase();
    const record = workspaceOfFolder(stateBase, cwd);
    if (record === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        "this run works in no workspace of the node (it works in the project's checkout): it has no port to open",
      );
    }
    return { stateBase, id: record.id };
  }

  /** Opens a port of the run's workspace for its owner (`workspace_open_port`, TASK-WS). */
  async openPort(input: { port: number; label?: string }): Promise<PortForward> {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) {
      throw new KodelError("INVALID_ARGUMENTS", "`port` is a TCP port, 1 to 65535");
    }
    const { stateBase, id } = await this.portWorkspace();
    const label =
      input.label === undefined ? undefined : redactText(input.label, this.host.rules).slice(0, 80);
    try {
      return portOf(
        await openForward({
          stateBase,
          workspace: id,
          port: input.port,
          ...(label === undefined ? {} : { label }),
          visibility: "owner",
          createdVia: "agent",
          run: this.runId,
          check: async () => forwardTarget(stateBase, id, input.port),
        }),
      );
    } catch (error) {
      if (error instanceof ForwardRefused) throw new KodelError("INVALID_ARGUMENTS", error.message);
      throw error;
    }
  }

  /** The forwards of the run's workspace. */
  async listPorts(): Promise<PortForward[]> {
    const { stateBase, id } = await this.portWorkspace();
    return listForwards(stateBase, id).map(portOf);
  }

  /** Closes a forward of the run's workspace, by its port (the open one) or its id. */
  async closePort(input: { port?: number; forward_id?: string }): Promise<PortForward> {
    const { stateBase, id } = await this.portWorkspace();
    const found = listForwards(stateBase, id).find((f) =>
      input.forward_id !== undefined
        ? f.id === input.forward_id
        : f.port === input.port && f.status === "open",
    );
    if (found === undefined) {
      throw new KodelError("INVALID_ARGUMENTS", "no such forward in this run's workspace");
    }
    if (found.created_via !== "agent") {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the forward of port ${found.port} was opened by a person: only a person closes it`,
      );
    }
    return portOf((await closeForward(stateBase, found.id)) ?? found);
  }

  /**
   * The work of a node on the code host, through `runHostOp`, under the node's timeout (the default of a
   * command when it has none). What it answers is redacted before the engine journals it.
   */
  private async runHostWork(effect: RunHostEffect, signal: AbortSignal): Promise<RunEvent> {
    const started = Date.now();
    const specHash = effect.spec ?? (await this.state()).specHash;
    const finished = (
      passed: boolean,
      reason: string,
      extra: { outcome?: string; result?: Record<string, unknown> } = {},
    ): RunEvent => ({
      type: "work_finished",
      node: effect.node,
      attempt: effect.attempt,
      passed,
      reason: redactText(reason, this.host.rules),
      duration_ms: Date.now() - started,
      ...(extra.outcome === undefined ? {} : { outcome: extra.outcome }),
      ...(extra.result === undefined ? {} : { result: redactDeep(extra.result, this.host.rules) }),
      specHash,
    });
    const op = this.host.options.runHostOp;
    if (op === undefined) {
      return finished(
        false,
        `this node has no code host: kodel here has nothing that opens pull requests, reads checks or merges (node kind ${effect.op})`,
      );
    }
    const limitS = effect.timeout ?? DEFAULT_COMMAND_TIMEOUT_S;
    const timed = new AbortController();
    const stop = () => timed.abort();
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, limitS * 1000);
    timer.unref?.();
    try {
      const answer = await new Promise<RunHostAnswer>((resolve, reject) => {
        timed.signal.addEventListener(
          "abort",
          () => reject(new Error(`the operation on the code host took longer than ${limitS} s`)),
          { once: true },
        );
        this.hostContext(timed.signal)
          .then((ctx) => op(effect, ctx))
          .then(resolve, reject);
      });
      // Whether the label is one the node ends well with: the engine checks it against the node again.
      const node = (await this.specFor(specHash)).nodes.find((n) => n.slug === effect.node);
      const labels =
        node === undefined
          ? undefined
          : labelsOf(this.host.engine.registry ?? defaultRegistry(), node);
      const success = labels?.success.includes(answer.outcome) === true;
      return finished(success, answer.reason ?? `the code host answered ${answer.outcome}`, {
        outcome: answer.outcome,
        ...(answer.result === undefined ? {} : { result: answer.result }),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      return finished(
        false,
        `the code host could not do this: ${scrubHome(describeError(error), this.host.options.storage)}`,
      );
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }

  /**
   * What a check finds, for the core to judge. A `diff`, `command` or `result` check gathers facts;
   * any other kind (an attachment, a plugin's) and a kind a test replaced judge themselves.
   */
  private async checkFacts(effect: RunCheckEffect, signal: AbortSignal): Promise<LoopCheckFacts> {
    const { store, options } = this.host;
    const cwd = await this.cwd();
    const gathered = options.checkRunners?.[effect.kind] === undefined;
    if (gathered && effect.kind === "diff") {
      const tree = effect.baseline
        ? (await store.readSnapshots(this.runId))[effect.baseline]
        : undefined;
      if (!tree) return { kind: "no_baseline" };
      return { kind: "changes", changes: await (await this.snapshotter()).changesSince(tree) };
    }
    if (gathered && effect.kind === "command") {
      const command = String(effect.params.command);
      const timeout = (effect.params.timeout as number | undefined) ?? DEFAULT_COMMAND_TIMEOUT_S;
      const output = await this.host.runner(
        command,
        this.commandOptions(signal, timeout, effect, cwd, await this.host.tailLimit(this.runId)),
        {
          runId: this.runId,
          node: effect.node,
          attempt: effect.attempt,
          source: "check",
          checkIndex: effect.index,
          restart: effect.restart,
        },
      );
      return { kind: "command", command, output };
    }
    if (gathered && effect.kind === "result") {
      return {
        kind: "report",
        report: await store.readReport(this.runId, effect.node, effect.attempt),
      };
    }
    if (gathered && effect.kind === "agent") return this.reviewFacts(effect, signal);
    const runner = this.host.checkRunners[effect.kind];
    if (!runner) {
      return {
        kind: "verdict",
        verdict: { passed: false, reason: `no runner for the check kind "${effect.kind}"` },
      };
    }
    return {
      kind: "verdict",
      verdict: await runner(effect, {
        runId: this.runId,
        signal,
        store,
        snapshotter: await this.snapshotter(),
        cwd,
      }),
    };
  }

  /**
   * A round of a check of kind `agent` (TASK-F8Y4): a reviewer on a copy of the tree as it is now (the step has
   * just handed it in), without the project's agent settings, MCP servers or `.git`. Anything short of a usable
   * report is `broken`: no round, and the run waits for a person.
   */
  private async reviewFacts(effect: RunCheckEffect, signal: AbortSignal): Promise<LoopCheckFacts> {
    const broken = (reason: string): LoopCheckFacts => ({ kind: "broken", reason });
    const { store } = this.host;
    const params = effect.params;
    const round = effect.round ?? 1;
    const snapshotter = await this.snapshotter();
    if (snapshotter instanceof MultiSnapshotter) {
      return broken(
        "a check of kind agent does not run yet in a workspace of several repositories",
      );
    }
    const state = await store.readState(this.runId);
    const engine = typeof params.engine === "string" ? params.engine : state?.driverEngine;
    if (engine === undefined) {
      return broken(
        "the check names no engine and the engine that drives the run is not known; give the check engine:",
      );
    }
    // A profile counts only as committed: the reviewer is the judge, and a judge from an edited config is the
    // author's (the reason engine steps are off in this build).
    const storeRoot = this.host.options.storeRoot ?? `${this.host.options.root}/.kodel`;
    let found: Awaited<ReturnType<typeof enginesAgainstHead>>;
    try {
      found = await enginesAgainstHead({ root: this.host.options.root, storeRoot });
    } catch (error) {
      return broken(`the project config could not be read for the reviewer: ${errorText(error)}`);
    }
    // A profile with no command (`worker: print`, a model and nothing else) says how a worker runs, not how to
    // review: the built-in command of the engine reviews then.
    const named = found.engines?.[engine];
    const profile = named?.command !== undefined && named.command.length > 0 ? named : undefined;
    if (profile !== undefined && found.state !== "committed") {
      return broken(
        `the engine ${engine} of the reviewer is a profile of engines:, ${ENGINES_ONLY_AS_COMMITTED}`,
      );
    }
    if (profile === undefined && !(REVIEWER_ENGINES as readonly string[]).includes(engine)) {
      return broken(
        `there is no engine ${engine} to review with (known: ${REVIEWER_ENGINES.join(", ")})`,
      );
    }
    let tree: string;
    try {
      tree = await snapshotter.snapshot();
    } catch (error) {
      return broken(`the work could not be copied for the reviewer: ${errorText(error)}`);
    }
    let copy: string;
    try {
      copy = await copyOfTree(snapshotter.root, tree, signal);
    } catch (error) {
      return broken(`the work could not be copied for the reviewer: ${errorText(error)}`);
    }
    try {
      const reportsDir = join(store.runDir(this.runId), "reports");
      const patchOf = async (from: string, name: string): Promise<string | undefined> => {
        const out = await snapshotter.patchBetween(from, tree, {
          maxBytes: MAX_REVIEW_PATCH_BYTES,
        });
        if (out.patch.length === 0) return undefined;
        return writeReviewFile(copy, name, redactText(out.patch.toString("utf8"), this.host.rules));
      };
      const base = (await store.readSnapshots(this.runId)).run;
      const changeFile = base === undefined ? undefined : await patchOf(base, "change.patch");
      // What the run keeps beside the code (the plan is an attachment, not a file of the tree): the latest
      // version of each text attachment, next to the copy, so a reviewer of a plan sees the plan.
      const attachmentFiles: string[] = [];
      for (const info of await this.listAttachments().catch(() => [])) {
        if (info.type !== "text") continue;
        const read = await this.readAttachment({ name: info.name }).catch(() => undefined);
        if (read?.content === undefined) continue;
        attachmentFiles.push(await writeReviewFile(copy, `attachment-${info.name}`, read.content));
      }
      let carried: Parameters<typeof reviewPrompt>[0]["carried"];
      const carriedIds = new Set<string>();
      if (params.carry_findings === true && round > 1) {
        const last = await readRoundReport(
          reportsDir,
          effect.node,
          effect.index,
          round - 1,
          state?.nodes[effect.node]?.visitId,
        );
        const spec =
          state === undefined
            ? undefined
            : (await this.currentSpec(state).catch(() => undefined))?.nodes.find(
                (n) => n.slug === effect.node,
              );
        const checkId =
          (spec === undefined ? undefined : checkIdOf(spec, effect.index)) ??
          `${effect.node}/agent#${effect.index + 1}`;
        const journal = await store.readJournal(this.runId);
        const handIn = [...journal]
          .reverse()
          .find((r) => r.event === "agent_completed" && r.node === effect.node);
        const replies = (Array.isArray(handIn?.replies) ? handIn.replies : [])
          .filter(
            (r): r is { check: string; finding: string; status: string; reason?: string } =>
              typeof r === "object" && r !== null && (r as { check?: unknown }).check === checkId,
          )
          .map(({ finding, status, reason }) => ({
            finding,
            status,
            ...(reason === undefined ? {} : { reason }),
          }));
        if (last !== undefined) {
          for (const row of last.rows) if (typeof row.id === "string") carriedIds.add(row.id);
          const sinceFile =
            last.tree === undefined
              ? undefined
              : await patchOf(last.tree, "since-last-round.patch");
          carried = {
            findings: last.rows,
            replies,
            ...(sinceFile === undefined ? {} : { sinceFile }),
          };
        }
      }
      const answers = personAnswersOf(await store.readJournal(this.runId), effect.node);
      const prompt = reviewPrompt({
        prompt: String(params.prompt ?? ""),
        task: state?.task ?? "",
        columns: (params.columns ?? {}) as Record<string, unknown>,
        round,
        ...(answers.length === 0 ? {} : { answers }),
        ...(changeFile === undefined ? {} : { changeFile }),
        ...(attachmentFiles.length === 0 ? {} : { attachmentFiles }),
        ...(carried === undefined ? {} : { carried }),
      });
      if (Buffer.byteLength(prompt) > MAX_REVIEW_PROMPT_BYTES) {
        return broken(
          `the reviewer's prompt is over ${MAX_REVIEW_PROMPT_BYTES / 1024} KiB (the findings carried over are too many)`,
        );
      }
      const promptFile = join(copy, REVIEW_DIR, "prompt.md");
      const outFile = join(copy, REVIEW_DIR, "last-message.txt");
      await writeFile(promptFile, redactText(prompt, this.host.rules), { flag: "wx" });
      const model = typeof params.model === "string" ? params.model : undefined;
      const command =
        profile !== undefined
          ? profileReviewerCommand(profile, { prompt: promptFile }, model)
          : builtinReviewerCommand(
              engine as ReviewerEngine,
              { prompt: promptFile, out: outFile },
              model,
            );
      const timeout =
        typeof params.timeout === "number" ? params.timeout : DEFAULT_REVIEW_TIMEOUT_S;
      const output = await this.host.runner(
        command,
        this.commandOptions(signal, timeout, effect, copy, MAX_REVIEW_OUTPUT_BYTES),
        {
          runId: this.runId,
          node: effect.node,
          attempt: effect.attempt,
          source: "check",
          checkIndex: effect.index,
          restart: effect.restart,
        },
      );
      if (output.aborted) return broken("the reviewer was stopped");
      if (output.timedOut) return broken(`the reviewer took longer than ${timeout} s`);
      if (output.exit !== 0) {
        return broken(
          `the reviewer (${engine}) exited with ${output.exit}: ${output.tail.slice(-2000)}`,
        );
      }
      // codex prints the prompt and its own log; only the last message it writes is the answer, and a missing
      // file (an error it exits 0 on) is no answer at all, never the echo of the prompt.
      const text =
        profile === undefined && engine === "codex"
          ? await readReviewAnswer(outFile, MAX_REVIEW_OUTPUT_BYTES).then((t) =>
              t === undefined ? undefined : redactText(t, this.host.rules),
            )
          : output.tail;
      if (text === undefined) {
        return broken(`the reviewer (${engine}) wrote no answer: ${output.tail.slice(-1000)}`);
      }
      const found = extractReport(text);
      if (found === undefined) {
        return broken(
          `the reviewer (${engine}) printed no JSON report with rows: ${text.slice(-1000)}`,
        );
      }
      const report = redactDeep(numberRows(found, round, carriedIds), this.host.rules);
      const usage = extractUsage(output.tail);
      const visit = state?.nodes[effect.node]?.visitId;
      await mkdir(reportsDir, { recursive: true });
      await writeFile(
        join(reportsDir, reviewReportName(effect.node, effect.attempt, effect.index, round)),
        `${JSON.stringify({ v: 1, round, ...(visit === undefined ? {} : { visit }), engine, tree, report, ...(usage === undefined ? {} : { usage }) }, null, 1)}\n`,
      );
      return { kind: "review", report, ...(usage === undefined ? {} : { usage }) };
    } catch (error) {
      return broken(`the reviewer could not run: ${errorText(error)}`);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  }

  /**
   * Wait for the jobs that record the patch of a run that has ended, but no longer than the deadline. Not
   * for anything else in `pending`: a server that is leaving has stopped that work, and work a late call
   * started meanwhile must not be waited for (nor left running by the exit that follows).
   */
  async settleEndJobs(deadline: number): Promise<void> {
    while (this.endJobs.size > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wake = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, left);
      });
      try {
        await Promise.race([...this.endJobs, wake]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** The nodes whose engine work is running in this process. */
  activeWork(): { node: string; attempt: number }[] {
    return this.loop.activeWork();
  }

  /**
   * Wait until the work running in this process has finished and its results are applied, but no
   * longer than `deadline` (ms since the epoch). `parked` says how many jobs are known to be stuck on
   * purpose (tests). With `node`, only the jobs that are the caller's (`WaitScope`), and the jobs that
   * record the end of the run, which are everyone's.
   */
  settle(
    parked: () => number = () => 0,
    deadline = Number.POSITIVE_INFINITY,
    node?: string,
    scope: WaitScope = "chain",
  ): Promise<void> {
    return this.loop.settle({
      parked,
      remaining: () => deadline - Date.now(),
      ...(node === undefined ? {} : { node }),
      scope,
    });
  }

  /**
   * Wait for the engine's work on this run to come to rest, but no longer than `ms`: the work this
   * process runs, and work another process owns (a session still going), watched in the state on
   * disk. With `node`, only the work that is the caller's (`WaitScope`).
   */
  waitForRest(ms: number, node?: string, scope: WaitScope = "chain"): Promise<void> {
    return this.loop.waitForRest(ms, node, scope);
  }

  /**
   * Stop all work in this process without reporting anything, as if the process had died. Returns
   * how many pieces of work were stopped, so a caller that is about to exit knows whether to give
   * them the moment they need to die (see `KILL_GRACE_MS`).
   */
  stop(): number {
    return this.loop.stop();
  }

  /** Be told of each result of work the run refused (it had moved on); a test keeps them. */
  onRefusedFollowUp(listener: (refused: RefusedFollowUp) => void): void {
    this.refusedListeners.push(listener);
  }

  // what callers do

  /** What the agent should do next. Throws `STATE_MODIFIED_EXTERNALLY` if the files were tampered with. */
  /** `only`: of the steps the answer lists, the one slug recorded as served (a worker's take). */
  async nextStep(options: NextStepRequest = {}, only?: string): Promise<NextStep> {
    await this.assertOurs();
    // Only a call of the agent through the MCP tools starts the copy of its log; looking at a run does not.
    if (options.serve !== undefined) this.watchAgentLog();
    const tick = await this.tick();
    if (!tick.ok && tick.error.code === "STATE_MODIFIED_EXTERNALLY") throw tick.error;
    // Under the lock: a note being written after the end of the run (the patch, the task) rewrites the
    // state, the journal and the seal one after the other, and a look in between is not a change.
    const seal = await this.host.store.withLock(this.runId, () => this.sealStatus());
    if (seal === "modified") {
      throw new KodelError(
        "STATE_MODIFIED_EXTERNALLY",
        `run ${this.runId} finished and was changed afterwards; look at what changed, then accept it with "kodel seal ${this.runId}"`,
      );
    }
    const state = await this.state();
    const pending = await this.pendingChange(state);
    const step = nextStep(
      await this.currentSpec(state),
      state,
      this.host.clock(),
      this.host.engine.registry ?? defaultRegistry(),
      {
        ...(await this.answerOptions(options, state)),
        ...(pending ? { pending: pending.info } : {}),
      },
    );
    // A worker is told only to report back (`forWorker`): what is for the person is the coordinator's.
    const worker = options.worker === true;
    if (!worker && "done" in step && step.run_status === "completed") {
      const where = await this.locationForDisplay();
      // Only a run with a worktree of its own has something to protect: the end tree is read from it,
      // and removing it now would lose the patch.
      if (where?.branch !== undefined) {
        step.tell_the_person = (await this.endPatchPending(state))
          ? "The changes of the run are still being recorded: do not remove the run's worktree or branch yet. This note goes away by itself once they are written; there is nothing to poll for."
          : doneHint(this.host.options.root, where.path, where.branch);
      }
      const link = state.taskKey === undefined ? undefined : await this.host.taskLink();
      if (state.taskKey !== undefined && link !== undefined) {
        // The source's `transition` says who moves the status: the engine and the agent only with `agent`.
        const transition =
          link.manualSources?.length && link.transitionOf
            ? await link.transitionOf(state.taskKey)
            : "agent";
        const ask = openTaskHint(
          state.taskKey,
          link.mode,
          transition,
          this.host.options.servedTools,
        );
        if (ask !== undefined) {
          step.tell_the_person = step.tell_the_person ? `${step.tell_the_person}\n\n${ask}` : ask;
        }
      }
    }
    await this.withQuestionTexts(step);
    if ("waiting" in step && step.waiting.reason === "gate") {
      const notes = reviewNotes(await this.host.store.readJournal(this.runId));
      if (notes.length > 0) {
        step.waiting.review_notes = notes;
        step.waiting.tell_the_person +=
          " Name the review notes (`review_notes`) too: findings the author rejected with the reason, and checks accepted after their last round.";
      }
      const comments = await this.gateResults(step.waiting.node_slug);
      if (comments) step.waiting.results = comments.csv;
      const found = await this.changesSinceStart();
      if (found.kind === "unavailable") {
        step.waiting.changes_unavailable = found.reason;
      } else if (found.kind === "changes" && Object.keys(found.files).length > 0) {
        const { shown, omitted } = capChanges(found.files);
        step.waiting.changes = shown;
        if (omitted > 0) step.waiting.changes_omitted = omitted;
      }
      // The note qualifies the list it stands by, so it is judged on the same window: the whole run.
      // As the person is shown it (`kodel gate`, the dialog): with no file changed yet it still stands,
      // since other branches may write while the person reads; no repository or no record has none.
      if (
        found.kind === "changes" &&
        (await this.otherBranchesMovedInRun(state, step.waiting.node_slug))
      ) {
        step.waiting.changes_note = SHARED_TREE_NOTE;
        if (!worker) step.waiting.tell_the_person += TELL_CHANGES_NOTE;
      }
      // The attachments are their own group, whatever could be told about the files.
      const attached = await this.gateAttachments(step.waiting.node_slug);
      if (attached.list.length > 0) {
        const fresh = new Set(attached.newSince);
        step.waiting.attachments = attached.list.slice(0, MAX_ATTACHMENTS_SHOWN).map((info) => ({
          ...attachmentAnswer(info),
          ...(fresh.has(info.name) ? { new: true } : {}),
        }));
        if (attached.list.length > MAX_ATTACHMENTS_SHOWN) {
          step.waiting.attachments_omitted = attached.list.length - MAX_ATTACHMENTS_SHOWN;
        }
        if (attached.fingerprint !== undefined) {
          step.waiting.attachments_fingerprint = attached.fingerprint;
        }
        if (!worker) step.waiting.tell_the_person += TELL_ATTACHMENTS;
      }
    }
    if (options.serve !== undefined && "node" in step) {
      // Every step handed out is recorded, each on its own: what a step says does not depend on its
      // siblings, so the record of one is the same whoever else is working the run.
      for (const handed of step.node.steps ?? [step.node]) {
        if (only !== undefined && handed.slug !== only) continue;
        // The directory is the run's (its `meta.json` has it), not the step's: an absolute path of
        // this machine is kept out of the record of what the agent was shown.
        const { workdir: _where, ...own } = servedPart(handed, step.node.pipeline_change);
        await this.recordServed(own, options.serve.caller, state);
      }
    }
    return step;
  }

  /**
   * A worker takes a step: the one named, or the next free one. The token is made here and only its
   * hash reaches the state and the journal; the machine decides under the run's lock whether the
   * step is free, so two workers taking at once get one claim between them.
   */
  async takeStep(input: {
    node?: string;
    token?: string;
    caller?: Caller;
    waitCommand?: string;
  }): Promise<TakeOutcome> {
    await this.assertOurs();
    const hints = await this.hints();
    const serve = { ...(input.caller === undefined ? {} : { caller: input.caller }) };
    const wait = input.waitCommand === undefined ? {} : { waitCommand: input.waitCommand };
    const token = input.token ?? randomBytes(16).toString("hex");
    const hash = hashSource(token);
    const claim = await this.loop.claim({
      ...(input.node === undefined ? {} : { node: input.node }),
      tokenHash: hash,
      ttlMs: hints.agents.claim_ttl_s * 1000,
      maxParallel: hints.agents.max_parallel,
    });
    // The caller is a worker: when there is nothing to take (the step was handed in by another
    // worker, the run finished or stopped) it is told so and to report back, never the coordinator's
    // advice to call pipeline_next_step.
    if (claim.status === "refused") throw claim.error;
    if (claim.status === "none") {
      return { status: "none", next: await this.nextStep({ serve, worker: true, ...wait }) };
    }
    if (claim.status !== "held") return claim;
    // Only the step taken is recorded as served to this caller, not the siblings the answer lists.
    const answer = await this.nextStep(
      { nodeSlug: claim.node, serve, worker: true, ...wait },
      claim.node,
    );
    if (!("node" in answer)) {
      // The step was taken and is gone already (a sibling died and ended the run, say): say what is.
      return { status: "none", next: answer };
    }
    return {
      status: claim.renewed ? "renewed" : "claimed",
      step: servedPart(answer.node, answer.node.pipeline_change),
      claim_token: token,
    };
  }

  /**
   * Keep what the agent is about to be shown (`served/`), once per answer and client, unless the run was
   * started with `history.prompts` off. It never changes what the agent is told: whatever goes wrong
   * here, the answer still goes out. The run machine numbers the file under the run's lock; the file is
   * written after the event was accepted, so no file is without an event.
   */
  private async recordServed(
    node: ServedNode,
    caller: Caller | undefined,
    state: RunState,
  ): Promise<void> {
    try {
      if (state.served === undefined) return;
      // The answer as it will be stored; the hash, the key and the file all come from this one value.
      const answer = this.host.store.redactAnswer(node) as unknown as Record<string, unknown>;
      const promptHash = promptHashOf(answer);
      const recordsExecutor = state.history?.executor.enabled === true;
      // The session counts only when the environment gives it: the hook index only knows which session
      // of the directory started last, which changes with the window the person looks at.
      const env = this.host.options.environment ?? process.env;
      const client = recordsExecutor ? clientOf(caller)?.value : undefined;
      const session = recordsExecutor ? cleanExecutorText(env[SESSION_ENV]) : undefined;
      await this.loop.serve(state, {
        node: node.slug,
        attempt: node.attempt,
        answer,
        promptHash,
        key: servedKeyOf(promptHash, client, session),
        ...(recordsExecutor
          ? { executor: async () => observeExecutor(caller, await this.executorContext(state)) }
          : {}),
      });
    } catch {
      // The answer is what the agent needs; a record that could not be made is not worth failing it.
    }
  }

  /** Where the time went and what was redone, from the run's own state and journal. */
  async report(): Promise<RunReport> {
    const journal = await this.host.store.readJournal(this.runId);
    const state = await this.state();
    const report = await this.withModelMarks(
      await this.withFindings(summarizeRun(state, journal)),
      state,
      journal,
    );
    // A run that did not record changes has no patch to measure, whatever file may be lying there.
    const started = journal.find((r) => r.event === "run_started");
    const changesOff =
      (started?.history as { changes?: { enabled?: boolean } } | undefined)?.changes?.enabled ===
      false;
    const patch = changesOff ? undefined : await this.host.store.readRunPatch(this.runId);
    const sized: RunReport = {
      ...report,
      task_size: patch === undefined ? { not_collected: true } : measurePatch(patch),
    };
    const where = await this.locationForDisplay();
    return where ? { ...sized, workdir: where.path } : sized;
  }

  /**
   * For each attempt of a step that asked for a model: the model asked for, read from the pipeline kept with the
   * run that was in force when the attempt began (a change of the pipeline in the middle of a run changes what a
   * later attempt asked for), against the models the usage record shows. A kept copy that cannot be read is said
   * once; the attempts it covers are not guessed.
   */
  private async withModelMarks(
    report: RunReport,
    state: RunState,
    journal: readonly JournalRecord[],
  ): Promise<RunReport> {
    const registry = this.host.engine.registry ?? defaultRegistry();
    const hashOf = new Map<string, string>();
    let hash: string | undefined;
    for (const record of journal) {
      if (record.event === "run_started" && typeof record.spec === "string") hash = record.spec;
      else if (record.event === "pipeline_accepted" && typeof record.to === "string")
        hash = record.to;
      else if (
        record.event === "node_entered" &&
        hash !== undefined &&
        typeof record.node === "string" &&
        typeof record.attempt === "number"
      ) {
        hashOf.set(`${record.node}:${record.attempt}`, hash);
      }
    }
    const specs = new Map<string, PipelineSpec | undefined>();
    for (const wanted of new Set(hashOf.values())) {
      specs.set(wanted, await this.specFor(wanted).catch(() => undefined));
    }
    const requested = new Map<string, string>();
    for (const [attempt, wanted] of hashOf) {
      const node = specs
        .get(wanted)
        ?.nodes.find((n) => n.slug === attempt.slice(0, attempt.lastIndexOf(":")));
      const model = node === undefined ? undefined : requestedModelOf(registry, node);
      if (model !== undefined) requested.set(attempt, model);
    }
    const marks = modelMarks({ state, journal, requested });
    const unreadable = [...specs.values()].some((spec) => spec === undefined);
    if (marks.length === 0 && !unreadable) return report;
    return { ...report, models: { marks, ...(unreadable ? { no_snapshot: true as const } : {}) } };
  }

  /** The findings of each attempt's reports counted by severity; the journal only knows how many rows. */
  private async withFindings(report: RunReport): Promise<RunReport> {
    const nodes = await Promise.all(
      report.nodes.map(async (node) => ({
        ...node,
        attempts: await Promise.all(
          node.attempts.map(async (attempt) => {
            if (!attempt.reports?.length) return attempt;
            const stored = await this.host.store
              .readReport(this.runId, node.node, attempt.attempt)
              .catch(() => undefined);
            if (!stored) return attempt;
            const findings: Record<string, number> = {};
            for (const row of stored.rows) {
              const severity = typeof row.severity === "string" ? row.severity : "other";
              findings[severity] = (findings[severity] ?? 0) + 1;
            }
            return { ...attempt, findings };
          }),
        ),
      })),
    );
    return { ...report, nodes };
  }

  /**
   * The files each gate and each agent hand-in of the run changed (`RunChangeWindows`), from the trees the run kept:
   * a gate from the gate before it (whose tree was kept) to where the run reached it, a hand-in from the hand-in
   * before it, whatever node it was, the run's start for the first. A hand-in whose base has no tree is unavailable,
   * never measured from an older one (as its patch is). Read-only; empty where the run kept no trees (no git).
   */
  async changeWindows(): Promise<RunChangeWindows> {
    const { store } = this.host;
    const [snapshots, journal] = await Promise.all([
      store.readSnapshots(this.runId),
      store.readJournal(this.runId),
    ]);
    const out: RunChangeWindows = { gates: [], attempts: [] };
    if (snapshots.run === undefined && snapshots["run!"] === undefined) return out;
    const snapshotter = await this.snapshotter();
    const between = async (from: string, to: string): Promise<FileStat[]> => {
      const key = `${from}..${to}`;
      const kept = numstatMemo.get(key);
      if (kept) return kept;
      const found = await snapshotter.numstat(from, to);
      if (numstatMemo.size >= NUMSTAT_MEMO_MAX) {
        const first = numstatMemo.keys().next().value;
        if (first !== undefined) numstatMemo.delete(first);
      }
      numstatMemo.set(key, found);
      return found;
    };
    const window = async (
      ref: StepRef,
      from: string | undefined,
      to: string | undefined,
      since: StepRef | undefined,
      missing: string,
    ): Promise<ChangeWindow> => {
      const base: ChangeWindow = { ...ref, ...(since ? { since } : {}) };
      if (!isTreeId(from) || !isTreeId(to)) return { ...base, unavailable: missing };
      try {
        return { ...base, files: await between(from, to) };
      } catch (error) {
        return {
          ...base,
          unavailable: scrubHome(describeError(error), this.host.options.storage),
        };
      }
    };
    const runTree = snapshots.run;
    let gateBase: { tree: string; ref?: StepRef } | undefined = isTreeId(runTree)
      ? { tree: runTree }
      : undefined;
    let handInBase: { tree?: string; ref?: StepRef } = isTreeId(runTree) ? { tree: runTree } : {};
    // A run that keeps no patches (`history.changes` off) keeps no tree at a hand-in: it has no attempt windows,
    // which is not the same as each one being unavailable.
    const handInTrees = journal.some((r) => r.event === "agent_completed" && isTreeId(r.tree));
    for (const r of journal) {
      if (typeof r.node !== "string" || typeof r.attempt !== "number") continue;
      const ref: StepRef = { node: r.node, attempt: r.attempt };
      if (r.event === "gate_waiting") {
        const tree = snapshots[`gate:${ref.node}:${ref.attempt}`];
        const why = snapshots[`gate:${ref.node}:${ref.attempt}!`];
        out.gates.push(
          await window(
            ref,
            gateBase?.tree,
            tree,
            gateBase?.ref,
            isTreeId(tree)
              ? "the files were not recorded when the run began"
              : `the files were not recorded when the run reached this step${why ? ` (${why})` : ""}`,
          ),
        );
        if (isTreeId(tree)) gateBase = { tree, ref };
      } else if (r.event === "agent_completed" && handInTrees) {
        const tree = isTreeId(r.tree) ? r.tree : undefined;
        const found = await window(
          ref,
          handInBase.tree,
          tree,
          handInBase.ref,
          tree === undefined
            ? "the files were not recorded at this hand-in"
            : "the files were not recorded at the hand-in before this one",
        );
        const note = typeof r.changes_note === "string" ? r.changes_note : undefined;
        out.attempts.push(note ? { ...found, note } : found);
        handInBase = { ...(tree === undefined ? {} : { tree }), ref };
      }
    }
    return out;
  }

  /** Files changed since the run started, with the lines changed, or why that cannot be told. */
  async changesSinceStart(): Promise<ChangeReport> {
    const snapshots = await this.host.store.readSnapshots(this.runId);
    const tree = snapshots.run;
    if (tree === undefined) {
      if (snapshots["run!"] === undefined) return { kind: "no_repo" };
      return {
        kind: "unavailable",
        reason: `the files were not recorded when the run began (${snapshots["run!"]})`,
      };
    }
    try {
      return { kind: "changes", files: await (await this.snapshotter()).changesSince(tree) };
    } catch (error) {
      return {
        kind: "unavailable",
        reason: scrubHome(describeError(error), this.host.options.storage),
      };
    }
  }

  /**
   * In the host that starts sessions: issue the start of an engine step that waits without a record
   * (a person's command entered it), and join a session whose waiter is gone. Never a second start:
   * the machine refuses one while a record is open, and a join only reads.
   */
  private async engineTick(): Promise<void> {
    if (this.host.engine.engineSteps?.start !== true) return;
    const state = await this.state().catch(() => undefined);
    if (state === undefined || (state.status !== "running" && state.status !== "paused")) return;
    const spec = await this.currentSpec(state).catch(() => undefined);
    if (spec === undefined) return;
    const registry = this.host.engine.registry ?? defaultRegistry();
    for (const visit of state.active) {
      if (!isSessionVisit(spec, visit, registry)) continue;
      if (this.loop.runsSession(visit.node, visit.attempt)) continue;
      const record = state.engineSession;
      const step = { node: visit.node, attempt: visit.attempt };
      if (record === undefined) {
        await this.apply({ type: "engine_start_pending", ...step });
        continue;
      }
      if (record.node !== visit.node || record.attempt !== visit.attempt) continue;
      const retry = this.retryStarts.get(`${visit.node}#${visit.attempt}#session`);
      if (retry !== undefined && record.id === undefined && visit.owner === this.host.ownerId) {
        // This process issued the start and its job could not read the state: it is issued again,
        // and `start()` is still called only under the lock after the record is read once more.
        this.loop.spawnSession(retry);
        continue;
      }
      const owner = visit.owner;
      if (owner === undefined || owner === this.host.ownerId || !this.host.isOwnerAlive(owner)) {
        await this.apply({ type: "engine_session_joined", ...step, owner: this.host.ownerId });
      }
    }
  }

  /**
   * What a person is told when this process stops waiting for engine sessions (a server that leaves, a
   * cancel): the sessions go on, and only `kodel agent stop` ends one. `undefined` when there is none.
   */
  sessionsNote(): string | undefined {
    // Only a session with an id was started: a start that never got that far has nothing to stop.
    const started = [...this.waitedSessions.values()].filter(
      (s): s is typeof s & { id: string } => s.id !== undefined,
    );
    if (started.length === 0) return undefined;
    const named = started.map((s) => `${s.id} (step "${s.node}" #${s.attempt})`);
    return `run ${this.runId}: the engine session${named.length > 1 ? "s" : ""} ${named.join(", ")} may still run on its own; stop it with ${started.map((s) => `kodel agent stop ${s.id}`).join(", ")}`;
  }

  /** Restart stale or orphaned engine work; with `node`, only the work that is the caller's (`WaitScope`). */
  tick(node?: string, scope: WaitScope = "chain"): Promise<Decision> {
    return this.loop.tick(node, scope);
  }

  async completeStep(
    node: string,
    attempt: number,
    summary?: string,
    outcome?: string,
    caller?: Caller,
    claimToken?: string,
    rounds?: StepRounds,
  ) {
    await this.assertOurs();
    // A change of the pipeline that waits for a person is met here: what the step is judged by may be
    // about to change, so it is not judged yet. The agent is told to wait for the person.
    const held = await this.pendingChange();
    if (held?.info.blocking) {
      return {
        ok: true,
        state: await this.state(),
        effects: [],
        journal: [],
        noop: true,
      } satisfies Decision;
    }
    this.watchAgentLog();
    // The agent's log up to its last closed response, copied before the step is judged: once the last step is
    // completed the run ends, and nothing is written to a run that has ended.
    // The count of usage runs under the same lock, right after the copy; it has a switch of its own.
    const run = this.agentLogRun();
    let counted = false;
    const copied = await this.host.agentLog
      .capture(run, {
        why: "step",
        waitMs: this.host.agentLogStepWaitMs,
        step: { node, attempt },
        also: async (lock) => {
          counted = true;
          // The count is told by itself: a failure of it is not a failure of the copy it runs after.
          await this.host.usage.capture(run, { node, attempt }, lock).catch(async () => {
            await this.apply({ type: "usage_failed", reason: "unreadable" }).catch(() => undefined);
          });
          // The record of tool calls follows, under the same lock, with a switch and a budget of its own; a failure of
          // the count before it does not stop it, and a failure of it is not a failure of either.
          await this.host.toolCalls.capture(run, { node, attempt }, lock).catch(async () => {
            await this.apply({ type: "tool_calls_failed", reason: "unreadable" }).catch(
              () => undefined,
            );
          });
        },
      })
      .catch(() => undefined);
    // A pass given up may have started the count; what it read is not known to have been recorded.
    const stalled = copied?.failures.includes("stalled") === true;
    if (!counted || stalled) {
      // Said once: what the pass would have read is read by the next one, the cursor did not move. A step the copy
      // had nothing to do with (the run is over, or it is not at an agent step) has nothing to say either.
      // The lock was busy or lost before the count could run: nothing was read, so it is `busy`. A copy that throws no longer stops the count (it runs after the copy under the same lock, and the copy tells its own failure).
      // With the copy switched off (`disabled`) the count still runs under the lock, so not running it means the lock
      // was lost: that is `busy` too. Only a run that is over or not at an agent step has nothing to say.
      const reason =
        copied?.skipped === "not_running" || copied?.skipped === "no_step" ? undefined : "busy";
      if (reason !== undefined) {
        await this.apply({ type: "usage_failed", reason }).catch(() => undefined);
        await this.apply({ type: "tool_calls_failed", reason }).catch(() => undefined);
      }
    }
    // A step a worker handed in (it carries a claim token): the models of the worker's own log for this step, so
    // that a fork's branches are not told apart by the pooled use of the session (T-43). Outside the lock, with
    // a wait of its own; nothing is read when usage is off.
    const workerModels =
      claimToken === undefined || !(await this.asksForModel(node))
        ? undefined
        : await this.host.usage.workerModels(run, { node, attempt }).catch(() => undefined);
    const executor = await this.executorNow(caller);
    // HEAD of the run's own directory: the root may be somewhere else entirely.
    const head = await this.cwd()
      .then(readHead)
      .catch(() => undefined);
    // Before the checks start: what a check writes belongs to no node's patch.
    const recorded = await this.recordHandIn(node, attempt);
    const mine = recorded.changes?.ref;
    const dropPatch = async () => {
      if (mine === undefined) return;
      // `apply` may throw after it has written the journal (a snapshot for a check, the seal): then the
      // record points to the file, and the file stays.
      const journal = await this.host.store.readJournal(this.runId).catch(() => undefined);
      const kept = journal?.some((r) => (r.changes as { ref?: string } | undefined)?.ref === mine);
      if (!kept) await this.host.store.deleteChanges(this.runId, mine);
    };
    let decision: Decision;
    try {
      decision = await this.apply({
        type: "agent_completed",
        node,
        attempt,
        ...(head === undefined ? {} : { head }),
        ...(summary === undefined ? {} : { summary }),
        ...(outcome === undefined ? {} : { outcome }),
        // Only the hash travels: the token itself is the worker's and is written nowhere.
        ...(claimToken === undefined ? {} : { claimToken: hashSource(claimToken) }),
        ...(workerModels === undefined ? {} : { workerModels }),
        ...(executor === undefined ? {} : executor),
        ...(recorded.changes === undefined ? {} : { changes: recorded.changes }),
        ...(recorded.changesError === undefined ? {} : { changesError: recorded.changesError }),
        ...(recorded.tree === undefined ? {} : { tree: recorded.tree }),
        ...(recorded.changesNote === undefined ? {} : { changesNote: recorded.changesNote }),
        ...(rounds?.recheck === undefined ? {} : { recheck: rounds.recheck }),
        ...(rounds?.replies === undefined ? {} : { replies: rounds.replies }),
      });
    } catch (error) {
      // A file no event points to is of no use to anyone.
      await dropPatch();
      throw error;
    }
    if (!decision.ok || decision.noop) await dropPatch();
    if (!decision.ok) {
      await this.recordRefusal("complete_step", node, attempt, decision.error);
    }
    return decision;
  }

  /** Start the timer that copies the agent's log, if this process has timers and the run asked for one. */
  watchAgentLog(): void {
    void this.host.options.agentLogTickers?.ensure(this.agentLogRun());
  }

  /** This run as the copy of the agent's log sees it. */
  agentLogRun(): AgentLogRun {
    return {
      runId: this.runId,
      state: () => this.state(),
      apply: (event) => this.apply(event),
      workdir: async () => {
        const where = await this.location().catch(() => undefined);
        if (where === undefined) return undefined;
        return this.inProject(where.path).catch(() => where.path);
      },
      journal: () => this.host.store.readJournal(this.runId),
    };
  }

  /**
   * Who is completing the step, and this engine's version, unless the run was started with
   * `history.executor` off. A state that cannot be read here is left to `apply` to refuse.
   */
  private async executorNow(
    caller: Caller | undefined,
  ): Promise<{ executor: ExecutorRecord; engineVersion: string } | undefined> {
    try {
      const state = await this.state();
      if (state.history?.executor.enabled !== true) return undefined;
      return {
        executor: await observeExecutor(caller, await this.executorContext(state)),
        engineVersion: (this.host.options.build ?? UNKNOWN_BUILD).version,
      };
    } catch {
      return undefined;
    }
  }

  /** Where who is acting is looked for: the run's directory first, then the project root. */
  private async executorContext(state: RunState): Promise<ExecutorContext> {
    const options = this.host.options;
    return {
      root: options.root,
      dirs: [
        ...(state.workdir === undefined ? [] : [await this.inProject(state.workdir)]),
        options.root,
      ],
      rules: this.host.rules,
      ...(options.environment === undefined ? {} : { env: options.environment }),
      withRole: capabilitiesOf(state.v).executorRole,
    };
  }

  /**
   * Journal that a call of the agent was refused, so that what was tried can be looked at later. It
   * is left out when the files are not as kodel left them (writing would fail again, or paper over
   * it), when the lock cannot be had, and for a run that has finished (its seal must stay true); and
   * a failure to write it down never replaces the refusal itself.
   */
  private recordRefusal(
    about: string,
    node: string | undefined,
    attempt: number | undefined,
    error: { code: string; message: string },
  ): Promise<void> {
    return this.loop.recordRefusal(about, node, attempt, error);
  }

  /** What an attempt reported as results (a review's findings, a person's comments); read-only. */
  resultsOf(node: string, attempt: number): Promise<ResultReport | undefined> {
    return this.host.store.readReport(this.runId, node, attempt);
  }

  /**
   * The comments recorded at a human step while the person talked to the agent, as CSV, or
   * nothing when the step takes none or none were made.
   */
  gateResults(node: string): Promise<{ csv: string; count: number } | undefined> {
    return this.loop.gateComments(node);
  }

  /**
   * A rejection without a reason of its own carries the comments recorded at the step, so the step
   * it returns to sees them; with both, the person's reason comes first. An approval of a step with
   * comments says what becomes of them (`comments`): `carry` hands them to every step the approval
   * leads into, `drop` leaves them behind; without it the approval is refused
   * (`GATE_COMMENTS_UNDECIDED`), so no caller drops or carries them unasked.
   */
  async decideHuman(
    node: string,
    decision: "approved" | "rejected",
    reason?: string,
    byAgent?: AgentDecision,
    /**
     * What the person was shown of the attachments (`attachmentsFingerprint`, `undefined` for none).
     * Given, it is compared under the run's lock with what the journal holds: a version written since
     * refuses the decision, so nothing is approved unseen between the caller's look and the write.
     */
    seen?: { attachments: string | undefined },
    /** The person decided over the node's local socket; the journal says so (formats that can hold it). */
    source?: DecidedVia,
    /** What an approval does with the comments recorded at the step; needed when there are some. */
    comments?: "carry" | "drop",
    /** The commit the person was shown (40 hex digits); an approval keeps it for a `merge` that names the gate. */
    head?: string,
  ): Promise<Decision> {
    return this.loop.decideGate({
      node,
      decision,
      ...(reason === undefined ? {} : { reason }),
      ...(byAgent === undefined ? {} : { byAgent }),
      ...(source === undefined ? {} : { source }),
      ...(comments === undefined ? {} : { comments }),
      ...(head === undefined ? {} : { head }),
      // What the person was shown of the attachments: a version written since refuses the decision,
      // so nothing is approved unseen between the caller's look and the write.
      guard: async () => {
        if (seen !== undefined && (await this.attachmentsFingerprint()) !== seen.attachments) {
          return new KodelError(
            "INVALID_ARGUMENTS",
            "an attachment was written while you were reading; look again",
          );
        }
        // An approval is of the commit the person saw (TASK-WS): one that moved between the look and this write (a
        // run or a session sharing the workspace committed) is refused here, under the run's lock, not approved unseen.
        if (decision === "approved" && head !== undefined) {
          // A commit that cannot be read now (git fails, the worktree is gone) is not the one the person saw.
          const now = await this.head().catch((error: unknown) =>
            error instanceof Error ? error : new Error(String(error)),
          );
          if (now === undefined || now instanceof Error) {
            return new KodelError(
              "INVALID_ARGUMENTS",
              `the run's commit cannot be read now (you saw ${head.slice(0, 12)})${now instanceof Error ? `: ${scrubHome(now.message, this.host.options.storage)}` : ""}; look again`,
            );
          }
          if (now !== head) {
            return new KodelError(
              "INVALID_ARGUMENTS",
              `the run's commit moved since you looked (you saw ${head.slice(0, 12)}, it is now at ${now.slice(0, 12)}): look again`,
            );
          }
        }
        return undefined;
      },
    });
  }

  /**
   * Take the run to the newest stored format (`kodel migrate`, a person's command). One way: the
   * older kodel will not read the run afterwards. Refused for a run that is over, a run whose state
   * this machine does not vouch for (modified, or never recorded here), a run with no kept
   * pipeline, and a run with a change of its pipeline waiting; the engine refuses it while an engine
   * answers for a step. A run already in the newest format changes nothing, except that the mark of
   * an upgrade whose journal line was lost is written.
   */
  async migrate(): Promise<
    | { status: "migrated"; from: RecordVersion; to: RecordVersion }
    | { status: "marked"; to: RecordVersion }
    | { status: "already_current"; to: RecordVersion }
  > {
    await this.assertOurs();
    const to = CURRENT_RECORD_VERSION;
    const state = await this.state();
    if (state.status !== "running" && state.status !== "paused") {
      throw new KodelError(
        "NODE_NOT_RUNNING",
        `run ${this.runId} is ${state.status}; only a run that is going is upgraded, and a finished one is read as it is`,
      );
    }
    const meta = await this.host.store.readMeta(this.runId);
    const kept =
      meta?.v === META_VERSION
        ? await this.host.store.readSpec(this.runId, state.specHash)
        : undefined;
    if (kept === undefined || hashSource(kept) !== state.specHash) {
      throw new KodelError(
        "UNSUPPORTED_FORMAT",
        `run ${this.runId} has no kept pipeline (it was written before pipelines were kept in versions, or its copy is missing): no kodel can continue it, so there is nothing to upgrade`,
      );
    }
    const integrity = await this.integrityStatus();
    if (integrity === "modified") {
      throw new KodelError(
        "STATE_MODIFIED_EXTERNALLY",
        `the state of run ${this.runId} is not what kodel last wrote; it was changed outside kodel, and an upgrade would make that state the run's (look at it, and accept it with kodel ack first)`,
      );
    }
    if (integrity === "unknown") {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `this machine has never recorded the state of run ${this.runId}, so it cannot tell whether it was changed; continue the run once here (a decision at its gate, or a step), then upgrade it`,
      );
    }
    if (state.v >= to) {
      const journal = await this.journal();
      const oldest = journal.reduce<RecordVersion>((v, r) => (r.v < v ? r.v : v), state.v);
      const marked = journal.some((r) => r.event === "run_migrated");
      if (oldest >= to || marked) return { status: "already_current", to };
      const decision = await this.apply({ type: "run_migrated", from: oldest });
      if (!decision.ok) throw decision.error;
      return { status: "marked", to };
    }
    if (await this.pendingChange()) {
      throw new KodelError(
        "PIPELINE_CHANGE_REFUSED",
        `a change of the pipeline of run ${this.runId} waits for you; accept it or drop it first (kodel pipeline changes show ${this.runId})`,
      );
    }
    const decision = await this.apply({ type: "run_migrated" });
    if (!decision.ok) throw decision.error;
    return { status: "migrated", from: state.v, to };
  }

  /** `node`: which paused branch to carry on, when more than one is paused. */
  async resume(node?: string, source?: DecidedVia): Promise<Decision & { warning?: string }> {
    await this.assertOurs();
    const state = await this.state();
    const record = state.engineSession;
    const pause =
      node === undefined && state.pauses.length === 1
        ? state.pauses[0]
        : state.pauses.find((p) => p.node === node);
    if (record === undefined || pause === undefined || pause.node !== record.node) {
      return this.apply({
        type: "resume",
        ...(node === undefined ? {} : { node }),
        ...(source === undefined ? {} : { source }),
      });
    }
    // The pause is over an engine step whose outcome is unknown. The person's resume is the
    // confirmation, once the session is looked up: one that still runs is stopped first.
    const found = await this.lookUpSession(record);
    if (found.kind === "cannot") {
      // Fail closed: a kodel that cannot look sessions up does not take a resume as the proof.
      return {
        ok: false,
        error: new KodelError(
          "INVALID_ARGUMENTS",
          `the outcome of "${record.node}" is unknown and this kodel cannot look its session ${record.id ?? record.name} up (it does not run engine steps); resume the run with a kodel that does`,
        ),
      };
    }
    if (found.kind === "running") {
      return {
        ok: false,
        error: new KodelError(
          "INVALID_ARGUMENTS",
          `the session ${found.handle} of "${record.node}" still runs; stop it first: kodel agent stop ${found.handle}`,
        ),
      };
    }
    const decision = await this.apply({
      type: "resume",
      ...(node === undefined ? {} : { node }),
      engineSession: "cleared",
      ...(source === undefined ? {} : { source }),
    });
    return found.kind === "unreadable" && decision.ok
      ? { ...decision, warning: found.warning }
      : decision;
  }

  /**
   * Marks the run to stop after its current step: a person's `kodel run stop`, the node's API for a
   * person, and the host itself before a move of the project or a change of executor (`reason`). No
   * agent's tool comes here. The agent that completes a step from now on is told to stop, and the run
   * holds with a `stop` pause until `resume`. A run already marked answers as it is (`noop`).
   */
  async stopAfterStep(options: { reason?: string; source?: DecidedVia } = {}): Promise<Decision> {
    await this.assertOurs();
    return this.apply({
      type: "stop_after_step",
      ...(options.reason === undefined ? {} : { reason: options.reason }),
      ...(options.source === undefined ? {} : { source: options.source }),
    });
  }

  /**
   * Ties this run, made without a task, to one afterwards (TS5): a person's `kodel run link` and the node's API, or
   * the agent that works the run (`task_link_run`, `by: "agent"`). The key is looked up first and recorded as the
   * tracker resolved it; then the task gets the run (`add_run`) and a comment, and a run that still goes moves it to
   * `progress`. What the tracker could not do is a warning and a `task_note`, never a reason to undo the link.
   * Throws `TASKS_DISABLED` where no tracker is open.
   */
  async linkTask(
    typed: string,
    options: { by: "person" | "agent"; source?: DecidedVia },
  ): Promise<{ decision: Decision; key?: string; warning?: string }> {
    await this.assertOurs();
    const link = await this.host.taskLink();
    if (!link) {
      throw new KodelError(
        "TASKS_DISABLED",
        "tasks cannot be read here, so no run is linked to one",
      );
    }
    const key = await link.resolve(typed);
    const decision = await this.apply({
      type: "task_linked",
      task: key,
      by: options.by,
      ...(options.source === undefined ? {} : { source: options.source }),
    });
    if (!decision.ok || decision.noop) return { decision, key };
    const live = decision.state.status === "running" || decision.state.status === "paused";
    const done = await link.attach(key, this.runId, live);
    await this.apply({
      type: "task_note",
      what: done.failed ? "failed" : "linked",
      task: key,
      ...(done.note === undefined ? {} : { note: done.note }),
    }).catch(() => undefined);
    return { decision, key, ...(done.note === undefined ? {} : { warning: done.note }) };
  }

  /** Where the session of an open record stands, for a person's resume. */
  private async lookUpSession(record: {
    id?: string;
    name: string;
  }): Promise<
    | { kind: "running"; handle: string }
    | { kind: "over" }
    | { kind: "unreadable"; warning: string }
    | { kind: "cannot" }
  > {
    const handle = record.id ?? record.name;
    const warn = (why: string) => ({
      kind: "unreadable" as const,
      warning: `the session ${handle} ${why}; the step runs again on resume. Look at it with kodel agent ls, and stop it if it still runs: kodel agent stop ${handle}`,
    });
    const adapter = this.host.engineAdapter();
    if (adapter === undefined) return { kind: "cannot" };
    const judge = (status: SessionStatus) =>
      status.state === "starting" || status.state === "running" || status.childAlive === true
        ? { kind: "running" as const, handle }
        : { kind: "over" as const };
    if (record.id !== undefined) {
      try {
        return judge(await adapter.status(record.id));
      } catch (error) {
        // Not found here is not "ended": a session started from another checkout, or under another
        // state base, is not seen from this one.
        if (error instanceof SessionError && error.code === "NOT_FOUND") {
          return warn(
            "is not found here (it may have ended and been removed, or it was started from another checkout or under another state base)",
          );
        }
        if (error instanceof SessionError && error.code === "IDENTITY_UNKNOWN") {
          return warn("belongs to another machine (FOREIGN)");
        }
        if (error instanceof SessionError && error.code === "NEWER_FORMAT") {
          return warn("was written by a newer kodel (NEWER_FORMAT; upgrade kodel)");
        }
        return warn("cannot be read");
      }
    }
    let entries: Awaited<ReturnType<SessionAdapter["list"]>>;
    try {
      entries = await adapter.list();
    } catch {
      return warn("cannot be listed");
    }
    const mine = entries.find((e) => e.name === foldSessionName(record.name));
    if (mine === undefined) {
      return entries.some((e) => e.problem !== undefined)
        ? warn("is not listed, and some session records cannot be read")
        : warn(
            "is not listed here (its start may never have happened, or it was started from another checkout or under another state base)",
          );
    }
    if (mine.problem !== undefined) return warn(`cannot be judged (${mine.problem})`);
    return judge(mine.status);
  }

  /**
   * Ends the run as `canceled` (NE3N). A run that is already canceled answers as it is, with nothing
   * written (`noop`); one that ended otherwise is refused with `RUN_FINISHED`, looked at under the
   * run's lock so that a run that ends meanwhile is not reported as canceled. A run whose state or
   * kept pipeline cannot be trusted is refused with that reason, not thrown at the caller.
   */
  async cancel(
    options: { reason?: string; byAgent?: AgentDecision; source?: DecidedVia } = {},
  ): Promise<Decision & { warning?: string }> {
    const finishedOtherwise = async (): Promise<KodelError | undefined> => {
      const state = await this.host.store.readState(this.runId).catch(() => undefined);
      // A host made without the pipeline's text keeps no copy of it (tests, embedders): nothing to look at.
      if (
        (state?.status === "running" || state?.status === "paused") &&
        this.host.options.source !== undefined
      ) {
        // The pipeline this object was opened with is held in memory: the kept copy is looked at
        // again, as every open of the run does, so a copy changed or removed since is not ended over.
        const kept = await this.host.store.readSpec(this.runId, state.specHash);
        if (kept === undefined || hashSource(kept) !== state.specHash) {
          return new KodelError(
            "STATE_MODIFIED_EXTERNALLY",
            `the pipeline of run ${this.runId} is not the one it is pinned to (its kept copy was changed or is missing); restore it before canceling the run`,
          );
        }
        return undefined;
      }
      if (state?.status !== "completed" && state?.status !== "failed") return undefined;
      return new KodelError(
        "RUN_FINISHED",
        `run ${this.runId} has already ${state.status === "completed" ? "completed" : "failed"}; a finished run cannot be canceled`,
      );
    };
    let decision: Decision;
    try {
      decision = await this.apply(
        {
          type: "cancel",
          ...(options.reason === undefined ? {} : { reason: options.reason }),
          ...(options.byAgent === undefined ? {} : { byAgent: options.byAgent }),
          ...(options.source === undefined ? {} : { source: options.source }),
        },
        { guard: finishedOtherwise },
      );
    } catch (error) {
      if (error instanceof KodelError) return { ok: false, error };
      throw error;
    }
    // The run is over, so a command still going in this process has nothing left to report to.
    if (decision.ok) this.stop();
    // A cancel ends the run, not its engine session: the person is told which one runs on.
    const open = decision.ok ? decision.state.engineSession : undefined;
    if (!decision.ok || open === undefined) return decision;
    if (open.id === undefined) {
      return {
        ...decision,
        warning: `the engine session of step "${open.node}" was not recorded as started (no id); if kodel agent ls lists ${open.name}, stop it with kodel agent stop`,
      };
    }
    return {
      ...decision,
      warning: `the engine session ${open.id} of step "${open.node}" may still run on its own; stop it with kodel agent stop ${open.id}`,
    };
  }

  // attachments (T-45)

  /** Every version the run's journal holds, oldest first. */
  async attachmentRecords(): Promise<AttachmentRecord[]> {
    return attachmentRecords(await this.host.store.readJournal(this.runId));
  }

  /** What a gate decision is held against (`attachmentsFingerprint`); `undefined` without attachments. */
  async attachmentsFingerprint(): Promise<string | undefined> {
    return attachmentsFingerprint(await this.attachmentRecords());
  }

  /**
   * What a gate shows of the attachments: the latest version of each name, the names with a version
   * written since the run stopped at `node`, and the fingerprint an approval is held against. One read
   * of the journal, so the list and the fingerprint are of the same moment.
   */
  async gateAttachments(node: string): Promise<GateAttachments> {
    const journal = await this.host.store.readJournal(this.runId);
    const records = attachmentRecords(journal);
    let stopped = 0;
    for (const record of journal) {
      if (record.event === "gate_waiting" && record.node === node) stopped = record.seq;
    }
    const latest = latestAttachments(records);
    return {
      list: await Promise.all(latest.map((record) => this.attachmentInfo(record))),
      fingerprint: attachmentsFingerprint(records),
      newSince: latest.filter((record) => record.seq > stopped).map((record) => record.name),
    };
  }

  private async attachmentInfo(record: AttachmentRecord): Promise<AttachmentInfo> {
    const file = await this.host.store.readAttachmentFile(this.runId, record);
    return attachmentInfoOf(record, file.state);
  }

  /** The latest version of each name; with `name`, every version of it, oldest first. */
  async listAttachments(input: { name?: string } = {}): Promise<AttachmentInfo[]> {
    const records = await this.attachmentRecords();
    const listed =
      input.name === undefined
        ? latestAttachments(records)
        : attachmentHistory(records, input.name);
    return Promise.all(listed.map((record) => this.attachmentInfo(record)));
  }

  /**
   * One version, held against its record: the journal says what exists, never the folder. `path` is
   * for a person's own terminal and the TUI only; no tool returns it.
   */
  async readAttachment(input: {
    name: string;
    version?: number;
  }): Promise<AttachmentContent & { path?: string }> {
    const history = attachmentHistory(await this.attachmentRecords(), input.name);
    const record =
      input.version === undefined
        ? history.at(-1)
        : history.find((r) => r.version === input.version);
    if (record === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        history.length === 0
          ? `run ${this.runId} has no attachment "${String(input.name).slice(0, 64)}"`
          : `attachment "${input.name}" has no version ${input.version} (it has ${history.length})`,
      );
    }
    const file = await this.host.store.readAttachmentFile(this.runId, record);
    const attachment = attachmentInfoOf(record, file.state);
    if (file.state !== "ok") return { attachment };
    if (record.type !== "text") return { attachment, path: file.path };
    const content = decodeText(file.bytes);
    // A stored text that does not decode was not written by kodel as text.
    if (content === undefined) return { attachment: attachmentInfoOf(record, "changed") };
    return { attachment, content, path: file.path };
  }

  /** What a command of the run printed, by the `output.ref` of its journal record; stored redacted. */
  async keptOutput(ref: string): Promise<string | undefined> {
    return this.host.store.readArtifact(this.runId, ref);
  }

  /**
   * A text version as the diff from the version before it (the whole text for a first version, or when
   * the one before does not verify). `undefined` for an image, a version that is not there, and one
   * whose stored file does not verify. Read-only; the texts are stored redacted already.
   */
  async attachmentDiff(
    name: string,
    version?: number,
    options: { full?: boolean; since?: { node: string; attempt: number } } = {},
  ): Promise<{ text: string; truncated: boolean } | undefined> {
    const journal = await this.host.store.readJournal(this.runId);
    const history = attachmentHistory(attachmentRecords(journal), name);
    const at =
      version === undefined ? history.length - 1 : history.findIndex((r) => r.version === version);
    const record = history[at];
    if (record === undefined || record.type !== "text") return undefined;
    // From the version the person was shown when the run reached the gate `since`, not from the version before:
    // what changed since they looked there, whichever steps wrote it.
    let base = history[at - 1];
    if (options.since) {
      const { node, attempt } = options.since;
      const reached = journal.find(
        (r) => r.event === "gate_waiting" && r.node === node && r.attempt === attempt,
      );
      // A visit the journal does not have: the version before, rather than nothing to read.
      if (reached !== undefined)
        base = history.slice(0, at + 1).findLast((r) => r.seq < reached.seq);
    }
    const verified = async (of: AttachmentRecord | undefined): Promise<string | undefined> => {
      if (of === undefined || of.type !== "text") return undefined;
      const file = await this.host.store.readAttachmentFile(this.runId, of);
      return file.state === "ok" ? decodeText(file.bytes) : undefined;
    };
    const now = await verified(record);
    if (now === undefined) return undefined;
    const git = this.host.options.attachmentHooks?.git;
    return diffTexts(await verified(base), now, {
      name,
      ...(git === undefined ? {} : { git }),
      ...(options.full ? { context: FULL_CONTEXT } : {}),
    });
  }

  /**
   * Keep a version of an attachment for an open agent step. The type is found from the bytes, text is
   * redacted before it is hashed and stored, and the whole write (the look at the journal, the limits,
   * the file, the event) is under the run's lock. Throws `KodelError` for a refusal; nothing is left of
   * a refused write.
   */
  async writeAttachment(input: AttachmentWriteInput): Promise<AttachmentWritten> {
    await this.assertOurs();
    try {
      return await this.keepAttachment(input);
    } catch (error) {
      if (error instanceof KodelError) {
        await this.recordRefusal("attachment_write", input.node, input.attempt, error);
      }
      throw error;
    }
  }

  private async keepAttachment(input: AttachmentWriteInput): Promise<AttachmentWritten> {
    const { store, rules, clock } = this.host;
    const hooks = this.host.options.attachmentHooks;
    const refuse = (message: string) => new KodelError("INVALID_ARGUMENTS", message);
    const problem = attachmentNameProblem(input.name);
    if (problem !== undefined) throw refuse(`"${String(input.name).slice(0, 64)}": ${problem}`);
    const { name } = input;
    // The name goes into the journal and into a file name: it is not a place for a secret.
    if (redactText(name, rules) !== name) {
      throw refuse("the name looks like a secret to the project's redaction rules; choose another");
    }
    const type = attachmentTypeOfName(name);
    if (type === undefined) throw refuse(`"${name}" has no type`);
    if ((input.content === undefined) === (input.path === undefined)) {
      throw refuse("give exactly one of `content` and `path`");
    }
    // Before any file is read or written: a format with no place for the event, a step that is not open.
    const before = await this.state();
    if (!capabilitiesOf(before.v).attachments) {
      throw cannotHoldError(before.v, "an attachment", this.runId);
    }
    const cap = type === "text" ? ATTACHMENT_LIMITS.textBytes : ATTACHMENT_LIMITS.imageBytes;
    let raw: Uint8Array;
    if (input.content !== undefined) {
      if (type !== "text") {
        throw refuse(
          "an image is given by `path` (a file in the run's working directory), not by `content`",
        );
      }
      raw = Buffer.from(input.content, "utf8");
      if (raw.length > cap) {
        throw refuse(
          `a text attachment is at most ${cap} bytes a version (this one is ${raw.length})`,
        );
      }
    } else {
      raw = await readWorkdirFile(await this.cwd(), input.path as string, cap, hooks);
    }
    const mismatch = typeProblem(type, raw);
    if (mismatch !== undefined) throw refuse(mismatch);
    let stored = raw;
    let lines: number | undefined;
    let redacted = false;
    if (type === "text") {
      const given = decodeText(raw) ?? "";
      const text = store.attachmentText(given);
      redacted = text !== given;
      stored = Buffer.from(text, "utf8");
      lines = countLines(text);
    }
    const sha = createHash("sha256").update(stored).digest("hex");
    const event = (version: number, ref: string): RunEvent => ({
      type: "attachment_written",
      node: input.node,
      attempt: input.attempt,
      name,
      version,
      ref,
      fileType: type,
      bytes: stored.length,
      ...(lines === undefined ? {} : { lines }),
      sha256: sha,
      scanned: type === "text",
      ...(redacted ? { redacted: true } : {}),
      ...(input.claimToken === undefined ? {} : { claimToken: hashSource(input.claimToken) }),
    });
    const step = this.loop.serial(async (): Promise<AttachmentWritten> => {
      const journal = await store.readJournal(this.runId);
      const records = attachmentRecords(journal);
      const history = attachmentHistory(records, name);
      const version = (history.at(-1)?.version ?? 0) + 1;
      // The step and the format, decided on the state as it is under the lock, before any file:
      // `decide` is pure, and nothing is written for a refusal.
      const state = await this.state();
      const dry = decide(
        await this.specFor(state.specHash),
        state,
        event(version, attachmentRef(sha, name)),
        clock(),
        await this.host.engineFor(),
      );
      if (!dry.ok) throw dry.error;
      await store.sweepAttachments(this.runId);
      // The file a verified record of these bytes already points to is used again.
      let reuse: AttachmentRecord | undefined;
      for (const record of records) {
        if (record.name !== name || record.sha256 !== sha || record.ref === reuse?.ref) continue;
        if ((await store.readAttachmentFile(this.runId, record)).state === "ok") reuse = record;
      }
      // The same bytes again are nothing new only inside one visit of one step: a step entered
      // again, another step, and a rewrite after the file was changed outside kodel get a record.
      // Nor is a write nothing new when it stands otherwise to the step's claim than the latest
      // record does: a version written across the claim does not count for the check, and the
      // holder's write of the same bytes with its token must get a record that does.
      const live = liveClaim(state.nodes[input.node], clock());
      const claim =
        live === undefined
          ? "none"
          : input.claimToken !== undefined && live.tokenHash === hashSource(input.claimToken)
            ? "matched"
            : "foreign";
      const latest = history.at(-1);
      if (
        reuse !== undefined &&
        latest !== undefined &&
        latest.ref === reuse.ref &&
        latest.sha256 === sha &&
        latest.node === input.node &&
        (latest.claim ?? "none") === claim &&
        latest.seq > visitStartSeq(journal, input.node)
      ) {
        return { attachment: attachmentInfoOf(latest, "ok"), unchanged: true };
      }
      const limit = attachmentLimitProblem(records, {
        name,
        type,
        bytes: stored.length,
        stored: reuse === undefined,
      });
      if (limit !== undefined) throw refuse(limit);
      let ref = reuse?.ref;
      let created = false;
      for (let n = 0; ref === undefined; n += 1) {
        if (n > 50) throw refuse(`too many files of "${name}" were changed outside kodel`);
        const candidate = attachmentRef(sha, name, n);
        // A file a record points to is never replaced: one changed outside kodel is written beside.
        if (await store.createAttachment(this.runId, candidate, stored)) {
          ref = candidate;
          created = true;
        }
      }
      let decision: Decision;
      try {
        await hooks?.afterFile?.(ref);
        decision = await this.loop.decideHeld(event(version, ref), false);
      } catch (error) {
        if (created) await store.removeAttachment(this.runId, ref);
        throw error;
      }
      if (!decision.ok || decision.noop) {
        if (created) await store.removeAttachment(this.runId, ref);
        throw decision.ok
          ? new KodelError("NODE_NOT_RUNNING", "the attachment was not recorded")
          : decision.error;
      }
      const written = attachmentRecords(decision.journal).at(-1);
      if (written === undefined) throw new Error("an attachment was journaled without a record");
      return { attachment: attachmentInfoOf(written, "ok") };
    });
    return step;
  }

  /**
   * The texts of a question the answer names (TASK-F8Y4): the state keeps ids only, the journal keeps what was
   * asked and answered. A waiting answer gets the message and the questions; a step handed back after an
   * answer gets the question and the answer.
   */
  private async withQuestionTexts(step: NextStep): Promise<void> {
    const waitingId =
      "waiting" in step && step.waiting.reason === "question"
        ? step.waiting.question_id
        : undefined;
    const steps: AgentStep[] =
      "node" in step ? [step.node, ...((step.node as { steps?: AgentStep[] }).steps ?? [])] : [];
    const answered = steps.filter((s) => s.answered_question !== undefined);
    if (waitingId === undefined && answered.length === 0) return;
    const journal = await this.host.store.readJournal(this.runId);
    const opened = (id: string) =>
      journal.find((r) => r.event === "question_opened" && r.question === id);
    if (waitingId !== undefined && "waiting" in step) {
      const record = opened(waitingId);
      if (typeof record?.message === "string") step.waiting.message = record.message;
      if (Array.isArray(record?.questions)) step.waiting.questions = record.questions as Question[];
    }
    for (const s of answered) {
      const id = s.answered_question as string;
      const asked = opened(id);
      const answer = [...journal]
        .reverse()
        .find((r) => r.event === "question_answered" && r.question === id);
      if (asked === undefined || answer === undefined) continue;
      s.question = {
        id,
        ...(typeof asked.message === "string" ? { message: asked.message } : {}),
        questions: Array.isArray(asked.questions) ? (asked.questions as Question[]) : [],
        ...(typeof answer.reply === "string" ? { reply: answer.reply } : {}),
        answers: Array.isArray(answer.answers) ? (answer.answers as QuestionAnswer[]) : [],
        decided_by: answer.decided_by === "agent" ? "agent" : "person",
      };
    }
  }

  /** The agent of a step asks the person (TASK-F8Y4); the step waits for the answer. */
  async ask(input: {
    node?: string;
    attempt?: number;
    claimToken?: string;
    message: string;
    questions: Question[];
  }): Promise<Decision> {
    await this.assertOurs();
    const decision = await this.apply({
      type: "question_asked",
      ...(input.node === undefined ? {} : { node: input.node }),
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
      ...(input.claimToken === undefined ? {} : { claimToken: hashSource(input.claimToken) }),
      message: input.message,
      questions: input.questions,
    });
    if (!decision.ok) await this.recordRefusal("ask", input.node, input.attempt, decision.error);
    return decision;
  }

  /**
   * The answer to the open question of a step: a person's (by default), or a manager's that the project lets
   * answer (`byAgent`). The engine fills an unanswered question with its recommendation.
   */
  async answerQuestion(input: {
    node: string;
    question: string;
    reply?: string;
    answers: { question: string; option?: string; other?: string }[];
    byAgent?: AgentDecision;
    source?: DecidedVia;
  }): Promise<Decision> {
    await this.assertOurs();
    return this.apply({ type: "question_answered", ...input });
  }

  async feedback(input: {
    node?: string;
    attempt?: number;
    category: string;
    message: string;
    suggestion?: string;
    check?: string;
  }) {
    await this.assertOurs();
    const decision = await this.apply({ type: "feedback", ...input });
    if (!decision.ok)
      await this.recordRefusal("feedback", input.node, input.attempt, decision.error);
    return decision;
  }

  /**
   * Check a result report the agent sent and keep it: for the node's `result` check, or, at a
   * human step that takes them, as the comments the person makes. Rows are added to what is
   * stored for the attempt unless `replace` is set.
   */
  async reportResult(
    node: string,
    attempt: number,
    raw: unknown,
    options: { replace?: boolean } = {},
  ): Promise<StepResult> {
    await this.assertOurs();
    const result = await this.acceptReport(node, attempt, raw, options.replace === true);
    if (!result.ok) await this.recordRefusal("report_result", node, attempt, result);
    return result;
  }

  private async acceptReport(
    node: string,
    attempt: number,
    raw: unknown,
    replace: boolean,
  ): Promise<StepResult> {
    const { engine, store } = this.host;
    const registry = engine.registry ?? defaultRegistry();
    const state = await this.state();
    const nodeSpec = (await this.currentSpec(state)).nodes.find((n) => n.slug === node);
    if (!nodeSpec)
      return { ok: false, code: "UNKNOWN_NODE", message: `the pipeline has no node "${node}"` };
    const visit = state.active.find((v) => v.node === node);
    if (!visit)
      return { ok: false, code: "NODE_NOT_RUNNING", message: `node "${node}" is not running` };
    if (visit.attempt !== attempt) {
      return {
        ok: false,
        code: "ATTEMPT_MISMATCH",
        message: `node "${node}" is on attempt ${visit.attempt}, not ${attempt}`,
      };
    }
    const check = nodeSpec.checks.find((c) => registry.check(c.kind)?.exposeSpec);
    // A human step has no verdict to give: its report is the person's comments, which need no
    // completeness, and only while the step waits for them.
    const gateSpec =
      check || visit.phase !== "human"
        ? undefined
        : registry.node(nodeSpec.kind)?.resultsSpec?.(nodeSpec.params);
    const params = check?.params ?? gateSpec;
    if (!params)
      return {
        ok: false,
        code: "PIPELINE_INVALID",
        message: `node "${node}" does not take a result report`,
      };
    const valid = validateReport(
      raw,
      renderDeep(params, renderContextOf(state)),
      check !== undefined,
    );
    if (!valid.ok) return { ok: false, code: valid.code, message: valid.message };
    const merged = mergeReports(
      replace ? undefined : await store.readReport(this.runId, node, attempt),
      valid.report,
      replace,
    );
    if (!merged.ok) return { ok: false, code: merged.code, message: merged.message };
    await store.writeReport(this.runId, node, attempt, merged.report);
    await this.apply({
      type: "report_accepted",
      node,
      attempt,
      completeness: merged.report.completeness,
      rows: merged.report.rows.length,
    });
    return { ok: true };
  }
}

/** A path as one word for the shell the person types into. */
function shellQuote(path: string): string {
  if (/^[\w@%+=:,./-]+$/.test(path)) return path;
  return process.platform === "win32"
    ? `"${path.replace(/"/g, '\\"')}"`
    : `'${path.replace(/'/g, `'\\''`)}'`;
}

/**
 * What the agent tells the person when a run in its own worktree is done. Nothing is removed by
 * kodel: the agent has no tool for it, and the person runs these commands when they have looked.
 */
export function doneHint(root: string, workdir: string, branch: string): string {
  const dir = shellQuote(workdir);
  const repo = shellQuote(root);
  return [
    "Tell the person, in the language they use, where the work is and how to take it on. Do not run these commands yourself:",
    `The work is in ${workdir} on branch ${branch}.`,
    `Commit:  git -C ${dir} add -A && git -C ${dir} commit -s`,
    `Remove:  git -C ${repo} worktree remove ${dir} && git -C ${repo} branch -d ${branch}  (branch -d refuses while the branch is not merged)`,
  ].join("\n");
}

/** The kinds of check that judge themselves here; `diff`, `command` and `result` the core judges on facts. */
function builtinCheckRunners(): Record<string, CheckRunner> {
  return {
    // Judged on the journal and the stored file as they are now, never on the agent's word: the
    // version this step kept in its current visit, whose file still hashes to what was recorded.
    async attachment(effect, context) {
      const name = String(effect.params.name);
      let journal: JournalRecord[];
      try {
        journal = await context.store.readJournal(context.runId);
      } catch {
        return { passed: false, reason: "the journal of the run cannot be read" };
      }
      const version = versionOfVisit(journal, effect.node, name);
      if (version === undefined) {
        return evaluateAttachment(
          { foreign: onlyForeignInVisit(journal, effect.node, name) },
          effect.params,
        );
      }
      const file = await context.store.readAttachmentFile(context.runId, version);
      const text =
        file.state === "ok" && version.type === "text" ? decodeText(file.bytes) : undefined;
      return evaluateAttachment(
        {
          version,
          state: file.state,
          ...(text === undefined ? {} : { lines: countLines(text) }),
        },
        effect.params,
      );
    },
  };
}

/**
 * What the agent tells the person of the task of a completed run the engine did not close: `tasks.on_run.mode: ask`,
 * or a source whose status only the person moves (`transition: person`) or nobody through kodel (`off`).
 */
export function openTaskHint(
  key: string,
  mode: string,
  transition: TaskSourcePolicy,
  served: readonly string[] | undefined,
): string | undefined {
  if (mode === "disabled") return undefined;
  if (transition === "agent") {
    if (mode !== "ask") return undefined;
    const closes = served === undefined || served.includes("task_update");
    return closes
      ? `The run was started for task ${key} and the engine does not close it by itself (tasks.on_run.mode is ask): ask the person whether to close it, and if they agree call task_update with the done status from task_schema.`
      : `The run was started for task ${key} and the engine does not close it by itself (tasks.on_run.mode is ask): tell the person the task is still open; they close it (\`kodel task set\`, or through a manager).`;
  }
  return transition === "person"
    ? `The run was started for task ${key}, and its task source lets only the person move its status (transition: person): tell the person the task is still open; they close it (\`kodel task set\`, or in the tracker).`
    : `The run was started for task ${key}, and its task source lets nobody move its status through kodel (transition: off): tell the person the task is still open in the tracker; they close it there.`;
}
