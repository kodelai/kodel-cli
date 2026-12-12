/**
 * Where the project is: the one place that answers it for the CLI, the MCP server, the host and the
 * hooks. This file stays small (node and git only) because the hook binary is bundled from it.
 *
 * A project of the node (`node-roots.ts`) is found first: the checkout the node registered that holds the working
 * directory, its data in its folder under the state base. Otherwise a project is a directory with a committed
 * `.kodel/config.yaml`. The nearest one above the working
 * directory wins (a monorepo may have one per package). Git is used for two things only: the walk
 * does not leave the repository it starts in, and a linked worktree is mapped to the same place in
 * the main checkout, where the runs, the tasks and the config live. Whatever git says is trusted no
 * further than that: a `gitdir:` file is never read here, and anything unexpected means "work in place".
 */
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { git } from "./git-run";
import { type NodeProject, nodeProjectOf, readRoots } from "./node-roots";
import { realPath } from "./real-path";
import { resolveBase } from "./storage-paths";

export const DATA_DIR = ".kodel";

/** The committed project config: the file that makes a folder a project. */
export const CONFIG_FILE = "config.yaml";

export interface ProjectRoot {
  /** The project directory. */
  root: string;
  /**
   * Where the project keeps its data (runs, proposals, the config): the project's folder under the state base for a
   * project of the node (`node`), else `<root>/.kodel`.
   */
  dataDir: string;
  via: "explicit" | "marker" | "worktree" | "node";
  /** The project is one of the node's (`node-roots.ts`): its id and the state base. */
  node?: { id: string; base: string };
  /** The main checkout, when the project was found in a linked worktree of it. */
  worktreeOf?: string;
  /** The walk went above the working directory, with no git repository to bound it. */
  climbed?: boolean;
}

export interface FindProjectOptions {
  /** `--root`: used as is. */
  explicit?: string | undefined;
  /** The environment; `KODEL_ROOT` is looked at. */
  env?: Record<string, string | undefined>;
  /** The home folder, whose `.kodel` belongs to another product; defaults to the user's. */
  home?: string;
  /** The state base the node's projects are found under; by default the one of `env` (`resolveBase`). */
  base?: string;
}

const dataDirOf = (root: string): string => join(root, DATA_DIR);

/** The state base the node's projects are found under; none when it cannot be named. */
function baseOf(options: FindProjectOptions): string | undefined {
  if (options.base !== undefined) return options.base;
  try {
    return resolveBase(options.env ?? process.env, options.home);
  } catch {
    return undefined;
  }
}

const fromNode = (
  project: NodeProject,
  extra: Pick<ProjectRoot, "worktreeOf"> = {},
): ProjectRoot => ({
  root: project.path,
  dataDir: project.folder,
  via: "node",
  node: { id: project.id, base: project.base },
  ...extra,
});

/**
 * The project of the node that holds `path` (a real path), looked up also through the main checkout when `path` is in
 * a linked worktree of it.
 */
async function nodeProjectAt(
  base: string | undefined,
  path: string,
): Promise<ProjectRoot | undefined> {
  // No project of the node: no git to ask (a lookup runs on every command).
  if (base === undefined || (await readRoots(base)).length === 0) return undefined;
  const direct = await nodeProjectOf(base, path);
  if (direct !== undefined) return fromNode(direct);
  const topText = await gitOut(["rev-parse", "--show-toplevel"], path);
  const top = topText === undefined ? undefined : await realOrSelf(topText);
  if (top === undefined || !isInside(top, path)) return undefined;
  const main = await mainCheckout(path);
  if (main === undefined) return undefined;
  const mapped = await nodeProjectOf(base, join(main, relative(top, path)));
  return mapped === undefined ? undefined : fromNode(mapped, { worktreeOf: main });
}

/** A real file or folder, not a link: a repository must not be able to point the marker elsewhere. */
async function isReal(path: string, kind: "file" | "directory"): Promise<boolean> {
  try {
    const info = await lstat(path);
    return kind === "file" ? info.isFile() : info.isDirectory();
  } catch {
    return false;
  }
}

