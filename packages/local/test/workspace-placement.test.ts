// TASK-WS: where a run of a task works: the task's workspace when no other run holds it, else a new one.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePipeline } from "@kodel-ai/pipeline-core";
import { LocalHost } from "../src/host";
import { readWorkspaceRecord } from "../src/workspace-records";

const SPEC = parsePipeline(
  [
    "name: ask",
    "nodes:",
    "  - slug: approve",
    "    kind: human",
    "    prompt: Looks fine?",
    "  - slug: again",
    "    kind: human",
    "    prompt: Again?",
    "edges:",
    "  - { from: approve, to: again, when: rejected }",
    "  - { from: approve, to: again }",
    "  - { from: again, to: approve, when: rejected }",
    "",
  ].join("\n"),
);
const AUTO = { mode: "auto", dir: ".kodel/worktrees" } as const;

function world(template?: string) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-place-")));
  const base = join(top, "state");
  const folder = join(base, "projects", "app-1");
  const root = join(top, "repo");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(folder, "workspace-templates"), { recursive: true });
  if (template !== undefined) {
    writeFileSync(join(folder, "workspace-templates", "default.yaml"), template);
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root });
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-q", "-m", "one");
  const host = new LocalHost(SPEC, {
    root,
    storeRoot: folder,
    heartbeatMs: 0,
    environment: { ...process.env, KODEL_STATE_DIR: base },
  });
  const start = (task: string, over: Record<string, unknown> = {}) =>
    host.start(task, { worktree: AUTO, taskKey: "KDL-1", restart: true, ...over });
  return { base, root, host, start };
}

describe("TASK-WS a workspace for each task", () => {
  test("tws_a_later_run_of_a_task_works_in_its_free_workspace", async () => {
    const w = world();
    const first = await w.start("one");
    const id = first.workdir?.workspace as string;
    expect(first.workdir?.created).toBe(true);
    // While the first run is open, the task's workspace is taken: the second gets a new one.
    const second = await w.start("two");
    expect(second.workdir?.path).not.toBe(first.workdir?.path);
    expect(second.workdir?.created).toBe(true);
    // Once the first ends, a third run works in its workspace, on its branch.
    await first.run.cancel({ reason: "done with it" });
    await second.run.cancel({ reason: "done with it" });
    const third = await w.start("three");
    expect([first.workdir?.path, second.workdir?.path]).toContain(third.workdir?.path);
    expect(third.workdir?.created).toBe(false);
    expect(third.workdir?.branch?.startsWith("kodel/r_")).toBe(true);
    const record = readWorkspaceRecord(w.base, third.workdir?.workspace as string);
    expect(record?.users.some((u) => u.kind === "run" && u.runId === third.run.runId)).toBe(true);
    // The run's own location says the same folder and branch.
    expect((await third.run.location())?.path).toBe(third.workdir?.path);
    expect(id).toBeDefined();
  });

  test("tws_a_start_asking_new_or_a_per_run_template_gets_a_new_workspace", async () => {
    const w = world();
    const first = await w.start("one");
    await first.run.cancel({ reason: "over" });
    const fresh = await w.start("two", { workspace: "new" });
    expect(fresh.workdir?.created).toBe(true);
    expect(fresh.workdir?.path).not.toBe(first.workdir?.path);

    const p = world("version: 1\nslug: default\nname: D\nworkspace: per_run\n");
    const a = await p.start("one");
    await a.run.cancel({ reason: "over" });
    const b = await p.start("two");
    expect(b.workdir?.created).toBe(true);
    expect(readWorkspaceRecord(p.base, b.workdir?.workspace as string)?.template).toBe("default");
    // The start's own word beats the template's.
    const c = await p.start("three", { workspace: "task" });
    expect(c.workdir?.created).toBe(false);
  });

  test("tws_a_run_without_a_task_always_gets_a_new_workspace", async () => {
    const w = world();
    const a = await w.host.start("one", { worktree: AUTO });
    await a.run.cancel({ reason: "over" });
    const b = await w.host.start("two", { worktree: AUTO });
    expect(b.workdir?.created).toBe(true);
    expect(b.workdir?.path).not.toBe(a.workdir?.path);
  });
});

describe("TASK-WS an approval is of the commit the person saw", () => {
  test("tws_approval_of_a_commit_that_moved_is_refused_under_the_lock", async () => {
    const w = world();
    const { run, workdir } = await w.start("one");
    const path = workdir?.path as string;
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: path,
        encoding: "utf8",
      }).trim();
    const shown = git("rev-parse", "HEAD");
    // Someone sharing the workspace commits after the person looked.
    writeFileSync(join(path, "late.txt"), "late\n");
    git("add", ".");
    git("commit", "-q", "-m", "late");
    const refused = await run.decideHuman(
      "approve",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      shown,
    );
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.error.message).toMatch(/moved since you looked/);
    expect((await run.state()).nodes.approve?.approvedHead).toBeUndefined();
    // Positive control: the commit it is at now is approved.
    const now = git("rev-parse", "HEAD");
    const done = await run.decideHuman(
      "approve",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      now,
    );
    expect(done.ok).toBe(true);
    expect((await run.state()).nodes.approve?.approvedHead).toBe(now);
  });

  test("left_approval_is_refused_when_the_commit_cannot_be_read_now", async () => {
    const w = world();
    const { run, workdir } = await w.start("one");
    const path = workdir?.path as string;
    const shown = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: path,
      encoding: "utf8",
    }).trim();
    // git cannot read the worktree any more: the commit the person saw is not known to be the one approved.
    writeFileSync(join(path, ".git"), `gitdir: ${join(path, "nowhere")}\n`);
    const refused = await run.decideHuman(
      "approve",
      "approved",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      shown,
    );
    expect(refused.ok).toBe(false);
    expect((await run.state()).nodes.approve?.approvedHead).toBeUndefined();
  });
});
