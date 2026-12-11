/** What a token lets an MCP client of the node's manager do (the window's "MCP access", `/v1/node/mcp`). */
import { describe, expect, test } from "bun:test";
import {
  LOCAL_ONLY_TOOLS,
  type ManagerHost,
  MCP_RIGHTS,
  NO_MANAGER_RIGHTS,
  type NodeProjectRef,
  type PipelineService,
  type TokenRights,
} from "@kodel-ai/pipeline-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  callManagerNodeTool,
  createManagerNodeServer,
  type ManagerNodeAccess,
  type ManagerNodeDeps,
  PROJECT_TOOLS,
  rightOfTool,
} from "../src/manager-node-server";

const PROJECTS: NodeProjectRef[] = [
  { id: "etude", path: "/p/etude" },
  { id: "docs", path: "/p/docs" },
];

const host = (started: string[]): ManagerHost => ({
  inbox: async () => ({ items: [] }),
  startTask: async (input) => {
    started.push(input.key);
    return {
      status: "started",
      run_id: "r_000000000_0000",
      agent: "kw-x",
      pipeline: "dev",
      task_key: input.key,
    };
  },
});

const make = (
  access?: { current: ManagerNodeAccess | undefined },
  over: Partial<ManagerNodeDeps> = {},
) => {
  const started: string[] = [];
  const piped: string[] = [];
  const deps: ManagerNodeDeps = {
    version: "0.0.0",
    projects: async () => PROJECTS,
    hostFor: async () => host(started),
    rights: async () => ({ rights: { ...NO_MANAGER_RIGHTS } }),
    refusal: () => undefined,
    pipelineFor: async (project) => ({
      service: {} as PipelineService,
      tools: [
        {
          ...(PROJECT_TOOLS.find((t) => t.name === "history_runs") as (typeof PROJECT_TOOLS)[0]),
          run: async () => {
            piped.push(project.id);
            return { ok: true, runs: [] };
          },
        },
        {
          ...(PROJECT_TOOLS.find(
            (t) => t.name === "pipeline_decide_gate",
          ) as (typeof PROJECT_TOOLS)[0]),
          run: async () => {
            piped.push(`decide:${project.id}`);
            return { ok: true, run: {} };
          },
        },
      ],
    }),
    ...(access === undefined
      ? {}
      : {
          token: {
            snapshot: access.current ?? { rights: [], projects: "all" },
            current: async () => access.current,
          },
        }),
    ...over,
  };
  return { deps, started, piped };
};

const listed = async (deps: ManagerNodeDeps): Promise<string[]> => {
  const server = createManagerNodeServer(deps);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((t) => t.name).sort();
};

