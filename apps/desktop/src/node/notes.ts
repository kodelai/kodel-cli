/**
 * What the person is told outside the window: once for each new thing that waits for them at a gate or a pause, for
 * each run whose background agent ended outside a wait, and for each run that failed, from the `runs` events of a node's stream (`watch.ts`). Never twice for the same wait or
 * failure, and not for what already waited or had failed when the app started: the first snapshot of each project
 * is only taken in.
 *
 * A wait is the run, what it waits for and since when (`since` is when the wait began, from the run's journal), so
 * a run that waits again later (the next gate, a gate again after a rework) is a new wait, and the same wait sent
 * again (a reconnect, another event of the project) is not. A failure is the run and when it ended: a run resumed
 * after it failed and failing again is told again.
 */
import type { Session } from "@kodel-ai/node-client";

/** What the person is told about a run. */
export interface Note {
  title: string;
  body: string;
  runId: string;
}

/** The needs a notification is for: a gate to decide, a paused run. */
const TOLD: ReadonlySet<string> = new Set(["approve", "paused"]);

/** A running run whose background agent ended outside a wait: nothing drives it until the person acts. */
const exited = (s: Session): boolean =>
  s.status === "running" && typeof s.agentExited === "object" && s.agentExited !== null;

const told = (s: Session): boolean =>
  s !== null &&
  typeof s === "object" &&
  ((s.status === "waiting" && TOLD.has(s.need ?? "")) || s.status === "failed" || exited(s));

const keyOf = (s: Session): string =>
  exited(s)
    ? `${s.id}\u0000exited\u0000${s.agentExited?.agent ?? ""}\u0000${s.agentExited?.at ?? ""}`
    : `${s.id}\u0000${s.status === "failed" ? "failed" : (s.need ?? "")}\u0000${s.since}`;

const filled = (text: unknown): text is string => typeof text === "string" && text !== "";

function noteOf(project: string, s: Session): Note {
  const lines = [`${project} · ${s.step}`];
  if (s.status === "failed") {
    // `step` of a run that ended says why; `reason` adds the engine's words when it has more.
    if (filled(s.reason) && s.reason !== s.step) lines.push(s.reason);
    return { title: `Failed: ${s.title}`, body: lines.join("\n"), runId: s.id };
  }
  if (exited(s)) {
    const gone = s.agentExited;
    if (gone !== undefined && filled(gone.line)) lines.push(gone.line);
    return {
      title: `Agent ${gone?.label ?? "ended"}: ${s.title}`,
      body: lines.join("\n"),
      runId: s.id,
    };
  }
  const what = s.need === "paused" ? "Paused" : "Waits for your decision";
  if (filled(s.headline)) lines.push(s.headline);
  return { title: `${what}: ${s.title}`, body: lines.join("\n"), runId: s.id };
}

/** Remembers the waits and failures it saw, per project, for as long as the app runs. */
export class WaitNotes {
  private readonly seen = new Map<string, Set<string>>();

  /**
   * The notes for what waits or failed in `sessions` of `project` and was not seen before; none for a project's
   * first look.
   */
  next(project: string, sessions: readonly Session[]): Note[] {
    const waits = sessions.filter(told);
    const seen = this.seen.get(project);
    if (seen === undefined) {
      this.seen.set(project, new Set(waits.map(keyOf)));
      return [];
    }
    const notes: Note[] = [];
    for (const s of waits) {
      const key = keyOf(s);
      if (seen.has(key)) continue;
      seen.add(key);
      notes.push(noteOf(project, s));
    }
    return notes;
  }
}
