/**
 * The board of the workspace's home: the tasks and the runs of the projects in five columns, the way a person
 * reads them. Pure, so a test reads it without a browser.
 *
 * - Backlog: open tasks no run works on, which the node would not start by itself (no rule takes it, the task waits
 *   for a person's approval, or another task holds it back).
 * - Queue: open tasks the node starts by itself, in its order (`ProjectView.autostart.queue`); while the queue is
 *   stopped (a pause, the node's setting, a limit) the column says why and its cards say it short.
 * - Running: runs at work. Waiting for me: runs at a gate or a pause, failed runs, and running runs whose agent ended
 *   outside a wait (`agentExited`: nothing drives them until the person restarts the agent or cancels the run), or
 *   whose agent stopped at its step (`agentStopped`: nothing wakes it until the person writes to it).
 *   Done: finished runs, and tasks done or closed in their tracker that no run worked on, newest first, at most
 *   `DONE_SHOWN` in all (a task by when it last changed, else when it was made). A task still open whose newest run was
 *   canceled is one card, the task's, in its column: its canceled runs are not in Done beside it.
 *
 * A failed run and a run whose agent ended are errors (`cardError`): the card is drawn red.
 */
import type { AutostartPause, AutostartView, Session, TaskRow } from "@kodel-ai/node-client";
import { runStateText } from "./workspace-model";

export type Column = "backlog" | "queue" | "running" | "waiting" | "done";

export const COLUMNS: readonly { id: Column; title: string }[] = [
  { id: "backlog", title: "Backlog" },
  { id: "queue", title: "Queue" },
  { id: "running", title: "Running" },
  { id: "waiting", title: "Waiting for me" },
  { id: "done", title: "Done" },
];

/** How many cards the Done column shows: finished runs and tasks done with no run, the newest. */
export const DONE_SHOWN = 20;

/** A card: a task no run works on, or a run (with the task it is for, when it has one). */
export type Card =
  | {
      kind: "task";
      project: string;
      task: TaskRow;
      /** Done: the task is done or closed in its tracker, and no run of it is on the board. */
      column: "backlog" | "queue" | "done";
      /** Why a ready task does not start now, short: the queue is paused, full, or no rule takes it. */
      stop?: string;
      /** Its last run was canceled: the task is open again, and this card stands for both. */
      canceled?: boolean;
    }
  | {
      kind: "run";
      project: string;
      run: Session;
      column: "running" | "waiting" | "done";
      /** The title of the run's task, when the project lists it: a run's own title is a slug of its branch. */
      taskTitle?: string;
      /** Another run of the same task is on the board: the card says when it ran, to tell them apart. */
      twin?: boolean;
    };

/** A column of the board with cards: it narrows with the room, down to a width a card still reads at. */
export const BOARD_COLUMN = "minmax(112px, 260px)";

/** The words a card is headed with: the task's title, else the run's. */
export const cardTitle = (c: Card): string =>
  c.kind === "task" ? c.task.title : (c.taskTitle ?? c.run.title);

/** What the board reads of one project. `tasks` is absent where tasks are off or not read yet. */
export interface BoardProject {
  id: string;
  /** Whether and why the node starts this project's tasks by itself; absent from an older node. */
  autostart?: AutostartView;
  sessions: Session[];
  tasks?: TaskRow[];
}

const runColumn = (s: Session): "running" | "waiting" | "done" =>
  s.status === "running"
    ? s.agentExited === undefined && s.agentStopped === undefined
      ? "running"
      : "waiting"
    : s.status === "waiting" || s.status === "failed" || s.status === "unreadable"
      ? "waiting"
      : "done";

/** A task nothing holds back: open, approved, its links let go. */
const ready = (t: TaskRow): boolean =>
  t.state === "todo" && !t.waitsForApproval && (t.blockedBy?.length ?? 0) === 0;

/** Whether the node would start this task by itself: in its queue when it says one, else every ready task. */
const queued = (p: BoardProject, t: TaskRow): boolean =>
  p.autostart !== undefined &&
  (p.autostart.queue === undefined ? ready(t) : p.autostart.queue.includes(t.key));

/** The short words on a queued card when it does not start now; absent when it would. */
function stopOf(a: AutostartView): string | undefined {
  if (!a.setting) return "autostart off";
  if (a.node_paused !== undefined || a.paused !== undefined) return "paused";
  if (a.why !== undefined) return "stopped";
  if (a.full !== undefined) return "waits for a place";
  return undefined;
}

