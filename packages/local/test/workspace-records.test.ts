// TASK-WS: the node's record of a workspace, and what a sandbox opens of git, taken from it.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeWorkspaceRecord, encodeWorkspaceRecord } from "@kodel-ai/pipeline-core";
import { DEFAULT_WORKTREE } from "../src/config";
import {
  buildSeatbeltProfile,
  DiskSandbox,
  GitPointerRefused,
  gitAccessFor,
  gitAccessOf,
} from "../src/sandbox";
import {
  listWorkspaceRecords,
  readWorkspaceRecord,
  workspaceOfFolder,
  workspacesDir,
} from "../src/workspace-records";
import { GitWorktreeProvider } from "../src/worktree";

const RUN = "r_0000000aa_0001";
const RUN2 = "r_0000000aa_0002";
const WID = "w0000000a";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  });

function fixture() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-")));
  const home = join(top, "home");
  const base = join(home, ".kodel");
  const repo = join(top, "code", "repo");
  mkdirSync(base, { recursive: true });
  mkdirSync(join(repo, "pkg"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "pkg", "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "one");
  const provider = new GitWorktreeProvider(repo, DEFAULT_WORKTREE, { stateBase: base });
  const sandbox = () =>
    new DiskSandbox({
      stateBase: base,
      homeDir: home,
      backend: { ok: true, kind: "seatbelt", platform: "darwin" },
      pathEnv: "",
    });
  return { top, home, base, repo, provider, sandbox };
}

describe("TASK-WS the node's record of a workspace", () => {
  test("tws_run_start_writes_the_workspace_record", async () => {
    const f = fixture();
    const made = await f.provider.prepare({ runId: RUN, task: "TASK-1" });
    expect(made?.workspace).toBeDefined();
    const record = readWorkspaceRecord(f.base, made?.workspace as string);
    expect(record).toMatchObject({
      project: f.repo,
      path: made?.path,
      status: "ready",
      isolation: "worktree",
      owner: { kind: "run", runId: RUN },
      task: "TASK-1",
      users: [{ kind: "run", runId: RUN }],
    });
    expect(record?.repos).toEqual([
      {
        clone_path: ".",
        branch: `refs/heads/kodel/${RUN}`,
        base_commit: git(f.repo, "rev-parse", "HEAD").trim(),
        gitdir: join(f.repo, ".git", "worktrees", RUN),
        common_dir: join(f.repo, ".git"),
      },
    ]);
    expect(listWorkspaceRecords(f.base, f.repo).map((w) => w.id)).toEqual([record?.id as string]);
    expect(listWorkspaceRecords(f.base, join(f.top, "other"))).toEqual([]);
    // The record round-trips through its codec, and a record of another format is not read.
    expect(decodeWorkspaceRecord(encodeWorkspaceRecord(record as never))).toEqual(record);
    expect(() => decodeWorkspaceRecord('{"v":2}')).toThrow("upgrade kodel");
    expect(decodeWorkspaceRecord('{"v":1}')).toBeUndefined();
  });

  test("tws_a_session_in_a_runs_folder_joins_its_record", async () => {
    const f = fixture();
    const run = await f.provider.prepare({ runId: RUN });
    const session = await f.provider.prepareSession({ wid: WID, sharedWith: run?.path as string });
    expect(session?.shared).toBe(true);
    expect(session?.workspace).toBe(run?.workspace);
    const again = await f.provider.prepare({ runId: RUN2, callerCwd: run?.path as string });
    expect(again?.created).toBe(false);
    expect(readWorkspaceRecord(f.base, run?.workspace as string)?.users).toEqual([
      { kind: "run", runId: RUN },
      { kind: "session", wid: WID },
      { kind: "run", runId: RUN2 },
    ]);
    // Its own folder: a record of its own, owned by the session.
    const own = await f.provider.prepareSession({ wid: "w0000000b" });
    expect(readWorkspaceRecord(f.base, own?.workspace as string)?.owner).toEqual({
      kind: "session",
      wid: "w0000000b",
    });
  });

  test("tws_a_discarded_folder_leaves_no_live_record", async () => {
    const f = fixture();
    const made = await f.provider.prepare({ runId: RUN });
    if (made === undefined) throw new Error("no worktree");
    await f.provider.discard(made);
    expect(readWorkspaceRecord(f.base, made.workspace as string)?.status).toBe("deleted");
    expect(workspaceOfFolder(f.base, made.path)).toBeUndefined();
  });

  test("tws_records_lie_where_no_sandbox_opens_them", async () => {
    const f = fixture();
    const made = await f.provider.prepare({ runId: RUN });
    const policy = f.sandbox().policyFor(made?.path as string);
    const opened = [...policy.allowRead, ...policy.allowReadWrite];
    expect(opened.some((p) => p.startsWith(workspacesDir(f.base)))).toBe(false);
    expect(policy.denyRead.some((p) => workspacesDir(f.base).startsWith(p))).toBe(true);
  });
});

describe("TASK-WS git of a sandbox from the record", () => {
  test("tws_sandbox_opens_the_branch_of_the_record_not_of_head", async () => {
    const f = fixture();
    const made = await f.provider.prepare({ runId: RUN });
    const path = made?.path as string;
    const gitdir = join(f.repo, ".git", "worktrees", RUN);
    mkdirSync(join(f.repo, ".git", "refs", "heads", "other"), { recursive: true });
    // The agent moves HEAD to a branch of another folder: the record still says which branch is the run's.
    writeFileSync(join(gitdir, "HEAD"), "ref: refs/heads/other/x\n");
    // Positive control: going by the folder alone, the sandbox follows HEAD into the other branch.
    expect(gitAccessOf(path).write).toContain(join(f.repo, ".git", "refs", "heads", "other", "x"));
    const access = gitAccessFor(f.base, path);
    expect(access.write).toContain(join(f.repo, ".git", "refs", "heads", "kodel", RUN));
    expect(access.write.some((p) => p.includes(join("refs", "heads", "other")))).toBe(false);
    expect(access.checkout).toBe(f.repo);
  });

  test("tws_a_project_in_a_subfolder_gets_the_git_of_its_workspace", async () => {
    const f = fixture();
    const made = await f.provider.prepare({ runId: RUN });
    const area = join(made?.path as string, "pkg");
    // Read from the folder, a subfolder has no `.git` and nothing of git is opened: a commit from it fails.
    expect(gitAccessOf(area).write).toEqual([]);
    expect(gitAccessFor(f.base, area).write).toContain(join(f.repo, ".git", "worktrees", RUN));
  });

  test("tws_attack_pointer_not_matching_the_record_refuses_the_start", async () => {
    const f = fixture();
    const victim = await f.provider.prepare({ runId: RUN2 });
    const made = await f.provider.prepare({ runId: RUN });
    const path = made?.path as string;
    // A pointer at another run's worktree passes every check of the folder alone (it is a real worktree of the
    // same repository): only the record says it is not this folder's.
    writeFileSync(join(path, ".git"), `gitdir: ${join(f.repo, ".git", "worktrees", RUN2)}\n`);
    expect(() => gitAccessFor(f.base, path)).toThrow(GitPointerRefused);
    const sandbox = f.sandbox();
    expect(() => sandbox.wrap({ argv: ["/bin/true"], cwd: path, env: {}, area: path })).toThrow(
      GitPointerRefused,
    );
    // A link named `.git` is refused the same way.
    writeFileSync(join(path, ".git"), "");
    expect(() => gitAccessFor(f.base, path)).toThrow(GitPointerRefused);
    expect(victim?.path).toBeDefined();
  });

  test("tws_attack_planted_pointer_opens_nothing_outside", async () => {
    const f = fixture();
    const made = await f.provider.prepare({ runId: RUN });
    const path = made?.path as string;
    const secret = join(f.top, "secret");
    mkdirSync(secret);
    writeFileSync(join(path, ".git"), `gitdir: ${secret}\n`);
    expect(() => f.sandbox().policyFor(path)).toThrow(GitPointerRefused);
    // The record itself was not changed by anything in the folder.
    const text = readFileSync(join(workspacesDir(f.base), `${made?.workspace}.json`), "utf8");
    expect(text.includes(secret)).toBe(false);
    // A folder without a record still goes by the folder's own checks, which open nothing outside either.
    const bare = new DiskSandbox({
      stateBase: join(f.top, "other-base"),
      homeDir: f.home,
      backend: { ok: true, kind: "seatbelt", platform: "darwin" },
      pathEnv: "",
    }).policyFor(path);
    expect(buildSeatbeltProfile(bare).includes(secret)).toBe(false);
  });
});
