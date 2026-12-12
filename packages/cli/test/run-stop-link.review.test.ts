/**
 * `kodel run stop` (through the page's `stopRunAfterStep`) and `kodel run link` at the command line, on a real run.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, openTaskService } from "@kodel-ai/local";
import { runCli } from "../src/cli";
import { writeKdlTasks } from "./task-settings";

const PIPELINE = [
  "name: one",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write it",
  "  - slug: approve",
  "    kind: human",
  "    prompt: ok?",
  "edges:",
  "  - { from: write, to: approve }",
  "  - { from: approve, to: write, when: rejected }",
  "",
].join("\n");

let dir: string;
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-runcmd-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(dir, ".kodel", "pipelines", "one.yaml"), PIPELINE);
  writeFileSync(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  writeFileSync(join(dir, ".gitignore"), ".kodel/runs\n.kodel/tasks\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  await writeKdlTasks(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function cli(args: string[]) {
  let out = "";
  let err = "";
  const questions: string[] = [];
  const code = await runCli(["--root", dir, ...args], {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: true,
    environment: { ...process.env },
    confirm: async (question) => {
      questions.push(question);
      return true;
    },
    select: async () => [],
  });
  return { code, out, err, questions };
}

async function started(): Promise<string> {
  const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const made = await host.start({ pipeline: "one", task: "write a thing", restart: false });
  return made.run.runId;
}

describe("kodel run stop and kodel run link", () => {
  test("review_run_stop_marks_once_and_refuses_an_ended_run", async () => {
    const runId = await started();
    const first = await cli(["run", "stop", runId]);
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    expect(first.questions.length).toBe(1);
    expect(first.out).toContain(`${runId}: stopped at "write"; kodel resume ${runId}`);
    // a second stop asks nothing and writes nothing
    const again = await cli(["run", "stop", runId]);
    expect(again.questions).toEqual([]);
    expect(again.out).toContain(`${runId}: already marked to stop after its step`);
    // an ended run is refused before any question
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const run = await host.open(runId);
    await run?.cancel({ reason: "not needed" });
    const ended = await cli(["run", "stop", runId]);
    expect(ended.code).not.toBe(0);
    expect(ended.questions).toEqual([]);
    expect(ended.err).toContain("there is nothing to stop");
  }, 30_000);

  test("review_run_link_ties_a_run_to_a_task_once", async () => {
    const runId = await started();
    const tasks = (await openTaskService({ storeRoot: join(dir, ".kodel") })).service;
    const keyOf = async (title: string): Promise<{ key: string }> => {
      const made = await tasks.create({ title });
      if (!made.ok) throw new Error(JSON.stringify(made));
      return made.task as { key: string };
    };
    const one = await keyOf("One");
    const two = await keyOf("Two");
    const linked = await cli(["run", "link", runId, one.key.toLowerCase()]);
    expect(linked.err).toBe("");
    expect(linked.code).toBe(0);
    expect(linked.questions.length).toBe(1);
    expect(linked.out).toContain(`${runId}: linked to task ${one.key}`);
    const same = await cli(["run", "link", runId, one.key]);
    expect(same.questions).toEqual([]);
    expect(same.out).toContain(`${runId}: already tied to task ${one.key}`);
    const other = await cli(["run", "link", runId, two.key]);
    expect(other.code).not.toBe(0);
    expect(other.err).toContain(`is already tied to task ${one.key}`);
  }, 30_000);
});
