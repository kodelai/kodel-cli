// A run of a project of the node starts from its main branch as origin has it, not from what the checkout holds.
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePipeline } from "@kodel-ai/pipeline-core";
import { DEFAULT_WORKTREE } from "../src/config";
import { LocalHost } from "../src/host";
import { writeRoots } from "../src/node-roots";
import { ensureProjectIdentity } from "../src/project-identity";
import { GitWorktreeProvider } from "../src/worktree";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

/** An origin with `main` and a newer `next`, and a checkout of it that stays on the old `main`. */
function fixture() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "kodel-base-")));
  dirs.push(top);
  const base = join(top, "state");
  const origin = join(top, "origin.git");
  const work = join(top, "work");
  const repo = join(top, "repo");
  mkdirSync(base, { recursive: true });
  git(top, "init", "-q", "--bare", "-b", "main", origin);
  git(top, "clone", "-q", origin, work);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "one");
  git(work, "push", "-q", "origin", "HEAD:main");
  git(top, "clone", "-q", origin, repo);
  git(work, "switch", "-q", "-c", "next");
  writeFileSync(join(work, "b.txt"), "b\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "two");
  git(work, "push", "-q", "origin", "next");
  return { base, origin, work, repo, next: git(work, "rev-parse", "HEAD") };
}

describe("the base branch of a new worktree", () => {
  test("base_branch_worktree_starts_from_the_fetched_branch_of_origin", async () => {
    const f = fixture();
    const provider = new GitWorktreeProvider(f.repo, DEFAULT_WORKTREE, {
      stateBase: f.base,
      baseBranch: "next",
    });
    const made = await provider.prepare({ runId: "r_0000000aa_0001" });
    expect(made?.base).toBe(f.next);
    expect(made?.baseBranch).toBe("next");
    expect(made?.note).toBeUndefined();
    expect(existsSync(join(made?.path as string, "b.txt"))).toBe(true);
    // The person's checkout keeps its own branch: only the remote ref was brought up to date.
    expect(git(f.repo, "branch", "--show-current")).toBe("main");
  });

  test("base_branch_unreachable_origin_starts_from_the_last_fetch_and_says_so", async () => {
    const f = fixture();
    git(f.repo, "fetch", "-q", "origin", "next");
    git(f.repo, "remote", "set-url", "origin", join(f.base, "nowhere.git"));
    const provider = new GitWorktreeProvider(f.repo, DEFAULT_WORKTREE, {
      stateBase: f.base,
      baseBranch: "next",
    });
    const made = await provider.prepare({ runId: "r_0000000aa_0002" });
    expect(made?.base).toBe(f.next);
    expect(made?.baseBranch).toBe("next");
    expect(made?.note).toContain("as it was last fetched");
  });

  test("base_branch_never_fetched_falls_back_to_head_and_says_so", async () => {
    const f = fixture();
    git(f.repo, "remote", "set-url", "origin", join(f.base, "nowhere.git"));
    const provider = new GitWorktreeProvider(f.repo, DEFAULT_WORKTREE, {
      stateBase: f.base,
      baseBranch: "next",
    });
    const made = await provider.prepare({ runId: "r_0000000aa_0003" });
    expect(made?.base).toBe(git(f.repo, "rev-parse", "HEAD"));
    expect(made?.note).toContain("starts from the checkout's HEAD instead");
  });

  test("base_branch_without_a_main_branch_is_the_branch_of_the_checkout", async () => {
    const f = fixture();
    const provider = new GitWorktreeProvider(f.repo, DEFAULT_WORKTREE, { stateBase: f.base });
    const made = await provider.prepare({ runId: "r_0000000aa_0004" });
    expect(made?.base).toBe(git(f.repo, "rev-parse", "HEAD"));
    expect(made?.baseBranch).toBe("main");
    expect(existsSync(join(made?.path as string, "b.txt"))).toBe(false);
  });
});

describe("a run of a project of the node", () => {
  test("base_branch_run_of_a_node_project_starts_from_its_main_branch_on_origin", async () => {
    const f = fixture();
    // origin's main moves on after the checkout was made; nobody pulls it.
    git(f.work, "switch", "-q", "main");
    writeFileSync(join(f.work, "c.txt"), "c\n");
    git(f.work, "add", ".");
    git(f.work, "commit", "-q", "-m", "three");
    git(f.work, "push", "-q", "origin", "main");
    const newest = git(f.work, "rev-parse", "HEAD");
    mkdirSync(join(f.base, "projects", "p-1"), { recursive: true });
    await writeRoots(f.base, [{ id: "p-1", path: f.repo }]);
    // As `kodel project add` does: the catalog's one repository, with its main branch.
    await ensureProjectIdentity(f.repo, { ...process.env, KODEL_STATE_DIR: f.base });
    const spec = parsePipeline(
      [
        "name: demo",
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: into {{run.base_branch}}",
      ].join("\n"),
    );
    const host = new LocalHost(spec, {
      root: f.repo,
      storeRoot: join(f.base, "projects", "p-1"),
      heartbeatMs: 0,
      environment: { ...process.env, KODEL_STATE_DIR: f.base },
    });
    const { run, workdir } = await host.start("one", { worktree: { mode: "auto" } });
    expect(workdir?.base).toBe(newest);
    expect(existsSync(join(workdir?.path as string, "c.txt"))).toBe(true);
    expect((await run.state()).baseBranch).toBe("main");
    expect(git(f.repo, "rev-parse", "HEAD")).not.toBe(newest);
  });
});
