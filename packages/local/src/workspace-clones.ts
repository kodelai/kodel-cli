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
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TemplateSandboxLayer, WorkspaceRecord, WorkspaceUser } from "@kodel-ai/pipeline-core";
import { runCommand } from "./command";
import { withDirLock } from "./dir-lock";
import { git } from "./git";
import { commandSandbox } from "./sandbox";
import {
  createWorkspaceRecord,
  readWorkspaceRecord,
  updateWorkspaceRecord,
} from "./workspace-records";

/** A repository of a project, as the workspace is made with it. */
export interface CloneRepo {
  /** Its folder in the workspace and its name in the catalog: `[a-z0-9][a-z0-9_-]{0,62}`. */
  name: string;
  /** Where the node fetches it from. */
  url: string;
  /** The branch the work starts from. */
  base_branch: string;
  /** Not cloned when the workspace is made: added to it when needed (`addCloneToWorkspace`). */
  lazy?: boolean;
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
  mkdirSync(dirname(input.path), { recursive: true });
  // Made here or refused (EEXIST): a failure below takes the folder away, never one that appeared in between.
  mkdirSync(input.path);
  const path = realpathSync(input.path);
  const made: WorkspaceRecord["repos"] = [];
  try {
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
  } catch (error) {
    // No record names the folder yet: the clones made so far go with it, or the next start finds it taken.
    await rm(path, { recursive: true, force: true });
    throw error;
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

export interface AddedClone {
  stateBase: string;
  /** The project's folder name for its mirrors. */
  project: string;
  /** The workspace of clones it joins, by its record's id. */
  workspace: string;
  repo: CloneRepo;
  /** Checks out the files of the new clone, in the workspace's sandbox. */
  checkout(dir: string): Promise<void>;
}

/**
 * Adds a clone of one more repository of the project to a workspace of clones that exists (TASK-WS), on the
 * workspace's branch. The node clones into a folder of its own beside the workspace, which no sandbox opens, and moves
 * it to `<workspace>/<name>` only when nothing is there in any form (a link, a file, a folder): what is there is left
 * as it is and the addition refused. The record gains the repository before its files are checked out in the sandbox,
 * so the sandbox of the checkout writes it; a failure takes the clone and its entry away again. One addition at a time
 * per workspace.
 */
export async function addCloneToWorkspace(input: AddedClone): Promise<WorkspaceRecord> {
  assertRepo(input.repo);
  const name = input.repo.name;
  const first = readWorkspaceRecord(input.stateBase, input.workspace);
  if (first === undefined || first.isolation !== "clone") {
    throw new Error(`there is no workspace of clones ${input.workspace}`);
  }
  return withDirLock(`${first.path}.add.lock`, async () => {
    const record = readWorkspaceRecord(input.stateBase, input.workspace);
    if (record === undefined || record.status !== "ready") {
      throw new Error(`workspace ${input.workspace} is not ready (${record?.status ?? "gone"})`);
    }
    if (record.repos.some((r) => r.clone_path.toLowerCase() === name.toLowerCase())) {
      throw new Error(`workspace ${record.id} has the repository ${name} already`);
    }
    const branch = record.repos[0]?.branch.replace(/^refs\/heads\//, "");
    if (branch === undefined || !BRANCH.test(branch)) {
      throw new Error(`workspace ${record.id} has no branch to put ${name} on`);
    }
    const root = realpathSync(record.path);
    const dest = join(root, name);
    const taken = () => lstatSync(dest, { throwIfNoEntry: false }) !== undefined;
    if (taken()) throw new Error(`${dest} is already there; it is left as it is`);
    const mirror = await ensureMirror(input.stateBase, input.project, input.repo);
    // Beside the workspace, not in it: the sandbox of the workspace cannot reach the clone while it is made.
    const temp = join(dirname(root), `.add-${record.id}-${name}-${randomBytes(4).toString("hex")}`);
    let moved = false;
    try {
      const { base } = await cloneInto(mirror, temp, input.repo, branch);
      if (taken()) throw new Error(`${dest} is already there; it is left as it is`);
      renameSync(temp, dest);
      moved = true;
      const gitdir = realpathSync(join(dest, ".git"));
      if (gitdir !== join(root, name, ".git")) throw new Error(`${dest} moved while it was added`);
      const updated = await updateWorkspaceRecord(input.stateBase, record.id, (r) => ({
        ...r,
        repos: [
          ...r.repos,
          {
            clone_path: name,
            branch: `refs/heads/${branch}`,
            base_commit: base,
            gitdir,
            common_dir: gitdir,
          },
        ],
      }));
      if (updated === undefined) throw new Error(`workspace ${record.id} is gone`);
      try {
        await input.checkout(dest);
      } catch (error) {
        await updateWorkspaceRecord(input.stateBase, record.id, (r) => ({
          ...r,
          repos: r.repos.filter((x) => x.clone_path !== name),
        })).catch(() => undefined);
        throw error;
      }
      return updated;
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      // Only what the node moved there: a folder someone else put in its place is not the node's to remove.
      if (moved) await rm(dest, { recursive: true, force: true });
      throw error;
    }
  });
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
