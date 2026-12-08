/**
 * The workspace of a wide screen (the desktop app, the web UI on a computer): where the page is, the sessions in
 * its left column and the windows of its right one. Pure, so a test reads it without a browser.
 */
import type { ManagerView, Session, WorkerView } from "@kodel-ai/node-client";

/** What the centre of the workspace shows. A task or a run's panel is not a place: it opens a window on the right. */
export type WsRoute =
  | { kind: "home" }
  | { kind: "run"; id: string }
  /** The task screen of a run: its feed. Its panel is a window of the right column. */
  | { kind: "work"; project: string; run: string }
  | { kind: "step"; id: string; index: number | "journal" }
  | { kind: "manager"; id: string }
  | { kind: "worker"; project: string; wid: string }
  | { kind: "tasks" }
  /** A project's settings, at one section of their menu (`settings-menu.ts`); its first one without. */
  | { kind: "settings"; project: string; section?: string }
  /** The node's settings, at one section of the same menu. */
  | { kind: "readiness"; section?: string }
  | { kind: "node-add" }
  | { kind: "task-new"; project?: string }
  | { kind: "onboarding" }
  /** The pipelines of the projects the filter shows; one pipeline; a new one; an agent's proposal. */
  | { kind: "pipelines" }
  | { kind: "pipeline"; project: string; name: string }
  | { kind: "pipeline-new"; project?: string }
  | { kind: "proposal"; project: string; name: string }
  /** The plugins developed on the node; one of them, at one of its conversations or at the latest. */
  | { kind: "plugins"; proposal?: string }
  | { kind: "plugin"; id: string; session?: string };

/** Where an address leads: a place in the centre, or a task or a run's panel to open on the right. */
export type WsTarget =
  | { route: WsRoute }
  | { task: string; project?: string }
  | { run: string; project: string };

/** The address of a pipeline of `project`. */
export const pipelineHash = (project: string, name: string): string =>
  `#/pipeline/${encodeURIComponent(project)}/${encodeURIComponent(name)}`;

/** The address of an agent's proposal of a pipeline. */
export const proposalHash = (project: string, name: string): string =>
  `#/proposal/${encodeURIComponent(project)}/${encodeURIComponent(name)}`;

/** The address of the plugins developed on the node. */
export const pluginsHash = (): string => "#/plugins";

/** The address of the Plugins window with New plugin filled from an agent's proposal. */
export const pluginProposalHash = (proposal: string): string =>
  `#/plugins/proposal/${encodeURIComponent(proposal)}`;

/** The address of a plugin developed on the node, at one of its conversations or at the latest. */
export const pluginHash = (id: string, session?: string): string =>
  `#/plugin/${encodeURIComponent(id)}${session === undefined ? "" : `/${encodeURIComponent(session)}`}`;

/** The address of a session started by hand. */
export const workerHash = (project: string, wid: string): string =>
  `#/worker/${encodeURIComponent(project)}/${encodeURIComponent(wid)}`;

/** The address of the task screen of a run of `project`. */
export const workHash = (project: string, run: string): string =>
  `#/work/${encodeURIComponent(project)}/${encodeURIComponent(run)}`;

