/**
 * TASK-H9ST: a person promotes a task of their local tracker to another task source without losing its history. The
 * task is made there from the local one, its runs are attached there, the local one gets `moved_to` and is closed,
 * and the history reads a run's task key through kodel's record of the move. The target's `create` decides who may
 * publish: the agent only where it is `agent`, the person unless it is `off`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultHistory,
  parsePipeline,
  type Task,
  TaskService,
  type TaskSourcePolicy,
  type ToolResult,
} from "@kodel-ai/pipeline-core";
import { buildTaskTools, invokeTaskTool } from "@kodel-ai/pipeline-core/mcp";
import { parseTaskMove } from "@kodel-ai/pipeline-core/node";
import { MemoryTaskAdapter } from "../../testkit/src";
import {
  fileTaskMoveStore,
  LocalHost,
  type LocalRun,
  LocalTaskAdapter,
  movesFolder,
  projectHome,
} from "../src";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "kodel-publish-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const okOf = (answer: ToolResult): Record<string, unknown> => {
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.message}`);
  return answer;
};
const failOf = (answer: ToolResult): { code: string; message: string } => {
  if (answer.ok) throw new Error("not refused");
  return answer;
};

const RUN_A = "r_000000000_abcd";
const RUN_B = "r_000000001_abcd";

/** The local tracker (KDL) and a tracker (MEM) with the policy given, and kodel's record of the moves. */
function two(options: { create?: TaskSourcePolicy; tracker?: MemoryTaskAdapter } = {}) {
  const local = new LocalTaskAdapter({
    storeRoot: root,
    prefix: "KDL",
    clock: Date.now,
    random: Math.random,
  });
  const tracker = options.tracker ?? new MemoryTaskAdapter();
  const moves = fileTaskMoveStore(join(root, "moves"));
  const service = new TaskService(
    [
      { name: "local", adapter: local, prefix: "KDL", create: "agent", transition: "agent" },
      {
        name: "tracker",
        adapter: tracker,
        prefix: "MEM",
        create: options.create ?? "person",
        transition: "person",
      },
    ],
    { moves },
  );
  return { service, tracker, moves };
}

/** A local task with a body, a priority and two runs. */
async function localTask(service: TaskService): Promise<Task> {
  const made = okOf(
    await service.create({
      title: "Fix the login timeout",
      body: "It drops the session after a minute.",
      priority: "high",
      run: RUN_A,
      source: "local",
    }),
  ).task as Task;
  okOf(await service.update({ key: made.key, add_run: RUN_B }));
  return made;
}

