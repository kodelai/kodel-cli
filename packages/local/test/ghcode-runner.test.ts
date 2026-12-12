/**
 * The work of the code-host nodes (`code-runner.ts`) against the bundled GitHub plugin and a fake GitHub, with a
 * local bare repository as the push target of `origin` (its fetch url names github.com, so the plugin knows the
 * repository; the push goes to the bare one). The node pushes only the run's branch, never the default branch; `ci`
 * waits for every check of the pushed head and reruns within `retry`; `merge` merges only the approved head.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JournalRecord, RunHostEffect } from "@kodel-ai/pipeline-core";
import {
  BUNDLED_GITHUB_ENTRY,
  type CodeHostRunner,
  codeHostRunner,
  envCredentialHelper,
  PluginStore,
  PUSH_TOKEN_ENV,
  pluginCodeHost,
  pushCommand,
  type RunHostContext,
  tokenRemote,
} from "../src";
import { pullRequestsOf } from "../src/host";
import { ProjectSecrets } from "../src/project-secrets";
import { HARDENED_GIT } from "../src/workspace-clones";
import { type FakeGitHub, startFakeGitHub } from "./helpers/fake-github";
import { HOST_SCRIPT } from "./helpers/plugins";

const PROJECT = "projects/gh";
let fake: FakeGitHub;
let base: string;
let dir: string;
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

beforeAll(() => {
  fake = startFakeGitHub();
  base = mkdtempSync(join(tmpdir(), "kodel-ghrun-state-"));
  dir = mkdtempSync(join(tmpdir(), "kodel-ghrun-"));
});
afterAll(() => {
  fake.stop();
  for (const d of [base, dir]) rmSync(d, { recursive: true, force: true });
});

/** A checkout on `branch` with one commit past `main`, its origin github.com/acme/app pushing to a bare repository. */
function checkout(
  branch = "kodel/r1",
  url = "https://github.com/acme/app.git",
): {
  root: string;
  bare: string;
  head: string;
  baseCommit: string;
} {
  n += 1;
  const bare = join(dir, `origin-${n}.git`);
  const root = join(dir, `work-${n}`);
  mkdirSync(root);
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-q", "-m", "first");
  const baseCommit = git(root, "rev-parse", "HEAD");
  git(root, "remote", "add", "origin", url);
  git(root, "remote", "set-url", "--push", "origin", bare);
  git(root, "push", "-q", "origin", "main");
  if (branch !== "main") git(root, "checkout", "-q", "-b", branch);
  writeFileSync(join(root, "b.txt"), "b\n");
  git(root, "add", "b.txt");
  git(root, "commit", "-q", "-m", "Add b\n\nbody");
  return { root, bare, head: git(root, "rev-parse", "HEAD"), baseCommit };
}

/** A runner whose clock moves only when it sleeps; `onSleep` lets a test change the fake GitHub meanwhile. */
function runner(root: string, onSleep: () => void = () => {}): CodeHostRunner {
  let clock = 1_000_000;
  return codeHostRunner({
    base,
    projectRoot: root,
    env: { ...process.env, KODEL_STATE_DIR: base, KODEL_GITHUB_API: fake.url },
    credential: async () => fake.token,
    openHost: async () =>
      pluginCodeHost({
        id: "github",
        project: PROJECT,
        entry: BUNDLED_GITHUB_ENTRY,
        store: new PluginStore(base),
        secrets: new ProjectSecrets(base, PROJECT),
        hostScript: HOST_SCRIPT,
        projectRoot: root,
        env: { ...process.env, KODEL_STATE_DIR: base, KODEL_GITHUB_API: fake.url },
        credential: async () => fake.token,
      }),
    now: () => clock,
    sleep: async (ms) => {
      clock += Math.max(ms, 1);
      onSleep();
    },
    pollMs: 5_000,
    mergeableWaitMs: 20_000,
    noChecksAfterMs: 60_000,
  });
}

const effect = (op: RunHostEffect["op"], params: Record<string, unknown> = {}): RunHostEffect => ({
  type: "run_host",
  node: op,
  attempt: 1,
  op,
  params,
  restart: false,
});

