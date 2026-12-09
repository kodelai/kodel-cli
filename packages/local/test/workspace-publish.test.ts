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

  test("tws_ci_and_merge_of_several_repositories_say_they_are_not_done_yet", async () => {
    const w = await world();
    const runner = codeHostRunner({
      base: w.state,
      projectRoot: w.top,
      openHost: fakeHost([]),
      pollMs: 1,
    });
    for (const op of ["ci", "merge"] as const) {
      const answer = await runner.op(effect(op), w.ctx());
      expect(answer.outcome).toBe("failed");
      expect(answer.reason).toContain("several repositories");
    }
  });
});
