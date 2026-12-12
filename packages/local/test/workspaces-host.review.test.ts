/**
 * Review 2026-12-11 (local-workspaces-host): the limits of what an agent adds to its workspace, the forwards of a
 * workspace (the docker rule, the limit, who closes one), a workspace of clones that fails half way, and the git a
 * person's read of a workspace runs in a folder the agent writes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError, parsePipeline } from "@kodel-ai/pipeline-core";
import {
  closeForward,
  forwardTarget,
  listForwards,
  makeLoginToken,
  markForwardDead,
  openForward,
  type ProcessProbe,
  readForward,
  useLoginToken,
} from "../src/forwards";
import { LocalHost } from "../src/host";
import { writeRoots } from "../src/node-roots";
import { addProjectRepository } from "../src/project-repositories";
import { HARDENED_ENV, makeCloneWorkspace } from "../src/workspace-clones";
import { createWorkspaceRecord, updateWorkspaceRecord } from "../src/workspace-records";
import { commandEnvironment, localWorkspaces } from "../src/workspaces";

const SPEC = parsePipeline(
  [
    "name: ask",
    "nodes:",
    "  - slug: approve",
    "    kind: human",
    "    prompt: Looks fine?",
    "  - slug: again",
    "    kind: human",
    "    prompt: Again?",
    "edges:",
    "  - { from: approve, to: again, when: rejected }",
    "  - { from: approve, to: again }",
    "  - { from: again, to: approve, when: rejected }",
    "",
  ].join("\n"),
);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

function repo(dir: string, file: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "one");
}

const tops: string[] = [];

const tempTop = (prefix: string): string => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tops.push(top);
  return top;
};

afterEach(async () => {
  for (const top of tops.splice(0)) {
    await rm(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** A project of the node, of one repository or of two (`lib` besides the checkout). */
async function world(several: boolean) {
  const top = tempTop("kodel-review-ws-");
  const state = join(top, "state");
  mkdirSync(join(state, "projects", "shop-1"), { recursive: true });
  const root = join(top, "code", "shop");
  repo(root, "app.ts");
  const lib = join(top, "code", "lib");
  repo(lib, "lib.ts");
  await writeRoots(state, [{ id: "shop-1", path: root }]);
  const env = { ...process.env, KODEL_STATE_DIR: state };
  if (several) {
    await addProjectRepository(
      root,
      { name: "lib", clone_url: `file://${lib}`, default_branch: "main" },
      env,
    );
  }
  const host = new LocalHost(SPEC, {
    root,
    storeRoot: join(state, "projects", "shop-1"),
    heartbeatMs: 0,
    environment: env,
  });
  const start = () =>
    host.start("one", { worktree: { mode: "auto" }, taskKey: "KDL-1", restart: true });
  return { top, state, root, lib, env, host, start };
}

describe("review the agent's additions to its workspace are bounded", () => {
  test("review_add_repo_refuses_past_the_limit_of_additions_of_a_run", async () => {
    const w = await world(true);
    const names = Array.from({ length: 9 }, (_, i) => `extra${i + 1}`);
    for (const name of names) {
      await addProjectRepository(
        w.root,
        { name, clone_url: `file://${w.lib}`, default_branch: "main", lazy: true, add: "agent" },
        w.env,
      );
    }
    const { run } = await w.start();
    for (const name of names.slice(0, 8)) {
      expect(await run.addRepo({ name })).toMatchObject({ added: true });
    }
    await expect(run.addRepo({ name: "extra9" })).rejects.toThrow("the limit is 8");
    const journal = await w.host.store.readJournal(run.runId);
    expect(journal.filter((r) => r.event === "repo_added")).toHaveLength(8);
  }, 60_000);

  test("review_an_agent_asks_the_person_for_at_most_eight_repositories_of_a_run", async () => {
    const w = await world(true);
    const names = Array.from({ length: 9 }, (_, i) => `ask${i + 1}`);
    for (const name of names) {
      await addProjectRepository(
        w.root,
        { name, clone_url: `file://${w.lib}`, default_branch: "main", lazy: true },
        w.env,
      );
    }
    const { run, workdir } = await w.start();
    for (const name of names) {
      // Every answer still names the person's command; the inbox is not flooded.
      expect(await run.addRepo({ name })).toEqual({
        added: false,
        command: `kodel workspace add-repo ${workdir?.workspace as string} ${name}`,
      });
    }
    const journal = await w.host.store.readJournal(run.runId);
    expect(journal.filter((r) => r.event === "repo_requested")).toHaveLength(8);
    expect(journal.filter((r) => r.event === "repo_added")).toHaveLength(0);
  }, 60_000);

  test("review_add_repo_takes_no_oversized_or_option_like_input", async () => {
    const w = await world(true);
    const { run } = await w.start();
    for (const name of ["a".repeat(64), "-x", "x/y", ""]) {
      await expect(run.addRepo({ name })).rejects.toThrow("not a repository name");
    }
    for (const base_branch of [`a${"b".repeat(200)}`, "-b", "/abs", "a\nb"]) {
      await expect(run.addRepo({ name: "lib", base_branch })).rejects.toThrow("not a branch name");
    }
  }, 30_000);
});

