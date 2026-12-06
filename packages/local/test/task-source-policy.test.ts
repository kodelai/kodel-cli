/**
 * TASK-V6XE: who may create tasks in a source and move their status (`create`, `transition`: off | person | agent),
 * the fields a source sets itself, and kodel's own record of provenance for a source that keeps none, so an agent's
 * task waits for a person's approval in every source alike.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRunTaskLink,
  KodelError,
  needsApproval,
  type Task,
  TaskAdapterRegistry,
  TaskService,
  type TaskSourcePolicy,
  type TaskSummary,
  type ToolResult,
} from "@kodel-ai/pipeline-core";
import {
  PROJECT_SETTINGS_VERSION,
  parseProjectSettings,
  projectSettingsText,
} from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import { MemoryTaskAdapter } from "../../testkit/src";
import {
  CONFIG_FILE,
  fileTaskProvenanceStore,
  LocalTaskAdapter,
  localTaskAdapter,
  openTaskHint,
  openTaskService,
  projectHome,
  provenanceFolder,
} from "../src";
import { writeTaskSettings } from "./helpers/task-settings";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kodel-policy-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const okOf = (answer: ToolResult): Record<string, unknown> => {
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.message}`);
  return answer;
};
const failOf = (answer: ToolResult): { code: string; message: string } => {
  if (answer.ok) throw new Error("not refused");
  return answer;
};

const RUN = "r_000000000_abcd";

/** The local tracker and a second source with the policies given; the second keeps no provenance by default. */
function two(
  options: {
    create?: TaskSourcePolicy;
    transition?: TaskSourcePolicy;
    tracker?: MemoryTaskAdapter;
    store?: boolean;
    defaultCreate?: string;
  } = {},
) {
  const local = new LocalTaskAdapter({
    storeRoot: root,
    prefix: "KDL",
    clock: Date.now,
    random: Math.random,
  });
  const tracker = options.tracker ?? new MemoryTaskAdapter({ capabilities: { provenance: false } });
  const service = new TaskService(
    [
      { name: "local", adapter: local, prefix: "KDL", create: "agent", transition: "agent" },
      {
        name: "tracker",
        adapter: tracker,
        prefix: "MEM",
        create: options.create ?? "agent",
        transition: options.transition ?? "agent",
      },
    ],
    {
      ...(options.defaultCreate === undefined ? {} : { defaultCreate: options.defaultCreate }),
      ...(options.store === false
        ? {}
        : { provenance: fileTaskProvenanceStore(join(root, "provenance")) }),
    },
  );
  return { tracker, service };
}

describe("task_v6xe_settings_have_policies_per_source", () => {
  const read = (tasks: unknown) =>
    parseProjectSettings({ version: PROJECT_SETTINGS_VERSION, tasks });
  const refusal = (tasks: unknown): string => {
    try {
      read(tasks);
    } catch (error) {
      expect(error).toBeInstanceOf(KodelError);
      expect((error as KodelError).code).toBe("CONFIG_INVALID");
      return (error as KodelError).message;
    }
    throw new Error("not refused");
  };

  test("task_v6xe_the_local_source_lets_the_agent_and_another_only_the_person_by_default", () => {
    const settings = read({ sources: [{ kind: "plugin:tracker", prefix: "MDA" }] });
    expect(settings.tasks.sources.map((s) => [s.name, s.create, s.transition])).toEqual([
      ["local", "agent", "agent"],
      ["tracker", "person", "person"],
    ]);
    // The defaults are not written back.
    expect(projectSettingsText(settings)).not.toMatch(/^\s+create:/m);
    expect(projectSettingsText(settings)).not.toContain("transition:");
  });

  test("task_v6xe_each_value_is_read_and_written_back", () => {
    for (const value of ["off", "person", "agent"] as const) {
      const settings = read({
        sources: [{ kind: "plugin:tracker", prefix: "MDA", create: value, transition: value }],
      });
      const tracker = settings.tasks.sources[1];
      expect([tracker?.create, tracker?.transition]).toEqual([value, value]);
      const again = parseProjectSettings(parse(projectSettingsText(settings)));
      expect(again.tasks.sources[1]).toEqual(tracker);
    }
    const local = read({ sources: [{ kind: "local", create: "person", transition: "off" }] });
    expect([local.tasks.sources[0]?.create, local.tasks.sources[0]?.transition]).toEqual([
      "person",
      "off",
    ]);
  });

  test("task_v6xe_an_unknown_value_and_a_default_nobody_may_create_in_are_refused", () => {
    expect(refusal({ sources: [{ kind: "plugin:t", prefix: "T", create: "anyone" }] })).toContain(
      "tasks.sources[0].create",
    );
    expect(
      refusal({
        sources: [{ kind: "plugin:t", prefix: "T", create: "off" }],
        default_create: "t",
      }),
    ).toContain("its create is off");
    expect(refusal({ sources: [{ kind: "local", create: "off" }] })).toContain(
      'tasks.default_create: nobody may create tasks in the source "local"',
    );
  });
});

