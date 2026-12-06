/**
 * kodel's record of who made or changed a task in a source that does not keep it (`TaskProvenanceStore`): one
 * YAML file per task, `<project folder>/task-provenance/<source>/<key>.yaml` under the state base, never in the
 * repository (an agent could edit a file there, and the record decides whether a task waits for an approval).
 * A record changes under a lock beside it, so an agent's mark and a person's approval are never lost to each other.
 */
import { lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  KodelError,
  type TaskProvenanceRecord,
  type TaskProvenanceStore,
} from "@kodel-ai/pipeline-core";
import { parseTaskProvenance, taskProvenanceText } from "@kodel-ai/pipeline-core/node";
import { readText, writeAtomic } from "../exclusive-record";

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/** The folder of the records under the project's folder of the state base. */
export const provenanceFolder = (projectFolder: string): string =>
  join(projectFolder, "task-provenance");

/** A key as a file name: every character that could leave the folder is encoded. */
const fileName = (key: string): string => {
  const name = encodeURIComponent(key).replace(/\./g, "%2E");
  return `${name}.yaml`;
};

export function fileTaskProvenanceStore(
  folder: string,
  clock: () => number = Date.now,
): TaskProvenanceStore {
  const file = (source: string, key: string) =>
    join(folder, encodeURIComponent(source), fileName(key));

  async function read(source: string, key: string): Promise<TaskProvenanceRecord | undefined> {
    const text = await readText(file(source, key));
    if (text === undefined) return undefined;
    try {
      return parseTaskProvenance(text);
    } catch (error) {
      // A record that cannot be read is an agent's task that waits (fail closed), not a person's.
      if (error instanceof KodelError) return { created_by: "agent" };
      throw error;
    }
  }

  async function change(
    source: string,
    key: string,
    work: (record: TaskProvenanceRecord) => TaskProvenanceRecord,
  ): Promise<TaskProvenanceRecord> {
    const path = file(source, key);
    await mkdir(join(folder, encodeURIComponent(source)), { recursive: true, mode: 0o700 });
    const lock = `${path}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await writeFile(lock, String(process.pid), { flag: "wx" });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const held = await lstat(lock).catch(() => undefined);
        if (!held) continue;
        if (Date.now() - held.mtimeMs > LOCK_STALE_MS) {
          await unlink(lock).catch(() => undefined);
          continue;
        }
        if (Date.now() > deadline) {
          throw new KodelError(
            "TASK_ADAPTER_FAILED",
            `the provenance of ${key} is being changed by another process; try again in a moment`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try {
      const next = work((await read(source, key)) ?? {});
      await writeAtomic(path, taskProvenanceText(next), process.pid);
      return next;
    } finally {
      await unlink(lock).catch(() => undefined);
    }
  }

  const at = (ms: number) => new Date(ms).toISOString();
  const time = (text: string | undefined) => (text === undefined ? 0 : Date.parse(text) || 0);

  return {
    read,
    async created(source, key, run) {
      await change(source, key, (record) => ({
        ...record,
        created_by: "agent",
        created_at: at(clock()),
        ...(run === undefined ? {} : { created_in_run: run }),
      }));
    },
    async edited(source, key) {
      await change(source, key, (record) => ({ ...record, agent_edited_at: at(clock()) }));
    },
    approve(source, key, notBefore) {
      return change(source, key, (record) => {
        // Strictly later than every mark, also when the clock has not moved since.
        const last = Math.max(notBefore, time(record.created_at), time(record.agent_edited_at));
        return { ...record, approved_at: at(Math.max(clock(), last + 1)) };
      });
    },
  };
}