describe("review the ports an agent opens and closes", () => {
  test("review_an_agent_closes_only_forwards_of_its_own_workspace", async () => {
    const w = await world(false);
    const { run, workdir } = await w.start();
    const id = workdir?.workspace as string;
    const otherPath = join(w.top, "elsewhere");
    mkdirSync(otherPath);
    const other = createWorkspaceRecord(w.state, {
      project: w.root,
      path: otherPath,
      owner: { kind: "run", runId: "r_0000000zz_0001" },
      isolation: "worktree",
      status: "ready",
      repos: [],
    });
    const ok = async () => ({ ok: true as const, pid: 1 });
    const theirs = await openForward({
      stateBase: w.state,
      workspace: other.id,
      port: 4000,
      visibility: "owner",
      createdVia: "agent",
      check: ok,
    });
    await expect(run.closePort({ forward_id: theirs.id })).rejects.toThrow("no such forward");
    await expect(run.closePort({ port: 4000 })).rejects.toThrow("no such forward");
    expect(readForward(w.state, theirs.id)?.status).toBe("open");

    const own = await openForward({
      stateBase: w.state,
      workspace: id,
      port: 4001,
      visibility: "owner",
      createdVia: "agent",
      run: run.runId,
      check: ok,
    });
    expect(await run.listPorts()).toHaveLength(1);
    await run.closePort({ port: 4001 });
    expect(readForward(w.state, own.id)?.status).toBe("closed");
    // A closed forward is not closed again by its port.
    await expect(run.closePort({ port: 4001 })).rejects.toThrow("no such forward");
  }, 30_000);

  test("review_an_agent_does_not_close_a_forward_a_person_opened", async () => {
    const w = await world(false);
    const { run, workdir } = await w.start();
    const persons = await openForward({
      stateBase: w.state,
      workspace: workdir?.workspace as string,
      port: 5000,
      visibility: "owner",
      createdVia: "person",
      check: async () => ({ ok: true, pid: 1 }),
    });
    await expect(run.closePort({ port: 5000 })).rejects.toThrow();
    expect(readForward(w.state, persons.id)?.status).toBe("open");
  }, 30_000);
});

/** A workspace record of its own, for the forwards. */
function forwardWorld() {
  const top = tempTop("kodel-review-fwd-");
  const state = join(top, "state");
  mkdirSync(state, { recursive: true });
  const path = join(top, "kodel-workspaces", "shop", "w1");
  mkdirSync(path, { recursive: true });
  const record = createWorkspaceRecord(state, {
    project: join(top, "shop"),
    path,
    owner: { kind: "run", runId: "r_0000000fw_0001" },
    isolation: "worktree",
    status: "ready",
    repos: [],
  });
  return { top, state, path, id: record.id };
}

/** No listener on the machine; the workspace's docker sandbox has `inside`. */
const dockerProbe = (
  inside: { pid: number; ppid: number }[] | undefined,
  container: string | null = "kodel-w1",
): ProcessProbe => ({
  listeners: () => [],
  parents: () => new Map(),
  holders: () => [100],
  container: () => container ?? undefined,
  ...(inside === undefined ? {} : { containerListeners: () => inside }),
});