describe("task_h9st_publish_moves_a_local_task_to_another_source", () => {
  test("task_h9st_the_person_publishes_and_the_task_goes_on_in_the_target", async () => {
    const { service, moves } = two();
    const old = await localTask(service);
    const answer = okOf(await service.publish({ key: old.key, to: "tracker" }));
    const made = answer.task as Task;
    expect(made.key).toBe("MEM-1");
    expect(made.source).toBe("tracker");
    expect(made.title).toBe("Fix the login timeout");
    expect(made.body).toBe("It drops the session after a minute.");
    // The priority is the target's own spelling of the same name.
    expect(made.priority).toBe("High");
    // A person's publish is a person's task there: it waits for no approval.
    expect(made.created_by).toBeUndefined();
    expect(made.comment).toContain(`Published from ${old.key}`);
    // The runs went with it.
    expect(made.runs).toEqual([RUN_A, RUN_B]);
    expect(answer.runs).toEqual([RUN_A, RUN_B]);
    expect(answer.from).toEqual({ source: "local", key: old.key });
    expect(answer.problems).toBeUndefined();

    // The local task links to the new key and is closed.
    const after = okOf(await service.get({ key: old.key })).task as Task;
    expect(after.moved_to).toBe("MEM-1");
    expect(after.state).toBe("done");
    expect(after.status).toBe("done");
    expect(after.comment).toContain("Published to MEM-1");
    // ... in its file too, as a person reads it.
    const file = await Bun.file(join(root, "tasks", `${old.key}.yaml`)).text();
    expect(file).toContain("moved_to: MEM-1");

    // The move is noted where the history reads it.
    const move = await moves.read(old.key);
    expect(move?.from).toEqual({ source: "local", key: old.key });
    expect(move?.to).toEqual({ source: "tracker", key: "MEM-1" });
    expect(move?.by).toBe("person");
  });

  test("task_h9st_a_published_or_closed_task_is_not_published_again", async () => {
    const { service } = two();
    const old = await localTask(service);
    okOf(await service.publish({ key: old.key, to: "tracker" }));
    expect(failOf(await service.publish({ key: old.key, to: "tracker" })).message).toContain(
      "was already published to MEM-1",
    );
    const closed = okOf(await service.create({ title: "Done already", source: "local" }))
      .task as Task;
    okOf(await service.update({ key: closed.key, status: "done" }));
    expect(failOf(await service.publish({ key: closed.key, to: "tracker" })).message).toContain(
      "is closed",
    );
    // Not to its own source, and not to one that is not there.
    const open = okOf(await service.create({ title: "Open", source: "local" })).task as Task;
    expect(failOf(await service.publish({ key: open.key, to: "local" })).message).toContain(
      "already in the task source",
    );
    expect(failOf(await service.publish({ key: open.key, to: "nowhere" })).code).toBe(
      "INVALID_TASK",
    );
  });

  test("task_h9st_what_the_target_cannot_keep_is_listed_not_lost", async () => {
    const tracker = new MemoryTaskAdapter({ capabilities: { priority: false, runs: "none" } });
    const { service } = two({ tracker });
    const parent = okOf(await service.create({ title: "Parent", source: "local" })).task as Task;
    const dependency = okOf(await service.create({ title: "First", source: "local" })).task as Task;
    const old = okOf(
      await service.create({
        title: "Child",
        priority: "low",
        parent: parent.key,
        depends_on: [dependency.key],
        run: RUN_A,
        source: "local",
      }),
    ).task as Task;
    const answer = okOf(await service.publish({ key: old.key, to: "tracker" }));
    const left = answer.left as string[];
    expect(left).toContain("priority low");
    expect(left).toContain(`parent ${parent.key}`);
    expect(left).toContain(`depends_on ${dependency.key}`);
    expect(left.some((l) => l.startsWith(`runs ${RUN_A}`))).toBe(true);
    expect(answer.runs).toEqual([]);
    expect((answer.task as Task).priority).toBeUndefined();
  });
});

describe("task_h9st_the_targets_create_policy_governs_a_publish", () => {
  test("task_h9st_the_person_is_refused_only_by_off", async () => {
    for (const create of ["person", "agent"] as const) {
      const { service } = two({ create });
      const old = await localTask(service);
      okOf(await service.publish({ key: old.key, to: "tracker" }));
    }
    const { service, moves } = two({ create: "off" });
    const old = await localTask(service);
    const refused = failOf(await service.publish({ key: old.key, to: "tracker" }));
    expect(refused.code).toBe("TASK_UNSUPPORTED");
    expect(refused.message).toContain("nobody through kodel");
    // Nothing moved.
    expect(await moves.read(old.key)).toBeUndefined();
    expect((okOf(await service.get({ key: old.key })).task as Task).state).toBe("todo");
  });

  test("task_h9st_the_agent_publishes_only_where_create_is_agent", async () => {
    const person = two({ create: "person" });
    const tools = buildTaskTools(
      person.service.capabilities,
      undefined,
      person.service.sources.map((s) => s.name),
    );
    expect(tools.map((t) => t.name)).toContain("task_publish");
    const old = await localTask(person.service);
    const refused = failOf(
      await invokeTaskTool(person.service, tools, "task_publish", { key: old.key, to: "tracker" }),
    );
    expect(refused.code).toBe("TASK_UNSUPPORTED");
    expect(refused.message).toContain("only the person");
    expect(await person.moves.read(old.key)).toBeUndefined();
    // The agent cannot pass itself off as the person: the tool takes no such argument.
    expect(
      failOf(
        await invokeTaskTool(person.service, tools, "task_publish", {
          key: old.key,
          to: "tracker",
          by_agent: false,
        }),
      ).code,
    ).toBe("INVALID_ARGUMENTS");

    const agent = two({ create: "agent" });
    const mine = await localTask(agent.service);
    const answer = okOf(
      await invokeTaskTool(agent.service, tools, "task_publish", { key: mine.key, to: "tracker" }),
    );
    // An agent's task waits for the person's approval in the target, as any task an agent makes.
    expect((answer.task as Task).created_by).toBe("agent");
    expect((await agent.moves.read(mine.key))?.by).toBe("agent");
  });

  test("task_h9st_moved_to_is_set_by_publishing_only", async () => {
    const { service } = two();
    const old = await localTask(service);
    const refused = failOf(await service.update({ key: old.key, moved_to: "MEM-9" }));
    expect(refused.message).toContain("moved_to is set by publishing");
    // A single source has nowhere to publish to: the tool is there (a role serves its whole set) and refuses.
    const single = new TaskService(
      new LocalTaskAdapter({
        storeRoot: join(root, "single"),
        prefix: "KDL",
        clock: Date.now,
        random: Math.random,
      }),
      { moves: fileTaskMoveStore(join(root, "moves")) },
    );
    const lone = okOf(await single.create({ title: "Alone" })).task as Task;
    const one = buildTaskTools(single.capabilities, undefined, ["local"]);
    expect(
      failOf(await invokeTaskTool(single, one, "task_publish", { key: lone.key, to: "tracker" }))
        .message,
    ).toContain("is not a task source");
  });

  test("task_h9st_without_a_record_of_moves_nothing_is_published", async () => {
    const service = new TaskService([
      {
        name: "local",
        adapter: new LocalTaskAdapter({
          storeRoot: root,
          prefix: "KDL",
          clock: Date.now,
          random: Math.random,
        }),
        prefix: "KDL",
      },
      { name: "tracker", adapter: new MemoryTaskAdapter(), prefix: "MEM" },
    ]);
    const old = await localTask(service);
    expect(failOf(await service.publish({ key: old.key, to: "tracker" })).code).toBe(
      "TASK_UNSUPPORTED",
    );
  });
});

