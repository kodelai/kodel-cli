/**
 * Stopping a run after its current step (concept, section 11, task 5): the one path of `kodel run stop`'s
 * engine call, the web UI's button and the node's API. The run is marked; the agent that completes a step
 * is told to stop, and the run holds with a `stop` pause until `kodel resume`. A person's action only: no
 * tool of an agent comes here (Principle 6). The later move of a project calls the host's
 * `stopAfterStep` with its own reason.
 */

import type { RunStopView } from "@kodel-ai/node-client";
import { type DecidedVia, type Decision, type RunState, runStands } from "@kodel-ai/pipeline-core";

export interface StoppableRun {
  state(): Promise<RunState>;
  stopAfterStep(options: { reason?: string; source?: DecidedVia }): Promise<Decision>;
  /** The root of another checkout that made the run, when it is not this one. */
  foreignRoot?(): Promise<string | undefined>;
}

/** The steps a stopped run holds after, each once. */
export const stopNodes = (state: RunState): string[] => [
  ...new Set(state.pauses.filter((p) => p.reason === "stop").map((p) => p.node)),
];

/**
 * Why the run is not marked, as `before` stands: another checkout's, over, or already marked. Nothing when it can be:
 * the command asks the person between this and the write.
 */
export async function stopRefusal(
  run: StoppableRun,
  before: RunState,
): Promise<RunStopView | undefined> {
  const refused = (code: string, reason: string): RunStopView => ({
    status: "refused",
    code,
    reason,
  });
  const owner = await run.foreignRoot?.().catch(() => undefined);
  if (owner !== undefined) {
    return refused(
      "WORKDIR_INVALID",
      `This run belongs to the checkout at ${owner}; it is stopped from there.`,
    );
  }
  if (before.status !== "running" && before.status !== "paused") {
    return refused(
      "RUN_FINISHED",
      `This run is over (${before.status}); there is nothing to stop.`,
    );
  }
  if (before.stopAfterStep !== undefined) {
    return { status: "already", run_id: before.runId, at: stopNodes(before) };
  }
  return undefined;
}

/** Marks the run; a run already marked is answered as it is, with nothing written. */
export async function stopRunAfterStep(
  run: StoppableRun,
  options: { source?: DecidedVia } = {},
): Promise<RunStopView> {
  const before = await run.state();
  const runId = before.runId;
  const early = await stopRefusal(run, before);
  if (early !== undefined) return early;
  const decision = await run.stopAfterStep(
    options.source === undefined ? {} : { source: options.source },
  );
  if (!decision.ok) {
    return { status: "refused", code: decision.error.code, reason: decision.error.message };
  }
  return {
    status: runStands(decision.state) ? "stopped" : "marked",
    run_id: runId,
    at: stopNodes(decision.state),
  };
}