describe("task_v6xe_create_follows_the_policy_of_the_source", () => {
  test("task_v6xe_create_off_refuses_the_person_and_the_agent", async () => {
    const { service } = two({ create: "off" });
    for (const by of [{}, { created_by: "agent" as const }]) {
      const refused = failOf(await service.create({ title: "t", source: "tracker", ...by }));
      expect(refused.code).toBe("TASK_UNSUPPORTED");
      expect(refused.message).toContain("nobody through kodel may create tasks");
    }
  });

  test("task_v6xe_create_person_lets_the_person_and_points_the_agent_elsewhere", async () => {
    const { service } = two({ create: "person" });
    const made = okOf(await service.create({ title: "mine", source: "tracker" })).task as Task;
    expect(made.key).toBe("MEM-1");
    const refused = failOf(
      await service.create({ title: "t", source: "tracker", created_by: "agent" }),
    );
    expect(refused.code).toBe("TASK_UNSUPPORTED");
    expect(refused.message).toContain("only the person may create tasks");
    expect(refused.message).toContain("you may create in local");
    // Without a source the agent's task goes to the default source.
    const local = okOf(await service.create({ title: "l", created_by: "agent" })).task as Task;
    expect(local.source).toBe("local");
  });

  test("task_v6xe_create_agent_lets_the_agent_name_the_source", async () => {
    const { service } = two({ create: "agent" });
    const made = okOf(await service.create({ title: "t", source: "tracker", created_by: "agent" }))
      .task as Task;
    expect([made.key, made.source]).toEqual(["MEM-1", "tracker"]);
  });

  test("task_v6xe_the_agent_is_refused_when_the_default_source_lets_only_the_person", async () => {
    const { service } = two({ create: "person", defaultCreate: "tracker" });
    const refused = failOf(await service.create({ title: "t", created_by: "agent" }));
    expect(refused.message).toContain('the task source "tracker"');
    expect(okOf(await service.create({ title: "t" })).task).toMatchObject({ key: "MEM-1" });
  });
});

describe("task_v6xe_transition_follows_the_policy_of_the_source", () => {
  const moves = async (transition: TaskSourcePolicy, by_agent: boolean) => {
    const { service } = two({ transition });
    okOf(await service.create({ title: "t", source: "tracker" }));
    return service.update({
      key: "MEM-1",
      status: "In Progress",
      ...(by_agent ? { by_agent } : {}),
    });
  };

  test("task_v6xe_transition_off_refuses_everyone_but_lets_a_comment_through", async () => {
    for (const byAgent of [false, true]) {
      const refused = failOf(await moves("off", byAgent));
      expect(refused.code).toBe("TASK_TRANSITION_REFUSED");
      expect(refused.message).toContain("nobody through kodel may move the status of MEM-1");
    }
    const { service } = two({ transition: "off" });
    okOf(await service.create({ title: "t", source: "tracker" }));
    okOf(await service.update({ key: "MEM-1", comment: "a note", by_agent: true }));
  });

  test("task_v6xe_transition_person_lets_only_the_person", async () => {
    expect((okOf(await moves("person", false)).task as Task).status).toBe("In Progress");
    const refused = failOf(await moves("person", true));
    expect(refused.code).toBe("TASK_TRANSITION_REFUSED");
    expect(refused.message).toContain("tell the person which status");
  });

  test("task_v6xe_transition_agent_lets_the_agent", async () => {
    expect((okOf(await moves("agent", true)).task as Task).status).toBe("In Progress");
  });

  test("task_v6xe_the_engine_moves_a_status_only_with_transition_agent", async () => {
    for (const [transition, status] of [
      ["agent", "In Progress"],
      ["person", "Backlog"],
      ["off", "Backlog"],
    ] as const) {
      const { service } = two({ transition });
      okOf(await service.create({ title: "t", source: "tracker" }));
      const task = await service.taskForRun("MEM-1");
      expect(await service.engineMoves(task)).toBe(transition === "agent");
      const moved = await service.advanceForRun(task, "progress", {
        comment: "started",
        add_run: RUN,
      });
      // The run is noted on the task whatever the policy.
      expect([moved.status, moved.runs]).toEqual([status, [RUN]]);
    }
  });

  test("task_v6xe_a_completed_run_leaves_the_task_of_a_manual_source_open_for_the_person", async () => {
    const { service } = two({ transition: "person" });
    okOf(await service.create({ title: "t", source: "tracker" }));
    const link = createRunTaskLink(service, "auto");
    expect(link.manualSources).toEqual(["tracker"]);
    expect(await link.transitionOf?.("MEM-1")).toBe("person");
    await link.begin("MEM-1", RUN, false);
    const end = await link.end("MEM-1", RUN, "completed");
    expect(end.what).toBe("hinted");
    expect(end.note).toContain("lets only the person move its status");
    const task = await service.taskForRun("MEM-1");
    expect(task.state).not.toBe("done");
    expect(task.comments?.at(-1)?.text).toBe(`run ${RUN} completed`);
    // The local source still closes its own tasks.
    const local = okOf(await service.create({ title: "l", source: "local" })).task as Task;
    await link.begin(local.key, RUN, false);
    expect((await link.end(local.key, RUN, "completed")).what).toBe("closed");
  });

  test("task_v6xe_the_agent_is_told_who_closes_the_task_of_a_completed_run", () => {
    expect(openTaskHint("K-1", "auto", "agent", undefined)).toBeUndefined();
    expect(openTaskHint("K-1", "ask", "agent", undefined)).toContain("call task_update");
    expect(openTaskHint("K-1", "auto", "person", undefined)).toContain("transition: person");
    expect(openTaskHint("K-1", "ask", "off", undefined)).toContain("close it there");
    expect(openTaskHint("K-1", "disabled", "off", undefined)).toBeUndefined();
  });
});

