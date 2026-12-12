/**
 * The refusals of the MCP tools a worker and a manager call (review 2026-12-11): the run-scoped tools of a code host
 * and of a workspace, the port an agent opens, and the cards of `show_*` (a gate of several, a project that cannot
 * be read, a snapshot too heavy for one frame).
 */
import { describe, expect, test } from "bun:test";
import {
  CARD_LIMITS,
  checkCardSnapshot,
  type GateChangesData,
  KodelError,
  type ManagerHost,
  type PipelineHost,
  PipelineService,
  type PortForward,
  type RunHandle,
  type RunReport,
  type TaskService,
} from "../src";
import {
  type CardProject,
  type CardReads,
  CODE_TOOLS,
  invokeTool,
  resolveCard,
  toolsFor,
} from "../src/mcp";

const RUN = "r_000000001_abcd";

function hostWith(run: Partial<RunHandle>): PipelineHost {
  return {
    code: true,
    list: async () => ({ pipelines: [], problems: [] }),
    resolve: async () => undefined,
    start: async () => {
      throw new Error("not here");
    },
    open: async (id: string) => (id === RUN ? ({ runId: RUN, ...run } as RunHandle) : undefined),
  };
}

/** The server works the run: it served the run's step, as `pipeline_next_step` does before anything else. */
async function working(run: Partial<RunHandle>): Promise<PipelineService> {
  const service = new PipelineService(hostWith({ nextStep: async () => ({}) as never, ...run }));
  await service.nextStep({ run_id: RUN });
  return service;
}

const forward = (port: number): PortForward =>
  ({ id: "f".repeat(32), port, visibility: "owner", state: "open" }) as unknown as PortForward;

