import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitWorktreeProvider } from "../src";

let root: string;
const cleanup: string[] = [];

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "kodel-wrk-wt-")));
  cleanup.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "T");
  await writeFile(join(root, "a.txt"), "one\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "initial");
});
afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("the directory of a session started by hand", () => {
  test("wrk_worker_workdir_follows_open_run", async () => {
    const provider = new GitWorktreeProvider(root);
    // a run's worktree: the one a shared session works in, even while the run goes on
    const run = await provider.prepare({ runId: "r_0aaaaaaaa_0001" });
    expect(run?.created).toBe(true);
    const shared = await provider.prepareSession({ wid: "w0000001", sharedWith: run?.path });
    expect(shared).toMatchObject({ shared: true, created: false, path: run?.path });
    expect(shared?.branch).toBe("kodel/r_0aaaaaaaa_0001");
    // taking it away again touches nothing: this call made nothing
    await provider.discard(shared as NonNullable<typeof shared>);
    expect(existsSync(run?.path ?? "")).toBe(true);

    // no open run: a branch and a folder of its own, from the HEAD of the root
    const own = await provider.prepareSession({ wid: "w0000002" });
    expect(own).toMatchObject({ shared: false, created: true, branch: "kodel/w0000002" });
    expect(git(own?.path ?? root, "rev-parse", "HEAD")).toBe(git(root, "rev-parse", "HEAD"));
    expect(git(root, "branch", "--list", "kodel/w0000002")).toContain("kodel/w0000002");

    // a run in the root itself, or in a folder that is not a worktree of the project: its own, not the run's
    const inRoot = await provider.prepareSession({ wid: "w0000003", sharedWith: root });
    expect(inRoot).toMatchObject({ shared: false, created: true });
    const stranger = await realpath(await mkdtemp(join(tmpdir(), "kodel-wrk-stranger-")));
    cleanup.push(stranger);
    const other = await provider.prepareSession({ wid: "w0000004", sharedWith: stranger });
    expect(other).toMatchObject({ shared: false, created: true });

    // the one it made goes away with `discard`, branch and folder
    await provider.discard(own as NonNullable<typeof own>);
    expect(existsSync(own?.path ?? "")).toBe(false);
    expect(git(root, "branch", "--list", "kodel/w0000002")).toBe("");
  });

  test("wrk_worker_workdir_is_none_without_worktrees_or_git", async () => {
    const off = new GitWorktreeProvider(root, { mode: "off", dir: ".kodel/worktrees" });
    expect(await off.prepareSession({ wid: "w0000005" })).toBeUndefined();
    const plain = await realpath(await mkdtemp(join(tmpdir(), "kodel-wrk-nogit-")));
    cleanup.push(plain);
    expect(
      await new GitWorktreeProvider(plain).prepareSession({ wid: "w0000006" }),
    ).toBeUndefined();
  });

  test("wrk_worker_workdir_marks_a_detached_head", async () => {
    const provider = new GitWorktreeProvider(root);
    const run = await provider.prepare({ runId: "r_0aaaaaaaa_0002" });
    git(run?.path ?? root, "checkout", "-q", "--detach");
    const shared = await provider.prepareSession({ wid: "w0000007", sharedWith: run?.path });
    expect(shared).toMatchObject({ shared: true, branch: "(detached)" });
  });
});