/** The address that opens the window of a run's panel beside the place, which stays (a board card's status). */
export const runWindowHash = (project: string, run: string): string =>
  `${workHash(project, run)}/run`;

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
  const work = /^#\/work\/([^/]+)\/([^/]+)(?:(\/run)|\/review\/([^/]+))?$/.exec(hash);
  if (work?.[1] && work[2]) {
    const project = decode(work[1]);
    const run = decode(work[2]);
    if (project !== undefined && run !== undefined) {
      if (work[3] !== undefined) return { run, project };
      // The review of a gate had an address of its own once; it is done in the feed now.
      return { route: { kind: "work", project, run } };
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
  const pipe = /^#\/(pipeline|proposal)\/([^/]+)\/([^/]+)$/.exec(hash);
  if (pipe?.[2] && pipe[3]) {
    const project = decode(pipe[2]);
    const name = decode(pipe[3]);
    if (project !== undefined && name !== undefined) {
      return { route: { kind: pipe[1] === "proposal" ? "proposal" : "pipeline", project, name } };
    }
  }
  if (hash === "#/pipelines") return { route: { kind: "pipelines" } };
  if (hash === "#/plugins") return { route: { kind: "plugins" } };
  const fromProposal = /^#\/plugins\/proposal\/([^/]+)$/.exec(hash);
  if (fromProposal?.[1]) {
    const proposal = decode(fromProposal[1]);
    if (proposal !== undefined) return { route: { kind: "plugins", proposal } };
  }
  const plugin = /^#\/plugin\/([^/]+)(?:\/([^/]+))?$/.exec(hash);
  if (plugin?.[1]) {
    const id = decode(plugin[1]);
    const session = plugin[2] === undefined ? undefined : decode(plugin[2]);
    if (id !== undefined && (plugin[2] === undefined || session !== undefined)) {
      return {
        route: session === undefined ? { kind: "plugin", id } : { kind: "plugin", id, session },
      };
    }
  }
  const fresh = /^#\/pipeline-new(?:\/([^/]+))?$/.exec(hash);
  if (fresh) {
    const project = fresh[1] === undefined ? undefined : decode(fresh[1]);
    return {
      route: project === undefined ? { kind: "pipeline-new" } : { kind: "pipeline-new", project },
    };
  }
  const settings = /^#\/settings\/([^/]+)(?:\/([a-z-]+))?$/.exec(hash);
  if (settings?.[1]) {
    const project = decode(settings[1]);
    if (project !== undefined)
      return {
        route:
          settings[2] === undefined
            ? { kind: "settings", project }
            : { kind: "settings", project, section: settings[2] },
      };
  }
  if (hash === "#/tasks") return { route: { kind: "tasks" } };
  // The node's settings; `#/readiness` is its older address, still opened by links made before.
  if (hash === "#/node" || hash === "#/readiness") return { route: { kind: "readiness" } };
  const node = /^#\/node\/([a-z-]+)$/.exec(hash);
  if (node?.[1]) return { route: { kind: "readiness", section: node[1] } };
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
      return workHash(route.project, route.run);
    case "manager":
      return `#/manager/${encodeURIComponent(route.id)}`;
    case "worker":
      return workerHash(route.project, route.wid);
    case "tasks":
      return "#/tasks";
    case "settings":
      return settingsHash(route.project, route.section);
    case "readiness":
      return route.section === undefined ? "#/node" : `#/node/${route.section}`;
    case "node-add":
      return "#/node-add";
    case "task-new":
      return route.project === undefined
        ? "#/task-new"
        : `#/task-new/${encodeURIComponent(route.project)}`;
    case "onboarding":
      return "#/onboarding";
    case "pipelines":
      return "#/pipelines";
    case "pipeline":
      return pipelineHash(route.project, route.name);
    case "proposal":
      return proposalHash(route.project, route.name);
    case "pipeline-new":
      return route.project === undefined
        ? "#/pipeline-new"
        : `#/pipeline-new/${encodeURIComponent(route.project)}`;
    case "plugins":
      return route.proposal === undefined ? pluginsHash() : pluginProposalHash(route.proposal);
    case "plugin":
      return pluginHash(route.id, route.session);
  }
}

/** The projects the left column, the board and the inbox are narrowed to: all of them, or one. */
export type ProjectFilter = { all: true } | { all: false; project: string };

/** The sessions a person opened by hand in one project, the most recent first. */
export interface ProjectSessions {
  project: string;
  /** One a task: the newest session on it stands for the others (`folded`); a session on no task stands alone. */
  workers: WorkerView[];
  /** How many older sessions on the same task each listed one stands for, by `wid`; absent: none. */
  folded: Record<string, number>;
}

/** The work of the left column: one entry a task, its latest run, and one a run of no task. */
export interface WorkEntry {
  project: string;
  run: Session;
}

/** How many ended runs the left column keeps beside the ones that run or wait. */
export const ENDED_WORK_LISTED = 8;

const ended = (s: Session) => s.status === "done" || s.status === "canceled";

/**
 * The newest first: a run's id sorts by its start time (`r_<time in base 36>_…`); a run that waits or works stays
 * above the ended ones.
 */
const byWork = (a: WorkEntry, b: WorkEntry) =>
  Number(ended(a.run)) - Number(ended(b.run)) ||
  (a.run.id < b.run.id ? 1 : a.run.id > b.run.id ? -1 : 0);

/**
 * The work of the projects, as one feed a task: the latest run of each task, and each run of no task. The agents a
 * run started are not listed one by one: the run's entry leads to its feed, where all of them are.
 */
