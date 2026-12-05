/**
 * The restart of a run's agent by a person (task ZDXQ): the page's Restart agent button on a run whose background
 * agent ended outside a wait. It takes the start lock (a restart and a start, a resume or a stop of the same agent
 * never run together), reads the run and the records again inside it, asks the launcher's preflight about the
 * run's own engine (so a refusal, an engine too old or not signed in, comes back in its words) and starts the agent
 * again under the name of its latest record, in a new conversation that is told to go on with the run. The run is
 * kept as it is: nothing is decided or written to its journal.
 */

import type { RestartResultView } from "@kodel-ai/node-client";
import {
  type JournalRecord,
  KodelError,
  type NextStep,
  SessionError,
} from "@kodel-ai/pipeline-core";
import { agentExitedOf } from "./agent-exited";
import type { WorkerLauncher } from "./worker-launcher";

/** The part of a run a restart reads; `LocalRun` fits it. */
export interface RestartRun {
  inspect(): Promise<NextStep>;
  journal(): Promise<JournalRecord[]>;
  location(): Promise<{ path: string } | undefined>;
  inProject(worktree: string): Promise<string>;
}

/** The part of the host a restart uses; `LocalPipelineHost` fits it. */
export interface ManualRestartHost {
  runSummaries(): Promise<
    {
      meta: { runId: string; root?: string; slug?: string; task: string };
      state: { status: string; slug?: string } | undefined;
    }[]
  >;
  foreignRootOf?(meta: { runId: string; root?: string }): string | undefined;
  open(runId: string): Promise<RestartRun | undefined>;
  list(): Promise<{ pipelines: { name: string }[] }>;
  withWorkerStartLock?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface ManualRestartDeps {
  host: ManualRestartHost;
  launcher: Pick<WorkerLauncher, "preflight" | "restart" | "statuses">;
  /** `decisions.dialog` of the project config: a background agent cannot answer a dialog. */
  dialog: boolean;
  /** The project root: where a run without a worktree works. */
  root: string;
  worktreesDir?: string;
}

export interface ManualRestartInput {
  runId: string;
  /** The door the person's restart came through. */
  via: "web" | "local";
}

export type ManualRestartWhy =
  | "unknown_run"
  | "foreign_checkout"
  | "run_over"
  | "waiting"
  | "no_agent"
  | "agent_unreadable"
  | "alive"
  | "not_gone"
  | "not_ready"
  | "busy"
  | "no_lock"
  | "not_started";

export type ManualRestartResult = RestartResultView;

const ENDED = ["completed", "failed", "canceled"];

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Starts the agent of a run again; every refusal is an answer, and only what the caller cannot act on is thrown. */
export async function restartRunAgent(
  deps: ManualRestartDeps,
  input: ManualRestartInput,
): Promise<ManualRestartResult> {
  const refuse = (why: ManualRestartWhy, reason: string, retry?: true): ManualRestartResult => ({
    status: "refused",
    why,
    reason,
    ...(retry === undefined ? {} : { retry }),
  });
  const lock = deps.host.withWorkerStartLock?.bind(deps.host);
  if (lock === undefined) {
    return refuse("no_lock", "the start lock is not available here, so no restart is safe");
  }
  const restart = deps.launcher.restart?.bind(deps.launcher);
  if (restart === undefined) {
    return refuse("not_ready", "this build cannot start the agent of a run again");
  }
  try {
    return await lock(() => restartLocked(deps, input, refuse, restart));
  } catch (error) {
    if (error instanceof KodelError && error.code === "STATE_LOCKED") {
      return refuse("busy", "another start or stop is in progress", true);
    }
    throw error;
  }
}

async function restartLocked(
  deps: ManualRestartDeps,
  input: ManualRestartInput,
  refuse: (why: ManualRestartWhy, reason: string, retry?: true) => ManualRestartResult,
  restart: NonNullable<WorkerLauncher["restart"]>,
): Promise<ManualRestartResult> {
  const { runId } = input;
  const found = (await deps.host.runSummaries()).find((s) => s.meta.runId === runId);
  if (found === undefined) return refuse("unknown_run", `there is no run ${runId}`);
  if (deps.host.foreignRootOf?.(found.meta) !== undefined) {
    return refuse("foreign_checkout", `run ${runId} belongs to another checkout of the project`);
  }
  const status = found.state?.status;
  if (status === undefined)
    return refuse("unknown_run", `the state of run ${runId} cannot be read`);
  if (ENDED.includes(status)) return refuse("run_over", `run ${runId} is ${status}`);
  const run = await deps.host.open(runId);
  if (run === undefined) return refuse("unknown_run", `run ${runId} cannot be opened`);
  const next = await run.inspect();
  if ("waiting" in next) {
    return refuse(
      "waiting",
      `run ${runId} waits for your decision: decide it, and its agent goes on after it`,
    );
  }
  // Read now, not from what a screen remembers: the records may have a newer one since.
  const latest = (await deps.launcher.statuses([runId])).get(runId);
  if (latest === undefined) return refuse("no_agent", `run ${runId} has no agent of kodel`);
  if (latest.state === "unknown") {
    return refuse("agent_unreadable", `the record of the agent of ${runId} cannot be read`);
  }
  if (latest.state === "starting" || latest.state === "running" || latest.childAlive === true) {
    return refuse("alive", `${latest.name} is ${latest.label}`);
  }
  // The daemon's own rule: only an agent that ended outside a wait. One that ended at a wait is resumed after the
  // person's decision, and one the person stopped stays stopped.
  const gone = agentExitedOf(runId, await run.journal(), latest);
  if (gone === undefined) {
    return refuse(
      "not_gone",
      `${latest.name} is ${latest.label}, and did not end outside a wait: nothing to restart`,
    );
  }
  let pipelines = 0;
  try {
    pipelines = (await deps.host.list()).pipelines.length;
  } catch (error) {
    return refuse("not_ready", messageOf(error));
  }
  const check = await deps.launcher.preflight({
    dialog: deps.dialog,
    // The run is made already: its task is not asked of the tracker again.
    taskLink: true,
    noTask: true,
    pipelines,
    ...(deps.worktreesDir === undefined ? {} : { worktreesDir: deps.worktreesDir }),
    unattended: true,
    ...(latest.engine === undefined ? {} : { engine: latest.engine }),
  });
  if (!check.ok) return refuse("not_ready", check.reason);
  const located = await run.location();
  const workdir = located === undefined ? deps.root : await run.inProject(located.path);
  const title = found.meta.slug ?? found.state?.slug ?? found.meta.task.split("\n")[0] ?? runId;
  try {
    const { name } = await restart({
      runId,
      workdir,
      title,
      startedBy: { by: "person", via: input.via },
    });
    return { status: "restarted", agent: name, run_id: runId };
  } catch (error) {
    if (error instanceof SessionError && error.code === "NAME_TAKEN") {
      return refuse("alive", `${latest.name} was started again by someone else`);
    }
    return refuse("not_started", `${latest.name} was not started again: ${messageOf(error)}`);
  }
}
