/**
 * The look of the wake-up of a manager of the node (`kodel manager-children`, TASK-JEGN stage 4): a child of the holder
 * of a manager session that prints, on one line, how each run of the agents its conversation started stands, and each
 * session it opened by hand. The holder compares it with what it has told (`manager-watch.ts`); nothing of a run's or
 * a session's text is here.
 */
import {
  isTerminalState,
  type RunState,
  type SessionEvent,
  type SessionStatus,
  sessionTurnState,
} from "@kodel-ai/pipeline-core";
import { workerRunOf, workerSessionWidOf } from "./worker-launcher";

/** How a run stands, as a fixed word: a gate waits at a node (`gate:<node>:<attempt>`), or `running`, `paused`, ... */
export function signOf(state: Pick<RunState, "status" | "nodes"> | undefined): string | undefined {
  if (state === undefined) return undefined;
  switch (state.status) {
    case "completed":
    case "failed":
    case "canceled":
    case "paused":
      return state.status;
    case "running": {
      const waiting = Object.values(state.nodes ?? {})
        .filter((node) => node.status === "waiting")
        .sort((a, b) => (a.slug < b.slug ? -1 : 1))[0];
      return waiting === undefined
        ? "running"
        : `gate:${waiting.slug
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, "-")
            .slice(0, 64)}:${waiting.attempt}`;
    }
    default:
      return undefined;
  }
}

/** The run ids of the agents a conversation started, from the listing of a project's sessions. */
export function childRuns(
  rows: readonly { name?: string; parent?: string }[],
  parents: ReadonlySet<string>,
): string[] {
  const runs = new Set<string>();
  for (const row of rows) {
    if (row.parent === undefined || !parents.has(row.parent) || row.name === undefined) continue;
    const run = workerRunOf(row.name);
    if (run !== undefined) runs.add(run.runId);
  }
  return [...runs].sort();
}

/** The sessions opened by hand (`kx-<wid>`) that a conversation started, with their record's id. */
export function childSessions(
  rows: readonly { id: string; name?: string; parent?: string; status: SessionStatus }[],
  parents: ReadonlySet<string>,
): { id: string; name: string; status: SessionStatus }[] {
  const found = new Map<string, { id: string; name: string; status: SessionStatus }>();
  for (const row of rows) {
    if (row.parent === undefined || !parents.has(row.parent) || row.name === undefined) continue;
    if (workerSessionWidOf(row.name) === undefined) continue;
    // The newest record of a name.
    const known = found.get(row.name);
    if (known === undefined || known.id < row.id) {
      found.set(row.name, { id: row.id, name: row.name, status: row.status });
    }
  }
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * Whether a session ended only because it was idle (`sdk.idle_stop_ms`): its holder ended it with code 0 and nobody
 * asked for a stop. Its conversation goes on at the next message, so it is not over.
 */
export const asleep = (status: SessionStatus): boolean =>
  status.state === "exited" &&
  status.exitCode === 0 &&
  status.stoppedBy === undefined &&
  status.childAlive !== true;

/**
 * How a session opened by hand stands, as a fixed word: `ended`, `idle:<turn>` (its last turn completed: it waits for a
 * message, live or asleep) or `working`. The feed is read only for a live or asleep one.
 */
export function sessionSignOf(status: SessionStatus, events: readonly SessionEvent[]): string {
  if (isTerminalState(status.state) && status.childAlive !== true && !asleep(status))
    return "ended";
  const turns = sessionTurnState(events);
  return turns.phase === "idle" ? `idle:${turns.turn}` : "working";
}
