/**
 * Where a run or a session works (RWSP), told by the local adapter from real folders and real git: the machine, the
 * folder, the branch and its base, how far the branch went and what is not committed; a session in a run's worktree
 * says whose it is; secret files count nowhere; a folder that is gone is an unknown workspace.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { localWorkspaces, thisMachine, type WorkspaceLocation } from "../src";

const RUN = "r_0my3abcde_k2p9";
const WID = "wabcd1234";
let top: string;
let root: string;
let worktree: string;
let others: WorkspaceLocation[];

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const write = async (base: string, path: string, content: string) => {
  await mkdir(dirname(join(base, path)), { recursive: true });
  await writeFile(join(base, path), content);
};

beforeAll(async () => {
  top = await realpath(await mkdtemp(join(tmpdir(), "kodel-rwsp-")));
  root = join(top, "shop");
  await mkdir(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  await write(root, "pricing/coupon.go", "package pricing\n\nfunc Apply() {}\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  worktree = join(top, "work", RUN);
  git(root, "worktree", "add", "-q", "-b", "kodel/GH-12", worktree);
  await write(
    worktree,
    "pricing/coupon.go",
    "package pricing\n\nfunc Apply() int {\n\treturn 1\n}\n",
  );
  git(worktree, "commit", "-q", "-am", "take the coupon off the goods");
  await write(worktree, "pricing/coupon_test.go", "package pricing\n");
  git(worktree, "add", "pricing/coupon_test.go");
  git(worktree, "commit", "-q", "-m", "a test");
  // Not committed: one change, one new file, and a secret that counts nowhere.
  await write(
    worktree,
    "pricing/coupon.go",
    "package pricing\n\n// changed\nfunc Apply() int {\n\treturn 1\n}\n",
  );
  await write(worktree, "notes.md", "draft\n");
  await write(worktree, ".env", "TOKEN=abc\n");
  others = [
    { ref: { kind: "run", runId: RUN }, path: worktree, task: "GH-12", state: "waiting" },
    { ref: { kind: "session", wid: WID }, path: worktree, state: "running" },
  ];
});
afterAll(async () => {
  await rm(top, { recursive: true, force: true });
});

const adapters = () =>
  localWorkspaces({
    root,
    others: async () => others,
    machine: () => ({ host: "kodel-box", user: "kodel", os: "linux 6.8" }),
  });

test("rwsp_a_run_says_its_machine_folder_branch_base_and_how_far_it_went", async () => {
  const place = await adapters().place({ kind: "run", runId: RUN });
  expect(place.id).toBe(`run:${RUN}`);
  expect(place.kind).toBe("run");
  expect(place.machine).toEqual({
    kind: "worktree",
    host: "kodel-box",
    user: "kodel",
    os: "linux 6.8",
  });
  expect(place.root).toBe(worktree);
  expect(place.task).toBe("GH-12");
  expect(place.state).toBe("waiting");
  expect(place.shared).toBeUndefined();
  expect(place.repos).toHaveLength(1);
  const repo = place.repos[0];
  expect(repo?.name).toBe("shop");
  expect(repo?.path).toBe("");
  expect(repo?.branch).toBe("kodel/GH-12");
  expect(repo?.head).toMatch(/^[0-9a-f]{7,}$/);
  expect(repo?.base?.ref).toBe("main");
  expect(repo?.base?.commit).toBe(git(root, "rev-parse", "--short=7", "main").trim());
  expect(repo?.ahead).toBe(2);
  expect(repo?.behind).toBe(0);
  // coupon.go changed and notes.md is new; .env is a secret and counts nowhere.
  expect(repo?.uncommitted).toBe(2);
  // From the fork to the files as they are: coupon.go and coupon_test.go, committed or not.
  expect(repo?.changes).toEqual({ files: 2, added: 5, removed: 1 });
});

test("rwsp_a_backend_that_serves_no_part_yet_offers_no_button", async () => {
  const place = await adapters().place({ kind: "run", runId: RUN });
  expect(place.capabilities).toEqual({ files: false, git: false, terminal: false });
});

test("rwsp_a_session_in_a_runs_worktree_says_whose_it_is", async () => {
  const place = await adapters().place({ kind: "session", wid: WID });
  expect(place.id).toBe(`session:${WID}`);
  expect(place.shared).toBe(`run:${RUN}`);
  expect(place.repos[0]?.branch).toBe("kodel/GH-12");
});

test("rwsp_the_main_checkout_is_the_project_checkout_compared_with_nothing_upstream", async () => {
  const place = await adapters().place({ kind: "main" });
  expect(place.machine.kind).toBe("checkout");
  expect(place.root).toBe(root);
  expect(place.repos[0]?.branch).toBe("main");
  expect(place.repos[0]?.base).toBeUndefined();
});

test("rwsp_a_workspace_the_project_does_not_have_or_whose_folder_is_gone_is_unknown", async () => {
  const unknown = await adapters()
    .place({ kind: "run", runId: "r_0nothere0_0000" })
    .catch((error: unknown) => error);
  expect(unknown).toBeInstanceOf(KodelError);
  expect((unknown as KodelError).code).toBe("UNKNOWN_WORKSPACE");
  const gone = localWorkspaces({
    root,
    others: async () => [
      { ref: { kind: "run", runId: "r_0gone0000_0000" }, path: join(top, "gone") },
    ],
  });
  const error = await gone
    .place({ kind: "run", runId: "r_0gone0000_0000" })
    .catch((e: unknown) => e);
  expect((error as KodelError).code).toBe("UNKNOWN_WORKSPACE");
});

test("rwsp_a_folder_outside_git_is_a_folder_with_no_branch", async () => {
  const plain = join(top, "plain");
  await mkdir(plain);
  const place = await localWorkspaces({
    root,
    others: async () => [{ ref: { kind: "run", runId: "r_0plain000_0000" }, path: plain }],
  }).place({ kind: "run", runId: "r_0plain000_0000" });
  expect(place.machine.kind).toBe("folder");
  expect(place.repos[0]).toMatchObject({
    branch: null,
    uncommitted: 0,
    problem: "not a git repository",
  });
});

test("rwsp_this_machine_is_named_by_the_system", () => {
  const machine = thisMachine();
  expect(machine.host.length).toBeGreaterThan(0);
  expect(machine.os).toContain(process.platform);
});
