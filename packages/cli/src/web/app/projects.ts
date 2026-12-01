/**
 * The node's projects as the page keeps them (TASK-JEGN): which one is open, the runs of each, and what
 * waits for the person across all of them. Pure, so a test reads it without a browser.
 */
import type { Session } from "../../tui/session";

export interface ProjectView {
  id: string;
  state: "active" | "idle" | "off" | "error" | "missing";
  reason?: string;
  serve?: boolean;
  serving_since?: number;
  counts?: { runs?: number; waiting?: number; agents?: number };
}

/** One thing that waits for a person, with the project it is in (`/v1/inbox`). */
export interface InboxView {
  project: string;
  kind: string;
  run_id?: string;
  task?: string;
  key?: string;
  title?: string;
  node_slug?: string;
  command?: string;
}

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
  };
  const subject = entry.title ?? entry.run_id ?? entry.task ?? entry.key ?? "";
  return `${what[entry.kind] ?? entry.kind}${subject === "" ? "" : ` · ${subject}`}`;
}
