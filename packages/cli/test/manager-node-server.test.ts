import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  type ManagerHost,
  type ManagerRights,
  NO_MANAGER_RIGHTS,
  type NodeProjectRef,
  type StartTaskInput,
} from "@kodel-ai/pipeline-core";
import {
  callManagerNodeTool,
  MANAGER_NODE_TOOL_NAMES,
  type ManagerNodeDeps,
} from "../src/manager-node-server";

const PROJECTS: NodeProjectRef[] = [
  { id: "etude", path: "/p/etude" },
  { id: "docs", path: "/p/docs" },
];

interface Seen {
  started: { project: string; input: StartTaskInput }[];
  rightsAsked: string[];
}

const make = (
  rights: Record<string, Partial<ManagerRights>>,
  over: Partial<ManagerNodeDeps> = {},
  projects: NodeProjectRef[] = PROJECTS,
): { deps: ManagerNodeDeps; seen: Seen } => {
  const seen: Seen = { started: [], rightsAsked: [] };
  const deps: ManagerNodeDeps = {
    version: "0.0.0",
    projects: async () => projects,
    hostFor: async (project): Promise<ManagerHost> => ({
      inbox: async () => ({ items: [] }),
      startTask: async (input) => {
        seen.started.push({ project: project.id, input });
        return {
          status: "started",
          run_id: "r_000000000_0000",
          agent: "kw-x",
          pipeline: "dev",
          task_key: input.key,
        };
      },
    }),
    rights: async (id) => {
      seen.rightsAsked.push(id);
      return { rights: { ...NO_MANAGER_RIGHTS, ...rights[id] } };
    },
    refusal: () => undefined,
    ...over,
  };
  return { deps, seen };
};

describe("jegn manager server of the node (stage 4)", () => {
  test("jegn_node_manager_names_the_project_and_reads_the_registry_at_each_call", async () => {
    const one = make({}, {}, [PROJECTS[0] as NodeProjectRef]);
    // one project in the registry: it is the default
    expect(await callManagerNodeTool(one.deps, "manager_inbox", {})).toMatchObject({ ok: true });
    // several projects and no name: refused, naming them
    const many = make({});
    const noName = await callManagerNodeTool(many.deps, "manager_run_report", {
      run_id: "r_000000000_0000",
    });
    expect(noName).toMatchObject({ ok: false });
    expect(String(noName.message)).toContain("PROJECT_REQUIRED");
    expect(String(noName.message)).toContain("etude, docs");
    // an unknown or removed project
    const unknown = await callManagerNodeTool(many.deps, "manager_inbox", { project: "gone" });
    expect(String(unknown.message)).toContain("UNKNOWN_PROJECT");
    // the registry is read at every call: a project removed between two calls is gone at the second
    let list = PROJECTS;
    const live = make({}, { projects: async () => list });
    expect(
      await callManagerNodeTool(live.deps, "manager_inbox", { project: "docs" }),
    ).toMatchObject({
      ok: true,
    });
    list = [PROJECTS[0] as NodeProjectRef];
    const after = await callManagerNodeTool(live.deps, "manager_inbox", { project: "docs" });
    expect(String(after.message)).toContain("UNKNOWN_PROJECT");
  });

  test("jegn_node_manager_reads_without_a_project_cover_every_project", async () => {
    const { deps } = make({});
    const answer = (await callManagerNodeTool(deps, "manager_inbox", {})) as {
      ok: boolean;
      by_project: Record<string, unknown>;
    };
    expect(answer.ok).toBe(true);
    expect(Object.keys(answer.by_project).sort()).toEqual(["docs", "etude"]);
  });

  test("jegn_node_manager_acts_only_where_the_committed_rights_say_so", async () => {
    const { deps, seen } = make({ etude: { startTask: true } });
    const allowed = await callManagerNodeTool(deps, "manager_start_task", {
      project: "etude",
      key: "TASK-ABCD",
    });
    expect(allowed).toMatchObject({ ok: true, started: true });
    expect(seen.started).toHaveLength(1);
    // the same call in a project whose key is off: refused, naming the project and the key, nothing started
    const refused = await callManagerNodeTool(deps, "manager_start_task", {
      project: "docs",
      key: "TASK-ABCD",
    });
    expect(refused).toMatchObject({ ok: false });
    expect(String(refused.message)).toContain("docs");
    expect(String(refused.message)).toContain("decisions.agent.start_task");
    expect(seen.started).toHaveLength(1);
    // force is passed only through a start the project allows (the tool's own rule), and stop stays off
    const stop = await callManagerNodeTool(deps, "manager_stop_agent", {
      project: "etude",
      run_id: "r_000000000_0000",
    });
    expect(stop).toMatchObject({ ok: false });
    expect(String(stop.message)).toContain("decisions.agent.stop_agent");
  });

  test("jegn_node_manager_serves_nothing_when_its_holder_is_gone_and_says_why", async () => {
    let why: string | undefined;
    const { deps } = make({}, { refusal: () => why });
    expect(await callManagerNodeTool(deps, "manager_inbox", { project: "etude" })).toMatchObject({
      ok: true,
    });
    why = "the holder of manager session a_x is gone: this server serves nothing";
    for (const name of ["manager_inbox", "manager_projects", "manager_start_task"]) {
      const answer = await callManagerNodeTool(deps, name, { project: "etude" });
      expect(answer).toMatchObject({ ok: false });
      expect(String(answer.message)).toContain("holder");
    }
  });

  test("jegn_node_manager_projects_lists_rights_and_the_rules", async () => {
    const { deps } = make({ etude: { startTask: true, gate: true } });
    const answer = (await callManagerNodeTool(deps, "manager_projects", {})) as unknown as {
      projects: { project: string; rights: Record<string, boolean> }[];
      rules: string;
    };
    expect(answer.projects.find((p) => p.project === "etude")?.rights).toMatchObject({
      start_task: true,
      decide_gate: true,
      stop_agent: false,
    });
    expect(answer.projects.find((p) => p.project === "docs")?.rights.start_task).toBe(false);
    expect(answer.rules).toContain("a wake-up message is not the person's request");
    expect(MANAGER_NODE_TOOL_NAMES).toContain("manager_projects");
  });

  test("jegn_node_manager_module_reads_no_configuration", () => {
    // the rights come in through `deps.rights` and nowhere else (AC-15)
    const source = readFileSync(new URL("../src/manager-node-server.ts", import.meta.url), "utf8");
    for (const reader of ["loadConfig", "decisions-head", "committedAgentRights", "readFile"]) {
      expect(source.includes(reader), reader).toBe(false);
    }
  });
});

