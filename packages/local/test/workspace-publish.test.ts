// TASK-WS: a pull request in each repository of a workspace of clones that has commits, pushed from the node's mirror.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PullRequest, RunHostEffect } from "@kodel-ai/pipeline-core";
import { codeHostRunner } from "../src/code-runner";
import type { RunHostContext } from "../src/host";
import type { OpenedCodeHost } from "../src/plugins/code-host";
import { HARDENED_ENV, makeCloneWorkspace, mirrorOf } from "../src/workspace-clones";
import { workspaceHead, workspaceHeads } from "../src/workspace-heads";

const RUN = "r_0000000gg_0001";
const BRANCH = `kodel/${RUN}`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

/** A remote: a bare repository with one commit on main. */
function remote(top: string, name: string): string {
  const work = join(top, "seed", name);
  mkdirSync(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, `${name}.txt`), `${name}\n`);
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "one");
  const bare = join(top, "remotes", `${name}.git`);
  mkdirSync(join(top, "remotes"), { recursive: true });
  execFileSync("git", ["clone", "-q", "--bare", work, bare]);
  return bare;
}

function fakeHost(calls: string[]): () => Promise<OpenedCodeHost> {
  let next = 1;
  return async () =>
    ({
      contract: 1,
      resolveRepo: async (url: string) => ({ owner: "acme", name: url.split("/").at(-1) ?? "x" }),
      defaultBranch: async () => "main",
      findPr: async () => undefined,
      openPr: async (
        repo: { name: string },
        input: { head_ref: string; base_ref: string; body: string },
      ) => {
        calls.push(`open ${repo.name} ${input.head_ref}->${input.base_ref}`);
        const pr: PullRequest = {
          number: next++,
          url: `https://example.com/${repo.name}/pull/${next - 1}`,
          head_sha: "0".repeat(40),
          head_ref: input.head_ref,
          base_ref: input.base_ref,
          draft: true,
          state: "open",
          mergeable: true,
        };
        return pr;
      },
      getPr: async () => undefined,
      close: async () => {},
    }) as unknown as OpenedCodeHost;
}

async function world() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-pub-")));
  const state = join(top, "state");
  mkdirSync(state, { recursive: true });
  const api = remote(top, "api");
  const web = remote(top, "web");
  const repos = [
    { name: "api", url: `file://${api}`, base_branch: "main" },
    { name: "web", url: `file://${web}`, base_branch: "main" },
  ];
  const record = await makeCloneWorkspace({
    stateBase: state,
    project: "shop-1",
    projectRoot: join(top, "shop"),
    path: join(top, "ws", RUN),
    repos,
    branch: BRANCH,
    owner: { kind: "run", runId: RUN },
    checkout: async (dir) => {
      execFileSync("git", ["checkout", "-q", "-f"], {
        cwd: dir,
        env: { ...process.env, ...HARDENED_ENV },
      });
    },
  });
  const ctx = (signal = new AbortController().signal): RunHostContext => ({
    runId: RUN,
    cwd: record.path,
    task: "Add the order total",
    signal,
    repos: record.repos.map((r) => ({
      name: r.clone_path,
      clone: join(record.path, r.clone_path),
      url: repos.find((x) => x.name === r.clone_path)?.url ?? "",
      mirror: mirrorOf(state, "shop-1", r.clone_path),
      branch: BRANCH,
      ...(r.base_commit === undefined ? {} : { baseCommit: r.base_commit }),
    })),
  });
  return { top, state, api, web, record, ctx };
}

const effect = (op: "pr" | "ci" | "merge"): RunHostEffect => ({
  type: "run_host",
  node: op,
  attempt: 1,
  op,
  params: {},
  restart: false,
});

