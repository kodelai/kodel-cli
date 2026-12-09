// TASK-WS: a project of several repositories: its runs and sessions work in a workspace of clones of all of them.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePipeline } from "@kodel-ai/pipeline-core";
import { LocalHost } from "../src/host";
import { repoRequestFacts } from "../src/inbox-facts";
import { writeRoots } from "../src/node-roots";
import {
  addProjectRepository,
  addRepositoryToWorkspace,
  removeProjectRepository,
  updateProjectRepository,
} from "../src/project-repositories";
import { readWorkspaceRecord } from "../src/workspace-records";
import { localWorkspaces } from "../src/workspaces";
import { GitWorktreeProvider } from "../src/worktree";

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

async function world(several = true) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-cruns-")));
  const state = join(top, "state");
  mkdirSync(join(state, "projects", "shop-1"), { recursive: true });
  const root = join(top, "code", "shop");
  repo(root, "app.ts");
  const lib = join(top, "code", "lib");
  repo(lib, "lib.ts");
  // A project of the node: its settings, and so its catalog of repositories, are in its folder under the state base.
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
  const start = (task: string, over: Record<string, unknown> = {}) =>
    host.start(task, { worktree: { mode: "auto" }, taskKey: "KDL-1", restart: true, ...over });
  return { top, state, root, lib, env, host, start };
}

