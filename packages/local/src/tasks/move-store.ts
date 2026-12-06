/**
 * kodel's record of the tasks published to another source (`TaskMoveStore`, `kodel task publish`): one YAML file
 * per old key, `<project folder>/task-moves/<key>.yaml` under the state base, never in the repository. The history
 * reads a run's task key through these records (`kodel report`, `history_*`, `manager_*`), so an agent that can
 * write the repository cannot move the history of a task.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { KodelError, type TaskMove, type TaskMoveStore } from "@kodel-ai/pipeline-core";
import { parseTaskMove, taskMoveText } from "@kodel-ai/pipeline-core/node";
import { readText, writeAtomic } from "../exclusive-record";
import { projectHome } from "../project-settings";

/** The folder of the records under the project's folder of the state base. */
export const movesFolder = (projectFolder: string): string => join(projectFolder, "task-moves");

/** A key as a file name: every character that could leave the folder is encoded. */
const fileName = (key: string): string => `${encodeURIComponent(key).replace(/\./g, "%2E")}.yaml`;

export function fileTaskMoveStore(folder: string, clock: () => number = Date.now): TaskMoveStore {
  return {
    async read(key: string): Promise<TaskMove | undefined> {
      const text = await readText(join(folder, fileName(key)));
      if (text === undefined) return undefined;
      try {
        return parseTaskMove(text);
      } catch (error) {
        // A record that cannot be read moves nothing: the history shows the key the run was started with.
        if (error instanceof KodelError) return undefined;
        throw error;
      }
    },
    async moved(move: Omit<TaskMove, "at">): Promise<void> {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const record: TaskMove = { ...move, at: new Date(clock()).toISOString() };
      await writeAtomic(join(folder, fileName(move.from.key)), taskMoveText(record), process.pid);
    },
  };
}

/**
 * The records of the project at `root`, found when first read (the state base needs the project's config): what a
 * host hands its store, so the history reads a run's task key through them. A project whose place cannot be told
 * reads no move.
 */
export function projectTaskMoves(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Pick<TaskMoveStore, "read"> {
  let store: Promise<TaskMoveStore | undefined> | undefined;
  return {
    async read(key: string) {
      store ??= projectHome(root, env).then(
        (home) => fileTaskMoveStore(movesFolder(home.folder)),
        () => undefined,
      );
      return (await store)?.read(key);
    },
  };
}