export const hasMarker = async (dir: string) =>
  (await isReal(join(dir, DATA_DIR), "directory")) &&
  (await isReal(join(dir, DATA_DIR, CONFIG_FILE), "file"));

async function realOrSelf(path: string): Promise<string> {
  try {
    return await realPath(path);
  } catch {
    return resolve(path);
  }
}

async function gitOut(args: string[], cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await git(args, cwd);
    const text = stdout.trim();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

/** The project for `cwd`, or none; `findProjectRoot` turns none into the error. */
export async function locateProject(
  cwd: string,
  options: FindProjectOptions = {},
): Promise<ProjectRoot | undefined> {
  const base = baseOf(options);
  const named = options.explicit || options.env?.KODEL_ROOT;
  if (named) {
    const root = resolve(cwd, named);
    const node = await nodeProjectAt(base, await realOrSelf(root));
    if (node !== undefined) return node;
    return { root, dataDir: dataDirOf(root), via: "explicit" };
  }

  const start = await realOrSelf(cwd);
  const node = await nodeProjectAt(base, start);
  if (node !== undefined) return node;
  const topText = await gitOut(["rev-parse", "--show-toplevel"], start);
  const top = topText === undefined ? undefined : await realOrSelf(topText);
  // A top that is not above where we are (an odd answer) is no boundary.
  const bounded = top !== undefined && isInside(top, start) ? top : undefined;
  const home = await realOrSelf(options.home ?? homedir());

  let found: string | undefined;
  for (let dir = start; ; dir = dirname(dir)) {
    if (dir !== home && (await hasMarker(dir))) {
      found = dir;
      break;
    }
    if (dir === bounded || dirname(dir) === dir) break;
  }
  if (found === undefined) return undefined;

  if (bounded !== undefined) {
    const main = await mainCheckout(start);
    if (main !== undefined) {
      const mapped = join(main, relative(bounded, found));
      if (await hasMarker(mapped)) {
        return { root: mapped, dataDir: dataDirOf(mapped), via: "worktree", worktreeOf: main };
      }
    }
  }
  return {
    root: found,
    dataDir: dataDirOf(found),
    via: "marker",
    ...(bounded === undefined && found !== start ? { climbed: true } : {}),
  };
}

/**
 * A project root as one spelling for the same checkout: the real path (a symlink or a case the
 * system folds is one folder), and a linked git worktree of a project is its main checkout. It is
 * what `--root` and `KODEL_ROOT` (used as given by `locateProject`) are brought to wherever the
 * checkout has to be told from another one: the run records, the folder of the proposals.
 */
export async function canonicalRoot(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const real = await realOrSelf(root);
  const node = await nodeProjectAt(baseOf({ env }), real);
  if (node !== undefined) return node.root;
  const topText = await gitOut(["rev-parse", "--show-toplevel"], real);
  const top = topText === undefined ? undefined : await realOrSelf(topText);
  if (top === undefined || !isInside(top, real)) return real;
  const main = await mainCheckout(real);
  if (main === undefined) return real;
  const mapped = join(main, relative(top, real));
  return (await hasMarker(mapped)) ? mapped : real;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The main checkout, when `cwd` is in a linked worktree of it: git's common directory is not the
 * worktree's own, and it is a folder named `.git` (a submodule's, or a bare repository's, is not).
 */
async function mainCheckout(cwd: string): Promise<string | undefined> {
  const common = await gitOut(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  const own = await gitOut(["rev-parse", "--path-format=absolute", "--absolute-git-dir"], cwd);
  if (common === undefined || own === undefined) return undefined;
  const commonDir = await realOrSelf(common);
  if (commonDir === (await realOrSelf(own))) return undefined;
  if (basename(commonDir) !== ".git") return undefined;
  return dirname(commonDir);
}
