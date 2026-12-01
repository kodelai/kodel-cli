/**
 * What the person is told outside the window: once for each new thing that waits for them at a gate or a pause,
 * from the `runs` events of the node's stream (`watch.ts`). Never twice for the same wait, and not for what already
 * waited when the app started: the first snapshot of each project is only taken in.
 *
 * A wait is the run, what it waits for and since when (`since` is when the wait began, from the run's journal), so
 * a run that waits again later (the next gate, a gate again after a rework) is a new wait, and the same wait sent
 * again (a reconnect, another event of the project) is not.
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

const keyOf = (s: Session): string => `${s.id}\u0000${s.need ?? ""}\u0000${s.since}`;

function noteOf(project: string, s: Session): Note {
  const what = s.need === "paused" ? "Paused" : "Waits for your decision";
  const lines = [`${project} · ${s.step}`];
  if (typeof s.headline === "string" && s.headline !== "") lines.push(s.headline);
  return { title: `${what}: ${s.title}`, body: lines.join("\n"), runId: s.id };
}

/** Remembers the waits it saw, per project, for as long as the app runs. */
export class WaitNotes {
  private readonly seen = new Map<string, Set<string>>();

  /** The notes for what waits in `sessions` of `project` and was not seen before; none for a project's first look. */
  next(project: string, sessions: readonly Session[]): Note[] {
    const waits = sessions.filter(
      (s) =>
        s !== null && typeof s === "object" && s.status === "waiting" && TOLD.has(s.need ?? ""),
    );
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
