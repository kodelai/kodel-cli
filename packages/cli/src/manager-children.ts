/**
 * The look of the wake-up of a manager of the node (`kodel manager-children`, TASK-JEGN stage 4): a child of the holder
 * of a manager session that prints, on one line, how each run of the agents its conversation started stands. The
 * holder compares it with what it has told (`manager-watch.ts`); nothing of a run's text is here.
 */
import type { RunState } from "@kodel-ai/pipeline-core";
import { workerRunOf } from "./worker-launcher";

/** How a run stands, as a fixed word: a gate waits at a node (`gate:<node>:<attempt>`), or `running`, `paused`, ... */
export function signOf(state: Pick<RunState, "status" | "nodes"> | undefined): string | undefined {
  if (state === undefined) return undefined;
  switch (state.status) {
    case "completed":
    case "failed":
    case "canceled":
    case "paused":
      return state.status;
    case "running": {
      const waiting = Object.values(state.nodes ?? {})
        .filter((node) => node.status === "waiting")
        .sort((a, b) => (a.slug < b.slug ? -1 : 1))[0];
      return waiting === undefined
        ? "running"
        : `gate:${waiting.slug
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, "-")
            .slice(0, 64)}:${waiting.attempt}`;
    }
    default:
      return undefined;
  }
}

/** The run ids of the agents a conversation started, from the listing of a project's sessions. */
export function childRuns(
  rows: readonly { name?: string; parent?: string }[],
  parents: ReadonlySet<string>,
): string[] {
  const runs = new Set<string>();
  for (const row of rows) {
    if (row.parent === undefined || !parents.has(row.parent) || row.name === undefined) continue;
    const run = workerRunOf(row.name);
    if (run !== undefined) runs.add(run.runId);
  }
  return [...runs].sort();
}
