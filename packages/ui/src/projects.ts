/**
 * The node's projects as the page keeps them (TASK-JEGN): which one is open, the runs of each, and what
 * waits for the person across all of them. Pure, so a test reads it without a browser.
 */
import type { InboxView, ProjectView, Session } from "@kodel-ai/node-client";

export type { InboxView, ProjectView } from "@kodel-ai/node-client";

export interface ProjectRuns {
  project: string;
  state: ProjectView["state"];
  reason?: string;
  /** Not read yet: the page shows a placeholder. */
  sessions: Session[] | undefined;
  proposals: number;
}

/** The runs of each project, in the registry's order; a project the node no longer lists is left out. */
export function groupRuns(
  projects: readonly ProjectView[],
  runs: ReadonlyMap<string, { sessions: Session[]; proposals: number }>,
): ProjectRuns[] {
  return projects.map((p) => {
    const got = runs.get(p.id);
    return {
      project: p.id,
      state: p.state,
      ...(p.reason === undefined ? {} : { reason: p.reason }),
      sessions: got?.sessions,
      proposals: got?.proposals ?? 0,
    };
  });
}

/** Whether the node can open a project's runs: one in error or gone has no runtime. */
export const isServed = (p: ProjectView) => p.state !== "error" && p.state !== "missing";

/**
 * The project the page opens, or none when the node serves none of its projects: a broken one is never opened, so
 * the page shows what is wrong with it instead of an error that looks like a node out of reach.
 */
export function projectToOpen(
  projects: readonly ProjectView[],
  remembered: string | undefined,
): string | undefined {
  const id = pickProject(projects, remembered);
  const p = projects.find((x) => x.id === id);
  return p !== undefined && isServed(p) ? p.id : undefined;
}

/** The projects the node lists but cannot open (in error, or their folder gone), each with why. */
export const brokenProjects = (projects: readonly ProjectView[]): ProjectView[] =>
  projects.filter((p) => !isServed(p));

/** The project to open: the one remembered if the node still serves it, else the first it serves. */
export function pickProject(
  projects: readonly ProjectView[],
  remembered: string | undefined,
): string | undefined {
  if (remembered !== undefined && projects.some((p) => p.id === remembered && isServed(p))) {
    return remembered;
  }
  return projects.find(isServed)?.id ?? projects[0]?.id;
}

/** The address an entry of the inbox opens: its run, else its task, else the project's runs. */
export function inboxLink(entry: InboxView): string {
  if (entry.run_id !== undefined) return `#/run/${encodeURIComponent(entry.run_id)}`;
  const task = entry.task ?? entry.key;
  if (task !== undefined) return `#/task/${encodeURIComponent(task)}`;
  return "#/runs";
}

/**
 * Whether an entry waits for the person. `node_serving` (AC-27) only says that the node starts and resumes agents
 * in a project: it is shown, but it is not counted and not drawn as waiting.
 */
export const isWaiting = (entry: InboxView): boolean => entry.kind !== "node_serving";

/** What an entry is about, in a few words. */
export function inboxText(entry: InboxView): string {
  const what: Record<string, string> = {
    gate: "Approve",
    paused: "Resume",
    pipeline_change: "Pipeline change",
    proposal: "Pipeline proposal",
    task_approval: "Approve task",
    task_open: "Close task",
    run_failed: "Run failed",
    worker_gone: "Agent gone",
    worker_stalled: "Agent stalled",
    worker_not_moving: "Agent not moving",
    unreadable: "Can't be read",
    node_serving: "Agents start here",
  };
  const subject = entry.title ?? entry.run_id ?? entry.task ?? entry.key ?? "";
  return `${what[entry.kind] ?? entry.kind}${subject === "" ? "" : ` · ${subject}`}`;
}
