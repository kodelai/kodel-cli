/**
 * The board of the workspace's home: the tasks and the runs of the projects in five columns, the way a person
 * reads them. Pure, so a test reads it without a browser.
 *
 * - Backlog: open tasks no run works on, which the node would not start by itself (its serve is off, the task waits
 *   for a person's approval, or another task holds it back).
 * - Queue: open tasks the node's serve starts by itself when a place is free (serve on, approved, not held back).
 * - Running: runs at work. Waiting for me: runs at a gate or a pause, failed runs, and running runs whose agent ended
 *   outside a wait (`agentExited`: nothing drives them until the person restarts the agent or cancels the run).
 *   Done: finished runs, newest first, at most `DONE_SHOWN`.
 *
 * A failed run and a run whose agent ended are errors (`cardError`): the card is drawn red.
 */
import type { Session, TaskRow } from "@kodel-ai/node-client";

export type Column = "backlog" | "queue" | "running" | "waiting" | "done";

export const COLUMNS: readonly { id: Column; title: string }[] = [
  { id: "backlog", title: "Backlog" },
  { id: "queue", title: "Queue" },
  { id: "running", title: "Running" },
  { id: "waiting", title: "Waiting for me" },
  { id: "done", title: "Done" },
];

/** How many finished runs the Done column shows. */
export const DONE_SHOWN = 20;

/** A card: a task no run works on, or a run (with the task it is for, when it has one). */
export type Card =
  | { kind: "task"; project: string; task: TaskRow; column: "backlog" | "queue" }
  | { kind: "run"; project: string; run: Session; column: "running" | "waiting" | "done" };

/** What the board reads of one project. `tasks` is absent where tasks are off or not read yet. */
export interface BoardProject {
  id: string;
  /** Whether the node's serve starts this project's tasks by itself. */
  serve: boolean;
  sessions: Session[];
  tasks?: TaskRow[];
}

const runColumn = (s: Session): "running" | "waiting" | "done" =>
  s.status === "running"
    ? s.agentExited === undefined
      ? "running"
      : "waiting"
    : s.status === "waiting" || s.status === "failed" || s.status === "unreadable"
      ? "waiting"
      : "done";

/** Whether the node's serve would start this task by itself. */
const queued = (p: BoardProject, t: TaskRow): boolean =>
  p.serve && t.state === "todo" && !t.waitsForApproval && (t.blockedBy?.length ?? 0) === 0;

export function boardOf(projects: readonly BoardProject[]): Record<Column, Card[]> {
  const board: Record<Column, Card[]> = {
    backlog: [],
    queue: [],
    running: [],
    waiting: [],
    done: [],
  };
  for (const p of projects) {
    const working = new Set<string>();
    for (const run of p.sessions) {
      const column = runColumn(run);
      if (column !== "done" && run.taskKey !== undefined) working.add(run.taskKey);
      board[column].push({ kind: "run", project: p.id, run, column });
    }
    for (const task of p.tasks ?? []) {
      if (task.state === "done" || working.has(task.key)) continue;
      const column = queued(p, task) ? "queue" : "backlog";
      board[column].push({ kind: "task", project: p.id, task, column });
    }
  }
  const since = (c: Card) => (c.kind === "run" ? c.run.since : 0);
  // What waits the longest comes first; what ran last is on top of Done.
  board.waiting.sort((a, b) => since(a) - since(b));
  board.running.sort((a, b) => since(b) - since(a));
  board.done = board.done.sort((a, b) => since(b) - since(a)).slice(0, DONE_SHOWN);
  return board;
}

/** The task a card is about, if any: what a click opens on the right. */
export const taskOfCard = (c: Card): string | undefined =>
  c.kind === "task" ? c.task.key : c.run.taskKey;

/** The words at the foot of a card: where it stands. */
export function cardNote(c: Card): string {
  if (c.kind === "task") {
    if (c.task.waitsForApproval) return "needs approval";
    if ((c.task.blockedBy?.length ?? 0) > 0) return `blocked by ${c.task.blockedBy?.join(", ")}`;
    if (c.column === "queue") return "queued";
    return c.task.state === "progress" ? "in progress" : "backlog";
  }
  const r = c.run;
  if (r.status === "waiting") {
    const need: Record<string, string> = {
      approve: "approve",
      paused: "paused",
      pipeline_edit: "pipeline change",
      hand_edit: "edited by hand",
    };
    return `${need[r.need ?? ""] ?? "waiting"} · ${r.step}`;
  }
  if (r.status === "failed") return `failed · ${r.step}`;
  if (r.status === "unreadable") return "can't be read";
  if (r.status === "running" && r.agentExited !== undefined) return agentExitedText(r);
  if (r.status === "running") return r.step;
  return r.status === "canceled" ? "canceled" : "done";
}

/** `agent exited (1): <its last error>`: what a run whose agent ended outside a wait says. */
export function agentExitedText(r: Session): string {
  const gone = r.agentExited;
  if (gone === undefined) return "";
  return `agent ${gone.label}${gone.line === undefined ? "" : `: ${gone.line}`}`;
}

/** Whether a card is an error: a failed run, or a run whose agent ended outside a wait. */
export const cardError = (c: Card): boolean =>
  c.kind === "run" &&
  (c.run.status === "failed" || (c.run.status === "running" && c.run.agentExited !== undefined));