describe("mcp: run-scoped tools", () => {
  test("review_open_port_never_widens_the_visibility_an_agent_asks_for", async () => {
    const asked: unknown[] = [];
    const service = await working({
      openPort: async (input) => {
        asked.push(input);
        return forward(input.port);
      },
    });
    const tools = toolsFor({ code: true });
    const open = await invokeTool(
      service,
      "workspace_open_port",
      { run_id: RUN, port: 5173, label: "dev", visibility: "public" },
      tools,
    );
    // The handle never sees the visibility: an agent's forward is the owner's.
    expect(asked).toEqual([{ port: 5173, label: "dev" }]);
    expect(open).toMatchObject({ ok: true, forward: { visibility: "owner" } });
    expect(String((open as { visibility_note?: string }).visibility_note)).toContain(
      "asked for public",
    );
    const owner = await invokeTool(
      service,
      "workspace_open_port",
      { run_id: RUN, port: 5173 },
      tools,
    );
    expect(owner).not.toHaveProperty("visibility_note");
    // Out of range and a stray visibility are refused before the run is opened.
    for (const input of [
      { run_id: RUN, port: 0 },
      { run_id: RUN, port: 65_536 },
      { run_id: RUN, port: 80, visibility: "everyone" },
    ]) {
      expect(await invokeTool(service, "workspace_open_port", input, tools)).toMatchObject({
        ok: false,
        code: "INVALID_ARGUMENTS",
      });
    }
    expect(asked).toHaveLength(2);
  });

  test("review_close_port_takes_exactly_one_of_port_and_forward_id", async () => {
    const closed: unknown[] = [];
    const service = await working({
      closePort: async (input) => {
        closed.push(input);
        return forward(input.port ?? 1);
      },
    });
    expect(await service.closePort({ run_id: RUN })).toMatchObject({
      ok: false,
      code: "INVALID_ARGUMENTS",
    });
    expect(
      await service.closePort({ run_id: RUN, port: 3000, forward_id: "a".repeat(32) }),
    ).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(closed).toEqual([]);
    expect(await service.closePort({ run_id: RUN, port: 3000 })).toMatchObject({ ok: true });
    expect(closed).toEqual([{ port: 3000 }]);
  });

  test("review_run_scoped_tools_without_the_handle_say_so", async () => {
    const service = new PipelineService(hostWith({}));
    expect(await service.openPort({ run_id: RUN, port: 80 })).toMatchObject({ ok: false });
    expect(await service.listPorts({ run_id: RUN })).toMatchObject({ ok: false });
    expect(await service.ciRerun({ run_id: RUN })).toMatchObject({
      ok: false,
      message: "this server reaches no code host",
    });
    expect(await service.addRepo({ run_id: RUN, name: "api" })).toMatchObject({
      ok: false,
      code: "INVALID_ARGUMENTS",
    });
  });

  test("review_run_scoped_tools_refuse_an_unknown_run_and_a_bad_repository_name", async () => {
    const reached: string[] = [];
    const service = await working({
      ciLogs: async () => {
        reached.push("logs");
        return { head_sha: "a".repeat(40), logs: [] };
      },
      addRepo: async (input) => {
        reached.push(`add:${input.name}`);
        return { added: true, repos: [] } as never;
      },
    });
    // The handle can answer, so only the unknown run makes this a refusal.
    expect(await service.ciLogs({ run_id: RUN })).toMatchObject({ ok: true });
    expect(await service.ciLogs({ run_id: "r_000000009_zzzz" })).toMatchObject({ ok: false });
    expect(reached).toEqual(["logs"]);
    // A bad repository name never reaches the run, though the run would add one.
    const tools = toolsFor({ code: true });
    expect(
      await invokeTool(service, "workspace_add_repo", { run_id: RUN, name: "../etc" }, tools),
    ).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(reached).toEqual(["logs"]);
    expect(
      await invokeTool(service, "workspace_add_repo", { run_id: RUN, name: "api" }, tools),
    ).toMatchObject({ ok: true, added: true });
    expect(reached).toEqual(["logs", "add:api"]);
  });

  test("review_add_repo_left_to_the_person_names_their_command", async () => {
    const service = await working({
      addRepo: async () => ({ added: false, command: "kodel workspace add-repo x api" }) as never,
    });
    const answer = await service.addRepo({ run_id: RUN, name: "api" });
    expect(answer).toMatchObject({ ok: true, added: false });
    expect(String((answer as { tell_the_person?: string }).tell_the_person)).toContain(
      "`kodel workspace add-repo x api`",
    );
  });

  test("review_link_task_refuses_a_run_this_server_did_not_work", async () => {
    let linked = false;
    const service = new PipelineService(
      hostWith({
        linkTask: async () => {
          linked = true;
          return { decision: { ok: true } } as never;
        },
      }),
    );
    expect(await service.linkTask({ run_id: RUN, task_key: "TASK-1" })).toMatchObject({
      ok: false,
      code: "INVALID_ARGUMENTS",
    });
    expect(linked).toBe(false);
  });

  test("review_run_scoped_code_tools_refuse_a_run_this_server_did_not_work", async () => {
    const acted: string[] = [];
    const service = new PipelineService(
      hostWith({
        ciRerun: async () => {
          acted.push("rerun");
          return { head_sha: "a".repeat(40), rerun: 1, used: 1, limit: 2 };
        },
        addRepo: async () => {
          acted.push("add");
          return { added: true, repos: [] } as never;
        },
        openPort: async (input) => {
          acted.push("open");
          return forward(input.port);
        },
        closePort: async () => {
          acted.push("close");
          return forward(1);
        },
        ciLogs: async () => {
          acted.push("logs");
          return { head_sha: "a".repeat(40), logs: [] };
        },
        listPorts: async () => {
          acted.push("ports");
          return [forward(1)];
        },
      }),
    );
    expect((await service.ciRerun({ run_id: RUN })).ok).toBe(false);
    expect((await service.addRepo({ run_id: RUN, name: "api" })).ok).toBe(false);
    expect((await service.openPort({ run_id: RUN, port: 80 })).ok).toBe(false);
    expect((await service.closePort({ run_id: RUN, port: 80 })).ok).toBe(false);
    // What another run's checks said and which ports it opened are not read either.
    expect(await service.ciLogs({ run_id: RUN })).toMatchObject({
      ok: false,
      code: "INVALID_ARGUMENTS",
    });
    expect(await service.listPorts({ run_id: RUN })).toMatchObject({
      ok: false,
      code: "INVALID_ARGUMENTS",
    });
    expect(acted).toEqual([]);
  });

  test("review_run_scoped_code_tools_act_on_the_run_this_server_works", async () => {
    const acted: string[] = [];
    const service = await working({
      ciRerun: async () => {
        acted.push("rerun");
        return { head_sha: "a".repeat(40), rerun: 1, used: 1, limit: 2 };
      },
      linkTask: async () => {
        acted.push("link");
        return { decision: { ok: true, noop: false }, key: "TASK-1" } as never;
      },
      listPorts: async () => {
        acted.push("ports");
        return [];
      },
    });
    expect((await service.listPorts({ run_id: RUN })).ok).toBe(true);
    expect((await service.ciRerun({ run_id: RUN })).ok).toBe(true);
    expect(await service.linkTask({ run_id: RUN, task_key: "TASK-1" })).toMatchObject({
      ok: true,
      task_key: "TASK-1",
    });
    expect(acted).toEqual(["ports", "rerun", "link"]);
  });

  test("review_manager_is_served_no_run_scoped_action_and_cannot_call_one", async () => {
    const manager = toolsFor({ code: true, taskLink: true, role: "manager" });
    const names = manager.map((t) => t.name);
    for (const name of [...CODE_TOOLS.map((t) => t.name), "task_link_run"]) {
      expect(names).not.toContain(name);
    }
    let opened = false;
    const service = new PipelineService(
      hostWith({
        openPort: async (input) => {
          opened = true;
          return forward(input.port);
        },
      }),
    );
    expect(
      await invokeTool(service, "workspace_open_port", { run_id: RUN, port: 80 }, manager),
    ).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    // The manager's propose_change is strict: a run_id is refused, never read as a project proposal.
    expect(
      await invokeTool(
        service,
        "pipeline_propose_change",
        { run_id: RUN, pipeline: "name: x" },
        manager,
      ),
    ).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(opened).toBe(false);
  });

  test("review_code_tools_that_change_something_are_not_read_only", () => {
    const writes = CODE_TOOLS.filter((t) => !t.readOnly).map((t) => t.name);
    expect(writes.sort()).toEqual(
      [
        "pipeline_ci_rerun",
        "workspace_add_repo",
        "workspace_close_port",
        "workspace_open_port",
      ].sort(),
    );
  });
});