describe("task_v6xe_forced_fields_are_the_source_s", () => {
  test("task_v6xe_the_agent_cannot_write_a_forced_field_and_the_source_sets_it", async () => {
    const tracker = new MemoryTaskAdapter({
      capabilities: { provenance: false },
      forcedFields: { Component: "Backend" },
    });
    const { service } = two({ tracker });
    const refused = failOf(
      await service.create({
        title: "t",
        source: "tracker",
        created_by: "agent",
        fields: { Component: "Frontend" },
      }),
    );
    expect(refused.code).toBe("INVALID_TASK");
    expect(refused.message).toContain('fields.Component is set by the task source "tracker"');
    const made = okOf(await service.create({ title: "t", source: "tracker", created_by: "agent" }))
      .task as Task;
    expect(made.fields?.Component).toBe("Backend");
    const cleared = failOf(
      await service.update({ key: made.key, clear: ["fields.Component"], by_agent: true }),
    );
    expect(cleared.code).toBe("INVALID_TASK");
    // task_schema and the sources tell the agent so.
    const schema = okOf(await service.schema({ source: "tracker" }));
    const field = (schema.fields as { name: string; forced?: boolean; readonly?: boolean }[]).find(
      (f) => f.name === "Component",
    );
    expect([field?.forced, field?.readonly]).toEqual([true, true]);
    const info = service.sourceInfo().find((s) => s.name === "tracker");
    expect([info?.forced, info?.create, info?.transition]).toEqual([
      ["fields.Component"],
      "agent",
      "agent",
    ]);
  });
});