export function workOf(
  runs: ReadonlyMap<string, { sessions: readonly Session[] }>,
  filter: ProjectFilter,
): WorkEntry[] {
  const out: WorkEntry[] = [];
  for (const [project, got] of runs) {
    if (!filter.all && filter.project !== project) continue;
    const latest = new Map<string, Session>();
    for (const run of got.sessions) {
      if (run.taskKey === undefined) {
        out.push({ project, run });
        continue;
      }
      // The run that still works or waits is the task's current one, whatever an ended run's id says.
      const known = latest.get(run.taskKey);
      if (known === undefined || byWork({ project, run }, { project, run: known }) < 0) {
        latest.set(run.taskKey, run);
      }
    }
    for (const run of latest.values()) out.push({ project, run });
  }
  out.sort(byWork);
  const live = out.filter((w) => !ended(w.run));
  return [...live, ...out.filter((w) => ended(w.run)).slice(0, ENDED_WORK_LISTED)];
}

/**
 * The left column: the manager sessions of the node, the work (one entry a task's latest run, `workOf`), and the
 * sessions a person opened by hand, by project, the project with the most recent session first. A manager belongs to
 * no project, so a project picked on the left leaves them out.
 */
export function leftColumnOf(
  managers: readonly ManagerView[] | null | undefined,
  workers: ReadonlyMap<string, readonly WorkerView[]>,
  filter: ProjectFilter,
  runs: ReadonlyMap<string, { sessions: readonly Session[] }> = new Map(),
): { managers: ManagerView[]; work: WorkEntry[]; sessions: ProjectSessions[] } {
  const sessions: ProjectSessions[] = [];
  for (const [project, list] of workers) {
    if (!filter.all && filter.project !== project) continue;
    if (list.length === 0) continue;
    const newest = [...list].sort((a, b) => b.last_at - a.last_at);
    const kept: WorkerView[] = [];
    const folded: Record<string, number> = {};
    const byTask = new Map<string, WorkerView>();
    for (const w of newest) {
      const head = w.task === undefined ? undefined : byTask.get(w.task);
      if (head !== undefined) {
        folded[head.wid] = (folded[head.wid] ?? 0) + 1;
        continue;
      }
      if (w.task !== undefined) byTask.set(w.task, w);
      kept.push(w);
    }
    sessions.push({ project, workers: kept, folded });
  }
  sessions.sort(
    (a, b) =>
      (b.workers[0]?.last_at ?? 0) - (a.workers[0]?.last_at ?? 0) ||
      a.project.localeCompare(b.project),
  );
  return {
    managers: filter.all ? [...(managers ?? [])].sort((a, b) => b.last_at - a.last_at) : [],
    work: workOf(runs, filter),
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

/**
 * The colour of a session's dot: what it asks of the person first. Green is only for a run that passed: a canceled
 * one is neutral (`off`), a failed one red.
 */
export type Dot = "wait" | "fail" | "run" | "done" | "off";

export function dotOf(s: Session): Dot {
  switch (s.status) {
    case "waiting":
      return "wait";
    case "failed":
    case "unreadable":
      return "fail";
    case "running":
      // Its agent ended outside a wait, or stopped at its step: the person is wanted.
      return s.agentExited !== undefined ? "fail" : s.agentStopped !== undefined ? "wait" : "run";
    case "done":
      return "done";
    case "canceled":
      return "off";
  }
}

/** The words the engine puts in a waiting run's `step` instead of a step's slug. */
const NEED_WORDS = new Set(["approve", "paused", "pipeline edit", "hand edit"]);

/**
 * The step a run is at, by its slug. A waiting run's `step` is the engine's word for what waits (`approve`, `paused`),
 * not a step: the gate or the pause the person decides names it.
 */
export function runStepOf(s: Session): string | undefined {
  if (s.status !== "waiting") return s.step || undefined;
  return (
    s.decisions?.[0]?.node ??
    /«([^»]+)»/.exec(s.headline ?? "")?.[1] ??
    (NEED_WORDS.has(s.step) ? undefined : s.step || undefined)
  );
}

/** Where a run stands, in the words a person reads on its card and in its task's window: `waiting for you · plan`. */
export function runStateText(s: Session): string {
  const at = (word: string) => {
    const step = runStepOf(s);
    return step ? `${word} · ${step}` : word;
  };
  switch (s.status) {
    case "waiting":
      switch (s.need) {
        case "paused":
          return at("paused");
        case "pipeline_edit":
          return "pipeline change";
        case "hand_edit":
          return "edited by hand";
        default:
          return at("waiting for you");
      }
    case "failed":
      return at("failed");
    case "unreadable":
      return "can't be read";
    case "running":
      return s.step;
    case "canceled":
      return "canceled";
    case "done":
      return "done";
  }
}

/**
 * A window of the right column: a task (its card, runs, sessions and comments), a run's panel (its steps, changes,
 * time and actions), whose id is the run's, a file a run changed or kept, whose id is `fileWinId`, or a step of a
 * pipeline, whose id is `stepWinId`, or where a run or a session works (its Workspace), whose id is `run:<id>` or
 * `session:<wid>`.
 */
export interface Win {
  kind: "task" | "run" | "file" | "step" | "workspace" | "files" | "history" | "wfile";
  id: string;
  /** The project of the task or run; absent for a task link that named none (it is the open project's). */
  project?: string;
  folded: boolean;
}

/** Which window: two projects may each have a task of the same key. */
export interface WinRef {
  kind: Win["kind"];
  id: string;
  project?: string;
}

/**
 * A file of a run as its window shows it: a path the run changed, or an attachment's key (`/attachment:<name>@<v>`);
 * with `since`, its changes since the run reached that gate, else since the run's start.
 */
export interface FileRef {
  run: string;
  path: string;
  since?: { node: string; attempt: number };
}

const FILE_SEP = "\u001f";

/** The id of a file's window: the same file over the same window of changes is one window. */
export const fileWinId = (f: FileRef): string =>
  [f.run, f.path, f.since ? `${f.since.node}:${f.since.attempt}` : ""].join(FILE_SEP);

/** The file a window's id names; none for an id that is not one. */
export function fileRefOf(id: string): FileRef | undefined {
  const [run, path, since, ...rest] = id.split(FILE_SEP);
  if (!run || !path || since === undefined || rest.length > 0) return undefined;
  if (since === "") return { run, path };
  const at = since.lastIndexOf(":");
  const attempt = Number(since.slice(at + 1));
  if (at <= 0 || !Number.isInteger(attempt)) return undefined;
  return { run, path, since: { node: since.slice(0, at), attempt } };
}

/** The id of a step's window: the pipeline and the step. */
export const stepWinId = (pipeline: string, slug: string): string =>
  `${pipeline}${FILE_SEP}${slug}`;

/** The pipeline and the step a step window's id names. */
export function stepRefOf(id: string): { pipeline: string; slug: string } | undefined {
  const [pipeline, slug, ...rest] = id.split(FILE_SEP);
  if (!pipeline || !slug || rest.length > 0) return undefined;
  return { pipeline, slug };
}

/** The name a file's window is titled with: the file's own, or an attachment's without its version. */
export function fileName(path: string): string {
  const bare = path.startsWith("/attachment:")
    ? path.slice("/attachment:".length).replace(/@\d+$/, "")
    : path;
  return bare.slice(bare.lastIndexOf("/") + 1);
}

/** The version of an attachment's key (`/attachment:<name>@<v>`); undefined for a project file. */
export function attachmentVersion(path: string): number | undefined {
  if (!path.startsWith("/attachment:")) return undefined;
  const m = /@(\d+)$/.exec(path);
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

/**
 * An attachment shown at a version older than the latest the run kept: the two versions and the latest's key, to
 * say so and to open the latest. Undefined for a project file, or for the latest itself.
 */
export function olderVersionOf(
  path: string,
  artifacts: readonly { name: string; fileId?: string }[],
): { shown: number; latest: number; latestPath: string } | undefined {
  const shown = attachmentVersion(path);
  if (shown === undefined) return undefined;
  const name = path.slice("/attachment:".length).replace(/@\d+$/, "");
  const latestPath = artifacts.find((a) => a.name === name)?.fileId;
  const latest = latestPath === undefined ? undefined : attachmentVersion(latestPath);
  if (latestPath === undefined || latest === undefined || latest <= shown) return undefined;
  return { shown, latest, latestPath };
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

/** The window an address opens beside the place, or none for an address of a place. */
export function windowOf(target: WsTarget): WinRef | undefined {
  if ("task" in target) {
    return {
      kind: "task",
      id: target.task,
      ...(target.project === undefined ? {} : { project: target.project }),
    };
  }
  if ("run" in target) return { kind: "run", id: target.run, project: target.project };
  return undefined;
}

/** Whether a window is in the column, and folded to its bar or open. */
export function windowState(wins: readonly Win[], win: WinRef): "closed" | "folded" | "open" {
  const at = wins.find((w) => same(w, win));
  return at === undefined ? "closed" : at.folded ? "folded" : "open";
}

/**
 * The toggle of a window from the place it belongs to (the Run button of the task screen): a closed or folded window
 * opens; an open one folds, or closes when it is the only one, so the column goes and the place takes its width.
 */
export function flipWindow(wins: readonly Win[], win: WinRef): Win[] {
  switch (windowState(wins, win)) {
    case "closed":
    case "folded":
      return openWindow(wins, win);
    case "open":
      return wins.length === 1 ? closeWindow(wins, win) : toggleWindow(wins, win);
  }
}

/** The width the centre keeps at least when a window opens on its own beside it (the task screen's run). */
export const CENTER_ROOM = 560;

/**
 * Whether opening a place adds its window by itself: always when the column is there already (the window stacks with
 * the others), otherwise only when the centre keeps `CENTER_ROOM` beside a new column.
 */
export function roomForWindow(
  wins: readonly Win[],
  screen: number,
  widths: { left: number; right: number },
): boolean {
  return wins.length > 0 || screen - widths.left - widths.right >= CENTER_ROOM;
}

/**
 * The runs of a task as its window shows them: the latest, which its Open leads to, and the earlier ones, folded into
 * one line that says how they ended. A task keeps its runs oldest first.
 */
export function taskRunsOf(
  runs: readonly string[],
  sessions: readonly Session[] | undefined,
): { latest: string | undefined; earlier: string[]; ended: string } {
  const latest = runs.at(-1);
  const earlier = runs.slice(0, -1).reverse();
  const words: string[] = [];
  for (const id of earlier) {
    const status = sessions?.find((s) => s.id === id)?.status;
    const word = status === "done" ? "completed" : status;
    if (word !== undefined && !words.includes(word)) words.push(word);
  }
  return { latest, earlier, ended: words.join(", ") };
}

/**
 * A comment kodel wrote on a task for a run (`started by run …`, `run … canceled`), as a grey line of the window
 * ("Run started"); undefined for a person's comment, which is shown as it is. A comment with an author is a person's.
 */
export function systemCommentOf(c: { text: string; by?: string }): string | undefined {
  if (c.by !== undefined && c.by !== "") return undefined;
  const text = c.text.trim();
  const started = /^(started|restarted) by run \S+$/.exec(text);
  if (started) return `Run ${started[1]}`;
  if (/^done: run \S+ completed$/.test(text)) return "Run completed, task done";
  const ended = /^run \S+ (\w+)$/.exec(text);
  if (ended) return `Run ${ended[1]}`;
  return undefined;
}

/** The address of the settings of a project. */
export const settingsHash = (project: string, section?: string): string =>
  `#/settings/${encodeURIComponent(project)}${section === undefined ? "" : `/${section}`}`;

/** Whether a run's title is a slug of its branch (`percent-coupons-lose-a-cent-on-multi-lin`), not words. */
export const isSlugTitle = (title: string): boolean =>
  /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(title.trim());

/** The projects whose listed work has a task run headed by a slug: their tasks are read for the titles. */
export function slugTaskProjects(work: readonly WorkEntry[]): string[] {
  return [
    ...new Set(
      work
        .filter((w) => w.run.taskKey !== undefined && isSlugTitle(w.run.title))
        .map((w) => w.project),
    ),
  ].sort();
}

/** The words a work entry is listed with: its task's title when the run's own is a slug and the task is known. */
export function workTitle(
  entry: WorkEntry,
  tasks: ReadonlyMap<string, readonly { key: string; title: string }[] | undefined>,
): string {
  const { run, project } = entry;
  if (run.taskKey === undefined || !isSlugTitle(run.title)) return run.title;
  const task = tasks.get(project)?.find((t) => t.key === run.taskKey);
  return task?.title.trim() || run.title;
}

/**
 * The row of the left column the open place is: a run, a manager, a task's work or a session; nothing for every other
 * place (the board, a project's settings, the node's), so no row looks open there.
 */
export function leftCurrentOf(route: WsRoute): string | undefined {
  switch (route.kind) {
    case "run":
    case "step":
    case "manager":
      return route.id;
    case "work":
      return route.run;
    case "worker":
      return `${route.project}/${route.wid}`;
    default:
      return undefined;
  }
}