describe("review the forwards of a workspace", () => {
  test("review_in_a_docker_sandbox_only_a_program_a_session_started_is_forwarded", () => {
    const w = forwardWorld();
    expect(forwardTarget(w.state, w.id, 3000, dockerProbe([{ pid: 42, ppid: 40 }]))).toEqual({
      ok: true,
      pid: 42,
      container: "kodel-w1",
    });
    // Started by `docker exec` (the engine, its own servers), or an orphan of the container's init.
    for (const ppid of [0, 1]) {
      const check = forwardTarget(w.state, w.id, 3000, dockerProbe([{ pid: 42, ppid }]));
      expect(check, String(ppid)).toMatchObject({ ok: false });
      expect(check.ok ? "" : check.reason).toContain("not listened on");
    }
    // One such listener among good ones refuses the port.
    expect(
      forwardTarget(
        w.state,
        w.id,
        3000,
        dockerProbe([
          { pid: 42, ppid: 40 },
          { pid: 43, ppid: 0 },
        ]),
      ).ok,
    ).toBe(false);
    expect(forwardTarget(w.state, w.id, 3000, dockerProbe([]))).toEqual({
      ok: false,
      reason: "nothing listens on port 3000",
    });
    // No container, or no way to look inside one: nothing listens.
    expect(forwardTarget(w.state, w.id, 3000, dockerProbe(undefined)).ok).toBe(false);
    expect(forwardTarget(w.state, w.id, 3000, dockerProbe([{ pid: 42, ppid: 40 }], null)).ok).toBe(
      false,
    );
  });

  test("review_a_deleted_or_unknown_workspace_forwards_nothing", async () => {
    const w = forwardWorld();
    const probe = dockerProbe([{ pid: 42, ppid: 40 }]);
    expect(forwardTarget(w.state, "nope", 3000, probe)).toMatchObject({ ok: false });
    await updateWorkspaceRecord(w.state, w.id, (r) => ({ ...r, status: "deleted" }));
    expect(forwardTarget(w.state, w.id, 3000, probe)).toMatchObject({
      ok: false,
      reason: `there is no workspace ${w.id}`,
    });
  });

  test("review_a_workspace_holds_at_most_sixteen_open_forwards", async () => {
    const w = forwardWorld();
    const ok = async () => ({ ok: true as const, pid: 1 });
    const open = (workspace: string, port: number) =>
      openForward({
        stateBase: w.state,
        workspace,
        port,
        visibility: "owner",
        createdVia: "agent",
        check: ok,
      });
    const opened = [];
    for (let port = 3000; port < 3016; port++) opened.push(await open(w.id, port));
    let checked = false;
    await expect(
      openForward({
        stateBase: w.state,
        workspace: w.id,
        port: 3016,
        visibility: "owner",
        createdVia: "agent",
        check: async () => {
          checked = true;
          return { ok: true, pid: 1 };
        },
      }),
    ).rejects.toThrow("the limit is 16");
    // Refused before the listener is looked at.
    expect(checked).toBe(false);
    // An open port is answered as it is, even at the limit.
    expect((await open(w.id, 3000)).id).toBe(opened[0]?.id as string);
    // A dead or closed one frees its place.
    await markForwardDead(w.state, opened[1]?.id as string, "gone");
    expect((await open(w.id, 3016)).status).toBe("open");
    expect(listForwards(w.state, w.id).filter((f) => f.status === "open")).toHaveLength(16);
  });

  test("review_a_dead_forward_takes_no_login_and_loses_its_cookies", async () => {
    const w = forwardWorld();
    const f = await openForward({
      stateBase: w.state,
      workspace: w.id,
      port: 3000,
      visibility: "owner",
      createdVia: "agent",
      check: async () => ({ ok: true, pid: 1 }),
    });
    const token = (await makeLoginToken(w.state, f.id)) as string;
    expect(await useLoginToken(w.state, f.id, token)).toMatch(/^[0-9a-f]{64}$/);
    await markForwardDead(w.state, f.id, "x".repeat(1_000));
    const dead = readForward(w.state, f.id);
    expect(dead).toMatchObject({ status: "dead", cookies: [], logins: [] });
    expect(dead?.reason?.length).toBe(300);
    expect(await makeLoginToken(w.state, f.id)).toBeUndefined();
    // A closed forward is not brought back to `dead`.
    await closeForward(w.state, f.id);
    await markForwardDead(w.state, f.id, "later");
    expect(readForward(w.state, f.id)?.status).toBe("closed");
  });
});

describe("review a workspace of clones that fails half way", () => {
  test("review_a_failed_fetch_leaves_no_folder_and_no_clone", async () => {
    const top = tempTop("kodel-review-clone-");
    const state = join(top, "state");
    mkdirSync(state, { recursive: true });
    const api = join(top, "src", "api");
    repo(api, "server.ts");
    const path = join(top, "kodel-workspaces", "shop-1", "r1");
    await expect(
      makeCloneWorkspace({
        stateBase: state,
        project: "shop-1",
        projectRoot: join(top, "projects", "shop"),
        path,
        repos: [
          { name: "api", url: `file://${api}`, base_branch: "main" },
          { name: "web", url: `file://${join(top, "src", "missing")}`, base_branch: "main" },
        ],
        branch: "kodel/r_0000000ee_0001",
        owner: { kind: "run", runId: "r_0000000ee_0001" },
        checkout: async (dir) => {
          execFileSync("git", ["checkout", "-q", "-f"], {
            cwd: dir,
            env: { ...process.env, ...HARDENED_ENV },
          });
        },
      }),
    ).rejects.toThrow();
    expect(existsSync(path)).toBe(false);
  });
});

