/**
 * The agent's CI tools on the local host (`pipeline_ci_logs`, `pipeline_ci_rerun`): they are about the commit the
 * latest `ci` step looked at, else the run's HEAD; logs are redacted; reruns are limited per head commit of a run,
 * counted with the run. A code-host step gets the run's task for a pull request's title.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type KodelError, parsePipeline } from "@kodel-ai/pipeline-core";
import {
  CI_RERUN_LIMIT,
  LocalHost,
  LocalPipelineHost,
  type RunCodeTools,
  type RunHostContext,
  type RunHostOp,
} from "../src";

let dir: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd: dir,
    encoding: "utf8",
  }).trim();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-ghtools-"));
  git("init", "-q", "-b", "main");
  await writeFile(join(dir, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "first");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const secret = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

const spec = parsePipeline(
  [
    "name: fix",
    "nodes:",
    "  - { slug: ci, kind: ci }",
    "  - { slug: fix, kind: agent, prompt: fix it }",
    "edges:",
    "  - { from: ci, to: fix }",
    "  - { from: ci, to: fix, when: failed }",
    "",
  ].join("\n"),
);

function fakeTools(): RunCodeTools & { seen: { sha: string; ctx: RunHostContext }[] } {
  const seen: { sha: string; ctx: RunHostContext }[] = [];
  return {
    seen,
    failedLogs: async (ctx, sha) => {
      seen.push({ sha, ctx });
      return [{ name: "test", url: "https://ci/1", log: `boom with ${secret}` }];
    },
    rerunFailed: async (ctx, sha) => {
      seen.push({ sha, ctx });
      return { rerun: 1 };
    },
  };
}

async function refused(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

describe("ghcode: the agent's CI tools", () => {
  test("ghcode_ci_logs_are_of_the_head_ci_looked_at_and_redacted", async () => {
    const pushed = "d".repeat(40);
    const runHostOp: RunHostOp = async (_effect, ctx) => {
      expect(ctx.task).toBe("make it green");
      return { outcome: "required_failed", result: { head_sha: pushed, checks: [], reruns: 0 } };
    };
    const tools = fakeTools();
    const host = new LocalHost(spec, { root: dir, heartbeatMs: 0, runHostOp, codeTools: tools });
    const { run } = await host.start("make it green");
    await run.settle();
    const found = await run.ciLogs();
    expect(found.head_sha).toBe(pushed);
    expect(found.logs).toHaveLength(1);
    expect(found.logs[0]?.log).not.toContain(secret);
    expect(found.logs[0]?.url).toBe("https://ci/1");
    expect(tools.seen[0]?.ctx.cwd).toBe(dir);
  });

  test("ghcode_ci_rerun_is_limited_per_head_commit_of_a_run", async () => {
    const tools = fakeTools();
    const host = new LocalHost(spec, {
      root: dir,
      heartbeatMs: 0,
      runHostOp: async () => ({ outcome: "failed" }),
      codeTools: tools,
    });
    const { run } = await host.start("t");
    await run.settle();
    const head = git("rev-parse", "HEAD");
    for (let i = 1; i <= CI_RERUN_LIMIT; i += 1) {
      expect(await run.ciRerun()).toEqual({ head_sha: head, rerun: 1, used: i, limit: 2 });
    }
    const past = await refused(run.ciRerun());
    expect(past.code).toBe("INVALID_ARGUMENTS");
    expect(past.message).toContain("limit is 2 per commit");
    expect(tools.seen).toHaveLength(CI_RERUN_LIMIT);
    // Counted with the run: another host of the same run counts the same.
    const again = new LocalHost(spec, { root: dir, heartbeatMs: 0, codeTools: tools });
    expect((await refused(again.open(run.runId).ciRerun())).code).toBe("INVALID_ARGUMENTS");
    // A new commit has its own count.
    await writeFile(join(dir, "b.txt"), "b\n");
    git("add", "b.txt");
    git("commit", "-q", "-m", "fix");
    expect((await run.ciRerun()).used).toBe(1);
  });

  test("ghcode_ci_tools_absent_without_a_code_host", async () => {
    const host = new LocalHost(spec, { root: dir, heartbeatMs: 0 });
    const { run } = await host.start("t");
    await run.settle();
    expect((await refused(run.ciLogs())).message).toContain("reaches no code host");
  });

  test("ghcode_local_pipeline_host_reaches_its_code_host", async () => {
    const base = await mkdtemp(join(tmpdir(), "kodel-ghtools-base-"));
    try {
      const host = new LocalPipelineHost({ root: dir, environment: { KODEL_STATE_DIR: base } });
      expect(host.code).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
