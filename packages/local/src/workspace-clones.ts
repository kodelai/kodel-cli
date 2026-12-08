/**
 * A workspace of several repositories (TASK-WS, `docs/workspaces.md`): one clone of its own per repository of the
 * project, `<workspace>/<name>/`, made from the node's mirror of the repository. The node keeps the mirrors in
 * `<state base>/repos/<project>/<name>.git`, which no sandbox opens; it only fetches into them and clones out of them,
 * with git hardened so that nothing a repository carries runs as the node (no hooks, no templates, no system or global
 * configuration, no `ext::` transport, no LFS smudge). The files of a clone are checked out in the workspace's sandbox.
 *
 * A clone has its own objects: nothing an agent writes in one workspace reaches another or the mirror. Its `config`,
 * `hooks`, `info` and `objects/info` are made by the node and kept read-only to the sandbox (`git-paths.ts`), so the
 * node's later git calls in the clone never meet something the agent planted there.
 */
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TemplateSandboxLayer, WorkspaceRecord, WorkspaceUser } from "@kodel-ai/pipeline-core";
import { runCommand } from "./command";
import { withDirLock } from "./dir-lock";
import { git } from "./git";
import { commandSandbox } from "./sandbox";
import { createWorkspaceRecord, updateWorkspaceRecord } from "./workspace-records";

/** A repository of a project, as the workspace is made with it. */
export interface CloneRepo {
  /** Its folder in the workspace and its name in the catalog: `[a-z0-9][a-z0-9_-]{0,62}`. */
  name: string;
  /** Where the node fetches it from. */
  url: string;
  /** The branch the work starts from. */
  base_branch: string;
}

export const REPO_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const FETCH_TIMEOUT_MS = 10 * 60_000;

/** The configuration of every git call of the node in a mirror or a clone. */
export const HARDENED_GIT = [
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "init.templateDir=",
  "-c",
  "submodule.recurse=false",
  "-c",
  "fetch.recurseSubmodules=false",
  "-c",
  "core.symlinks=true",
];

/** The environment of every git call of the node in a mirror or a clone: none of the person's or the system's config. */
export const HARDENED_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_ASKPASS: "/bin/false",
};

const hardened = (args: string[], cwd: string, timeoutMs?: number) =>
  git([...HARDENED_GIT, ...args], cwd, HARDENED_ENV, undefined, timeoutMs);

const assertRepo = (repo: CloneRepo): void => {
  if (!REPO_NAME.test(repo.name)) throw new Error(`"${repo.name}" is not a repository name`);
  if (!BRANCH.test(repo.base_branch) || repo.base_branch.includes("..")) {
    throw new Error(`"${repo.base_branch}" is not a branch name`);
  }
  if (repo.url.startsWith("-") || /^ext::/i.test(repo.url)) {
    throw new Error(`"${repo.url.slice(0, 80)}" is not a repository address`);
  }
};

/** The node's mirror of a repository of a project. */
export const mirrorOf = (stateBase: string, project: string, name: string): string =>
  join(stateBase, "repos", project, `${name}.git`);

/** Makes the mirror or brings it up to date: the branches of the repository, nothing it would run. */
export async function ensureMirror(
  stateBase: string,
  project: string,
  repo: CloneRepo,
): Promise<string> {
  assertRepo(repo);
  if (!REPO_NAME.test(project) && !/^[a-z0-9][a-z0-9._-]{0,80}$/.test(project)) {
    throw new Error(`"${project}" is not a project folder`);
  }
  const mirror = mirrorOf(stateBase, project, repo.name);
  mkdirSync(dirname(mirror), { recursive: true, mode: 0o700 });
  return withDirLock(`${mirror}.lock`, async () => {
    if (lstatSync(mirror, { throwIfNoEntry: false }) === undefined) {
      await hardened(["init", "--quiet", "--bare", "--", mirror], dirname(mirror));
      // Kept forever by the node's own collection only: a paused run's commits must not vanish under it.
      await hardened(["config", "gc.auto", "0"], mirror);
      await hardened(["config", "gc.pruneExpire", "never"], mirror);
    }
    await hardened(
      [
        "fetch",
        "--quiet",
        "--prune",
        "--no-tags",
        "--end-of-options",
        repo.url,
        "+refs/heads/*:refs/heads/*",
      ],
      mirror,
      FETCH_TIMEOUT_MS,
    );
    return mirror;
  });
}

/** The folders of a clone's `.git` the node makes and the sandbox keeps read-only. */
export const CLONE_READ_ONLY = ["config", "hooks", "info", join("objects", "info")];

/**
 * A clone of the mirror at `<workspace>/<name>`, on a new branch `branch` from the base, with no files yet: nothing
 * points back at the mirror, and the folders the node will later trust are made by the node.
 */
