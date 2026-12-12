/**
 * The host drives a background run one step at a time (decision V13 of the executor protocol): the agent of the run
 * is handed one step as a turn, hands it in, and ends its turn; the host, not the agent, decides when the next step
 * is given. So a run goes on with no client attached and no watcher in the agent's holder: the node looks at each
 * run whose agent it drives, and gives the next turn when the agent is idle and a step is open for it. Pure: what it
 * reads of a run is the host's read-only answer (`inspect`), and the turns it gave are the caller's memory.
 */
import type { NextStep } from "../next-step";

/** How many turns the host gives for one attempt of a step: the first, and one more when the agent ended its turn without handing it in. */
export const HOST_TURNS_PER_ATTEMPT = 2;

/** What the host knows of the agent of a run it drives. */
export interface DrivenAgent {
  /** The latest session of the run's agent lives (`running`). */
  live: boolean;
  /** That session was started for the host to drive (its `agent` record says `driver: host`). */
  hostDriven: boolean;
}

export interface DriveInput {
  runId: string;
  /** The run as the host's read-only look answers it (`RunHandle.inspect`): nothing is served by reading it. */
  step: NextStep;
  agent: DrivenAgent;
  /** How many turns this host gave for an attempt of a step, by `turnKey`. */
  given(key: string): number;
}

export type DriveAction =
  /** Give the agent this turn; it is taken only while the agent is idle. */
  | { kind: "turn"; key: string; node: string; attempt: number; text: string }
  /** The run is over: the session of its agent is ended. */
  | { kind: "finish" }
  /** Nothing to do now, and why (for a log line or a test). */
  | { kind: "none"; why: DriveIdle };

export type DriveIdle =
  | "not_driven"
  | "not_live"
  | "waiting"
  | "running"
  | "stopped"
  | "taken"
  | "given";

/** The key of one attempt of one step, for the memory of the turns given. */
export const turnKey = (runId: string, node: string, attempt: number, answered?: string): string =>
  answered === undefined
    ? `${runId}:${node}#${attempt}`
    : `${runId}:${node}#${attempt}?${answered}`;

/** The words of one step's turn. The agent reads the step itself (`pipeline_next_step`), so what it is shown is served and kept as always. */
export function stepTurnText(runId: string, node: string, attempt: number, again: boolean): string {
  const lead = again
    ? `Kodel run ${runId}: step "${node}" (attempt ${attempt}) is still open.`
    : `Kodel run ${runId}: your next step is "${node}" (attempt ${attempt}).`;
  return (
    `${lead} Call pipeline_next_step with run_id ${runId} and node_slug ${node} to read it, do it, ` +
    "and hand it in with pipeline_complete_step. Then end your turn: kodel gives you the next step. " +
    "Never call pipeline_start."
  );
}

/** What the agent of a run the host drives is told when it is started or resumed, after the start's own words. */
export const HOST_DRIVES_NOTE =
  "Kodel drives this run one step at a time: do the step pipeline_next_step gives you, hand it in with " +
  "pipeline_complete_step, and then end your turn; kodel gives you the next step as a new message. Do not wait " +
  "for the run or watch it yourself.";

/** What the server of an agent the host drives adds to its instructions. */
export const HOST_DRIVES_INSTRUCTION =
  "Kodel drives the runs of this agent one step at a time. When pipeline_complete_step answers `host_drives`, your " +
  "step is in: end your turn as its hint says, without calling pipeline_next_step and without waiting for the run. " +
  "The next step comes as a new message from kodel.";

/** What the host does for one run it may drive, now. */
export function planHostTurn(input: DriveInput): DriveAction {
  const { step, agent, runId } = input;
  if (!agent.hostDriven) return { kind: "none", why: "not_driven" };
  if (!agent.live) return { kind: "none", why: "not_live" };
  if ("done" in step) return { kind: "finish" };
  // A run that stands after its step keeps its agent, idle: after a person's resume the host gives it the next step.
  if ("stopped" in step) return { kind: "none", why: "stopped" };
  if ("waiting" in step) return { kind: "none", why: "waiting" };
  if ("running" in step) return { kind: "none", why: "running" };
  const { slug, attempt, taken_by, answered_question } = step.node;
  // A step a worker of a fork holds is that worker's: the host gives it to nobody.
  if (taken_by !== undefined) return { kind: "none", why: "taken" };
  // A step handed back after the person answered its question is a new turn of the same attempt (TASK-F8Y4).
  const key = turnKey(runId, slug, attempt, answered_question);
  const count = input.given(key);
  if (count >= HOST_TURNS_PER_ATTEMPT) return { kind: "none", why: "given" };
  return {
    kind: "turn",
    key,
    node: slug,
    attempt,
    text:
      answered_question !== undefined && count === 0
        ? `Kodel run ${runId}: the person answered the question of step "${slug}" (attempt ${attempt}). ` +
          `Call pipeline_next_step with run_id ${runId} and node_slug ${slug}: the answer is in \`question\`. ` +
          "Go on with the step and hand it in with pipeline_complete_step. Never call pipeline_start."
        : stepTurnText(runId, slug, attempt, count > 0),
  };
}

/**
 * The answer to `pipeline_complete_step` for an agent the host drives, in place of the next step it would be
 * handed: the step is in and its turn is over. A rework of the same step, a wait for a person, a stop and the end
 * of the run are answered as always.
 */
export const HOST_TURN_OVER_HINT =
  "Your step is handed in. Kodel drives this run: end your turn now, after a sentence or two on what you did. " +
  "Do not call pipeline_next_step and do not wait for the run: kodel gives you the next step as a new message.";

/** Whether a completion's next answer is replaced for an agent the host drives (see `HOST_TURN_OVER_HINT`). */
export function hostTurnOver(next: NextStep, completed: string): boolean {
  if ("running" in next) return true;
  if (!("node" in next)) return false;
  // Its own step sent back by a check is worked again in the same turn.
  return next.node.slug !== completed || next.node.steps !== undefined;
}