const ctx = (
  c: { root: string; baseCommit?: string },
  branch: string | null = "kodel/r1",
): RunHostContext => ({
  runId: "r1",
  cwd: c.root,
  ...(branch === null ? {} : { branch }),
  ...(c.baseCommit === undefined ? {} : { baseCommit: c.baseCommit }),
  task: "Add the b file\nwith more words",
  signal: new AbortController().signal,
});

const remoteHead = (bare: string, ref: string) => {
  try {
    return git(bare, "rev-parse", "--verify", "--quiet", ref);
  } catch {
    return undefined;
  }
};

describe("ghcode: the code host runner", () => {
  test("ghcode_pr_node_pushes_run_branch_only_and_opens_a_draft", async () => {
    fake.reset();
    const c = checkout();
    const mainBefore = remoteHead(c.bare, "refs/heads/main");
    const answer = await runner(c.root, () => {
      for (const p of fake.state.pulls) p.mergeable = true;
    }).op(effect("pr", { draft: true }), ctx(c));
    expect(answer.outcome).toBe("passed");
    expect(answer.result).toMatchObject({ number: 1, draft: true, mergeable: true, opened: true });
    expect(remoteHead(c.bare, "refs/heads/kodel/r1")).toBe(c.head);
    expect(remoteHead(c.bare, "refs/heads/main")).toBe(mainBefore);
    const [pr] = fake.state.pulls;
    expect(pr).toMatchObject({ title: "Add the b file", draft: true, base: { ref: "main" } });
    expect(pr?.head.ref).toBe("kodel/r1");
  }, 30_000);

  test("ghcode_pr_node_updates_existing_pr_and_says_conflicts", async () => {
    fake.reset();
    const c = checkout();
    const r = runner(c.root);
    expect((await r.op(effect("pr", { title: "Mine" }), ctx(c))).outcome).toBe("passed");
    const pr = fake.state.pulls[0];
    if (!pr) throw new Error("no pull request");
    pr.mergeable = false;
    writeFileSync(join(c.root, "c.txt"), "c\n");
    git(c.root, "add", "c.txt");
    git(c.root, "commit", "-q", "-m", "more");
    const again = await r.op(effect("pr"), ctx(c));
    expect(again.outcome).toBe("conflicts");
    expect(again.result).toMatchObject({ number: 1, opened: false });
    expect(fake.state.pulls).toHaveLength(1);
    expect(remoteHead(c.bare, "refs/heads/kodel/r1")).toBe(git(c.root, "rev-parse", "HEAD"));
  }, 30_000);

  test("ghcode_pr_node_never_pushes_default_branch", async () => {
    fake.reset();
    const c = checkout("main");
    const before = remoteHead(c.bare, "refs/heads/main");
    const onMain = await runner(c.root).op(effect("pr"), ctx(c, "main"));
    expect(onMain.outcome).toBe("failed");
    expect(onMain.reason).toContain("never pushes there");
    // A base given by the pipeline is as forbidden as the default branch.
    const d = checkout("release");
    const onBase = await runner(d.root).op(effect("pr", { base: "release" }), ctx(d, "release"));
    expect(onBase.outcome).toBe("failed");
    // The worktree must be on the run's branch: a branch name the run does not have is not pushed.
    const other = await runner(d.root).op(effect("pr"), ctx(d, "kodel/r1"));
    expect(other.outcome).toBe("failed");
    expect(other.reason).toContain('on "release"');
    const none = await runner(d.root).op(effect("pr"), ctx(d, null));
    expect(none.outcome).toBe("failed");
    expect(none.reason).toContain("no branch of its own");
    expect(remoteHead(c.bare, "refs/heads/main")).toBe(before);
    expect(fake.state.pulls).toHaveLength(0);
  }, 30_000);

  test("ghcode_runner_refuses_a_remote_no_code_host_serves", async () => {
    const c = checkout("kodel/r1", "git@gitlab.example.com:acme/app.git");
    const answer = await codeHostRunner({
      base,
      projectRoot: c.root,
      env: { ...process.env, KODEL_STATE_DIR: base },
    }).op(effect("pr"), ctx(c));
    expect(answer.outcome).toBe("failed");
    expect(answer.reason).toContain("no code host serves the remote origin (gitlab.example.com)");
  });

  test("ghcode_rejected_push_fails_with_gits_message", async () => {
    fake.reset();
    const c = checkout();
    const hook = join(c.bare, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'no pushes today' >&2\nexit 1\n", { mode: 0o755 });
    const answer = await runner(c.root).op(effect("pr"), ctx(c));
    expect(answer.outcome).toBe("failed");
    expect(answer.reason).toContain("the push of kodel/r1 was refused");
    expect(answer.reason).toContain("no pushes today");
    expect(fake.state.pulls).toHaveLength(0);
  }, 30_000);

  test("ghcode_ci_ignores_checks_of_older_head_and_reruns_within_retry", async () => {
    fake.reset();
    const c = checkout();
    const s = fake.state;
    s.protection.main = ["build"];
    // A red check of an older commit does not count.
    s.checkRuns[c.baseCommit] = [
      { id: 1, name: "build", status: "completed", conclusion: "failure" },
    ];
    s.checkRuns[c.head] = [
      { id: 2, name: "build", status: "in_progress", conclusion: null },
      { id: 3, name: "lint", status: "completed", conclusion: "success" },
    ];
    s.workflowRuns[c.head] = [{ id: 100, status: "completed", conclusion: "failure" }];
    let polls = 0;
    const answer = await runner(c.root, () => {
      polls += 1;
      if (polls === 1) {
        s.checkRuns[c.head] = [
          { id: 2, name: "build", status: "completed", conclusion: "failure" },
          { id: 3, name: "lint", status: "completed", conclusion: "success" },
        ];
      } else if (s.reruns.length > 0) {
        s.checkRuns[c.head] = [
          { id: 4, name: "build", status: "completed", conclusion: "success", html_url: "u" },
          { id: 3, name: "lint", status: "completed", conclusion: "success" },
        ];
      }
    }).op(effect("ci", { retry: 1 }), ctx(c));
    expect(answer.outcome).toBe("all_passed");
    expect(s.reruns).toEqual(["100"]);
    expect(answer.result).toMatchObject({
      head_sha: c.head,
      reruns: 1,
      checks: [
        { name: "build", status: "completed", conclusion: "success", required: true, url: "u" },
        { name: "lint", status: "completed", conclusion: "success", required: false },
      ],
    });
    expect(remoteHead(c.bare, "refs/heads/kodel/r1")).toBe(c.head);
  }, 30_000);

  test("ghcode_ci_labels_required_failed_required_passed_and_no_ci", async () => {
    fake.reset();
    const c = checkout();
    const s = fake.state;
    s.protection.main = ["build"];
    s.checkRuns[c.head] = [
      { id: 2, name: "build", status: "completed", conclusion: "failure" },
      { id: 3, name: "lint", status: "completed", conclusion: "success" },
    ];
    const red = await runner(c.root).op(effect("ci", { retry: 0 }), ctx(c));
    expect(red.outcome).toBe("required_failed");
    expect(red.reason).toContain("build (failure)");
    expect(red.reason).toContain("pipeline_ci_logs");
    expect(s.reruns).toEqual([]);

    s.checkRuns[c.head] = [
      { id: 2, name: "build", status: "completed", conclusion: "success" },
      { id: 3, name: "lint", status: "completed", conclusion: "failure" },
    ];
    expect((await runner(c.root).op(effect("ci"), ctx(c))).outcome).toBe("required_passed");

    // When the host would not say which checks are required, every check is.
    s.protection.main = "forbidden";
    expect((await runner(c.root).op(effect("ci"), ctx(c))).outcome).toBe("required_failed");

    s.checkRuns[c.head] = [];
    const none = await runner(c.root).op(effect("ci"), ctx(c));
    expect(none.outcome).toBe("no_ci");
    expect(none.result).toMatchObject({ head_sha: c.head, checks: [] });
  }, 60_000);

  test("ghcode_merge_refuses_when_head_moved_since_approval", async () => {
    fake.reset();
    const c = checkout();
    const r = runner(c.root);
    await r.op(effect("pr", { draft: true }), ctx(c));
    const pr = fake.state.pulls[0];
    if (!pr) throw new Error("no pull request");
    pr.head.sha = c.head;

    const unnamed = await r.op(effect("merge", { method: "squash", ready: true }), ctx(c));
    expect(unnamed.outcome).toBe("changed_after_approval");
    const moved = await r.op(
      effect("merge", { method: "squash", ready: true, approved_head: "e".repeat(40) }),
      ctx(c),
    );
    expect(moved.outcome).toBe("changed_after_approval");
    expect(moved.result).toMatchObject({ head_sha: c.head, approved_head: "e".repeat(40) });
    expect(fake.state.requests.some((q) => q.startsWith("PUT"))).toBe(false);

    const merged = await r.op(
      effect("merge", { method: "squash", ready: true, approved_head: c.head }),
      ctx(c),
    );
    expect(merged.outcome).toBe("passed");
    expect(merged.result).toMatchObject({ number: 1, sha: "c".repeat(40) });
    expect(pr.draft).toBe(false);
    expect(pr.merged).toBe(true);
  }, 30_000);

  test("left_ci_red_checks_of_a_branch_that_requires_none_do_not_pass", async () => {
    fake.reset();
    const c = checkout();
    const s = fake.state;
    // No protection and no rulesets: the host says, truthfully, that nothing is required (a 404).
    s.checkRuns[c.head] = [
      { id: 2, name: "build", status: "completed", conclusion: "failure" },
      { id: 3, name: "lint", status: "completed", conclusion: "success" },
    ];
    const red = await runner(c.root).op(effect("ci"), ctx(c));
    expect(red.outcome).toBe("required_failed");
    expect(red.reason).toContain("build (failure)");
    expect(red.result).toMatchObject({ required_known: true });
    s.checkRuns[c.head] = [
      { id: 2, name: "build", status: "completed", conclusion: "success" },
      { id: 3, name: "lint", status: "completed", conclusion: "success" },
    ];
    expect((await runner(c.root).op(effect("ci"), ctx(c))).outcome).toBe("all_passed");
  }, 30_000);

  test("left_a_restarted_merge_answers_the_merge_its_interrupted_attempt_made", async () => {
    fake.reset();
    const c = checkout();
    const r = runner(c.root);
    await r.op(effect("pr", { draft: true }), ctx(c));
    const pr = fake.state.pulls[0];
    if (!pr) throw new Error("no pull request");
    pr.head.sha = c.head;
    const approved = { method: "squash", ready: true, approved_head: c.head };
    expect((await r.op(effect("merge", approved), ctx(c))).outcome).toBe("passed");
    const puts = () => fake.state.requests.filter((q) => q.startsWith("PUT")).length;
    const before = puts();
    const known = { ...ctx(c), pullRequests: [{ number: 1 }] };
    // Its answer was lost; the step is issued again.
    const again = await r.op({ ...effect("merge", approved), restart: true }, known);
    expect(again.outcome).toBe("passed");
    expect(again.result).toMatchObject({ number: 1, head_sha: c.head, before_restart: true });
    expect(puts()).toBe(before);
    // Not a restart, or a merge at another head than the approved one: nothing to answer for.
    expect((await r.op(effect("merge", approved), known)).outcome).toBe("failed");
    const other = { ...approved, approved_head: "e".repeat(40) };
    expect((await r.op({ ...effect("merge", other), restart: true }, known)).outcome).toBe(
      "failed",
    );
  }, 30_000);

  test("left_the_pull_requests_of_a_run_come_from_its_code_host_answers", () => {
    const rec = (result: unknown, event = "command_finished") =>
      ({ event, result }) as unknown as JournalRecord;
    expect(
      pullRequestsOf([
        rec({ number: 1, url: "u" }),
        rec({ number: 9 }, "step_completed"),
        rec({
          prs: [
            { repo: "api", number: 4 },
            { repo: "web", number: "5" },
          ],
        }),
        rec({ number: 2 }),
        rec({ number: 1 }),
      ]),
    ).toEqual([{ number: 1 }, { number: 2 }, { repo: "api", number: 4 }]);
  });

  test("left_a_restarted_pr_reuses_the_open_pull_request_of_the_branch", async () => {
    fake.reset();
    const c = checkout();
    const r = runner(c.root);
    expect((await r.op(effect("pr"), ctx(c))).outcome).toBe("passed");
    const again = await r.op({ ...effect("pr"), restart: true }, ctx(c));
    expect(again.outcome).toBe("passed");
    expect(again.result).toMatchObject({ number: 1, opened: false });
    expect(fake.state.pulls).toHaveLength(1);
  }, 30_000);

  test("ghcode_ci_tools_read_logs_and_rerun_of_a_head", async () => {
    fake.reset();
    const c = checkout();
    const s = fake.state;
    s.checkRuns[c.head] = [
      {
        id: 12,
        name: "lint",
        status: "completed",
        conclusion: "failure",
        app: { slug: "github-actions" },
      },
    ];
    s.jobLogs["12"] = "lint: line 3 is too long";
    s.workflowRuns[c.head] = [{ id: 100, status: "completed", conclusion: "failure" }];
    const r = runner(c.root);
    const logs = await r.failedLogs(ctx(c), c.head);
    expect(logs).toEqual([{ name: "lint", log: "lint: line 3 is too long" }]);
    expect(await r.rerunFailed(ctx(c), c.head)).toEqual({ rerun: 1 });
  }, 30_000);
});

describe("ghcode: the push", () => {
  test("ghcode_push_command_gives_the_token_only_to_https_github", () => {
    const token = "gho_secret_value";
    const https = pushCommand({
      branch: "kodel/r1",
      pushUrl: "https://github.com/acme/app.git",
      token,
    });
    expect(https.args).toEqual([
      ...HARDENED_GIT,
      "-c",
      "push.recurseSubmodules=no",
      "-c",
      "http.sslVerify=true",
      "-c",
      "credential.helper=",
      "-c",
      `credential.https://github.com.helper=${envCredentialHelper(PUSH_TOKEN_ENV)}`,
      "push",
      "--quiet",
      "--",
      "origin",
      "HEAD:refs/heads/kodel/r1",
    ]);
    expect(https.env[PUSH_TOKEN_ENV]).toBe(token);
    // The token is in the environment only, never in an argument.
    expect(https.args.join(" ")).not.toContain(token);

    for (const pushUrl of [
      "git@github.com:acme/app.git",
      "https://gitlab.com/acme/app.git",
      "/srv/git/app.git",
    ]) {
      const other = pushCommand({ branch: "kodel/r1", pushUrl, token });
      expect(other.env[PUSH_TOKEN_ENV]).toBeUndefined();
      expect(other.args.some((a) => a.startsWith("credential."))).toBe(false);
      expect(other.args.slice(-2)).toEqual(["origin", "HEAD:refs/heads/kodel/r1"]);
    }
    expect(tokenRemote("https://github.com/acme/app")).toBe(true);
    expect(tokenRemote("http://github.com/acme/app")).toBe(false);
    expect(tokenRemote("https://github.com.evil.example/acme/app")).toBe(false);
  });

  test("ghcode_push_credential_helper_answers_only_get_from_its_variable", () => {
    const helper = envCredentialHelper(PUSH_TOKEN_ENV).slice(1);
    const run = (op: string, value: string | undefined) =>
      // git runs the helper as a shell snippet with the operation appended.
      execFileSync("sh", ["-c", `${helper} ${op}`], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          ...(value === undefined ? {} : { [PUSH_TOKEN_ENV]: value }),
        },
      });
    expect(run("get", "tok")).toBe("username=x-access-token\npassword=tok\n");
    expect(run("store", "tok")).toBe("");
    expect(run("get", "")).toBe("");
  });
});
