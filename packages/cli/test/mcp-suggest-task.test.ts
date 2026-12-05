/**
 * TASK-6FBT (TS4): the server of a conversation a person works in by hand offers the agent, once, to create or link a
 * task; the agent of a background run is offered nothing. A real `kodel mcp` from source over stdio, in a temporary
 * project, as the tests of `--no-decisions` do it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { workerMcpConfig } from "../src/claude-worker";

const main = join(import.meta.dir, "../src/main.ts");

const OFFER = "ask them once";
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeRepo(config = "worktree:\n  mode: off\n"): string {
  const dir = mkdtempSync(join(tmpdir(), "kodel-suggest-"));
  made.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(dir, ".kodel", "config.yaml"), config);
  return dir;
}

function env(dir: string): Record<string, string> {
  const home = mkdtempSync(join(tmpdir(), "kodel-suggest-home-"));
  made.push(home);
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    KODEL_STATE_DIR: join(dir, "state"),
    ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
  };
}

/** The instructions and the tools of a server started with `args`. */
async function serverOf(
  dir: string,
  args: string[],
): Promise<{ instructions: string; tools: string[] }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [main, "--root", dir, "mcp", ...args],
    cwd: dir,
    env: env(dir),
    stderr: "pipe",
  });
  const client = new Client({ name: "suggest-test", version: "0" });
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    return { instructions: client.getInstructions() ?? "", tools };
  } finally {
    await client.close();
  }
}

const BACKGROUND = ["--role", "worker", "--no-decisions", "--no-wait-hint"];

describe("task_6fbt the offer of a task in a session worked by hand", () => {
  test("task_6fbt_a_manual_session_is_offered_a_task_and_a_background_run_is_not", async () => {
    const dir = makeRepo();
    const run = await serverOf(dir, BACKGROUND);
    expect(run.tools).toContain("task_create");
    expect(run.instructions).not.toContain(OFFER);
    expect(run.instructions).not.toContain("Work without a task is allowed");

    const manual = await serverOf(dir, [...BACKGROUND, "--manual-session"]);
    // First, so that a client that keeps only the beginning of long instructions still has it.
    expect(
      manual.instructions.startsWith("Tasks in this conversation. Work without a task is allowed"),
    ).toBe(true);
    expect(manual.instructions).toContain(OFFER);
    expect(manual.instructions).toContain("never refuse, hold back or delay a change");
    // One source: no source is named.
    expect(manual.instructions).not.toContain("unless they name another source");
    expect(manual.instructions).toContain("Link to task in the session's view");
    // An interactive agent has no session view: it names the key.
    expect((await serverOf(dir, [])).instructions).not.toContain("Link to task");
  });

  test("task_6fbt_an_interactive_agent_is_offered_a_task_and_a_manager_is_not", async () => {
    const dir = makeRepo();
    expect((await serverOf(dir, [])).instructions).toContain(OFFER);
    expect((await serverOf(dir, ["--role", "worker"])).instructions).toContain(OFFER);
    expect((await serverOf(dir, ["--role", "manager"])).instructions).not.toContain(OFFER);
    expect((await serverOf(dir, ["--read-only"])).instructions).not.toContain(OFFER);
  });

  test("task_6fbt_a_session_started_on_a_task_is_told_its_key_and_offered_nothing", async () => {
    const dir = makeRepo();
    const { instructions } = await serverOf(dir, [
      ...BACKGROUND,
      "--manual-session",
      "--session-task",
      "KDL-7K3Q",
    ]);
    expect(
      instructions.startsWith("Tasks in this conversation. It was started on task KDL-7K3Q"),
    ).toBe(true);
    expect(instructions).not.toContain(OFFER);
  });

  test("task_6fbt_agent_hints_suggest_task_false_turns_the_offer_off", async () => {
    const dir = makeRepo("worktree:\n  mode: off\nagent_hints:\n  suggest_task: false\n");
    expect((await serverOf(dir, [...BACKGROUND, "--manual-session"])).instructions).not.toContain(
      OFFER,
    );
    expect((await serverOf(dir, [])).instructions).not.toContain(OFFER);
    // The key of the session's own task is context, not an offer: it is still told.
    expect(
      (await serverOf(dir, [...BACKGROUND, "--manual-session", "--session-task", "KDL-7K3Q"]))
        .instructions,
    ).toContain("started on task KDL-7K3Q");
  });

  test("task_6fbt_session_task_needs_a_manual_session_and_a_key", () => {
    const dir = makeRepo();
    const start = (...args: string[]) =>
      spawnSync(process.execPath, [main, "--root", dir, "mcp", ...args], {
        cwd: dir,
        env: env(dir),
        input: "",
        encoding: "utf8",
        timeout: 30_000,
      });
    const alone = start("--session-task", "KDL-7K3Q");
    expect(alone.status).not.toBe(0);
    expect(alone.stderr).toContain("--session-task needs --manual-session");
    const bad = start("--manual-session", "--session-task", "KDL `x`");
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("--session-task needs a task key");
  });

  test("task_6fbt_the_worker_config_carries_the_session_flags", () => {
    const base = { exec: "/bin/node", args: ["kodel.js"], root: "/p" };
    const argsOf = (config: string): string[] =>
      (JSON.parse(config) as { mcpServers: { kodel: { args: string[] } } }).mcpServers.kodel.args;
    expect(argsOf(workerMcpConfig(base))).not.toContain("--manual-session");
    expect(argsOf(workerMcpConfig({ ...base, manual: {} }))).toContain("--manual-session");
    const withTask = argsOf(workerMcpConfig({ ...base, manual: { task: "KDL-7K3Q" } }));
    expect(withTask.slice(-3)).toEqual(["--manual-session", "--session-task", "KDL-7K3Q"]);
  });
});
