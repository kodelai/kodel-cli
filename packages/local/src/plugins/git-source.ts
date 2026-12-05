/**
 * Git sources of plugins (TASK-PC62, docs/plans/plugin_design.md, "Sources"): the node clones a
 * repository at one commit into `<base>/plugins/git/<id>/<commit>/`, with its own credentials, no
 * hooks, no submodules, no prompt. A branch or a tag is resolved to a commit once, when the person adds
 * or updates the plugin; the settings and the trust record hold the commit.
 */
import { execFile } from "node:child_process";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { KodelError } from "@kodel-ai/pipeline-core";
import type { PluginStore } from "./store";

const run = promisify(execFile);

export const GIT_TIMEOUT_MS = 120_000;

/** `-c` settings that keep a clone from running anything of the repository's. */
const SAFE = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.symlinks=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "submodule.recurse=false",
];

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  GIT_CONFIG_NOSYSTEM: "1",
});

async function git(args: string[], cwd?: string): Promise<string> {
  try {
    const { stdout } = await run("git", [...SAFE, ...args], {
      cwd,
      env: gitEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    const text = (err.stderr || err.message).trim().split("\n").slice(-3).join(" ");
    throw new KodelError("PLUGIN_NOT_FOUND", `git ${args[0]} failed: ${text}`, undefined, {
      from: args.at(-1),
    });
  }
}

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Fetch `url` at `ref` (a branch, a tag or a commit) for plugin `id` and return the commit. A commit
 * already fetched is not fetched again. The checkout is kept without its `.git`: only the files are
 * the plugin.
 */
export async function fetchGitSource(
  store: PluginStore,
  id: string,
  url: string,
  ref: string,
): Promise<string> {
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(url) && !/^ssh:\/\/[a-z0-9._-]+@[^:/]/i.test(url)) {
    throw new KodelError(
      "CONFIG_INVALID",
      "a git url must not carry a user, a password or a token",
    );
  }
  if (ref.startsWith("-") || /\s/.test(ref))
    throw new KodelError("INVALID_ARGUMENTS", `not a git ref: ${ref}`);
  const tmp = `${store.gitDir(id, "incoming")}-${process.pid}-${Date.now()}`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(dirname(tmp), { recursive: true });
  try {
    await git(["clone", "--no-checkout", "--no-recurse-submodules", "--quiet", "--", url, tmp]);
    // A ref that is a branch of the remote is checked out as the remote's, not as a local name.
    let target = ref;
    try {
      await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${ref}^{commit}`], tmp);
      target = `refs/remotes/origin/${ref}`;
    } catch {
      // a tag or a commit
    }
    await git(["checkout", "--quiet", "--detach", target], tmp);
    const commit = (await git(["rev-parse", "HEAD"], tmp)).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit))
      throw new KodelError("PLUGIN_NOT_FOUND", `git gave no commit for ${ref}`);
    const dest = store.gitDir(id, commit);
    if (!(await exists(dest))) {
      await rm(`${tmp}/.git`, { recursive: true, force: true });
      await mkdir(dirname(dest), { recursive: true });
      await rename(tmp, dest);
    }
    return commit;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** The latest commit of `ref` on the remote, without fetching the tree (for "is there an update"). */
export async function remoteCommit(url: string, ref: string): Promise<string | undefined> {
  const out = await git(["ls-remote", "--", url, ref]);
  const first = out.split("\n").find((l) => l.trim() !== "");
  return first?.split(/\s+/)[0];
}