describe("task_h9st_the_history_names_the_new_key", () => {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const started: LocalRun[] = [];
  afterEach(async () => {
    await Promise.all(started.splice(0).map((run) => run.settle().catch(() => undefined)));
  });

  test("task_h9st_a_runs_task_key_reads_through_the_moves", async () => {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    await writeFile(join(root, "base.txt"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const spec = parsePipeline(
      "name: one\nnodes:\n  - slug: a\n    kind: agent\n    prompt: do it\n",
    );
    const host = new LocalHost(spec, { root, heartbeatMs: 0, worktree: { mode: "off" } } as never);
    const { run } = await host.start("task", { history: defaultHistory(), taskKey: "KDL-OLD1" });
    started.push(run);
    expect((await host.store.readState(run.runId))?.taskKey).toBe("KDL-OLD1");

    // The record is kept under the state base, where `openTaskService` writes it, never in the repository.
    const folder = movesFolder((await projectHome(root)).folder);
    const moves = fileTaskMoveStore(folder);
    await moves.moved({
      from: { source: "local", key: "KDL-OLD1" },
      to: { source: "tracker", key: "MEM-7" },
      by: "person",
    });
    // Published on once more: the history follows the whole way.
    await moves.moved({
      from: { source: "tracker", key: "MEM-7" },
      to: { source: "team", key: "TEAM-3" },
      by: "person",
    });
    expect((await host.store.readState(run.runId))?.taskKey).toBe("TEAM-3");
    expect((await readdir(folder)).sort()).toEqual(["KDL-OLD1.yaml", "MEM-7.yaml"]);
    const text = await Bun.file(join(folder, "KDL-OLD1.yaml")).text();
    expect(parseTaskMove(text).to.key).toBe("MEM-7");
    // The journal keeps what the run was started with: nothing of a finished run is rewritten.
    const journal = await Bun.file(join(host.store.runDir(run.runId), "journal.jsonl")).text();
    expect(journal).toContain("KDL-OLD1");
    expect(journal).not.toContain("TEAM-3");
  });

  test("task_h9st_a_record_that_cannot_be_read_moves_nothing", async () => {
    const folder = join(root, "moves");
    const moves = fileTaskMoveStore(folder);
    await moves.moved({
      from: { source: "local", key: "KDL-A" },
      to: { source: "tracker", key: "MEM-1" },
      by: "person",
    });
    await writeFile(join(folder, "KDL-A.yaml"), "v: 9\nfrom: nonsense\n");
    expect(await moves.read("KDL-A")).toBeUndefined();
  });
});