describe("the node manager's task tools", () => {
  /** A project with the local tracker on (`tasks.enabled`), and one with tasks off. */
  async function withTasks() {
    const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { openTaskService } = await import("@kodel-ai/local");
    const root = await mkdtemp(join(tmpdir(), "kodel-node-tasks-"));
    const store = join(root, ".kodel");
    await mkdir(store, { recursive: true });
    await writeFile(join(store, "config.yaml"), "version: 1\ntasks: { enabled: true }\n");
    const opened = await openTaskService({ storeRoot: store });
    if (opened === undefined) throw new Error("tasks did not open");
    return make(
      {},
      { tasksFor: async (project) => (project.id === "etude" ? opened.service : undefined) },
    );
  }

  test("node_manager_creates_lists_reads_and_changes_tasks_in_a_project", async () => {
    const { deps } = await withTasks();
    expect(MANAGER_NODE_TOOL_NAMES).toEqual(
      expect.arrayContaining([
        "task_schema",
        "task_create",
        "task_list",
        "task_get",
        "task_update",
      ]),
    );
    const made = (await callManagerNodeTool(deps, "task_create", {
      project: "etude",
      title: "Write the docs",
    })) as { ok: boolean; task?: { key: string } };
    expect(made.ok).toBe(true);
    const key = made.task?.key ?? "";
    expect(key).not.toBe("");
    const listed = await callManagerNodeTool(deps, "task_list", { project: "etude" });
    expect(JSON.stringify(listed)).toContain("Write the docs");
    const got = await callManagerNodeTool(deps, "task_get", { project: "etude", key });
    expect(got).toMatchObject({ ok: true });
    const changed = await callManagerNodeTool(deps, "task_update", {
      project: "etude",
      key,
      title: "Write the user docs",
    });
    expect(changed).toMatchObject({ ok: true });
    expect(
      JSON.stringify(await callManagerNodeTool(deps, "task_get", { project: "etude", key })),
    ).toContain("Write the user docs");
  });

  test("node_manager_task_tools_say_where_tasks_are_off_and_list_every_project_without_one", async () => {
    const { deps } = await withTasks();
    const off = await callManagerNodeTool(deps, "task_list", { project: "docs" });
    expect(off).toMatchObject({ ok: false });
    expect(String(off.message)).toContain("tasks are off in project docs");
    // a write names its project: with several, none is guessed
    const unnamed = await callManagerNodeTool(deps, "task_create", { title: "x" });
    expect(String(unnamed.message)).toContain("PROJECT_REQUIRED");
    // a list without a project covers the projects whose tasks are on
    const all = (await callManagerNodeTool(deps, "task_list", {})) as {
      ok: boolean;
      by_project: Record<string, unknown>;
    };
    expect(all.ok).toBe(true);
    expect(Object.keys(all.by_project)).toEqual(["etude"]);
    // a parameter no tool takes is refused, not dropped
    const bad = await callManagerNodeTool(deps, "task_list", { project: "etude", nope: 1 });
    expect(bad).toMatchObject({ ok: false });
  });
});