describe("TASK-WS runs of a project of several repositories", () => {
  test("tws_a_run_of_a_project_of_several_works_in_clones_of_all_of_them", async () => {
    const w = await world();
    const { run, workdir } = await w.start("one");
    const path = workdir?.path as string;
    const record = readWorkspaceRecord(w.state, workdir?.workspace as string);
    expect(record).toMatchObject({ isolation: "clone", status: "ready" });
    expect(record?.repos.map((r) => r.clone_path)).toEqual(["shop", "lib"]);
    expect(readFileSync(join(path, "shop", "app.ts"), "utf8")).toBe("app.ts\n");
    expect(readFileSync(join(path, "lib", "lib.ts"), "utf8")).toBe("lib.ts\n");
    expect(git(join(path, "lib"), "symbolic-ref", "--short", "HEAD")).toBe(`kodel/${run.runId}`);
    // The agent is told where the repositories are and to commit in each.
    expect(workdir?.note).toContain("shop/, lib/");
    // The run works from the workspace's folder, and its changes name the repository.
    expect((await run.location())?.path).toBe(path);
    writeFileSync(join(path, "lib", "lib.ts"), "lib.ts\nmore\n");
    const changes = await run.changesSinceStart();
    expect(changes.kind).toBe("changes");
    expect(changes.kind === "changes" ? Object.keys(changes.files) : []).toEqual(["lib/lib.ts"]);
    // The checkout of the project is untouched.
    expect(git(w.root, "status", "--porcelain")).not.toContain("lib");
  });

  test("tws_a_later_run_of_the_task_and_a_session_share_the_workspace_of_clones", async () => {
    const w = await world();
    const first = await w.start("one");
    await first.run.cancel({ reason: "over" });
    const second = await w.start("two");
    expect(second.workdir?.created).toBe(false);
    expect(second.workdir?.path).toBe(first.workdir?.path);
    // A session started in the run's folder shares it.
    const provider = new GitWorktreeProvider(
      w.root,
      { mode: "auto" },
      { stateBase: w.state, env: w.env },
    );
    const session = await provider.prepareSession({
      wid: "w0000000c",
      sharedWith: second.workdir?.path as string,
    });
    expect(session?.shared).toBe(true);
    expect(session?.path).toBe(second.workdir?.path);
  });

  test("tws_the_place_of_a_workspace_of_clones_lists_every_repository", async () => {
    const w = await world();
    const { run, workdir } = await w.start("one");
    const path = workdir?.path as string;
    const adapters = localWorkspaces({
      root: w.root,
      others: async () => [{ ref: { kind: "run", runId: run.runId }, path }],
      environment: w.env,
    });
    const place = await adapters.place({ kind: "run", runId: run.runId });
    expect(place.repos.map((r) => [r.name, r.path, r.branch])).toEqual([
      ["shop", "shop", `kodel/${run.runId}`],
      ["lib", "lib", `kodel/${run.runId}`],
    ]);
    expect(place.workspace).toBe(workdir?.workspace);
    expect(place.capabilities.git).toBe(true);
  });

  test("tws_the_git_tools_of_a_manager_read_the_repository_it_names", async () => {
    const w = await world();
    const { run, workdir } = await w.start("one");
    const path = workdir?.path as string;
    writeFileSync(join(path, "lib", "lib.ts"), "lib.ts\nmore\n");
    git(join(path, "lib"), "commit", "-q", "-am", "lib work");
    const adapters = localWorkspaces({
      root: w.root,
      others: async () => [{ ref: { kind: "run", runId: run.runId }, path }],
      environment: w.env,
    });
    const ref = { kind: "run", runId: run.runId } as const;
    const log = await adapters.git.log(ref, { repo: "lib", limit: 5 });
    expect(log.commits.map((c) => c.subject)).toEqual(["lib work", "one"]);
    expect((await adapters.git.log(ref, { repo: "shop", limit: 5 })).commits).toHaveLength(1);
    // `base` is the commit the clone started at, not the checkout's branch.
    const diff = await adapters.git.diff(ref, { repo: "lib", against: "base", path: "" });
    expect(diff.files).toEqual([{ path: "lib.ts", added: 1, removed: 0 }]);
    const shown = await adapters.git.show(ref, { repo: "lib", commit: "HEAD" });
    expect(shown.message).toBe("lib work");
    // Without a name, or with one the workspace does not hold, nothing is read.
    await expect(adapters.git.log(ref, { limit: 5 })).rejects.toThrow("name one with `repo`");
    await expect(adapters.git.log(ref, { repo: "other", limit: 5 })).rejects.toThrow(
      "has no repository other",
    );
  });

  test("tws_a_run_of_a_workspace_of_clones_ends_with_the_commits_of_each_repository", async () => {
    const w = await world();
    const { run, workdir } = await w.start("one");
    const path = workdir?.path as string;
    writeFileSync(join(path, "lib", "lib.ts"), "lib.ts\nmore\n");
    git(join(path, "lib"), "commit", "-q", "-am", "lib work");
    const libHead = git(join(path, "lib"), "rev-parse", "HEAD");
    const shopHead = git(join(path, "shop"), "rev-parse", "HEAD");
    const head = (await run.head()) as string;
    await run.cancel({ reason: "over" });
    const finished = (await w.host.store.readJournal(run.runId)).find(
      (r) => r.event === "run_finished",
    );
    expect(finished?.head).toBe(head);
    expect(finished?.commits).toBeUndefined();
    expect(finished?.repos).toEqual({
      shop: { head: shopHead, commits: [] },
      lib: { head: libHead, commits: [libHead] },
    });
  });

  test("tws_a_gate_of_a_workspace_of_clones_approves_the_heads_of_every_repository", async () => {
    const w = await world();
    const { run } = await w.start("one");
    const head = (await run.head()) as string;
    expect(head).toMatch(/^[0-9a-f]{64}$/);
    const done = await run.decideHuman(
      "approve",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      head,
    );
    expect(done.ok).toBe(true);
    expect((await run.state()).nodes.approve?.approvedHead).toBe(head);
  });

  test("tws_a_lazy_repository_is_added_to_the_workspace_of_a_run_when_asked", async () => {
    const w = await world();
    const docs = join(w.top, "code", "docs");
    repo(docs, "readme.md");
    await addProjectRepository(
      w.root,
      { name: "docs", clone_url: `file://${docs}`, default_branch: "main", lazy: true },
      w.env,
    );
    const { run, workdir } = await w.start("one");
    const id = workdir?.workspace as string;
    const path = workdir?.path as string;
    // Not cloned when the workspace was made.
    expect(readWorkspaceRecord(w.state, id)?.repos.map((r) => r.clone_path)).toEqual([
      "shop",
      "lib",
    ]);
    expect(existsSync(join(path, "docs"))).toBe(false);
    // A name the catalog does not have, or a workspace of another project, is refused.
    await expect(addRepositoryToWorkspace(w.root, id, "other", { env: w.env })).rejects.toThrow(
      "no repository",
    );
    await expect(
      addRepositoryToWorkspace(w.root, id, "docs", { env: w.env, base_branch: "--x" }),
    ).rejects.toThrow("not a branch name");
    const added = await addRepositoryToWorkspace(w.root, id, "docs", { env: w.env });
    expect(added.repos.map((r) => r.clone_path)).toEqual(["shop", "lib", "docs"]);
    expect(readFileSync(join(path, "docs", "readme.md"), "utf8")).toBe("readme.md\n");
    expect(git(join(path, "docs"), "symbolic-ref", "--short", "HEAD")).toBe(`kodel/${run.runId}`);
    // The run sees it: its head now covers it, and its changes name it.
    writeFileSync(join(path, "docs", "readme.md"), "more\n");
    const changes = await run.changesSinceStart();
    expect(changes.kind === "changes" ? Object.keys(changes.files) : []).toEqual([
      "docs/readme.md",
    ]);
  });

  test("tws_the_agent_adds_a_repository_only_where_the_catalog_lets_it", async () => {
    const w = await world();
    const docs = join(w.top, "code", "docs");
    repo(docs, "readme.md");
    const tools = join(w.top, "code", "tools");
    repo(tools, "tool.ts");
    await addProjectRepository(
      w.root,
      { name: "docs", clone_url: `file://${docs}`, default_branch: "main", lazy: true },
      w.env,
    );
    await addProjectRepository(
      w.root,
      {
        name: "tools",
        clone_url: `file://${tools}`,
        default_branch: "main",
        lazy: true,
        add: "agent",
      },
      w.env,
    );
    const { run, workdir } = await w.start("one");
    const id = workdir?.workspace as string;
    const path = workdir?.path as string;
    // `add: ask` (the default): the answer names the person's command, and nothing is added.
    expect(await run.addRepo({ name: "docs" })).toEqual({
      added: false,
      command: `kodel workspace add-repo ${id} docs`,
    });
    expect(await run.addRepo({ name: "docs", base_branch: "release/1" })).toEqual({
      added: false,
      command: `kodel workspace add-repo ${id} docs --branch release/1`,
    });
    expect(existsSync(join(path, "docs"))).toBe(false);
    // Nothing of the agent's reaches the command a person is told to run.
    for (const base_branch of ["x;touch /tmp/p", "--upload-pack=x", "a..b", "a b", "$(id)"]) {
      await expect(run.addRepo({ name: "docs", base_branch })).rejects.toThrow("not a branch name");
    }
    for (const name of ["../x", "Docs", "a;b", "other"]) {
      await expect(run.addRepo({ name })).rejects.toThrow();
    }
    // `add: agent`: the node adds it and the run's journal says so.
    const done = await run.addRepo({ name: "tools" });
    expect(done).toEqual({ added: true, repos: ["shop", "lib", "tools"] });
    expect(readFileSync(join(path, "tools", "tool.ts"), "utf8")).toBe("tool.ts\n");
    const journaled = (await w.host.store.readJournal(run.runId)).find(
      (r) => r.event === "repo_added",
    );
    expect(journaled).toMatchObject({
      by: "agent",
      name: "tools",
      base_commit: git(tools, "rev-parse", "HEAD"),
    });
    await expect(run.addRepo({ name: "tools" })).rejects.toThrow("already");
  });

  test("tws_a_repository_the_agent_asks_for_waits_in_the_inbox_until_it_is_added", async () => {
    const w = await world();
    const docs = join(w.top, "code", "docs");
    repo(docs, "readme.md");
    await addProjectRepository(
      w.root,
      { name: "docs", clone_url: `file://${docs}`, default_branch: "main", lazy: true },
      w.env,
    );
    const { run, workdir } = await w.start("one");
    const id = workdir?.workspace as string;
    await run.addRepo({ name: "docs", base_branch: "release/1" });
    await run.addRepo({ name: "docs" });
    const journal = await w.host.store.readJournal(run.runId);
    const asked = journal.filter((r) => r.event === "repo_requested");
    // The agent asks once: the second call is the same request.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      by: "agent",
      name: "docs",
      workspace: id,
      base_branch: "release/1",
    });
    const deps = {
      sha256: (t: string) => createHash("sha256").update(t).digest("hex"),
      seenAt: () => 0,
    };
    const held = () => ({
      workspaceRepos: (ws: string) =>
        readWorkspaceRecord(w.state, ws)?.repos.map((r) => r.clone_path),
    });
    const facts = repoRequestFacts(run.runId, { run_id: run.runId }, journal, held(), deps);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      kind: "repo_request",
      run_id: run.runId,
      name: "docs",
      workspace: id,
      command: `kodel workspace add-repo ${id} docs --branch release/1`,
      part: "runs",
    });
    expect(facts[0]?.id).toMatch(/^ev_[0-9a-f]{12}$/);
    // The person adds it: the request is answered and leaves the inbox.
    await addRepositoryToWorkspace(w.root, id, "docs", { env: w.env });
    expect(repoRequestFacts(run.runId, {}, journal, held(), deps)).toEqual([]);
  });

  test("tws_how_a_repository_comes_into_a_workspace_is_changed_in_the_catalog", async () => {
    const w = await world();
    const changed = await updateProjectRepository(
      w.root,
      "lib",
      { lazy: true, add: "agent" },
      w.env,
    );
    expect(changed.repositories.find((r) => r.name === "lib")).toMatchObject({
      lazy: true,
      add: "agent",
    });
    const back = await updateProjectRepository(w.root, "lib", { lazy: false, add: "ask" }, w.env);
    const lib = back.repositories.find((r) => r.name === "lib");
    expect(lib?.lazy).toBeUndefined();
    expect(lib?.add).toBeUndefined();
    await expect(updateProjectRepository(w.root, "shop", { lazy: true }, w.env)).rejects.toThrow(
      /always cloned/,
    );
    await expect(updateProjectRepository(w.root, "nope", { add: "agent" }, w.env)).rejects.toThrow(
      /no repository/,
    );
  });

  test("tws_a_port_is_opened_only_where_a_session_of_the_workspace_listens", async () => {
    const w = await world();
    const { run } = await w.start("one");
    expect(await run.listPorts()).toEqual([]);
    await expect(run.openPort({ port: 3000 })).rejects.toThrow("no session works");
    await expect(run.openPort({ port: 0 })).rejects.toThrow("TCP port");
    await expect(run.closePort({ port: 3000 })).rejects.toThrow("no such forward");
  });

  test("tws_a_run_of_one_repository_has_no_workspace_to_add_to", async () => {
    const w = await world(false);
    const { run } = await w.start("one");
    await expect(run.addRepo({ name: "lib" })).rejects.toThrow("works in one repository");
  });

  test("tws_a_project_of_one_repository_keeps_its_worktrees", async () => {
    const w = await world(false);
    const { workdir } = await w.start("one");
    const record = readWorkspaceRecord(w.state, workdir?.workspace as string);
    expect(record?.isolation).toBe("worktree");
    expect(existsSync(join(workdir?.path as string, ".git"))).toBe(true);
  });

  test("tws_the_catalog_takes_a_repository_in_and_out_but_not_the_checkout", async () => {
    const w = await world();
    await expect(
      addProjectRepository(
        w.root,
        { name: "lib", clone_url: "file:///x", default_branch: "main" },
        w.env,
      ),
    ).rejects.toThrow(/already/);
    await expect(
      addProjectRepository(
        w.root,
        { name: "../x", clone_url: "file:///x", default_branch: "main" },
        w.env,
      ),
    ).rejects.toThrow(/not a repository name/);
    await expect(
      addProjectRepository(
        w.root,
        { name: "x", clone_url: "https://user:token@example.com/x.git", default_branch: "main" },
        w.env,
      ),
    ).rejects.toThrow();
    await expect(removeProjectRepository(w.root, "shop", w.env)).rejects.toThrow(/stays/);
    const after = await removeProjectRepository(w.root, "lib", w.env);
    expect(after.repositories.map((r) => r.name)).toEqual(["shop"]);
  });
});