export function boardOf(projects: readonly BoardProject[]): Record<Column, Card[]> {
  const board: Record<Column, Card[]> = {
    backlog: [],
    queue: [],
    running: [],
    waiting: [],
    done: [],
  };
  for (const p of projects) {
    const tasks = new Map((p.tasks ?? []).map((t) => [t.key, t]));
    const working = new Set<string>();
    // The newest run of each task: a task still open whose newest run was canceled is one card, the task's, in its
    // column; its canceled runs do not stand in Done beside it.
    const newest = new Map<string, Session>();
    for (const run of p.sessions) {
      if (run.taskKey === undefined) continue;
      const seen = newest.get(run.taskKey);
      if (seen === undefined || run.since > seen.since) newest.set(run.taskKey, run);
    }
    const reopened = new Set<string>();
    for (const [key, run] of newest) {
      const task = tasks.get(key);
      if (run.status === "canceled" && task !== undefined && task.state !== "done")
        reopened.add(key);
    }
    for (const run of p.sessions) {
      const column = runColumn(run);
      if (column !== "done" && run.taskKey !== undefined) working.add(run.taskKey);
      if (column === "done" && run.taskKey !== undefined && reopened.has(run.taskKey)) continue;
      const title = run.taskKey === undefined ? undefined : tasks.get(run.taskKey)?.title;
      board[column].push({
        kind: "run",
        project: p.id,
        run,
        column,
        ...(title === undefined ? {} : { taskTitle: title }),
      });
    }
    const ran = new Set(p.sessions.flatMap((s) => (s.taskKey === undefined ? [] : [s.taskKey])));
    for (const task of p.tasks ?? []) {
      if (task.state === "done") {
        // A run of it stands for it on the board; one closed in its tracker without a run is a card of its own.
        if (!ran.has(task.key))
          board.done.push({ kind: "task", project: p.id, task, column: "done" });
        continue;
      }
      if (working.has(task.key)) continue;
      const canceled = reopened.has(task.key) ? { canceled: true } : {};
      if (queued(p, task)) {
        const stop = p.autostart === undefined ? undefined : stopOf(p.autostart);
        board.queue.push({
          kind: "task",
          project: p.id,
          task,
          column: "queue",
          ...(stop === undefined ? {} : { stop }),
          ...canceled,
        });
      } else {
        // Ready, yet the node's queue does not have it: no rule takes it (several pipelines, a rule's match).
        const left =
          ready(task) && p.autostart?.queue !== undefined && p.autostart.why === undefined;
        board.backlog.push({
          kind: "task",
          project: p.id,
          task,
          column: "backlog",
          ...(left ? { stop: "no rule starts it" } : {}),
          ...canceled,
        });
      }
    }
  }
  const since = (c: Card) => (c.kind === "run" ? c.run.since : (c.task.changedAt ?? 0));
  // What waits the longest comes first; what ran last is on top of Done.
  board.waiting.sort((a, b) => since(a) - since(b));
  board.running.sort((a, b) => since(b) - since(a));
  board.done = board.done.sort((a, b) => since(b) - since(a)).slice(0, DONE_SHOWN);
  const runsOf = new Map<string, number>();
  const all = [...board.running, ...board.waiting, ...board.done];
  const taskOf = (c: Card) =>
    c.kind === "run" && c.run.taskKey !== undefined ? `${c.project}\n${c.run.taskKey}` : undefined;
  for (const c of all) {
    const k = taskOf(c);
    if (k !== undefined) runsOf.set(k, (runsOf.get(k) ?? 0) + 1);
  }
  for (const c of all) {
    const k = taskOf(c);
    if (c.kind === "run" && k !== undefined && (runsOf.get(k) ?? 0) > 1) c.twin = true;
  }
  return board;
}

/** When a run was last moved, short: `21:04` today, `Dec 7, 21:04` before. */
export function whenText(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const clock = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (new Date(now).toDateString() === d.toDateString()) return clock;
  return `${d.toLocaleString("en", { month: "short" })} ${d.getDate()}, ${clock}`;
}

/** The task a card is about, if any: what a click opens on the right. */
export const taskOfCard = (c: Card): string | undefined =>
  c.kind === "task" ? c.task.key : c.run.taskKey;

/** The words at the foot of a card: where it stands. */
export function cardNote(c: Card): string {
  if (c.kind === "task") {
    const note = taskNote(c);
    return c.canceled ? `${note} · last run canceled` : note;
  }
  const note =
    c.run.status === "running" && c.run.agentExited !== undefined
      ? agentExitedText(c.run)
      : c.run.status === "running" && c.run.agentStopped !== undefined
        ? agentStoppedText(c.run)
        : runStateText(c.run);
  return c.twin ? `${note} · ${whenText(c.run.since)}` : note;
}

/**
 * The longer words of a card's note, for its tooltip: how a task that waits for the person's approval gets started.
 * The window cannot approve a task (the approval is a command of the person's terminal); it can start one by hand.
 */
export function cardNoteHint(c: Card): string | undefined {
  if (c.kind !== "task" || !c.task.waitsForApproval) return undefined;
  return `The node starts this task on its own once you approve it: Approve… opens it beside the board to read and approve (or kodel task approve ${c.task.key} in a terminal). Start runs it now without the approval.`;
}