// ── cards ──────────────────────────────────────────────────────────────────

const CARD_RUN = "r_0mxaxhwbv_3och";

const report = (runId: string): RunReport =>
  ({
    runId,
    task: "t",
    slug: "s",
    status: "waiting",
    total_s: 1,
    work_s: 1,
    busy_wall_s: 1,
    waiting_s: 0,
    nodes: [
      { node: "review-a", gate: true, attempts: [{}], seconds: 1 },
      { node: "review-b", gate: true, attempts: [{}], seconds: 1 },
    ],
    forks: [],
    critical_path: [],
    failed_branches: false,
    restarts: 0,
    pauses: 0,
    feedback: 0,
    refused: 0,
    extra_attempts: 0,
    agent_decisions: [],
    pipeline_changes: [],
  }) as unknown as RunReport;

const managerHost = (over: Partial<ManagerHost> = {}): ManagerHost => ({
  inbox: async () => ({
    items: [
      {
        kind: "gate",
        id: "ev_a",
        run_id: CARD_RUN,
        node_slug: "review-a",
        attempt: 1,
        at: "2026-12-01T10:00:00.000Z",
      },
    ],
  }),
  runReport: async (id) => (id === CARD_RUN ? { pipeline: "dev", report: report(id) } : undefined),
  gateChanges: async (id): Promise<GateChangesData | undefined> =>
    id === CARD_RUN
      ? {
          run_id: id,
          kind: "changes",
          files: {},
          gates: [
            { node_slug: "review-a", attempt: 1 },
            { node_slug: "review-b", attempt: 2 },
          ],
        }
      : undefined,
  ...over,
});

const readsOf = (projects: CardProject[]): CardReads => ({
  one: async (named) => {
    const found = named === undefined ? projects[0] : projects.find((p) => p.id === named);
    if (found === undefined) throw new Error("no such project");
    return found;
  },
  many: async (named) =>
    named === undefined ? projects : projects.filter((p) => named.includes(p.id)),
});

