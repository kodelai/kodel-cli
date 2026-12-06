/**
 * TASK-8HWK: a project has several task sources at once, the local tracker always among them. The service routes
 * a key to the source that owns it, lists them all, and keeps parents and links inside one source.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KodelError,
  type Task,
  TaskAdapterRegistry,
  TaskService,
  type TaskSummary,
  type ToolResult,
} from "@kodel-ai/pipeline-core";
import { buildTaskTools } from "@kodel-ai/pipeline-core/mcp";
import {
  PROJECT_SETTINGS_VERSION,
  parseProjectSettings,
  projectSettingsText,
} from "@kodel-ai/pipeline-core/node";
import { MemoryTaskAdapter } from "../../testkit/src";
import { CONFIG_FILE, LocalTaskAdapter, localTaskAdapter, openTaskService } from "../src";
import { writeTaskSettings } from "./helpers/task-settings";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kodel-sources-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const okOf = (answer: ToolResult): Record<string, unknown> => {
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.message}`);
  return answer;
};

function two(options: { defaultCreate?: string; tracker?: MemoryTaskAdapter } = {}) {
  const local = new LocalTaskAdapter({
    storeRoot: root,
    prefix: "KDL",
    clock: Date.now,
    random: Math.random,
  });
  const tracker = options.tracker ?? new MemoryTaskAdapter();
  const service = new TaskService(
    [
      { name: "local", adapter: local, prefix: "KDL" },
      { name: "tracker", adapter: tracker, prefix: "MEM" },
    ],
    options.defaultCreate === undefined ? {} : { defaultCreate: options.defaultCreate },
  );
  return { local, tracker, service };
}

describe("task_8hwk_settings_have_task_sources", () => {
  const parse = (tasks: unknown) =>
    parseProjectSettings({ version: PROJECT_SETTINGS_VERSION, tasks });
  const refusal = (tasks: unknown): string => {
    try {
      parse(tasks);
    } catch (error) {
      expect(error).toBeInstanceOf(KodelError);
      expect((error as KodelError).code).toBe("CONFIG_INVALID");
      return (error as KodelError).message;
    }
    throw new Error("not refused");
  };

  test("task_8hwk_the_local_source_is_always_there_and_the_default_for_create", () => {
    expect(parse(undefined).tasks).toEqual({
      store: "home",
      sources: [
        { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
      ],
      default_create: "local",
    });
    const given = parse({
      sources: [{ kind: "plugin:tracker", prefix: "MDA", options: { a: 1 } }],
    });
    expect(given.tasks.sources).toEqual([
      { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
      {
        kind: "plugin:tracker",
        name: "tracker",
        prefix: "MDA",
        options: { a: 1 },
        create: "person",
        transition: "person",
      },
    ]);
    // Written back explicitly, and read back the same.
    const text = projectSettingsText(given);
    expect(text).toContain("kind: plugin:tracker");
    expect(text).toContain("default_create: local");
  });

  test("task_8hwk_two_sources_with_one_prefix_are_refused_naming_both", () => {
    const message = refusal({
      sources: [
        { kind: "local", prefix: "MDA" },
        { kind: "plugin:tracker", prefix: "MDA" },
      ],
    });
    expect(message).toContain('"local"');
    expect(message).toContain('"tracker"');
    expect(message).toContain("MDA");
  });

  test("task_8hwk_a_source_without_a_prefix_a_twin_name_or_an_unknown_default_is_refused", () => {
    expect(refusal({ sources: [{ kind: "plugin:tracker" }] })).toContain("no prefix");
    expect(
      refusal({
        sources: [
          { kind: "memory", prefix: "AA" },
          { kind: "memory", prefix: "BB" },
        ],
      }),
    ).toContain('two sources are named "memory"');
    expect(refusal({ sources: [{ kind: "local" }, { kind: "local" }] })).toContain("twice");
    expect(refusal({ default_create: "nowhere" })).toContain("tasks.default_create");
  });

  test("task_8hwk_the_old_shape_is_refused_plainly", () => {
    expect(() => parseProjectSettings({ version: 2, tasks: { adapter: "local" } })).toThrow(
      /tasks\.sources/,
    );
    expect(refusal({ adapter: "local" })).toContain("tasks.adapter");
    expect(refusal({ adapters: { local: {} } })).toContain("unknown key");
  });
});

describe("task_8hwk_the_service_routes_by_key", () => {
  test("task_8hwk_create_goes_to_the_default_source_or_the_one_named", async () => {
    const { service } = two();
    const local = okOf(await service.create({ title: "here" })).task as Task;
    expect(local.key).toMatch(/^KDL-/);
    expect(local.source).toBe("local");
    const remote = okOf(await service.create({ title: "there", source: "tracker" })).task as Task;
    expect(remote.key).toBe("MEM-1");
    expect(remote.source).toBe("tracker");
    const other = two({ defaultCreate: "tracker" }).service;
    expect((okOf(await other.create({ title: "x" })).task as Task).source).toBe("tracker");
    const unknown = await service.create({ title: "x", source: "jira" });
    expect(unknown).toMatchObject({ ok: false, code: "INVALID_TASK" });
    expect(!unknown.ok && unknown.message).toContain("local, tracker");
  });

  test("task_8hwk_get_and_update_go_to_the_owner_of_the_key", async () => {
    const { service, tracker } = two();
    const local = okOf(await service.create({ title: "here" })).task as Task;
    okOf(await service.create({ title: "there", source: "tracker" }));
    const read = okOf(await service.get({ key: "mem-1" })).task as Task;
    expect([read.title, read.source]).toEqual(["there", "tracker"]);
    okOf(await service.update({ key: "MEM-1", status: "In Progress" }));
    expect(
      (await tracker.get("MEM-1", { signal: new AbortController().signal }))?.task.status,
    ).toBe("In Progress");
    const mine = okOf(await service.update({ key: local.key, status: "progress" })).task as Task;
    expect([mine.state, mine.source]).toEqual(["progress", "local"]);
    // A key of a prefix no source has is asked of every source; the local one takes any key of its shape.
    expect(await service.get({ key: "ZZ-2345" })).toMatchObject({ code: "TASK_NOT_FOUND" });
  });

  test("task_8hwk_a_key_with_a_prefix_is_asked_of_its_source_alone", async () => {
    const asked: string[] = [];
    const tracker = new MemoryTaskAdapter({
      before: (method) => {
        asked.push(method);
      },
    });
    const { service } = two({ tracker });
    const local = okOf(await service.create({ title: "here" })).task as Task;
    asked.length = 0;
    okOf(await service.get({ key: local.key }));
    expect(asked).toEqual([]);
  });

  test("task_8hwk_an_input_two_sources_know_is_refused_not_guessed", async () => {
    const { service } = two();
    const local = okOf(await service.create({ title: "here" })).task as Task;
    // A bare suffix is the local id; digits are the tracker's number: one of the form both read.
    const suffix = local.key.slice("KDL-".length);
    if (/^\d+$/.test(suffix)) {
      expect(await service.get({ key: suffix })).toMatchObject({ code: "INVALID_TASK" });
    } else {
      expect(okOf(await service.get({ key: suffix })).task).toMatchObject({ key: local.key });
    }
  });

  test("task_8hwk_links_and_parents_stay_within_one_source", async () => {
    const { service } = two();
    const local = okOf(await service.create({ title: "here" })).task as Task;
    okOf(await service.create({ title: "there", source: "tracker" }));
    for (const answer of [
      await service.create({ title: "x", depends_on: ["MEM-1"] }),
      await service.create({ title: "x", source: "tracker", parent: local.key }),
      await service.update({ key: local.key, add_conflicts_with: ["MEM-1"] }),
    ]) {
      expect(answer).toMatchObject({ ok: false, code: "INVALID_TASK" });
      expect(!answer.ok && answer.message).toContain("own source");
    }
    const linked = okOf(await service.create({ title: "y", depends_on: [local.key] })).task as Task;
    expect(linked.depends_on).toEqual([local.key]);
  });

  test("task_8hwk_capabilities_are_checked_against_the_source_of_the_task", async () => {
    const tracker = new MemoryTaskAdapter({ capabilities: { links: false, priority: false } });
    const { service } = two({ tracker });
    // The tools offer what any source can do; the call is checked against its own.
    expect(service.capabilities).toMatchObject({ links: true, priority: true, fields: true });
    const refused = await service.create({ title: "x", source: "tracker", priority: "High" });
    expect(refused).toMatchObject({ ok: false, code: "TASK_UNSUPPORTED" });
    expect(!refused.ok && refused.message).toContain('the task source "tracker"');
    expect(await service.create({ title: "x", fields: { Component: "Backend" } })).toMatchObject({
      ok: false,
      code: "TASK_UNSUPPORTED",
    });
  });

  test("task_8hwk_schema_names_its_source_and_lists_them_all", async () => {
    const { service } = two();
    const local = okOf(await service.schema({}));
    expect([local.adapter, local.source]).toEqual(["local", "local"]);
    expect((local.sources as { name: string }[]).map((s) => s.name)).toEqual(["local", "tracker"]);
    expect(okOf(await service.schema({ source: "tracker" })).adapter).toBe("memory");
    okOf(await service.create({ title: "there", source: "tracker" }));
    expect(okOf(await service.schema({ key: "MEM-1" })).source).toBe("tracker");
    expect(await service.schema({ key: "MEM-1", source: "local" })).toMatchObject({
      code: "INVALID_TASK",
    });
  });

  test("task_8hwk_advance_for_run_moves_the_task_in_its_own_source", async () => {
    const { service } = two();
    okOf(await service.create({ title: "there", source: "tracker" }));
    const task = await service.taskForRun("MEM-1");
    expect(task.source).toBe("tracker");
    const moved = await service.advanceForRun(task, "progress", {
      comment: "started",
      add_run: "r_000000000_abcd",
    });
    expect([moved.status, moved.runs, moved.source]).toEqual([
      "In Progress",
      ["r_000000000_abcd"],
      "tracker",
    ]);
  });
});

describe("task_8hwk_list_merges_the_sources", () => {
  test("task_8hwk_list_is_the_sources_one_after_another_with_a_cursor_that_names_the_source", async () => {
    const { service } = two();
    const mine: string[] = [];
    for (const title of ["a", "b", "c"]) {
      mine.push((okOf(await service.create({ title })).task as Task).key);
    }
    for (const title of ["x", "y"]) okOf(await service.create({ title, source: "tracker" }));
    const all = okOf(await service.list({}));
    expect((all.tasks as TaskSummary[]).map((t) => t.source)).toEqual([
      "local",
      "local",
      "local",
      "tracker",
      "tracker",
    ]);
    // Page by page: every task once, in the same order.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const answer = okOf(
        await service.list(cursor === undefined ? { limit: 2 } : { limit: 2, cursor }),
      );
      seen.push(...(answer.tasks as TaskSummary[]).map((t) => t.key));
      cursor = answer.next as string | undefined;
      if (cursor === undefined) break;
      expect(cursor).toMatch(/^(local|tracker):/);
    }
    expect(seen).toEqual((all.tasks as TaskSummary[]).map((t) => t.key));
    expect(seen.slice(0, 3).sort()).toEqual([...mine].sort());
    expect(await service.list({ cursor: "nowhere:1" })).toMatchObject({ code: "INVALID_TASK" });
  });

  test("task_8hwk_list_of_one_source_and_filters_a_source_cannot_honour", async () => {
    const tracker = new MemoryTaskAdapter({ capabilities: { priority: false, runs: "attach" } });
    const { service } = two({ tracker });
    okOf(await service.create({ title: "a", priority: "high" }));
    okOf(await service.create({ title: "x", source: "tracker" }));
    const only = okOf(await service.list({ source: "tracker" }));
    expect((only.tasks as TaskSummary[]).map((t) => t.title)).toEqual(["x"]);
    // No priorities in the tracker: none of its tasks has one, so none is listed for a priority.
    const high = okOf(await service.list({ priority: "high" }));
    expect((high.tasks as TaskSummary[]).map((t) => t.title)).toEqual(["a"]);
    // It cannot filter by run: said, not hidden.
    const byRun = okOf(await service.list({ run: "r_000000000_abcd" }));
    expect((byRun.problems as { message: string }[])[0]?.message).toContain("cannot filter by run");
  });

  test("task_8hwk_a_source_that_fails_is_a_problem_of_the_list_not_its_end", async () => {
    const tracker = new MemoryTaskAdapter({
      before: (method) => {
        if (method === "list") throw new Error("the tracker is down");
      },
    });
    const { service } = two({ tracker });
    okOf(await service.create({ title: "a" }));
    const answer = okOf(await service.list({}));
    expect((answer.tasks as TaskSummary[]).map((t) => t.title)).toEqual(["a"]);
    expect(answer.problems).toEqual([{ message: "source tracker: the tracker is down" }]);
  });
});

describe("task_8hwk_tools_and_open", () => {
  test("task_8hwk_the_tools_take_a_source_only_when_there_are_several", () => {
    const caps = new MemoryTaskAdapter().capabilities;
    const shape = (sources?: string[]) =>
      Object.fromEntries(
        buildTaskTools(caps, undefined, sources).map((t) => [t.name, Object.keys(t.shape)]),
      );
    for (const name of ["task_create", "task_list", "task_schema"]) {
      expect(shape(["local"])[name]).not.toContain("source");
      expect(shape(["local", "tracker"])[name]).toContain("source");
    }
    expect(shape(["local", "tracker"]).task_update).not.toContain("source");
  });

  test("task_8hwk_open_builds_one_adapter_per_source", async () => {
    const project = join(root, "p");
    const store = join(project, ".kodel");
    await mkdir(store, { recursive: true });
    await writeFile(join(store, CONFIG_FILE), "");
    await writeTaskSettings(project, {
      sources: [
        { kind: "local", prefix: "KDL" },
        { kind: "memory", name: "tracker", prefix: "MEM" },
      ],
      default_create: "tracker",
    });
    const registry = (storeRoot: string) => {
      const kinds = new TaskAdapterRegistry();
      kinds.register("local", localTaskAdapter(storeRoot));
      kinds.register("memory", () => new MemoryTaskAdapter());
      return kinds;
    };
    const opened = await openTaskService({ storeRoot: store, registry });
    expect(opened.service.sources.map((s) => [s.name, s.adapter.kind, s.prefix])).toEqual([
      ["local", "local", "KDL"],
      ["tracker", "memory", "MEM"],
    ]);
    expect((okOf(await opened.service.create({ title: "t" })).task as Task).key).toBe("MEM-1");
    const local = okOf(await opened.service.create({ title: "l", source: "local" })).task as Task;
    expect(local.key).toMatch(/^KDL-/);
    // A source whose kind this host does not know is named in the refusal.
    await writeTaskSettings(project, { sources: [{ kind: "jira", prefix: "JR" }] });
    const error = await openTaskService({ storeRoot: store, registry }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KodelError);
    expect((error as KodelError).message).toContain('the task source "jira"');
  });
});
