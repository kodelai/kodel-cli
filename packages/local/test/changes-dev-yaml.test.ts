import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultHistory, parsePipeline } from "@kodel-ai/pipeline-core";
import { LocalHost, type LocalRun, localRegistry } from "../src";
import type { CommandResult } from "../src/command";

// git is slow to start on some systems, and these tests start it many times
setDefaultTimeout(60_000);

// Tests of TASK-36TW: the pipeline Kodel is developed with (`examples/pipelines/dev.yaml`), driven by a script
// in place of the agent and with its commands (tests, build, push) answered by a stub, leaves a patch
// for every handed-in agent attempt and one for the run.

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-devyaml-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false"); // a Windows runner would check files out with CRLF
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await writeFile(join(dir, "README.md"), "readme\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const write = async (path: string, content: string) => {
  await mkdir(dirname(join(dir, path)), { recursive: true });
  await writeFile(join(dir, path), content);
};
const lines = (n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => `${tag} line ${i}\n`).join("");

const passing = async (): Promise<CommandResult> => ({
  exit: 0,
  timedOut: false,
  aborted: false,
  tail: "",
  truncated: false,
  durationMs: 1,
});

test("t36tw_real_dev_yaml_scripted_run_leaves_patches", async () => {
  const source = await readFile(
    new URL("../../../examples/pipelines/dev.yaml", import.meta.url),
    "utf8",
  );
  const task = "add the thing";
  const host = new LocalHost(parsePipeline(source, { registry: localRegistry() }), {
    root: dir,
    heartbeatMs: 0,
    runCommand: passing,
  });
  const started = await host.start(task, { history: defaultHistory() });
  const live: LocalRun = started.run;
  const done = async (node: string, attempt = 1) => {
    const decision = await live.completeStep(node, attempt);
    expect(decision.ok ? "ok" : `${decision.error.code}: ${decision.error.message}`).toBe("ok");
    await live.settle();
  };
  // The plan is kept with the run as the attachment `plan.md`, so it is in no patch of the project.
  const plan = (node: string, content: string) =>
    live.writeAttachment({ node, attempt: 1, name: "plan.md", content });

  await plan("plan", lines(12, "plan"));
  await done("plan");
  await live.reportResult("plan-critique", 1, { rows: [], completeness: "complete" });
  await done("plan-critique");
  await plan("plan-revise", lines(12, "plan") + lines(12, "revised"));
  await done("plan-revise");
  await live.decideHuman("plan-approval", "approved");
  await live.settle();
  await write("packages/thing/src/index.ts", "export const thing = 1;\n");
  await done("impl");
  // verify and build ran (the stub passed them); the review reports nothing
  await live.reportResult("review", 1, { rows: [], completeness: "complete" });
  await done("review");
  await live.reportResult("test-changed", 1, {
    rows: [{ file: "packages/thing/src/index.ts", outcome: "passed", description: "ok" }],
    completeness: "complete",
  });
  await done("test-changed");
  await done("pr");
  // The fork: `ci` (a command, passed by the stub) and the person's final look meet at `settle`.
  await live.decideHuman("final-approval", "approved");
  await live.settle();
  await done("settle");
  await done("finish");
  await live.waitForRest(30_000);

  const state = await live.state();
  expect(state.status).toBe("completed");
  const folder = join(host.store.runDir(live.runId), "changes");
  const files = (await readdir(folder)).sort();
  expect(files).toEqual([
    "finish-1.patch",
    "impl-1.patch",
    "plan-1.patch",
    "plan-critique-1.patch",
    "plan-revise-1.patch",
    "pr-1.patch",
    "review-1.patch",
    "run.patch",
    "settle-1.patch",
    "test-changed-1.patch",
  ]);
  expect(await readFile(join(folder, "impl-1.patch"), "utf8")).toContain(
    "packages/thing/src/index.ts",
  );
  const whole = await readFile(join(folder, "run.patch"), "utf8");
  expect(whole).toContain("packages/thing/src/index.ts");
  expect(whole).not.toContain("docs/plans/");
  // The patch of a step that changed nothing is a header and nothing else: the plan steps keep
  // their plan with the run, not in the project.
  for (const quiet of [
    "plan-1.patch",
    "plan-revise-1.patch",
    "review-1.patch",
    "test-changed-1.patch",
    "settle-1.patch",
  ]) {
    expect(await readFile(join(folder, quiet), "utf8")).toBe("# kodel-patch v1\n");
  }
});
