import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JournalRecord, parsePipeline, type RunHostEffect } from "@kodel-ai/pipeline-core";
import {
  LocalHost,
  type LocalRun,
  type RunHostAnswer,
  type RunHostContext,
  type RunHostOp,
} from "../src";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-ghcode-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A commit in the run's folder: an approval is of the commit the run is at, which git must be able to read. */
const commitIn = (cwd: string): string => {
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "one");
  return git("rev-parse", "HEAD");
};
const secret = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

const spec = (ciTimeout = 600) =>
  parsePipeline(
    [
      "name: ship",
      "nodes:",
      "  - { slug: pr, kind: pr, title: 'PR {{task}}' }",
      `  - { slug: ci, kind: ci, timeout: ${ciTimeout} }`,
      "  - { slug: approve, kind: human, prompt: merge? }",
      "  - { slug: merge, kind: merge, approval: approve }",
      "  - { slug: stop, kind: human, prompt: look at it }",
      "edges:",
      "  - { from: pr, to: ci }",
      "  - { from: pr, to: stop, when: conflicts }",
      "  - { from: pr, to: stop, when: failed }",
      "  - { from: ci, to: approve, when: all_passed }",
      "  - { from: ci, to: stop, when: failed }",
      "  - { from: approve, to: merge, when: approved }",
      "  - { from: approve, to: stop, when: rejected }",
      "  - { from: merge, to: approve, when: changed_after_approval }",
      "  - { from: merge, to: stop, when: conflicts }",
      "  - { from: merge, to: stop, when: failed }",
      "  - { from: stop, to: pr, when: rejected }",
      "",
    ].join("\n"),
  );

const records = async (host: LocalHost, run: LocalRun, event: string) =>
  (await host.store.readJournal(run.runId)).filter((r: JournalRecord) => r.event === event);

const waitingAt = async (run: LocalRun) =>
  (await run.state()).active.map((v) => `${v.node}:${v.phase}`);

describe("ghcode: the host dispatches run_host", () => {
  test("ghcode_without_a_code_host_the_node_fails_and_says_so", async () => {
    const host = new LocalHost(spec(), { root: dir, heartbeatMs: 0 });
    const { run } = await host.start("t");
    await run.settle();
    const [finished] = await records(host, run, "command_finished");
    expect(finished).toMatchObject({ node: "pr", passed: false });
    expect(String(finished?.reason)).toContain("this node has no code host");
    expect(await waitingAt(run)).toEqual(["stop:human"]);
  });

  test("ghcode_a_fake_code_host_routes_every_step_and_merge_gets_the_approved_head", async () => {
    const HEAD = commitIn(dir);
    const calls: { effect: RunHostEffect; ctx: RunHostContext }[] = [];
    const answers: Record<string, RunHostAnswer> = {
      pr: { outcome: "passed", result: { number: 7, note: `token ${secret}` } },
      // no edge of its own: it goes where all_passed goes
      ci: { outcome: "no_ci" },
      merge: { outcome: "passed", result: { sha: HEAD } },
    };
    const runHostOp: RunHostOp = async (effect, ctx) => {
      calls.push({ effect, ctx });
      return answers[effect.op] ?? { outcome: "failed" };
    };
    const host = new LocalHost(spec(), { root: dir, heartbeatMs: 0, runHostOp });
    const { run } = await host.start("login");
    await run.settle();
    expect(calls.map((c) => c.effect.op)).toEqual(["pr", "ci"]);
    expect(calls[0]?.effect.params).toEqual({ draft: true, title: "PR login" });
    expect(calls[0]?.ctx).toMatchObject({ runId: run.runId, cwd: dir });
    expect(calls[1]?.effect.timeout).toBe(600);
    expect(await waitingAt(run)).toEqual(["approve:human"]);
    expect((await run.state()).nodes.ci?.outcome).toBe("no_ci");

    const decided = await run.decideHuman(
      "approve",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      HEAD,
    );
    expect(decided.ok).toBe(true);
    await run.settle();
    expect(calls[2]?.effect).toMatchObject({
      op: "merge",
      params: { method: "squash", ready: true, approved_head: HEAD },
    });
    expect((await run.state()).status).toBe("completed");

    const [gate] = await records(host, run, "gate_decided");
    expect(gate?.head).toBe(HEAD);
    const finished = await records(host, run, "command_finished");
    expect(finished.map((r) => r.outcome)).toEqual(["passed", "no_ci", "passed"]);
    expect(finished[0]?.result).toMatchObject({ number: 7 });
    // what the host reported is redacted before it reaches the history
    const journal = await readFile(join(host.store.runDir(run.runId), "journal.jsonl"), "utf8");
    expect(journal).not.toContain(secret);
  });

  test("ghcode_a_code_host_that_hangs_is_stopped_by_the_node_timeout", async () => {
    let aborted = false;
    const runHostOp: RunHostOp = (effect, ctx) =>
      effect.op === "pr"
        ? Promise.resolve({ outcome: "passed" })
        : new Promise((_, reject) => {
            ctx.signal.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          });
    const host = new LocalHost(spec(1), { root: dir, heartbeatMs: 0, runHostOp });
    const { run } = await host.start("t");
    await run.settle();
    expect(aborted).toBe(true);
    const finished = await records(host, run, "command_finished");
    expect(finished[1]).toMatchObject({ node: "ci", passed: false });
    expect(String(finished[1]?.reason)).toContain("took longer than 1 s");
    expect(await waitingAt(run)).toEqual(["stop:human"]);
  });

  test("ghcode_a_label_the_node_does_not_have_fails_closed", async () => {
    const runHostOp: RunHostOp = async () => ({ outcome: "all_passed" });
    const host = new LocalHost(spec(), { root: dir, heartbeatMs: 0, runHostOp });
    const { run } = await host.start("t");
    await run.settle();
    const [finished] = await records(host, run, "command_finished");
    expect(finished).toMatchObject({ node: "pr", passed: false });
    expect(String(finished?.reason)).toContain("not an outcome");
    expect(await waitingAt(run)).toEqual(["stop:human"]);
  });
});