async function cloneInto(
  mirror: string,
  dest: string,
  repo: CloneRepo,
  branch: string,
): Promise<{ base: string; gitdir: string }> {
  mkdirSync(dirname(dest), { recursive: true });
  if (lstatSync(dest, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`${dest} is already there`);
  }
  await hardened(
    ["clone", "--quiet", "--no-checkout", "--no-hardlinks", "--template=", "--", mirror, dest],
    dirname(dest),
    FETCH_TIMEOUT_MS,
  );
  const base = (
    await hardened(
      [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `refs/remotes/origin/${repo.base_branch}^{commit}`,
      ],
      dest,
    )
  ).stdout.trim();
  await hardened(["branch", "--no-track", "--end-of-options", branch, base], dest);
  await hardened(["symbolic-ref", "HEAD", `refs/heads/${branch}`], dest);
  // Nothing in the clone names the mirror: the sandbox could not read it anyway, and a record of the node's place is not
  // the agent's to see.
  await hardened(["remote", "remove", "origin"], dest);
  const gitdir = join(dest, ".git");
  for (const sub of ["hooks", "info", join("objects", "info")])
    mkdirSync(join(gitdir, sub), { recursive: true });
  writeFileSync(join(gitdir, "info", "exclude"), "", { flag: "a" });
  return { base, gitdir: realpathSync(gitdir) };
}

export interface NewCloneWorkspace {
  stateBase: string;
  /** The project's folder name for its mirrors (its id on the node). */
  project: string;
  /** The project's checkout or folder, as its records are listed by. */
  projectRoot: string;
  /** The workspace folder, not there yet. */
  path: string;
  repos: CloneRepo[];
  branch: string;
  owner: WorkspaceUser;
  task?: string;
  /** The template the workspace is made with, and the node's layer of it (pinned on the record before the checkout). */
  template?: string;
  sandbox_layer?: TemplateSandboxLayer;
  /** Leaves the record `preparing` after the checkout: `post_setup` comes next and says when it is ready. */
  stayPreparing?: boolean;
  /** Checks out the files of each clone, in the workspace's sandbox; the node never writes them itself. */
  checkout(dir: string): Promise<void>;
}

/**
 * Makes a workspace of clones and its record (`isolation: "clone"`). A failure takes the folder away and leaves the
 * record `failed` with why.
 */
export async function makeCloneWorkspace(input: NewCloneWorkspace): Promise<WorkspaceRecord> {
  if (input.repos.length === 0) throw new Error("a workspace of clones needs a repository");
  const names = new Set<string>();
  for (const repo of input.repos) {
    assertRepo(repo);
    if (names.has(repo.name.toLowerCase())) throw new Error(`"${repo.name}" is named twice`);
    names.add(repo.name.toLowerCase());
  }
  if (lstatSync(input.path, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`${input.path} is already there`);
  }
  mkdirSync(input.path, { recursive: true });
  const path = realpathSync(input.path);
  const made: WorkspaceRecord["repos"] = [];
  for (const repo of input.repos) {
    const mirror = await ensureMirror(input.stateBase, input.project, repo);
    const dest = join(path, repo.name);
    const { base, gitdir } = await cloneInto(mirror, dest, repo, input.branch);
    made.push({
      clone_path: repo.name,
      branch: `refs/heads/${input.branch}`,
      base_commit: base,
      gitdir,
      common_dir: gitdir,
    });
  }
  const record = createWorkspaceRecord(input.stateBase, {
    project: input.projectRoot,
    path,
    owner: input.owner,
    ...(input.task === undefined ? {} : { task: input.task }),
    ...(input.template === undefined ? {} : { template: input.template }),
    ...(input.sandbox_layer === undefined ? {} : { sandbox_layer: input.sandbox_layer }),
    isolation: "clone",
    status: "preparing",
    repos: made,
  });
  try {
    for (const repo of made) await input.checkout(join(path, repo.clone_path));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateWorkspaceRecord(input.stateBase, record.id, (r) => ({
      ...r,
      status: "failed",
      error_message: `checkout failed: ${message.slice(0, 2_000)}`,
    }));
    await rm(path, { recursive: true, force: true });
    throw error;
  }
  if (input.stayPreparing === true) return record;
  return (
    (await updateWorkspaceRecord(input.stateBase, record.id, (r) => ({ ...r, status: "ready" }))) ??
    record
  );
}

/** Checks out the files of a clone in the workspace's sandbox: the node never writes them as itself. */
export async function checkoutInSandbox(
  stateBase: string,
  area: string,
  dir: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const sandbox = commandSandbox({
    stateBase,
    env: { KODEL_SANDBOX: process.env.KODEL_SANDBOX, ...env },
  })(area);
  const result = await runCommand("git checkout -q -f", {
    cwd: dir,
    inheritEnv: false,
    env: { PATH: env.PATH ?? process.env.PATH ?? "/usr/bin:/bin", ...HARDENED_ENV },
    timeoutMs: FETCH_TIMEOUT_MS,
    sandbox: () => ({ sandbox, area }),
  });
  if (result.exit !== 0) throw new Error(`git checkout failed: ${result.tail.slice(-1_000)}`);
}