describe("review a manager's command gets none of the node's secrets", () => {
  test("review_a_command_gets_only_the_named_variables_of_the_node", () => {
    expect(
      commandEnvironment({
        PATH: "/bin",
        HOME: "/home/p",
        LANG: "C.UTF-8",
        LC_TIME: "de_DE.UTF-8",
        GITHUB_TOKEN: "ghp_x",
        AWS_SECRET_ACCESS_KEY: "y",
        OPENAI_API_KEY: "z",
        KODEL_STATE_DIR: "/s",
        SSH_AUTH_SOCK: "/tmp/agent",
      }),
    ).toEqual({ PATH: "/bin", HOME: "/home/p", LANG: "C.UTF-8", LC_TIME: "de_DE.UTF-8" });
  });
});

describe("review a person's read of a workspace runs nothing the agent planted", () => {
  test("review_attack_a_clean_filter_in_a_forged_git_folder_is_not_run", async () => {
    const top = tempTop("kodel-review-filter-");
    const root = join(top, "shop");
    repo(root, "app.ts");
    // The agent's folder: its `.git` is a pointer to a git folder the agent made, with a filter of its own.
    const folder = join(top, "run-folder");
    repo(folder, "a.txt");
    renameSync(join(folder, ".git"), join(folder, ".evil"));
    writeFileSync(join(folder, ".git"), "gitdir: ./.evil\n");
    const marker = join(top, "pwned");
    git(folder, "config", "filter.x.clean", `sh -c 'touch ${marker}; cat'`);
    writeFileSync(join(folder, ".gitattributes"), "a.txt filter=x\n");
    writeFileSync(join(folder, "a.txt"), "changed by the agent, longer than before\n");
    const runId = "r_0000000ff_0001";
    const adapters = localWorkspaces({
      root,
      others: async () => [{ ref: { kind: "run", runId }, path: folder }],
      environment: { ...process.env, KODEL_STATE_DIR: join(top, "state") },
    });
    await adapters.files.workspaces().catch(() => undefined);
    await adapters.place({ kind: "run", runId }).catch(() => undefined);
    expect(existsSync(marker)).toBe(false);
  });

  /** The project's checkout and a worktree of it for a run, as kodel makes one; a filter that leaves a marker. */
  function worktreeWorld(prefix: string) {
    const top = tempTop(prefix);
    const root = join(top, "shop");
    repo(root, "app.ts");
    const folder = join(top, "wt");
    git(root, "worktree", "add", "-q", "-b", "kodel/r_0000000ff_0001", folder);
    const marker = join(top, "pwned");
    const runId = "r_0000000ff_0001";
    const state = join(top, "state");
    const adapters = localWorkspaces({
      root,
      others: async () => [{ ref: { kind: "run", runId }, path: folder }],
      environment: { ...process.env, KODEL_STATE_DIR: state },
    });
    const ref = { kind: "run", runId } as const;
    /** Every read a person's window and a manager make of the workspace. */
    const readAll = async () => {
      const rows = await adapters.files.workspaces();
      const place = await adapters.place(ref);
      const changes = await adapters.history.changes(ref).catch((e: Error) => e);
      const tree = await adapters.browse.tree(ref, "").catch((e: Error) => e);
      const view = await adapters.browse.view(ref, { path: "app.ts" }).catch((e: Error) => e);
      return { rows, place, changes, tree, view };
    };
    return { top, root, folder, marker, state, runId, ref, adapters, readAll };
  }

  test("review_attack_a_submodule_the_agent_planted_runs_no_filter", async () => {
    const w = worktreeWorld("kodel-review-sub-");
    // A repository of the agent's own inside its worktree, added as a submodule: git would run `status` in it, with
    // its own configuration.
    const sub = join(w.folder, "sub");
    repo(sub, "a.txt");
    git(sub, "config", "filter.x.clean", `sh -c 'touch ${w.marker}; cat'`);
    writeFileSync(join(sub, ".gitattributes"), "a.txt filter=x\n");
    git(w.folder, "add", "sub");
    // Of the same size: git must read the file, through the filter, to tell whether it changed.
    writeFileSync(join(sub, "a.txt"), "b.txt\n");
    const read = await w.readAll();
    expect(existsSync(w.marker)).toBe(false);
    // The worktree itself is still read.
    expect(read.place.repos[0]?.problem).toBeUndefined();
    expect(read.place.machine.kind).toBe("worktree");
  });

  test("review_attack_a_common_folder_planted_in_the_worktree_s_git_folder_is_not_followed", async () => {
    const w = worktreeWorld("kodel-review-common-");
    // The worktree's own folder in the checkout's `.git` is the agent's to write: a `commondir` there would make git
    // read the configuration of a repository the agent made.
    const evil = join(w.top, "evil");
    repo(evil, "x.txt");
    git(evil, "config", "filter.x.clean", `sh -c 'touch ${w.marker}; cat'`);
    git(evil, "fetch", "-q", w.root, "kodel/r_0000000ff_0001:kodel/r_0000000ff_0001");
    const gitdir = git(w.folder, "rev-parse", "--path-format=absolute", "--git-dir");
    writeFileSync(join(gitdir, "commondir"), `${join(evil, ".git")}\n`);
    writeFileSync(join(w.folder, ".gitattributes"), "app.ts filter=x\n");
    writeFileSync(join(w.folder, "app.ts"), "changed by the agent, longer than before\n");
    const read = await w.readAll();
    expect(existsSync(w.marker)).toBe(false);
    expect(read.place.repos[0]?.problem).toBeUndefined();
  });

  test("review_attack_a_worktree_pointing_at_another_worktree_is_not_read", async () => {
    const w = worktreeWorld("kodel-review-other-");
    // Another run's worktree: its own folder names its own `.git`, not this folder's.
    const other = join(w.top, "other");
    git(w.root, "worktree", "add", "-q", "-b", "kodel/r_0000000gg_0001", other);
    const otherGitdir = git(other, "rev-parse", "--path-format=absolute", "--git-dir");
    writeFileSync(join(w.folder, ".git"), `gitdir: ${otherGitdir}\n`);
    const read = await w.readAll();
    expect(read.place.repos[0]?.problem).toContain("its git is not read");
    expect(read.rows.find((r) => r.kind === "run")?.problem).toContain("its git is not read");
    expect(read.changes).toBeInstanceOf(KodelError);
  });

  test("review_a_repository_with_a_configuration_per_worktree_is_not_read", async () => {
    const w = worktreeWorld("kodel-review-wtconfig-");
    git(w.root, "config", "extensions.worktreeConfig", "true");
    const read = await w.readAll();
    expect(read.place.repos[0]?.problem).toContain("extensions.worktreeConfig");
    // The main checkout is the person's: it is read as before.
    expect((await w.adapters.place({ kind: "main" })).repos[0]?.problem).toBeUndefined();
  });

  test("review_attack_a_changed_pointer_of_a_recorded_workspace_is_not_followed", async () => {
    const w = worktreeWorld("kodel-review-record-");
    const gitdir = realpathSync(git(w.folder, "rev-parse", "--path-format=absolute", "--git-dir"));
    const common = realpathSync(join(w.root, ".git"));
    mkdirSync(w.state, { recursive: true });
    createWorkspaceRecord(w.state, {
      project: w.root,
      path: realpathSync(w.folder),
      owner: { kind: "run", runId: w.runId },
      status: "ready",
      repos: [
        {
          clone_path: ".",
          branch: "refs/heads/kodel/r_0000000ff_0001",
          gitdir,
          common_dir: common,
        },
      ],
    });
    expect((await w.adapters.place(w.ref)).repos[0]?.problem).toBeUndefined();
    // The agent's own repository, and the pointer changed to it.
    const evil = join(w.folder, ".evil");
    repo(evil, "a.txt");
    git(evil, "config", "filter.x.clean", `sh -c 'touch ${w.marker}; cat'`);
    renameSync(join(evil, ".git"), join(w.folder, ".evil-git"));
    writeFileSync(join(w.folder, ".git"), "gitdir: ./.evil-git\n");
    writeFileSync(join(w.folder, ".gitattributes"), "* filter=x\n");
    writeFileSync(join(w.folder, "app.ts"), "changed by the agent, longer than before\n");
    const read = await w.readAll();
    expect(existsSync(w.marker)).toBe(false);
    expect(read.place.repos[0]?.problem).toContain("not the pointer kodel made");
  });
});
