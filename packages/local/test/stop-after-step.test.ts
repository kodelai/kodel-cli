/**
 * Stop after the step on a real store (concept, section 11, task 5): the host marks the run, the agent that
 * completes its step is told to stop, and `resume` hands out the next step.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost } from "../src";

const LINE = `name: line
nodes:
  - { slug: build, kind: agent, prompt: build it }
  - { slug: ship, kind: agent, prompt: ship it }
edges:
  - { from: build, to: ship }
`;

let tmp: string;
let root: string;
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-stop-")));
  root = join(tmp, "project");
  await mkdir(join(root, ".kodel", "pipelines"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await writeFile(join(root, ".kodel", "pipelines", "line.yaml"), LINE);
  await writeFile(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  await writeFile(join(root, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("ph1stop: on a real store", () => {
  test("ph1stop_host_marks_the_run_tells_the_agent_to_stop_and_resume_goes_on", async () => {
    const host = new LocalPipelineHost({ root, heartbeatMs: 0, integrityDir: join(tmp, "i") });
    const started = await host.start({ pipeline: "line", task: "stop me", restart: false });
    const run = await host.open(started.run.runId);
    if (run === undefined) throw new Error("the run cannot be opened");
    const first = await run.nextStep({ serve: {} });
    expect("node" in first && first.node.slug).toBe("build");

    const marked = await run.stopAfterStep({ reason: "the project moves" });
    expect(marked.ok).toBe(true);
    expect((await run.state()).status).toBe("paused");
    // Asked again, the agent is told to stop, not handed the step.
    const asked = await run.nextStep({ serve: {} });
    expect("stopped" in asked && asked.stopped.standing).toBe(true);

    // The agent that was working hands the step in all the same; the next step is not started.
    const handed = await run.completeStep("build", 1, "built");
    expect(handed.ok).toBe(true);
    const state = await run.state();
    expect(state.nodes.build?.status).toBe("passed");
    expect(state.nodes.ship?.attempt).toBe(0);
    expect(state.pauses).toMatchObject([{ reason: "stop", node: "build" }]);
    const after = await run.nextStep({ serve: {} });
    expect("stopped" in after && after.stopped.node_slug).toBe("build");

    // A second mark writes nothing.
    const again = await run.stopAfterStep();
    expect(again.ok && again.noop).toBe(true);

    const resumed = await run.resume(undefined, "local");
    expect(resumed.ok).toBe(true);
    const going = await run.nextStep({ serve: {} });
    expect("node" in going && going.node.slug).toBe("ship");
    const journal = await run.journal();
    expect(journal.find((r) => r.event === "stop_marked")).toMatchObject({
      reason: "the project moves",
      set_aside: ["build"],
    });
    expect(journal.findLast((r) => r.event === "run_resumed")).toMatchObject({
      reason: "stop",
      decided_via: "local",
    });
    host.stop();
  });
});