function taskNote(c: Extract<Card, { kind: "task" }>): string {
  if (c.task.waitsForApproval) return "waits for your approval";
  if ((c.task.blockedBy?.length ?? 0) > 0) return `blocked by ${c.task.blockedBy?.join(", ")}`;
  if (c.stop !== undefined) return c.stop;
  if (c.column === "queue") return "queued";
  if (c.column === "done") return `${c.task.status} · no run`;
  return c.task.state === "progress" ? "in progress" : "backlog";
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

/** `agent exited (1): <its last error>`: what a run whose agent ended outside a wait says. */
export function agentExitedText(r: Session): string {
  const gone = r.agentExited;
  if (gone === undefined) return "";
  return `agent ${gone.label}${gone.line === undefined ? "" : `: ${gone.line}`}`;
}

/** `17:37`: when the agent of a run stopped at its step, in the time of this device; empty when it did not. */
export function agentStoppedClock(r: Session): string {
  if (r.agentStopped === undefined) return "";
  const d = new Date(r.agentStopped.at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** `waiting for you · the agent stopped (17:37)`: what a run whose agent ended its turn at its step says. */
export function agentStoppedText(r: Session): string {
  if (r.agentStopped === undefined) return "";
  return `waiting for you · the agent stopped (${agentStoppedClock(r)})`;
}

/** Whether a card is an error: a failed run, or a run whose agent ended outside a wait. */
export const cardError = (c: Card): boolean =>
  c.kind === "run" &&
  (c.run.status === "failed" || (c.run.status === "running" && c.run.agentExited !== undefined));

/** What the head of the Queue column says, and what its Start/Stop acts on. */
export interface QueueHead {
  /** The pause the button lifts or makes: the node's on the board of every project, else the project's (or the node's,
   * while the node's holds it). Absent: no button (the node's setting is off, or nothing is known yet). */
  target?: { scope: "node" } | { scope: "project"; project: string };
  /** Whether the target is paused now: the button says Start, else Stop. */
  paused: boolean;
  /** When it was paused (and who, which the board does not show: a pause is a person's, not a problem). */
  pause?: AutostartPause;
  /** One line under the title when the queue does not start everything it holds; its full text in `detail`. */
  line?: string;
  detail?: string;
  /**
   * On the board of every project: each project that does not start, why, and whether its own pause holds it (then
   * Start of that project lifts it; the node's button pauses or resumes every project).
   */
  projects?: { id: string; why: string; paused: boolean }[];
}

/**
 * `Paused · 20:37` (`Node paused` for the node's): what the head of the Queue says of a pause. A pause is a person's
 * choice, not a problem, so it is not named who made it; a queue stopped by a problem says why in `line` instead.
 */
export const pauseLine = (node: boolean, pause: AutostartPause, clock: (at: number) => string) =>
  `${node ? "Node paused" : "Paused"} · ${clock(pause.at)}`;

const fullWords = (f: NonNullable<AutostartView["full"]>): string =>
  f.runs >= f.max_runs
    ? `limit reached: ${f.runs} of ${f.max_runs} open runs`
    : `limit reached: ${f.workers} of ${f.max_workers} agents at work`;

/**
 * The head of the Queue column for the projects on the board: one project (`all` false) or every one. Pure.
 */
export function queueHead(projects: readonly BoardProject[], all: boolean): QueueHead {
  const known = projects.flatMap((p) =>
    p.autostart === undefined ? [] : [{ id: p.id, a: p.autostart }],
  );
  const first = known[0];
  if (first === undefined) return { paused: false };
  if (!first.a.setting) {
    return {
      paused: true,
      line: "autostart is off in the node's settings",
      detail: "autostart: false in the node's projects.yaml: no task starts on its own",
    };
  }
  const node = first.a.node_paused;
  if (node !== undefined) return { target: { scope: "node" }, paused: true, pause: node };
  if (all) {
    const stopped = known.filter((k) => k.a.paused !== undefined || k.a.why !== undefined);
    const full = known.filter((k) => k.a.why === undefined && k.a.full !== undefined);
    const projects = [
      ...stopped.map((k) => ({
        id: k.id,
        why: k.a.paused === undefined ? (k.a.why ?? "") : "paused",
        paused: k.a.paused !== undefined,
      })),
      ...full.map((k) => ({
        id: k.id,
        why: k.a.full === undefined ? "" : fullWords(k.a.full),
        paused: false,
      })),
    ];
    const lines = projects.map((p) => `${p.id}: ${p.why}`);
    const [one] = lines;
    return {
      target: { scope: "node" },
      paused: false,
      ...(one === undefined
        ? {}
        : {
            line: lines.length === 1 ? one : `${lines.length} projects do not start`,
            detail: lines.join("\n"),
            projects,
          }),
    };
  }
  const own = first.a;
  if (own.paused !== undefined) {
    return {
      target: { scope: "project", project: first.id },
      paused: true,
      pause: own.paused,
    };
  }
  // A pause after dead workers is lifted by Start, as a person's pause is.
  const dead = own.why?.includes("in a row ended outside a wait") === true;
  const why = own.why ?? (own.full === undefined ? undefined : fullWords(own.full));
  return {
    target: { scope: "project", project: first.id },
    paused: dead,
    ...(why === undefined ? {} : { line: why, detail: why }),
  };
}
