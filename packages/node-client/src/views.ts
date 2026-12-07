/**
 * What every screen of a node reads off the contract the same way: the terminal UI, the web UI and the desktop app
 * sort, age and label runs alike. Pure functions of the answers, no I/O.
 */
import type { AgentSession, DecisionRef, Session } from "./contract";

/** Tells one decision of a run from another. */
export function decisionKey(d: DecisionRef): string {
  // The attempt is not part of it: a gate keeps its place in the list when it is reached again, and
  // the screens compare the attempt where it matters.
  return `${d.kind}:${d.node}`;
}

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 10) return `${h}h${String(m % 60).padStart(2, "0")}`;
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/**
 * Whether a run waits for the person: at a gate, a pause or another decision, or running with its agent ended outside
 * a wait (`agentExited`), which nothing drives until the person restarts the agent or cancels the run, or with its
 * agent stopped at its step (`agentStopped`), which nothing wakes until the person writes to it.
 */
export const waitsForPerson = (s: Session): boolean =>
  s.status === "waiting" ||
  (s.status === "running" && (s.agentExited !== undefined || s.agentStopped !== undefined));

/** Waiting sessions first, then running, then failed, then the rest, then the ones nobody can read; the newest on top in each. */
export function sortSessions(sessions: Session[]): Session[] {
  const rank = (s: Session) =>
    s.status === "waiting"
      ? 0
      : s.status === "running"
        ? 1
        : s.status === "failed"
          ? 2
          : s.status === "unreadable"
            ? 4
            : 3;
  return [...sessions].sort((a, b) => {
    const byGroup = rank(a) - rank(b);
    if (byGroup !== 0) return byGroup;
    return b.since - a.since;
  });
}

/*
 * How a run is called in the list and on the top of its card: by the name of the agent session it
 * works in (kept in the journal, see `load.ts`), else by its slug. The name is text the agent's own
 * session can write, so it only labels a row: a gate prompt also shows what the agent cannot write.
 */

/** A session whose id is a guess: it did not come from the environment of the server and no copy of its log proved it. */
export function isGuess(session: AgentSession): boolean {
  return session.source !== "observed-env" && !session.proven;
}

/** What identifies a name for the purpose of telling two labels apart: letters of one script in the other case and form are the same. */
const fold = (text: string): string => text.normalize("NFKC").toLowerCase();

/** How much of the id of the run is shown where two rows would read the same. */
const ID_END = 8;

export interface RowLabel {
  /** The session name, else the slug. */
  name: string;
  /** The name is of a session that is only a guess. */
  guess: boolean;
  /** The end of the id of the run, where the label alone does not tell the row from another. */
  suffix?: string;
}

/**
 * The label of every row. Two rows clash when their labels are the same after folding, or when the label
 * of one is the slug of the other; every row of a clash shows the end of the id of its run as well, which
 * is not text anybody but the engine writes.
 */
export function rowLabels(sessions: readonly Session[]): Map<string, RowLabel> {
  const rows = sessions.map((s) => {
    const agent = s.agentSession;
    const named = agent?.name !== undefined;
    return {
      id: s.id,
      slug: fold(s.title),
      name: named ? (agent?.name as string) : s.title,
      guess: named && agent !== undefined && isGuess(agent),
    };
  });
  const out = new Map<string, RowLabel>();
  for (const row of rows) {
    const label = fold(row.name);
    const clash = rows.some(
      (other) =>
        other.id !== row.id &&
        (label === fold(other.name) || label === other.slug || row.slug === fold(other.name)),
    );
    out.set(row.id, {
      name: row.name,
      guess: row.guess,
      ...(clash ? { suffix: row.id.slice(-ID_END) } : {}),
    });
  }
  return out;
}
