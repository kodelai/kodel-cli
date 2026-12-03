/**
 * The basic setup of a project: the `.kodel/config.yaml` that `kodel init --yes` writes, and nothing
 * else (no MCP, skills or hooks). Shared by `kodel init` and the node's add of a project.
 */
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { generateProjectId, linesToAdd } from "@kodel-ai/local";

export interface BasicConfigOptions {
  tasks: boolean;
  /** `home` writes `storage: home` and a new `project_id`; `project` writes neither. */
  storage: "home" | "project";
  /** The random source of the `project_id`; for tests. */
  random?: (size: number) => Buffer;
}

export function configText(tasks: boolean, storageLines: string[]): string {
  return [
    "# The Kodel project config. Every key is optional.",
    "version: 1",
    ...storageLines,
    "tasks:",
    `  enabled: ${tasks}`,
    "",
  ].join("\n");
}

/**
 * The text of a new config. `home` (the default of init; a config without the keys still means `project`)
 * writes the two keys that put the history under `~/.kodel/projects/<id>`: the id is made once and committed
 * with the config, so a moved project keeps its history.
 */
export function newConfigText(
  root: string,
  options: BasicConfigOptions & { random?: (size: number) => Buffer },
): string {
  const projectId = generateProjectId(basename(resolve(root)), options.random);
  const storageLines = options.storage === "home" ? linesToAdd(projectId).split("\n") : [];
  return configText(options.tasks, storageLines);
}

const lstatOrNothing = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

/** Creates the config exclusively; an existing file is never touched. `created` says whether it was made. */
export async function writeBasicConfig(
  root: string,
  options: BasicConfigOptions,
): Promise<{ created: boolean }> {
  const dir = join(root, ".kodel");
  const file = join(dir, "config.yaml");
  const dirStat = await lstatOrNothing(dir);
  if (dirStat !== undefined && !dirStat.isDirectory()) {
    throw new Error(
      `${dir} is not a plain folder (a link, or a file): kodel does not write through it`,
    );
  }
  if (dirStat === undefined) {
    // Not recursive: a link that appears here is met as EEXIST and judged again, never followed.
    try {
      await mkdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await lstatOrNothing(dir))?.isDirectory()) {
        throw new Error(
          `${dir} is not a plain folder (a link, or a file): kodel does not write through it`,
        );
      }
    }
  }
  const fileStat = await lstatOrNothing(file);
  if (fileStat?.isSymbolicLink()) {
    throw new Error(`${file} is a link: kodel does not write through it`);
  }
  if (fileStat !== undefined) return { created: false };
  try {
    await writeFile(file, newConfigText(root, options), { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return { created: false };
    throw error;
  }
  return { created: true };
}
