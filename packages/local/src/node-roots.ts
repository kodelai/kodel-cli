/**
 * The checkouts of the node's projects, as one line each: `<base>/roots`, written by the node beside its registry
 * (`projects.yaml`) at every change of it. A project the node knows keeps everything it writes, its config included,
 * in its folder under the state base (`<base>/projects/<id>`), never in the checkout; this file is how a command, the
 * MCP server and the hook find that folder from a working directory. It is plain lines and not YAML because the hook
 * reads it: the hook has a size and a time budget and bundles no YAML parser (`scripts/check-artifact.mjs`).
 *
 * A line is `<id>\t<path>`; the first line names the format. The file is a copy of the registry: a missing one is
 * no project, and the registry is the record.
 */
import { open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const ROOTS_FILE = "roots";
const HEADER = "# kodel roots v1";

/** A project of the node: its id in the registry and the canonical path of its checkout. */
export interface NodeRoot {
  id: string;
  path: string;
}

/** A project of the node found for a folder. */
export interface NodeProject extends NodeRoot {
  /** The state base the node keeps its projects under. */
  base: string;
  /** `<base>/projects/<id>`: the config, the settings, the pipelines, the runs and the tasks of the project. */
  folder: string;
}

export const rootsFile = (base: string): string => join(base, ROOTS_FILE);

/** The folder of a project of the node. */
export const nodeProjectFolder = (base: string, id: string): string => join(base, "projects", id);

/** The text of the file for these projects. A path with a line break or a tab cannot be written, and is refused. */
export function rootsText(roots: readonly NodeRoot[]): string {
  const lines = [HEADER];
  for (const root of roots) {
    if (/[\t\r\n]/.test(root.path) || /[\t\r\n]/.test(root.id)) {
      throw new Error(`${root.path}: a path with a tab or a line break cannot be a project's path`);
    }
    lines.push(`${root.id}\t${root.path}`);
  }
  return `${lines.join("\n")}\n`;
}

/** The projects in a text of the file; a text in another format is none. */
export function parseRoots(text: string): NodeRoot[] {
  const lines = text.split("\n");
  if (lines[0]?.trimEnd() !== HEADER) return [];
  const roots: NodeRoot[] = [];
  for (const line of lines.slice(1)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const id = line.slice(0, tab);
    const path = line.slice(tab + 1).replace(/\r$/, "");
    if (isAbsolute(path)) roots.push({ id, path });
  }
  return roots;
}

/** The projects of the node at `base`; none without the file. */
export async function readRoots(base: string): Promise<NodeRoot[]> {
  try {
    return parseRoots(await readFile(rootsFile(base), "utf8"));
  } catch {
    return [];
  }
}

/** Write the file through a temporary one and a rename, so the hook never reads half of it. */
export async function writeRoots(base: string, roots: readonly NodeRoot[]): Promise<void> {
  const file = rootsFile(base);
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(rootsText(roots));
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

// Where the file system folds case, two spellings of one folder are one.
const fold = (path: string): string =>
  process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;

const isInside = (parent: string, child: string): boolean => {
  const rel = relative(fold(parent), fold(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/**
 * The project of the node whose checkout holds `path` (a real path), the deepest one when checkouts nest; none when
 * no project of the node holds it.
 */
export async function nodeProjectOf(base: string, path: string): Promise<NodeProject | undefined> {
  const at = resolve(path);
  let best: NodeRoot | undefined;
  for (const root of await readRoots(base)) {
    if (!isInside(root.path, at)) continue;
    if (best === undefined || root.path.length > best.path.length) best = root;
  }
  if (best === undefined) return undefined;
  return { ...best, base, folder: nodeProjectFolder(base, best.id) };
}

/**
 * The project of the node whose folder is `folder`; none when it is not one. The folder names its own state base
 * (`<base>/projects/<id>`), so a reader that was given the folder needs no environment to know the project.
 */
export async function nodeProjectOfFolder(folder: string): Promise<NodeProject | undefined> {
  const at = resolve(folder);
  if (basename(dirname(at)) !== "projects") return undefined;
  const base = dirname(dirname(at));
  const id = basename(at);
  const root = (await readRoots(base)).find((r) => r.id === id);
  return root === undefined ? undefined : { ...root, base, folder: nodeProjectFolder(base, id) };
}
