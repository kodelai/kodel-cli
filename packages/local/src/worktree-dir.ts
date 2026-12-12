/**
 * Where the workspaces of a project are made (TASK-WS, `docs/workspaces.md`). By default outside the project's
 * checkout, in the node's folder for them: `executor.workspaces_dir` of the registry, else `kodel-workspaces` beside the
 * state base (`~/kodel-workspaces` for `~/.kodel`), one folder per project. Never inside the state base, which every
 * sandbox closes. A project's `worktree.dir` still names a folder of its own (relative to the
 * repository, or absolute) for a person who wants them there.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { WorktreeConfig } from "./config";
import { readRegistrySync } from "./node/registry-file";
import { nodeProjectOf } from "./node-roots";
import { realPath } from "./real-path";
import { resolveBase } from "./storage-paths";

export const WORKSPACES_FOLDER = "kodel-workspaces";

const expand = (path: string, home: string): string =>
  path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;

/** The folder of one project inside the node's: its id on the node, else its folder's name and a hash of its path. */
async function projectKey(stateBase: string, root: string): Promise<string> {
  const node = await nodeProjectOf(stateBase, root).catch(() => undefined);
  if (node !== undefined) return node.id;
  const name =
    basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, "-")
      .replace(/^[-.]+/, "")
      .slice(0, 40) || "project";
  return `${name}-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`;
}

/** The folder the workspaces of the project at `root` are made in, absolute. */
export async function worktreesDirOf(input: {
  root: string;
  config: WorktreeConfig;
  env?: Record<string, string | undefined>;
}): Promise<string> {
  const env = input.env ?? process.env;
  if (input.config.dir !== undefined) return resolve(input.root, input.config.dir);
  const root = await realPath(input.root).catch(() => resolve(input.root));
  const home = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
  let stateBase: string | undefined;
  try {
    // The node's state base, as for its records (`nodeStateBase`): this process's, unless the environment given names
    // one. An environment given without it (a command's own) never moves the workspaces to another place.
    const stateDir = env.KODEL_STATE_DIR ?? process.env.KODEL_STATE_DIR;
    stateBase = resolveBase({
      ...process.env,
      ...(stateDir === undefined ? {} : { KODEL_STATE_DIR: stateDir }),
    });
  } catch {
    stateBase = undefined;
  }
  let given: string | undefined;
  if (stateBase !== undefined) {
    try {
      given = readRegistrySync(stateBase).executor?.workspaces_dir;
    } catch {
      // A registry that cannot be read names no folder: the default is used.
    }
  }
  const base =
    given !== undefined
      ? expand(given, home)
      : join(stateBase === undefined ? home : dirname(stateBase), WORKSPACES_FOLDER);
  if (!isAbsolute(base)) return resolve(root, base);
  return join(base, stateBase === undefined ? basename(root) : await projectKey(stateBase, root));
}
