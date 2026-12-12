import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PipelineService,
  type RunState,
  type RunTaskLink,
  summarizeRun,
  type Task,
} from "@kodel-ai/pipeline-core";
import { registerPipelineTools } from "@kodel-ai/pipeline-core/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LocalPipelineHost, openTaskService } from "../src";
import { writeTaskSettings } from "./helpers/task-settings";

let dir: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

const ONE_STEP = [
  "name: demo",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: do it",
  "",
].join("\n");
const WITH_GATE = [
  "name: gated",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: do it",
  "  - slug: review",
  "    kind: human",
  "    prompt: look at it",
  "edges:",
  "  - { from: write, to: review }",
  "  - { from: review, to: write, when: rejected }",
  "",
].join("\n");

async function config(mode: string | undefined) {
  const lines = ["worktree:", "  mode: off"];
  if (mode !== undefined) lines.push("tasks:", "  on_run:", `    mode: ${mode}`);
  await writeFile(join(dir, ".kodel", "config.yaml"), `${lines.join("\n")}\n`);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-linktask-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), ONE_STEP);
  await writeFile(join(dir, ".kodel", "pipelines", "gated.yaml"), WITH_GATE);
  await config(undefined);
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  await writeTaskSettings(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const storeRoot = () => join(dir, ".kodel");

/** An MCP client on a host; `link` replaces the tie the config asks for. */
async function connect(options: { link?: RunTaskLink; taskKey?: boolean } = {}) {
  const host = new LocalPipelineHost({
    root: dir,
    heartbeatMs: 0,
    ...(options.link === undefined ? {} : { runTaskLink: options.link }),
  });
  const server = new McpServer({ name: "kodel-test", version: "0.0.0" });
  registerPipelineTools(server, new PipelineService(host, { waitBudgetMs: 10_000 }), {
    taskLink: options.taskKey !== false,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "agent", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const body = JSON.parse(((result.content as { text: string }[])[0] as { text: string }).text);
    return { body, isError: result.isError === true };
  };
  const tools = async () => (await client.listTools()).tools;
  return { host, call, tools, close: () => Promise.all([client.close(), server.close()]) };
}

async function tasks() {
  const opened = await openTaskService({ storeRoot: storeRoot() });
  const { service } = opened;
  const create = async (title = "a task") => {
    const made = await service.create({ title });
    if (!made.ok) throw new Error(JSON.stringify(made));
    return (made.task as Task).key;
  };
  const get = async (key: string) => {
    const got = await service.get({ key });
    if (!got.ok) throw new Error(JSON.stringify(got));
    return got.task as Task;
  };
  return { service, create, get, link: opened.runLink };
}

const stateOf = async (runId: string) =>
  JSON.parse(await readFile(join(dir, ".kodel", "runs", runId, "state.json"), "utf8")) as RunState;
const journalOf = async (runId: string) =>
  (await readFile(join(dir, ".kodel", "runs", runId, "journal.jsonl"), "utf8"))
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { event: string; [k: string]: unknown });

async function finish(
  c: Awaited<ReturnType<typeof connect>>,
  runId: string,
  node = "write",
): Promise<void> {
  const done = await c.call("pipeline_complete_step", {
    run_id: runId,
    node_slug: node,
    attempt: 1,
  });
  expect(done.body.ok).toBe(true);
  await (await c.host.open(runId))?.waitForRest(10_000);
}

/** A run of `demo` started without a task, by an agent on `c`. */
async function startBare(c: Awaited<ReturnType<typeof connect>>, task = "fix the login") {
  const started = await c.call("pipeline_start", { task, pipeline: "demo" });
  expect(started.body.ok).toBe(true);
  return started.body.run_id as string;
}

describe("TASK-FGVA: a run made without a task is linked to one afterwards", () => {
  test("task_fgva_a_person_links_a_finished_run_and_the_history_goes_by_the_task", async () => {
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const runId = await startBare(c);
    await finish(c, runId);
    expect((await stateOf(runId)).status).toBe("completed");

    const run = await c.host.open(runId);
    if (!run) throw new Error("no run");
    const out = await run.linkTask(key.toLowerCase(), { by: "person" });
    expect(out.decision.ok).toBe(true);
    expect(out.key).toBe(key);
    expect(out.warning).toBeUndefined();

    const state = await stateOf(runId);
    expect(state.taskKey).toBe(key);
    const journal = await journalOf(runId);
    const linked = journal.filter((r) => r.event === "task_linked");
    expect(linked).toEqual([expect.objectContaining({ task: key, by: "person" })]);
    expect(typeof linked[0]?.ts).toBe("number");
    // The start is not rewritten: it still says the run began without a task.
    expect(journal.find((r) => r.event === "run_started")?.task_key).toBeUndefined();
    // The task lists the run; a finished run moves nothing.
    const task = await t.get(key);
    expect(task.runs).toContain(runId);
    expect(task.state).toBe("todo");
    const report = summarizeRun(state, journal as never);
    expect(report.tracker_task).toEqual({ key, restarted: false });
    await c.close();
  });

  test("task_fgva_a_running_run_moves_the_task_and_its_end_closes_it", async () => {
    await config("auto");
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const runId = await startBare(c);
    const run = await c.host.open(runId);
    if (!run) throw new Error("no run");
    await run.linkTask(key, { by: "person" });
    expect((await t.get(key)).state).toBe("progress");
    await finish(c, runId);
    expect((await t.get(key)).state).toBe("done");
    await c.close();
  });

  test("task_fgva_a_run_belongs_to_one_task", async () => {
    const t = await tasks();
    const first = await t.create("one");
    const second = await t.create("two");
    const c = await connect();
    const runId = await startBare(c);
    const run = await c.host.open(runId);
    if (!run) throw new Error("no run");
    expect((await run.linkTask(first, { by: "person" })).decision.ok).toBe(true);
    const again = await run.linkTask(first, { by: "person" });
    expect(again.decision.ok && again.decision.noop).toBe(true);
    const other = await run.linkTask(second, { by: "person" });
    expect(other.decision.ok).toBe(false);
    if (!other.decision.ok) expect(other.decision.error.message).toContain(first);
    expect((await journalOf(runId)).filter((r) => r.event === "task_linked")).toHaveLength(1);
    expect((await t.get(second)).runs).not.toContain(runId);
    await c.close();
  });

  test("task_fgva_a_key_nobody_knows_links_nothing", async () => {
    await tasks();
    const c = await connect();
    const runId = await startBare(c);
    const run = await c.host.open(runId);
    if (!run) throw new Error("no run");
    await expect(run.linkTask("TASK-NONE", { by: "person" })).rejects.toThrow();
    expect((await stateOf(runId)).taskKey).toBeUndefined();
    expect((await journalOf(runId)).some((r) => r.event === "task_linked")).toBe(false);
    await c.close();
  });

  test("task_fgva_the_agent_links_only_a_run_it_works_and_the_journal_says_so", async () => {
    const t = await tasks();
    const key = await t.create();
    const c = await connect();
    const runId = await startBare(c);
    // Another server, which never worked this run, is refused.
    const stranger = await connect();
    const refused = await stranger.call("task_link_run", { run_id: runId, task_key: key });
    expect(refused.body.ok).toBe(false);
    expect(refused.body.code).toBe("INVALID_ARGUMENTS");
    expect(refused.body.message).toContain("kodel run link");
    expect((await stateOf(runId)).taskKey).toBeUndefined();

    const linked = await c.call("task_link_run", { run_id: runId, task_key: key });
    expect(linked.body).toMatchObject({ ok: true, run_id: runId, task_key: key, linked: true });
    const record = (await journalOf(runId)).find((r) => r.event === "task_linked");
    expect(record).toMatchObject({ task: key, by: "agent" });
    await stranger.close();
    await c.close();
  });

  test("task_fgva_the_tool_is_served_only_where_runs_can_be_tied_to_tasks", async () => {
    const on = await connect();
    expect((await on.tools()).map((tool) => tool.name)).toContain("task_link_run");
    const off = await connect({ taskKey: false });
    expect((await off.tools()).map((tool) => tool.name)).not.toContain("task_link_run");
    await on.close();
    await off.close();
  });
});
