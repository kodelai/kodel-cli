/**
 * What each gate and each agent hand-in of a run changed, from the trees the run kept (`LocalRun.changeWindows`), and
 * a file's diff from where the run reached a gate (`diffOf(path, since)`): what the person reviews at the next gate.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultHistory, parsePipeline } from "@kodel-ai/pipeline-core";
import { LocalHost, type LocalRun } from "../src";

let tmp: string;
let dir: string;
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-change-windows-")));
  dir = join(tmp, "repo");
  await mkdir(dir);
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function gitInit(): void {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
}

const SOURCE = `${[
  "name: single",
  "nodes:",
  "  - { slug: plan, kind: agent, prompt: plan }",
  "  - { slug: approval, kind: human, prompt: fine? }",
  "  - { slug: impl, kind: agent, prompt: build }",
  "edges:",
  "  - { from: plan, to: approval }",
  "  - { from: approval, to: impl, when: approved }",
  "  - { from: approval, to: plan, when: rejected }",
].join("\n")}\n`;

/** `patches`: the run keeps the patch (and the tree) of each hand-in (`history.changes`). */
async function start(patches = true): Promise<LocalRun> {
  const host = new LocalHost(parsePipeline(SOURCE), {
    root: dir,
    heartbeatMs: 0,
    integrityDir: join(tmp, "integrity"),
    source: SOURCE,
  });
  const history = { ...defaultHistory(), changes: { enabled: patches, exclude: [], max_kb: 512 } };
  return (await host.start("t", { history })).run;
}

describe("run_feed what each gate and attempt changed", () => {
  test("run_feed_a_gate_lists_what_changed_since_the_gate_before_and_an_attempt_since_its_hand_in", async () => {
    gitInit();
    const run = await start();
    await writeFile(join(dir, "plan.md"), "one\ntwo\n");
    await run.completeStep("plan", 1);
    await run.settle();
    await run.decideHuman("approval", "rejected", "say more");
    await run.settle();
    await writeFile(join(dir, "plan.md"), "one\ntwo\nthree\n");
    await writeFile(join(dir, "notes.txt"), "n\n");
    await writeFile(join(dir, "long.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n9\n");
    await run.completeStep("plan", 2);
    await run.settle();

    const found = await run.changeWindows();
    expect(found.gates).toEqual([
      {
        node: "approval",
        attempt: 1,
        files: [{ path: "plan.md", added: 2, removed: 0 }],
      },
      {
        node: "approval",
        attempt: 2,
        since: { node: "approval", attempt: 1 },
        files: [
          { path: "long.txt", added: 9, removed: 0 },
          { path: "notes.txt", added: 1, removed: 0 },
          { path: "plan.md", added: 1, removed: 0 },
        ],
      },
    ]);
    expect(found.attempts.map((w) => [w.node, w.attempt, w.since?.attempt ?? 0])).toEqual([
      ["plan", 1, 0],
      ["plan", 2, 1],
    ]);
    expect(found.attempts[1]?.files?.map((f) => f.path)).toEqual([
      "long.txt",
      "notes.txt",
      "plan.md",
    ]);

    // The diff of a file from where the run reached the first gate: only the line added after it.
    const since = await run.diffOf("plan.md", { since: { node: "approval", attempt: 1 } });
    expect(since?.text).toContain("+three");
    expect(since?.text).not.toContain("+two");
    const whole = await run.diffOf("plan.md");
    expect(whole?.text).toContain("+two");
    // `full`: every line as context, so the whole new text is in the one diff.
    await writeFile(join(dir, "long.txt"), "1\n2\n3\n4\n5\n6\n7\n8\nnine\n");
    const since2 = { since: { node: "approval", attempt: 2 } };
    const short = await run.diffOf("long.txt", since2);
    expect(short?.text).toContain("+nine");
    expect(short?.text).not.toContain("\n 1\n");
    const all = await run.diffOf("long.txt", { ...since2, full: true });
    expect(all?.text).toContain("+nine");
    expect(all?.text).toContain("\n 1\n");
    // A gate the run never reached has no tree: no diff, not an empty one.
    expect(
      await run.diffOf("plan.md", { since: { node: "approval", attempt: 9 } }),
    ).toBeUndefined();
  });

  test("run_feed_a_run_that_keeps_no_patches_has_gate_windows_and_no_attempt_windows", async () => {
    gitInit();
    const run = await start(false);
    await writeFile(join(dir, "plan.md"), "one\n");
    await run.completeStep("plan", 1);
    await run.settle();
    const found = await run.changeWindows();
    expect(found.gates.map((w) => w.files?.map((f) => f.path))).toEqual([["plan.md"]]);
    expect(found.attempts).toEqual([]);
  });

  test("run_feed_a_run_without_git_has_no_change_windows", async () => {
    const run = await start(false);
    await run.completeStep("plan", 1);
    await run.settle();
    expect(await run.changeWindows()).toEqual({ gates: [], attempts: [] });
  });
});