describe("mcp: the show_* cards", () => {
  test("review_show_gate_of_a_fork_must_name_the_gate", async () => {
    const reads = readsOf([{ id: "demo", host: managerHost() }]);
    const both = await resolveCard("show_gate", { run: CARD_RUN }, reads);
    expect(both).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(both.ok ? "" : both.message).toContain("review-a, review-b");
    const one = await resolveCard("show_gate", { run: CARD_RUN, node: "review-b" }, reads);
    if (!one.ok) throw new Error(one.message);
    expect(one.resolved.show.snapshot).toMatchObject({
      node_slug: "review-b",
      attempt: 2,
      step: { index: 2, of: 2 },
    });
    const wrong = await resolveCard("show_gate", { run: CARD_RUN, node: "build" }, reads);
    expect(wrong).toMatchObject({ ok: false, code: "NOT_AT_GATE" });
    expect(wrong.ok ? "" : wrong.message).toContain("it waits at review-a, review-b");
  });

  test("review_show_inbox_names_a_project_it_cannot_read_and_fails_when_none_can_be_read", async () => {
    const broken: CardProject = {
      id: "broken",
      host: managerHost({
        inbox: async () => {
          throw new KodelError("HISTORY_UNAVAILABLE", "disk gone");
        },
      }),
    };
    const ok: CardProject = { id: "demo", host: managerHost() };
    const partial = await resolveCard("show_inbox", {}, readsOf([ok, broken]));
    if (!partial.ok) throw new Error(partial.message);
    const snapshot = partial.resolved.show.snapshot as {
      total: number;
      problems?: { project: string }[];
    };
    expect(snapshot.total).toBe(1);
    expect(snapshot.problems?.map((p) => p.project)).toEqual(["broken"]);
    const none = await resolveCard("show_inbox", {}, readsOf([broken]));
    expect(none).toMatchObject({ ok: false, code: "HISTORY_UNAVAILABLE" });
  });

  test("review_show_tasks_refuses_an_unknown_source_and_projects_with_tasks_off", async () => {
    const tasks = {
      sources: [{ name: "local" }],
      schema: async () => ({ ok: true, statuses: [{ name: "Todo" }], priorities: [] }),
      list: async () => ({ ok: true, tasks: [], truncated: false, problems: [] }),
    } as unknown as TaskService;
    const reads = readsOf([{ id: "demo", host: managerHost(), tasks }]);
    const source = await resolveCard("show_tasks", { source: ["jira"] }, reads);
    expect(source).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(source.ok ? "" : source.message).toContain("jira");
    const priority = await resolveCard("show_tasks", { priority: ["High"] }, reads);
    expect(priority).toMatchObject({ ok: false, message: "the tracker has no priorities" });
    const off = await resolveCard("show_tasks", {}, readsOf([{ id: "demo", host: managerHost() }]));
    expect(off).toMatchObject({ ok: false, code: "TASKS_DISABLED" });
  });

  test("review_show_tasks_drops_rows_from_the_end_until_the_snapshot_fits_one_frame", async () => {
    // Three bytes a character: every name and title at its limit makes 50 rows far heavier than one frame.
    const wide = (n: number) => "€".repeat(n);
    const rows = Array.from({ length: CARD_LIMITS.rows }, (_, i) => ({
      key: `TASK-${String(i).padStart(4, "0")}${"X".repeat(50)}`,
      title: wide(CARD_LIMITS.title),
      status: wide(CARD_LIMITS.name),
      state: wide(CARD_LIMITS.name),
      priority: wide(CARD_LIMITS.name),
      source: wide(CARD_LIMITS.name),
      created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    }));
    const tasks = {
      sources: [{ name: "local" }],
      schema: async () => ({ ok: true, statuses: [], priorities: [] }),
      list: async () => ({ ok: true, tasks: rows, truncated: false, problems: [] }),
    } as unknown as TaskService;
    const answer = await resolveCard(
      "show_tasks",
      {},
      readsOf([{ id: "demo", host: managerHost(), tasks }]),
    );
    if (!answer.ok) throw new Error(answer.message);
    const snapshot = answer.resolved.show.snapshot as {
      total: number;
      listed: number;
      groups: { rows: { key: string }[] }[];
    };
    const kept = snapshot.groups[0]?.rows ?? [];
    expect(snapshot.total).toBe(CARD_LIMITS.rows);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(CARD_LIMITS.rows);
    expect(snapshot.listed).toBe(kept.length);
    // The oldest rows are the ones kept, in order: only the tail is dropped.
    expect(kept.map((r) => r.key)).toEqual(rows.slice(0, kept.length).map((r) => r.key));
    expect(checkCardSnapshot("show_tasks", snapshot).ok).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(snapshot)).length).toBeLessThanOrEqual(
      CARD_LIMITS.snapshotBytes,
    );
  });
});
