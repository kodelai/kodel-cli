/**
 * The board of the workspace's home: the tasks and the runs of the projects in five columns, the way a person
 * reads them. Pure, so a test reads it without a browser.
 *
 * - Backlog: open tasks no run works on, which the node would not start by itself (its serve is off, the task waits
 *   for a person's approval, or another task holds it back).
 * - Queue: open tasks the node's serve starts by itself when a place is free (serve on, approved, not held back).
 * - Running: runs at work. Waiting for me: runs at a gate or a pause, and failed runs. Done: finished runs, newest
 *   first, at most `DONE_SHOWN`.
 */
import type { Session, TaskRow } from "@kodel-ai/node-client";
import { runStateText } from "./workspace-model";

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
    ? "running"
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
  return runStateText(c.run);
}

/**
 * The colour of a card's status: a task's column; a run's state, where green is only for a run that passed (a
 * canceled one is neutral, a failed one red, though both sit in their column with the others).
 */
export function cardTone(c: Card): string {
  if (c.kind === "task") return c.column;
  switch (c.run.status) {
    case "failed":
    case "unreadable":
      return "failed";
    case "canceled":
      return "canceled";
    default:
      return c.column;
  }
}
