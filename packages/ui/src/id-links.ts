/**
 * Run ids and task keys in an agent's text, as links (docs/plans/agent_cards.md): only ids the node knows, each to the
 * place the rest of the window opens it at. What the node knows is what the window already holds (the runs of every
 * project, the inbox) and the tasks of each project, read once per conversation and again after each of the agent's
 * turns, so a task it has just created links too.
 */
import type { InboxView, TaskRow } from "@kodel-ai/node-client";
import { RUN_ID_PATTERN, TASK_KEY_PATTERN } from "@kodel-ai/pipeline-core/cards";
import { useEffect, useMemo, useState } from "preact/hooks";
import { useClient } from "./context";
import type { IdLink, Linker } from "./md";
import type { RunsByProject } from "./node-data";
import { isServed, type ProjectView } from "./projects";
import { taskHash, workHash } from "./workspace-model";

/** Which project each known id is in. A task key two projects share names both. */
export interface IdIndex {
  runs: ReadonlyMap<string, string>;
  tasks: ReadonlyMap<string, readonly string[]>;
}

export function idIndexOf(
  runs: RunsByProject,
  inbox: readonly InboxView[],
  tasks: ReadonlyMap<string, readonly Pick<TaskRow, "key">[] | undefined>,
): IdIndex {
  const runIds = new Map<string, string>();
  const keys = new Map<string, string[]>();
  const addTask = (key: string, project: string) => {
    const at = keys.get(key);
    if (at === undefined) keys.set(key, [project]);
    else if (!at.includes(project)) at.push(project);
  };
  for (const [project, { sessions }] of runs) {
    for (const s of sessions) {
      runIds.set(s.id, project);
      if (s.taskKey !== undefined) addTask(s.taskKey, project);
    }
  }
  for (const e of inbox) {
    if (e.run_id !== undefined && !runIds.has(e.run_id)) runIds.set(e.run_id, e.project);
    if (e.task !== undefined) addTask(e.task, e.project);
  }
  for (const [project, rows] of tasks) for (const r of rows ?? []) addTask(r.key, project);
  return { runs: runIds, tasks: keys };
}

/**
 * The link of one word, or none. A key that is in several projects goes to `prefer` (the project of a session started
 * on one) when it is one of them; otherwise it stays text, since the window cannot tell which the agent meant.
 */
export function linkerOf(index: IdIndex, prefer?: string): Linker {
  return (word: string): IdLink | undefined => {
    if (RUN_ID_PATTERN.test(word)) {
      const project = index.runs.get(word);
      if (project !== undefined) return { href: workHash(project, word), title: "Open the run" };
    }
    if (!TASK_KEY_PATTERN.test(word)) return undefined;
    const projects = index.tasks.get(word);
    if (projects === undefined) return undefined;
    const project =
      projects.length === 1
        ? projects[0]
        : prefer !== undefined && projects.includes(prefer)
          ? prefer
          : undefined;
    return project === undefined
      ? undefined
      : { href: taskHash(word, project), title: "Open the task" };
  };
}

/** The linker of a conversation; `turnOver` going true reads the tasks again. */
export function useIdLinker(
  data: { runs: RunsByProject; inbox: readonly InboxView[]; projects: readonly ProjectView[] },
  turnOver: boolean,
  prefer?: string,
): Linker {
  const api = useClient();
  const [tasks, setTasks] = useState<ReadonlyMap<string, TaskRow[] | undefined>>(new Map());
  const served = data.projects
    .filter(isServed)
    .map((p) => p.id)
    .join("\n");
  useEffect(() => {
    if (!turnOver) return;
    let live = true;
    for (const id of served === "" ? [] : served.split("\n")) {
      api
        .tasks(id)
        .then((load) => {
          if (live)
            setTasks((old) =>
              new Map(old).set(id, load.status === "ready" ? load.rows : undefined),
            );
        })
        .catch(() => undefined);
    }
    return () => {
      live = false;
    };
  }, [served, turnOver]);
  return useMemo(
    () => linkerOf(idIndexOf(data.runs, data.inbox, tasks), prefer),
    [data.runs, data.inbox, tasks, prefer],
  );
}