describe("task_v6xe_kodel_keeps_the_provenance_a_source_does_not", () => {
  test("task_v6xe_an_agent_s_task_in_a_source_without_provenance_waits_for_an_approval", async () => {
    const { service } = two();
    expect(service.capabilitiesOf("tracker")?.provenance).toBe(true);
    const made = okOf(
      await service.create({ title: "t", source: "tracker", created_by: "agent", run: RUN }),
    ).task as Task;
    expect([made.created_by, made.created_in_run]).toEqual(["agent", RUN]);
    const read = okOf(await service.get({ key: made.key })).task as Task;
    expect(needsApproval(read)).toBe(true);
    const listed = okOf(await service.list({ source: "tracker" })).tasks as TaskSummary[];
    expect(listed[0]).toMatchObject({ key: "MEM-1", needs_approval: true, created_in_run: RUN });
    expect(needsApproval(await service.taskForRun(made.key))).toBe(true);
    // A person's task there has no mark and does not wait.
    okOf(await service.create({ title: "mine", source: "tracker" }));
    const mine = okOf(await service.get({ key: "MEM-2" })).task as Task;
    expect([mine.created_by, needsApproval(mine)]).toEqual([undefined, false]);
  });

  test("task_v6xe_an_approval_clears_the_wait_and_an_agent_s_edit_brings_it_back", async () => {
    const { service } = two();
    okOf(await service.create({ title: "t", source: "tracker", created_by: "agent" }));
    const shown = okOf(await service.get({ key: "MEM-1" })).task as Task;
    // A stale view is refused.
    const stale = failOf(await service.approve({ key: "MEM-1", seen: "2020-01-01T00:00:00.000Z" }));
    expect(stale.code).toBe("TASK_TRANSITION_REFUSED");
    const approved = okOf(await service.approve({ key: "MEM-1", seen: shown.updated_at }))
      .task as Task;
    expect(needsApproval(approved)).toBe(false);
    const listed = okOf(await service.list({ source: "tracker" })).tasks as TaskSummary[];
    expect(listed[0]?.needs_approval).toBeUndefined();
    // A comment is not an edit; a new title is.
    okOf(await service.update({ key: "MEM-1", comment: "note", by_agent: true }));
    expect(needsApproval(okOf(await service.get({ key: "MEM-1" })).task as Task)).toBe(false);
    okOf(await service.update({ key: "MEM-1", title: "other", by_agent: true }));
    expect(needsApproval(okOf(await service.get({ key: "MEM-1" })).task as Task)).toBe(true);
  });

  test("task_v6xe_a_record_that_cannot_be_read_waits", async () => {
    const folder = join(root, "provenance");
    const store = fileTaskProvenanceStore(folder);
    await store.created("tracker", "MEM-1", undefined);
    const [file] = await readdir(join(folder, "tracker"));
    await writeFile(join(folder, "tracker", file as string), "v: 9\n");
    expect(await store.read("tracker", "MEM-1")).toEqual({ created_by: "agent" });
    // A key never leaves its folder.
    await store.created("tracker", "../../x", undefined);
    expect(await readdir(join(folder, "tracker"))).toContain("%2E%2E%2F%2E%2E%2Fx.yaml");
  });

  test("task_v6xe_without_a_store_a_source_without_provenance_stays_as_it_was", async () => {
    const { service } = two({ store: false });
    expect(service.capabilitiesOf("tracker")?.provenance).toBe(false);
    const made = okOf(await service.create({ title: "t", source: "tracker", created_by: "agent" }))
      .task as Task;
    expect(made.created_by).toBeUndefined();
  });

  test("task_v6xe_a_source_with_its_own_provenance_keeps_it_itself", async () => {
    const { service } = two({ tracker: new MemoryTaskAdapter() });
    okOf(await service.create({ title: "t", source: "tracker", created_by: "agent" }));
    expect(await readdir(join(root, "provenance")).catch(() => [])).toEqual([]);
    expect(needsApproval(okOf(await service.get({ key: "MEM-1" })).task as Task)).toBe(true);
  });
});

describe("task_v6xe_open_task_service", () => {
  test("task_v6xe_open_gives_each_source_its_policies_and_the_record_under_the_state_base", async () => {
    const project = join(root, "p");
    const store = join(project, ".kodel");
    await mkdir(store, { recursive: true });
    await writeFile(join(store, CONFIG_FILE), "");
    await writeTaskSettings(project, {
      sources: [
        { kind: "local", prefix: "KDL" },
        { kind: "memory", name: "tracker", prefix: "MEM", create: "agent", transition: "off" },
      ],
    });
    const registry = (storeRoot: string) => {
      const kinds = new TaskAdapterRegistry();
      kinds.register("local", localTaskAdapter(storeRoot));
      kinds.register(
        "memory",
        () => new MemoryTaskAdapter({ capabilities: { provenance: false } }),
      );
      return kinds;
    };
    const opened = await openTaskService({ storeRoot: store, registry });
    expect(opened.service.sources.map((s) => [s.name, s.create, s.transition])).toEqual([
      ["local", "agent", "agent"],
      ["tracker", "agent", "off"],
    ]);
    okOf(await opened.service.create({ title: "t", source: "tracker", created_by: "agent" }));
    const home = await projectHome(project);
    expect(await readdir(join(provenanceFolder(home.folder), "tracker"))).toEqual(["MEM-1.yaml"]);
    expect(failOf(await opened.service.update({ key: "MEM-1", status: "Done" })).code).toBe(
      "TASK_TRANSITION_REFUSED",
    );
  });
});