describe("mcpa: the rights of a token over the node's manager", () => {
  test("mcpa_every_tool_of_the_node_server_has_a_group_or_is_local_only", async () => {
    const names = await listed(make().deps);
    const orphans = names.filter(
      (name) => rightOfTool(name) === undefined && !LOCAL_ONLY_TOOLS.includes(name),
    );
    expect(orphans).toEqual([]);
    for (const name of names) {
      const right = rightOfTool(name);
      if (right !== undefined) expect(MCP_RIGHTS as readonly string[]).toContain(right);
    }
  });

  test("mcpa_the_catalog_of_groups_as_it_is", async () => {
    const names = await listed(make().deps);
    const catalog: Record<string, string[]> = {};
    for (const name of names) {
      const right = rightOfTool(name) ?? "local only";
      catalog[right] = [...(catalog[right] ?? []), name];
    }
    // A change of what a group turns on shows here, in the diff of the review.
    expect(catalog).toMatchSnapshot();
  });

  test("mcpa_a_token_lists_only_the_tools_its_groups_allow", async () => {
    const everything = await listed(make({ current: { rights: "all", projects: "all" } }).deps);
    const local = await listed(make().deps);
    expect(everything).toEqual(local.filter((name) => !LOCAL_ONLY_TOOLS.includes(name)));
    const some = await listed(make({ current: { rights: ["tasks"], projects: "all" } }).deps);
    expect(some).toContain("manager_inbox");
    expect(some).toContain("task_create");
    expect(some).toContain("history_runs");
    expect(some).not.toContain("manager_start_task");
    expect(some).not.toContain("pipeline_decide_gate");
    expect(some).not.toContain("manager_file_read");
    expect(some).not.toContain("show_inbox");
  });

  test("mcpa_a_call_outside_the_token_is_refused_at_call_time", async () => {
    const access = { current: { rights: "all", projects: "all" } as ManagerNodeAccess | undefined };
    const { deps, started } = make(access);
    const ok = await callManagerNodeTool(deps, "manager_start_task", {
      project: "etude",
      key: "TASK-ABCD",
    });
    expect(ok).toMatchObject({ ok: true });
    expect(started).toEqual(["TASK-ABCD"]);
    // the person takes "Start work" away while the client is connected: the next call is refused
    access.current = { rights: ["tasks"], projects: "all" };
    const refused = await callManagerNodeTool(deps, "manager_start_task", {
      project: "etude",
      key: "TASK-ABCD",
    });
    expect(refused).toMatchObject({ ok: false });
    expect(String(refused.message)).toContain("NOT_ALLOWED");
    expect(String(refused.message)).toContain("Start work");
    expect(started).toHaveLength(1);
    // revoked: nothing is served
    access.current = undefined;
    const gone = await callManagerNodeTool(deps, "manager_inbox", { project: "etude" });
    expect(String(gone.message)).toContain("revoked");
  });

  test("mcpa_force_needs_its_own_group", async () => {
    const rights: TokenRights = ["start"];
    const { deps, started } = make({ current: { rights, projects: "all" } });
    const refused = await callManagerNodeTool(deps, "manager_start_task", {
      project: "etude",
      key: "TASK-ABCD",
      force: true,
    });
    expect(String(refused.message)).toContain("force");
    expect(started).toEqual([]);
  });

  test("mcpa_a_token_sees_only_its_projects", async () => {
    const { deps, piped } = make({ current: { rights: "all", projects: ["docs"] } });
    // one visible project: it is the default
    expect(await callManagerNodeTool(deps, "history_runs", {})).toMatchObject({ ok: true });
    expect(piped).toEqual(["docs"]);
    const hidden = await callManagerNodeTool(deps, "history_runs", { project: "etude" });
    expect(String(hidden.message)).toContain("UNKNOWN_PROJECT");
    const projects = (await callManagerNodeTool(deps, "manager_projects", {})) as unknown as {
      projects: { project: string }[];
      rights: unknown;
    };
    expect(projects.projects).toEqual([{ project: "docs" }]);
    expect(projects.rights).toBe("everything");
  });

  test("mcpa_the_decisions_of_this_machines_manager_follow_the_committed_config", async () => {
    const { deps, piped } = make();
    const input = {
      project: "etude",
      run_id: "r_000000000_0000",
      node_slug: "review",
      attempt: 1,
      decision: "approved",
      instruction: "approve it",
    };
    const refused = await callManagerNodeTool(deps, "pipeline_decide_gate", input);
    expect(String(refused.message)).toContain("decisions.agent.gate");
    expect(piped).toEqual([]);
    const allowed = make(undefined, {
      rights: async () => ({ rights: { ...NO_MANAGER_RIGHTS, gate: true } }),
    });
    expect(await callManagerNodeTool(allowed.deps, "pipeline_decide_gate", input)).toMatchObject({
      ok: true,
    });
    expect(allowed.piped).toEqual(["decide:etude"]);
  });

  test("mcpa_a_token_decides_a_gate_by_its_own_group_not_the_config", async () => {
    const { deps, piped } = make({ current: { rights: ["gates"], projects: "all" } });
    const answer = await callManagerNodeTool(deps, "pipeline_decide_gate", {
      project: "etude",
      run_id: "r_000000000_0000",
      node_slug: "review",
      attempt: 1,
      decision: "approved",
      instruction: "approve it",
    });
    expect(answer).toMatchObject({ ok: true });
    expect(piped).toEqual(["decide:etude"]);
  });
});
