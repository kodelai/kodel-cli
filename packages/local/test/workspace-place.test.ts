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

test("rwsp_this_node_serves_the_files_and_the_history_to_read_and_no_terminal_yet", async () => {
  const place = await adapters().place({ kind: "run", runId: RUN });
  expect(place.capabilities).toEqual({ files: "read", git: true, terminal: false });
});

test("rwsp_a_folder_lists_one_level_folders_first_with_what_changed_and_without_secrets_or_ignored", async () => {
  await write(worktree, ".gitignore", "build/\n");
  await write(worktree, "build/out.js", "x\n");
  await mkdir(join(worktree, "docs"), { recursive: true });
  await write(worktree, "docs/readme.md", "# docs\n");
  const tree = await adapters().browse.tree({ kind: "run", runId: RUN }, "");
  const names = tree.entries.map((e) => `${e.kind}:${e.name}${e.change ? `:${e.change}` : ""}`);
  // Folders first; `pricing` holds a change; `docs` and `notes.md` are new; `.env`, `.git` and `build` are not shown.
  expect(names.slice(0, 2)).toEqual(["dir:docs:M", "dir:pricing:M"]);
  expect(names).toContain("file:notes.md:?");
  expect(names).toContain("file:.gitignore:?");
  expect(names.some((n) => n.includes(".env") || n.includes(".git:") || n.includes("build"))).toBe(
    false,
  );
  expect(tree.hidden).toBe(2);
  expect(tree.ignored).toBe(1);
  const pricing = await adapters().browse.tree({ kind: "run", runId: RUN }, "pricing");
  expect(pricing.entries.map((e) => `${e.name}:${e.change ?? ""}`)).toEqual([
    "coupon.go:M",
    "coupon_test.go:A",
  ]);
  expect(pricing.entries[0]?.size).toBeGreaterThan(0);
});

test("rwsp_a_path_that_leaves_the_copy_or_names_a_secret_is_refused", async () => {
  const codes = await Promise.all(
    ["../shop", "/etc", ".git", ".env"].map((path) =>
      adapters()
        .browse.view({ kind: "run", runId: RUN }, { path })
        .then(
          () => "read",
          (e: unknown) => (e instanceof KodelError ? e.code : String(e)),
        ),
    ),
  );
  expect(codes).toEqual(["PATH_REFUSED", "PATH_REFUSED", "PATH_REFUSED", "PATH_REFUSED"]);
});

test("rwsp_a_file_is_shown_whole_with_what_the_work_did_to_it", async () => {
  const run = { kind: "run", runId: RUN } as const;
  const changed = await adapters().browse.view(run, { path: "pricing/coupon.go" });
  expect(changed.kind).toBe("text");
  const text = changed.kind === "text" ? changed.text : "";
  // From the fork: the old body removed, the new one added, the unchanged lines as context.
  expect(text).toContain("-func Apply() {}");
  expect(text).toContain("+// changed");
  expect(text).toContain(" package pricing");
  // A file git does not know is all added; an unchanged one is all context.
  const fresh = await adapters().browse.view(run, { path: "notes.md" });
  expect(fresh.kind === "text" && fresh.text.includes("@@ -0,0 +1,1 @@\n+draft")).toBe(true);
  await write(root, "pricing/coupon.go", "package pricing\n\nfunc Apply() {}\n");
  const main = await adapters().browse.view({ kind: "main" }, { path: "pricing/coupon.go" });
  expect(main.kind === "text" && main.text.includes("@@ -1,3 +1,3 @@\n package pricing")).toBe(
    true,
  );
  expect(await adapters().browse.view(run, { path: "gone.txt" })).toEqual({ kind: "missing" });
});

test("rwsp_the_changes_since_the_fork_say_what_is_not_committed", async () => {
  const changes = await adapters().history.changes({ kind: "run", runId: RUN });
  const rows = Object.fromEntries(changes.files.map((f) => [f.path, f]));
  expect(rows["pricing/coupon.go"]).toMatchObject({ code: "M", uncommitted: true });
  expect(rows["pricing/coupon_test.go"]).toMatchObject({ code: "A", uncommitted: false });
  expect(rows["notes.md"]).toMatchObject({ code: "?", uncommitted: true });
  expect(rows[".env"]).toBeUndefined();
  expect(changes.against).toBe(git(root, "rev-parse", "--short=7", "main").trim());
});

test("rwsp_the_log_pages_newest_first_and_marks_the_works_own_commits", async () => {
  const run = { kind: "run", runId: RUN } as const;
  const first = await adapters().history.log(run, { skip: 0, limit: 2 });
  expect(first.commits.map((c) => c.subject)).toEqual(["a test", "take the coupon off the goods"]);
  expect(first.commits.every((c) => c.own)).toBe(true);
  expect(first.more).toBe(true);
  const next = await adapters().history.log(run, { skip: 2, limit: 2 });
  expect(next.commits.map((c) => [c.subject, c.own])).toEqual([["first", false]]);
  expect(next.more).toBe(false);
  const commit = await adapters().history.show(run, first.commits[1]?.sha ?? "");
  expect(commit.subject).toBe("take the coupon off the goods");
  expect(commit.files).toEqual([{ path: "pricing/coupon.go", added: 3, removed: 1 }]);
  const view = await adapters().browse.view(run, { path: "pricing/coupon.go", sha: commit.sha });
  expect(view.kind === "text" && view.text.includes("+\treturn 1")).toBe(true);
  const refused = await adapters()
    .history.show(run, "HEAD~1")
    .catch((e: unknown) => (e as KodelError).code);
  expect(refused).toBe("INVALID_ARGUMENTS");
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

test("rwsp_a_pattern_or_a_blob_never_reads_a_secret_file", async () => {
  const repo = join(top, "patterns");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  await write(repo, ".env", "TOKEN=old\n");
  await write(repo, "a.txt", "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  await write(repo, ".env", "TOKEN=new\n");
  await write(repo, "a.txt", "b\n");
  git(repo, "commit", "-q", "-am", "second");
  await write(repo, ".env", "TOKEN=now\n");
  const files = localWorkspaces({ root: repo, others: async () => [] });
  const main = { kind: "main" } as const;
  const head = git(repo, "rev-parse", "HEAD").trim();
  // A path is one file, never a pattern: `*` and a magic pathspec name nothing.
  for (const path of ["*", ":(glob)**", "*.txt"]) {
    for (const sha of [undefined, head]) {
      const view = await files.browse
        .view(main, sha === undefined ? { path } : { path, sha })
        .catch((e: unknown) => (e as KodelError).code);
      const text = typeof view === "object" && view.kind === "text" ? view.text : "";
      expect(text).not.toContain("TOKEN");
      expect(text).not.toContain("+b");
    }
  }
  // A blob or a tree is not a commit: `git show` would print the secret whole.
  const blob = git(repo, "rev-parse", "HEAD:.env").trim();
  const tree = git(repo, "rev-parse", "HEAD^{tree}").trim();
  for (const sha of [blob, blob.slice(0, 7), tree]) {
    expect(await files.history.show(main, sha).catch((e: unknown) => (e as KodelError).code)).toBe(
      "INVALID_ARGUMENTS",
    );
    expect(
      await files.browse
        .view(main, { path: "a.txt", sha })
        .catch((e: unknown) => (e as KodelError).code),
    ).toBe("INVALID_ARGUMENTS");
  }
  // A short name of a commit still reads it.
  const short = await files.browse.view(main, { path: "a.txt", sha: head.slice(0, 7) });
  expect(short.kind === "text" && short.text.includes("+b")).toBe(true);
});
