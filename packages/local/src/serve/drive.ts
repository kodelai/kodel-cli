/**
 * The host's drive of the background runs of one project (decision V13): at each look of the node, every open run
 * whose live agent the host drives is read without serving (`inspect`), and the agent is given its next step as a
 * turn when it is idle; the session of such an agent is ended when its run is over. It runs whether serve is on or
 * not: a run started by hand on the node is the host's to drive too. It decides nothing about a run: the gates, the
 * pauses and the stops stay the person's, and the checks stay the engine's.
 */
import type { NextStep } from "@kodel-ai/pipeline-core";
import { planHostTurn } from "@kodel-ai/pipeline-core/serve";
import type { RunSummary } from "../pipeline-host";
import type { RunMeta } from "../store";
import { ENDED } from "./gather";

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What the drive reads of the runs. */
export interface DriveHostPort {
  runSummaries(options?: { skip?: (runId: string) => boolean }): Promise<RunSummary[]>;
  open(runId: string): Promise<{ inspect(): Promise<NextStep> } | undefined>;
  /** The root of another checkout that made the run, when it is not this one: its agents are not this host's. */
  foreignRootOf?(meta: RunMeta): string | undefined;
}

/** The agent of a run, as the drive needs it. */
export interface DriveWorkerView {
  state: string;
  hostDriven?: true;
}

/** What the drive asks of the executor. */
export interface DriveExecutorPort {
  statuses(runIds: readonly string[]): Promise<Map<string, DriveWorkerView>>;
  turn(target: { runId: string; node: string; attempt: number; text: string }): Promise<boolean>;
  finish(runId: string): Promise<void>;
}

export interface HostDriver {
  /** One look at the runs; never throws: what went wrong is logged once per change. */
  drive(): Promise<void>;
}

export function createHostDriver(deps: {
  host: DriveHostPort;
  executor: DriveExecutorPort;
  log: (line: string) => void;
}): HostDriver {
  /** Turns given, by `turnKey`: how many for each attempt of a step. Kept for the life of the node. */
  const given = new Map<string, number>();
  /** Ended runs whose agent was let go: not read again. */
  const done = new Set<string>();
  let problem: string | undefined;
  /** The last trouble said of each run, so a run that cannot be driven is not said again every look. */
  const troubles = new Map<string, string>();

  const say = (why: string | undefined) => {
    if (why !== undefined && why !== problem) deps.log(why);
    problem = why;
  };

  const drive = async (): Promise<void> => {
    let summaries: RunSummary[];
    try {
      summaries = await deps.host.runSummaries({ skip: (runId) => done.has(runId) });
    } catch (error) {
      say(`the host cannot read the runs to drive them: ${messageOf(error)}`);
      return;
    }
    const runs = summaries.filter(
      (s) =>
        s.state !== undefined &&
        !done.has(s.meta.runId) &&
        deps.host.foreignRootOf?.(s.meta) === undefined,
    );
    if (runs.length === 0) {
      say(undefined);
      return;
    }
    let agents: Map<string, DriveWorkerView>;
    try {
      agents = await deps.executor.statuses(runs.map((r) => r.meta.runId));
    } catch (error) {
      say(`the host cannot read the agents of the runs to drive them: ${messageOf(error)}`);
      return;
    }
    say(undefined);
    for (const summary of runs) {
      const runId = summary.meta.runId;
      const agent = agents.get(runId);
      if (agent?.hostDriven !== true) {
        // Not an agent the host drives (or none): an ended run is not looked at again.
        if (ENDED.includes(summary.state?.status ?? "")) done.add(runId);
        continue;
      }
      const live = agent.state === "starting" || agent.state === "running";
      try {
        const run = await deps.host.open(runId);
        if (run === undefined) continue;
        const action = planHostTurn({
          runId,
          step: await run.inspect(),
          agent: { live, hostDriven: true },
          given: (key) => given.get(key) ?? 0,
        });
        if (action.kind === "finish") {
          await deps.executor.finish(runId);
          deps.log(`run ${runId} is over: its agent is let go`);
          done.add(runId);
          for (const key of given.keys()) if (key.startsWith(`${runId}:`)) given.delete(key);
        } else if (action.kind === "turn") {
          const taken = await deps.executor.turn({
            runId,
            node: action.node,
            attempt: action.attempt,
            text: action.text,
          });
          if (taken) {
            given.set(action.key, (given.get(action.key) ?? 0) + 1);
            deps.log(`run ${runId}: the agent is given step ${action.node}#${action.attempt}`);
          }
        } else if (!live && ENDED.includes(summary.state?.status ?? "")) {
          done.add(runId);
        }
        troubles.delete(runId);
      } catch (error) {
        const why = messageOf(error);
        if (troubles.get(runId) !== why) deps.log(`run ${runId} cannot be driven now: ${why}`);
        troubles.set(runId, why);
      }
    }
  };

  return { drive };
}
