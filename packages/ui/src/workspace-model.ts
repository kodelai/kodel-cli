/**
 * The workspace of a wide screen (the desktop app, the web UI on a computer): where the page is, the sessions in
 * its left column and the windows of its right one. Pure, so a test reads it without a browser.
 */
import type { ManagerView, Session, WorkerView } from "@kodel-ai/node-client";

/** What the centre of the workspace shows. A task is not a place: it opens a window on the right. */
export type WsRoute =
  | { kind: "home" }
  | { kind: "run"; id: string }
  /** The task screen of a run: its feed, and its panel beside it, or the panel alone (`only`). */
  | { kind: "work"; project: string; run: string; only: boolean }
  | { kind: "step"; id: string; index: number | "journal" }
  | { kind: "manager"; id: string }
  | { kind: "worker"; project: string; wid: string }
  | { kind: "tasks" }
  | { kind: "settings"; project: string }
  | { kind: "readiness" }
  | { kind: "node-add" }
  | { kind: "task-new"; project?: string }
  | { kind: "onboarding" };

/** Where an address leads: a place in the centre, or a task to open on the right. */
export type WsTarget = { route: WsRoute } | { task: string; project?: string };

/** The address of a session started by hand. */
export const workerHash = (project: string, wid: string): string =>
  `#/worker/${encodeURIComponent(project)}/${encodeURIComponent(wid)}`;

/** The address of the task screen of a run of `project`; with `only`, its run panel alone. */
export const workHash = (project: string, run: string, only = false): string =>
  `#/work/${encodeURIComponent(project)}/${encodeURIComponent(run)}${only ? "/run" : ""}`;

/** The address of a task's window; with its project, so a board of every project opens the right one. */
export const taskHash = (key: string, project?: string): string =>
  `#/task/${encodeURIComponent(key)}${project === undefined ? "" : `?project=${encodeURIComponent(project)}`}`;

const decode = (part: string): string | undefined => {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
};

/**
 * The place an address names. The addresses of the narrow screens lead to the same things here (`#/runs` is the
 * home, `#/task/<key>` a window), so a link a shared screen makes works in both.
 */
export function targetOf(hash: string): WsTarget {
  const step = /^#\/run\/([^/]+)\/(?:step\/(\d+)|(journal))$/.exec(hash);
  if (step?.[1]) {
    const id = decode(step[1]);
    if (id !== undefined) {
      return { route: { kind: "step", id, index: step[3] ? "journal" : Number(step[2]) } };
    }
  }
  const task = /^#\/task\/([^/?]+)(?:\?project=([^&]+))?$/.exec(hash);
  if (task?.[1]) {
    const key = decode(task[1]);
    const project = task[2] === undefined ? undefined : decode(task[2]);
    if (key !== undefined && (task[2] === undefined || project !== undefined)) {
      return project === undefined ? { task: key } : { task: key, project };
    }
  }
  const work = /^#\/work\/([^/]+)\/([^/]+)(\/run)?$/.exec(hash);
  if (work?.[1] && work[2]) {
    const project = decode(work[1]);
    const run = decode(work[2]);
    if (project !== undefined && run !== undefined) {
      return { route: { kind: "work", project, run, only: work[3] !== undefined } };
    }
  }
  const worker = /^#\/worker\/([^/]+)\/([^/]+)$/.exec(hash);
  if (worker?.[1] && worker[2]) {
    const project = decode(worker[1]);
    const wid = decode(worker[2]);
    if (project !== undefined && wid !== undefined) {
      return { route: { kind: "worker", project, wid } };
    }
  }
  const one = /^#\/(run|manager)\/([^/]+)$/.exec(hash);
  if (one?.[1] && one[2]) {
    const id = decode(one[2]);
    if (id !== undefined) {
      return { route: one[1] === "run" ? { kind: "run", id } : { kind: "manager", id } };
    }
  }
  const settings = /^#\/settings\/([^/]+)$/.exec(hash);
  if (settings?.[1]) {
    const project = decode(settings[1]);
    if (project !== undefined) return { route: { kind: "settings", project } };
  }
  if (hash === "#/tasks") return { route: { kind: "tasks" } };
  if (hash === "#/readiness") return { route: { kind: "readiness" } };
  if (hash === "#/node-add") return { route: { kind: "node-add" } };
  const made = /^#\/task-new(?:\/([^/]+))?$/.exec(hash);
  if (made) {
    const project = made[1] === undefined ? undefined : decode(made[1]);
    return { route: project === undefined ? { kind: "task-new" } : { kind: "task-new", project } };
  }
  if (hash === "#/onboarding") return { route: { kind: "onboarding" } };
  return { route: { kind: "home" } };
}

