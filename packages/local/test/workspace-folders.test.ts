// TASK-WS: the workspaces of a project live outside its checkout, in the node's folder for them.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WORKTREE } from "../src/config";
import { findProjectRoot } from "../src/hooks/project";
import { writeRoots } from "../src/node-roots";
import { locateProject } from "../src/project-locate";
import { readWorkspaceRecord } from "../src/workspace-records";
import { GitWorktreeProvider } from "../src/worktree";
import { worktreesDirOf } from "../src/worktree-dir";

const RUN = "r_0000000dd_0001";

function world(registry?: string) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-dir-")));
  const state = join(top, "state");
  const repo = join(top, "code", "app");
  mkdirSync(join(repo, ".kodel"), { recursive: true });
  mkdirSync(state, { recursive: true });
  if (registry !== undefined) writeFileSync(join(state, "projects.yaml"), registry);
  // A project with its marker committed, as a project outside the node keeps it.
  writeFileSync(join(repo, ".kodel", "config.yaml"), "version: 1\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "one");
  const env = { ...process.env, KODEL_STATE_DIR: state, HOME: join(top, "home") };
  const provider = new GitWorktreeProvider(repo, DEFAULT_WORKTREE, { stateBase: state, env });
  return { top, state, repo, env, provider };
}

describe("TASK-WS the folders of the workspaces", () => {
  test("tws_a_workspace_lives_outside_the_checkout_beside_the_state_base", async () => {
    const w = world();
    const made = await w.provider.prepare({ runId: RUN });
    const path = made?.path as string;
    expect(path.startsWith(join(w.top, "kodel-workspaces") + "/")).toBe(true);
    expect(path.startsWith(w.repo)).toBe(false);
    expect(path.startsWith(w.state)).toBe(false);
    expect(path.endsWith(`/${RUN}`)).toBe(true);
    // The folder of the project is its name and a hash of its path: two projects of one name do not meet.
    expect(path).toMatch(/kodel-workspaces\/app-[0-9a-f]{8}\//);
    expect(readWorkspaceRecord(w.state, made?.workspace as string)?.path).toBe(path);
    // Git knows it as a worktree of the checkout, and the branch is the run's.
    const listed = execFileSync("git", ["worktree", "list"], { cwd: w.repo, encoding: "utf8" });
    expect(listed).toContain(path);
  });

  test("tws_the_node_or_the_project_may_name_the_folder", async () => {
    const node = world("version: 3\nexecutor:\n  workspaces_dir: ~/elsewhere\nprojects: []\n");
    expect(
      await worktreesDirOf({ root: node.repo, config: DEFAULT_WORKTREE, env: node.env }),
    ).toMatch(new RegExp(`^${join(node.top, "home", "elsewhere")}/app-[0-9a-f]{8}$`));
    const own = world();
    expect(
      await worktreesDirOf({
        root: own.repo,
        config: { mode: "auto", dir: ".kodel/worktrees" },
        env: own.env,
      }),
    ).toBe(join(own.repo, ".kodel", "worktrees"));
    // A project of the node has its id as its folder.
    const registered = world();
    await writeRoots(registered.state, [{ id: "app-1", path: registered.repo }]);
    expect(
      await worktreesDirOf({
        root: registered.repo,
        config: DEFAULT_WORKTREE,
        env: registered.env,
      }),
    ).toBe(join(registered.top, "kodel-workspaces", "app-1"));
  });

  test("tws_the_project_is_found_from_a_workspace_outside_its_checkout", async () => {
    const w = world();
    const made = await w.provider.prepare({ runId: RUN });
    const path = made?.path as string;
    // The worktree carries the committed marker too: the project is still the main checkout, for the hook and the CLI.
    expect(await findProjectRoot(path)).toBe(w.repo);
    expect((await locateProject(path, { env: w.env }))?.root).toBe(w.repo);
    // And a subfolder of it.
    mkdirSync(join(path, "sub"));
    expect(await findProjectRoot(join(path, "sub"))).toBe(w.repo);
  });
});
