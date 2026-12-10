/**
 * A run whose agent stopped: its step is open for the agent, the agent's session (`worker: sdk`) is alive, and its last
 * turn ended after the step was entered without a newer one starting. Nobody wakes such an agent, so the run waits
 * for the person: a message to the agent, a restart or a cancel. A short grace keeps the hand-over between two steps
 * (the node gives the next one when a turn ends, V13) and the wake after a decision from ever showing it.
 */
import type { JournalRecord } from "../run";
import type { SessionEvent } from "../sessions/events";

/** How long an agent's session stays idle at an open step before the run reads as waiting for the person. */
export const AGENT_STOPPED_MS = 20_000;

/**
 * When a session's last turn ended, if no turn started since (it waits for a message); else undefined. Background
 * work the engine still runs keeps it from idle: the engine begins a turn of its own when that work ends. Once the
 * last of it ended, the session is idle from then, if that is later than the turn's end.
 */
export function idleSinceOf(events: readonly SessionEvent[]): number | undefined {
  let started = -1;
  let completed = -1;
  let at: number | undefined;
  const open = new Set<string>();
  let lastEnd: number | undefined;
  for (const event of events) {
    if (event.type === "turn.started") started = Math.max(started, event.turn);
    else if (event.type === "turn.completed" && event.turn >= completed) {
      completed = event.turn;
      at = event.ts;
    } else if (event.type === "task.started") open.add(event.task);
    else if (event.type === "task.completed" && open.delete(event.task)) lastEnd = event.ts;
  }
  if (completed < 0 || completed < started || open.size > 0 || at === undefined) return undefined;
  return lastEnd !== undefined && lastEnd > at ? lastEnd : at;
}

/** When the run last entered a step, by its journal. */
export function stepEnteredAt(journal: readonly JournalRecord[]): number | undefined {
  for (let i = journal.length - 1; i >= 0; i--) {
    const record = journal[i] as JournalRecord;
    if (record.event === "node_entered") return record.ts;
  }
  return undefined;
}

/**
 * When the agent of a run stopped, once it has been idle `AGENT_STOPPED_MS`: the caller has checked that a step is open
 * for the agent. `live`: the agent's session runs. A turn that ended before the step was entered is the one that
 * handed in the step before it, or stopped at the gate before it: not this step's.
 */
export function agentStoppedAt(input: {
  live: boolean;
  idleSince: number | undefined;
  enteredAt: number | undefined;
  now: number;
}): number | undefined {
  const { live, idleSince, enteredAt, now } = input;
  if (!live || idleSince === undefined || enteredAt === undefined) return undefined;
  if (idleSince <= enteredAt) return undefined;
  return now - idleSince >= AGENT_STOPPED_MS ? idleSince : undefined;
}