/** The address of a place, the one `targetOf` reads back. */
export function hashOf(route: WsRoute): string {
  switch (route.kind) {
    case "home":
      return "#/";
    case "run":
      return `#/run/${encodeURIComponent(route.id)}`;
    case "step":
      return `#/run/${encodeURIComponent(route.id)}/${
        route.index === "journal" ? "journal" : `step/${route.index}`
      }`;
    case "work":
      return workHash(route.project, route.run, route.only);
    case "manager":
      return `#/manager/${encodeURIComponent(route.id)}`;
    case "worker":
      return workerHash(route.project, route.wid);
    case "tasks":
      return "#/tasks";
    case "settings":
      return settingsHash(route.project);
    case "readiness":
      return "#/readiness";
    case "node-add":
      return "#/node-add";
    case "task-new":
      return route.project === undefined
        ? "#/task-new"
        : `#/task-new/${encodeURIComponent(route.project)}`;
    case "onboarding":
      return "#/onboarding";
  }
}

/** The projects the left column, the board and the inbox are narrowed to: all of them, or one. */
export type ProjectFilter = { all: true } | { all: false; project: string };

/** The sessions a person opened by hand in one project, the most recent first. */
export interface ProjectSessions {
  project: string;
  workers: WorkerView[];
}

/**
 * The left column: the manager sessions of the node, and the sessions a person opened by hand, by project, the project
 * with the most recent session first. The agents of runs work in the background and are not listed: a run is reached
 * from its card or its task. A manager belongs to no project, so a project picked on the left leaves them out.
 */
export function leftColumnOf(
  managers: readonly ManagerView[] | null | undefined,
  workers: ReadonlyMap<string, readonly WorkerView[]>,
  filter: ProjectFilter,
): { managers: ManagerView[]; sessions: ProjectSessions[] } {
  const sessions: ProjectSessions[] = [];
  for (const [project, list] of workers) {
    if (!filter.all && filter.project !== project) continue;
    if (list.length === 0) continue;
    sessions.push({ project, workers: [...list].sort((a, b) => b.last_at - a.last_at) });
  }
  sessions.sort(
    (a, b) =>
      (b.workers[0]?.last_at ?? 0) - (a.workers[0]?.last_at ?? 0) ||
      a.project.localeCompare(b.project),
  );
  return {
    managers: filter.all ? [...(managers ?? [])].sort((a, b) => b.last_at - a.last_at) : [],
    sessions,
  };
}

/** The project a run belongs to, as the node's lists have it. */
export function projectOfRun(
  runs: ReadonlyMap<string, { sessions: Session[] }>,
  id: string,
): string | undefined {
  for (const [project, got] of runs) {
    if (got.sessions.some((s) => s.id === id)) return project;
  }
  return undefined;
}

/** The colour of a session's dot: what it asks of the person first. */
export type Dot = "wait" | "fail" | "run" | "done";

export function dotOf(s: Session): Dot {
  switch (s.status) {
    case "waiting":
      return "wait";
    case "failed":
    case "unreadable":
      return "fail";
    case "running":
      return "run";
    case "done":
    case "canceled":
      return "done";
  }
}

/** A window of the right column. Only tasks open one for now. */
export interface Win {
  kind: "task";
  id: string;
  /** The project of the task; absent for a link that named none (it is the open project's). */
  project?: string;
  folded: boolean;
}

/** Which window: two projects may each have a task of the same key. */
export interface WinRef {
  kind: Win["kind"];
  id: string;
  project?: string;
}

/** How many windows stay unfolded; an older one folds to its bar when a new one opens. */
export const OPEN_WINDOWS = 4;

const same = (a: WinRef, b: WinRef) =>
  a.kind === b.kind && a.id === b.id && a.project === b.project;

/** Fold every window past the newest `OPEN_WINDOWS` unfolded ones. */
function foldOld(wins: Win[]): Win[] {
  let open = 0;
  return wins.map((w) => {
    if (w.folded) return w;
    open += 1;
    return open > OPEN_WINDOWS ? { ...w, folded: true } : w;
  });
}

/** Opens a window on top, unfolded; one already open moves to the top instead of opening twice. */
export function openWindow(wins: readonly Win[], win: WinRef): Win[] {
  const rest = wins.filter((w) => !same(w, win));
  const opened: Win = {
    kind: win.kind,
    id: win.id,
    ...(win.project === undefined ? {} : { project: win.project }),
    folded: false,
  };
  return foldOld([opened, ...rest]);
}

export function closeWindow(wins: readonly Win[], win: WinRef): Win[] {
  return wins.filter((w) => !same(w, win));
}

/** Folds an open window, or unfolds a folded one (which may fold the oldest open one). */
export function toggleWindow(wins: readonly Win[], win: WinRef): Win[] {
  const at = wins.find((w) => same(w, win));
  if (at === undefined) return [...wins];
  if (!at.folded) return wins.map((w) => (same(w, win) ? { ...w, folded: true } : w));
  return openWindow(wins, win);
}

/** The address of the settings of a project. */
export const settingsHash = (project: string): string =>
  `#/settings/${encodeURIComponent(project)}`;