describe("TASK-WS publishing a workspace of several repositories", () => {
  test("tws_a_pull_request_in_each_repository_with_commits_pushed_from_the_nodes_mirror", async () => {
    const w = await world();
    const clone = join(w.record.path, "api");
    writeFileSync(join(clone, "total.ts"), "export const total = 1;\n");
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "Add the order total");
    const head = git(clone, "rev-parse", "HEAD");
    // An agent plants a pre-push hook in its clone: the node's push never runs it.
    const marker = join(w.top, "hook-ran");
    writeFileSync(join(clone, ".git", "hooks", "pre-push"), `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(join(clone, ".git", "hooks", "pre-push"), 0o755);
    const calls: string[] = [];
    const runner = codeHostRunner({
      base: w.state,
      projectRoot: w.top,
      openHost: fakeHost(calls),
      pollMs: 1,
    });
    const answer = await runner.op(effect("pr"), w.ctx());
    expect(answer.outcome).toBe("passed");
    expect(calls).toEqual([`open api.git ${BRANCH}->main`]);
    const result = answer.result as { prs: { repo: string; opened: boolean }[]; skipped: string[] };
    expect(result.prs.map((p) => p.repo)).toEqual(["api"]);
    expect(result.skipped).toEqual(["web"]);
    // The remote has the run's branch at the clone's commit; the one with no commits got nothing.
    expect(git(w.api, "rev-parse", `refs/heads/${BRANCH}`)).toBe(head);
    expect(() => git(w.web, "rev-parse", "--verify", "-q", `refs/heads/${BRANCH}`)).toThrow();
    expect(git(mirrorOf(w.state, "shop-1", "api"), "rev-parse", `refs/heads/${BRANCH}`)).toBe(head);
    expect(existsSync(marker)).toBe(false);
    // Positive control: a plain push from the clone runs the hook.
    const other = join(w.top, "other.git");
    execFileSync("git", ["init", "-q", "--bare", other]);
    git(clone, "push", "-q", other, `${BRANCH}:refs/heads/x`);
    expect(existsSync(marker)).toBe(true);
  });

  test("tws_a_workspace_with_no_commits_publishes_nothing", async () => {
    const w = await world();
    const calls: string[] = [];
    const runner = codeHostRunner({
      base: w.state,
      projectRoot: w.top,
      openHost: fakeHost(calls),
      pollMs: 1,
    });
    const answer = await runner.op(effect("pr"), w.ctx());
    expect(answer.outcome).toBe("failed");
    expect(answer.reason).toContain("no repository");
    expect(calls).toEqual([]);
  });

  test("tws_merge_merges_exactly_the_approved_head_of_each_repository", async () => {
    const w = await world();
    const clone = join(w.record.path, "api");
    writeFileSync(join(clone, "total.ts"), "export const total = 1;\n");
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "Add the order total");
    const head = git(clone, "rev-parse", "HEAD");
    // What the gate shows and keeps: the id of the map of each clone's head.
    const approved = (await workspaceHead(w.state, w.record)) as string;
    expect(approved).toMatch(/^[0-9a-f]{64}$/);
    expect(workspaceHeads(w.state, w.record.id, approved)?.api).toBe(head);
    expect(workspaceHeads(w.state, w.record.id, "f".repeat(64))).toBeUndefined();
    const calls: string[] = [];
    let prHead = head;
    const host = async () =>
      ({
        ...(await fakeHost(calls)()),
        findPr: async () => ({ number: 7, head_sha: prHead, draft: false }),
        getPr: async () => ({ number: 7, head_sha: prHead, draft: false }),
        merge: async (_repo: unknown, number: number, input: { expect_head_sha: string }) => {
          calls.push(`merge #${number} at ${input.expect_head_sha}`);
          return { merged: true, sha: "1".repeat(40) };
        },
      }) as unknown as OpenedCodeHost;
    const runner = codeHostRunner({ base: w.state, projectRoot: w.top, openHost: host, pollMs: 1 });
    const ctx = {
      ...w.ctx(),
      headsOf: (id: string) => workspaceHeads(w.state, w.record.id, id),
    };
    const merge = { ...effect("merge"), params: { approved_head: approved } };
    const done = await runner.op(merge, ctx);
    expect(done.outcome).toBe("passed");
    // Only the repository with work, at exactly the approved commit.
    expect(calls).toEqual([`merge #7 at ${head}`]);
    // A pull request that moved after the approval: nothing is merged.
    calls.length = 0;
    prHead = "2".repeat(40);
    const moved = await runner.op(merge, ctx);
    expect(moved.outcome).toBe("changed_after_approval");
    expect(calls).toEqual([]);
    // An approval that names no heads the node kept merges nothing either.
    const unknown = await runner.op({ ...merge, params: { approved_head: "e".repeat(64) } }, ctx);
    expect(unknown.outcome).toBe("changed_after_approval");
    // A restart after the interrupted attempt merged it: the host lists it as merged, not open, and it is not merged
    // again. Not on a first attempt, and not a pull request merged at another head.
    let mergedHead = head;
    const after = async () =>
      ({
        ...(await host()),
        findPr: async () => undefined,
        getPr: async (_repo: unknown, number: number) =>
          number === 7
            ? {
                number: 7,
                url: "u",
                head_sha: mergedHead,
                head_ref: BRANCH,
                state: "merged",
                merged_sha: "1".repeat(40),
              }
            : undefined,
      }) as unknown as OpenedCodeHost;
    const restarted = codeHostRunner({
      base: w.state,
      projectRoot: w.top,
      openHost: after,
      pollMs: 1,
    });
    const known = { ...ctx, pullRequests: [{ repo: "api", number: 7 }] };
    calls.length = 0;
    const again = await restarted.op({ ...merge, restart: true }, known);
    expect(again.outcome).toBe("passed");
    expect(again.result).toMatchObject({
      merged: [{ repo: "api", number: 7, before_restart: true }],
    });
    expect(calls).toEqual([]);
    expect((await restarted.op(merge, known)).outcome).toBe("failed");
    mergedHead = "3".repeat(40);
    expect((await restarted.op({ ...merge, restart: true }, known)).outcome).toBe("failed");
  });

  test("tws_ci_waits_for_the_checks_of_each_repository_with_commits", async () => {
    const w = await world();
    const clone = join(w.record.path, "api");
    writeFileSync(join(clone, "total.ts"), "x\n");
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "work");
    const head = git(clone, "rev-parse", "HEAD");
    const asked: string[] = [];
    const host = async () =>
      ({
        ...(await fakeHost([])()),
        checks: async (_repo: unknown, sha: string) => {
          asked.push(sha);
          return {
            checks: [
              { id: 1, name: "test", status: "completed", conclusion: "success", required: true },
            ],
            required_known: true,
          };
        },
      }) as unknown as OpenedCodeHost;
    const runner = codeHostRunner({ base: w.state, projectRoot: w.top, openHost: host, pollMs: 1 });
    const answer = await runner.op(effect("ci"), w.ctx());
    expect(answer.outcome).toBe("all_passed");
    expect(asked).toEqual([head]);
    expect((answer.result as { repos: { repo: string }[] }).repos.map((r) => r.repo)).toEqual([
      "api",
    ]);
    expect(git(w.api, "rev-parse", `refs/heads/${BRANCH}`)).toBe(head);
  });
});
