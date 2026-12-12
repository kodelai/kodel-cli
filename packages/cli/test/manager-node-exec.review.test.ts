/**
 * `manager_exec` on the node's manager server (review of 2026-12-11): served only where the project's committed
 * `decisions.agent.exec` is on, read again at every call, and never by the other keys.
 */
import { describe, expect, test } from "bun:test";
import {
  type ManagerHost,
  type ManagerRights,
  NO_MANAGER_RIGHTS,
  type NodeProjectRef,
} from "@kodel-ai/pipeline-core";
import { callManagerNodeTool, type ManagerNodeDeps } from "../src/manager-node-server";

const PROJECTS: NodeProjectRef[] = [
  { id: "etude", path: "/p/etude" },
  { id: "docs", path: "/p/docs" },
];

function make(rightsOf: () => Record<string, Partial<ManagerRights>>) {
  const ran: { project: string; command: string }[] = [];
  const deps: ManagerNodeDeps = {
    version: "0.0.0",
    projects: async () => PROJECTS,
    hostFor: async (project): Promise<ManagerHost> => ({
      workspaceExec: {
        run: async (_ref, input) => {
          ran.push({ project: project.id, command: input.command });
          return {
            exit: 0,
            timedOut: false,
            aborted: false,
            durationMs: 1,
            output: "ok",
            truncated: false,
          };
        },
      },
      recordCommand: async () => ({ journaled: false }),
    }),
    rights: async (id) => ({
      rights: { ...NO_MANAGER_RIGHTS, ...rightsOf()[id] },
      ...(id === "docs" ? { note: "the config at HEAD has no decisions block" } : {}),
    }),
    refusal: () => undefined,
  };
  return { deps, ran };
}

describe("review: manager_exec and decisions.agent.exec", () => {
  test("review_node_manager_exec_runs_only_where_the_exec_key_is_on", async () => {
    const { deps, ran } = make(() => ({ etude: { exec: true } }));
    const allowed = await callManagerNodeTool(deps, "manager_exec", {
      project: "etude",
      workspace: "main",
      command: "git status",
    });
    expect(allowed).toMatchObject({ ok: true, ran: true, exit: 0, workspace: "main" });
    expect(ran).toEqual([{ project: "etude", command: "git status" }]);

    const refused = await callManagerNodeTool(deps, "manager_exec", {
      project: "docs",
      workspace: "main",
      command: "git status",
    });
    expect(refused).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    const message = String(refused.message);
    expect(message).toContain("manager_exec is refused in project docs");
    expect(message).toContain("decisions.agent.exec");
    expect(message).toContain("the config at HEAD has no decisions block");
    expect(ran).toHaveLength(1);
  });

  test("review_node_manager_exec_is_not_opened_by_the_other_keys", async () => {
    const { deps, ran } = make(() => ({
      etude: {
        gate: true,
        pipelineChange: true,
        cancelRun: true,
        startTask: true,
        stopAgent: true,
        exec: false,
      },
    }));
    const refused = await callManagerNodeTool(deps, "manager_exec", {
      project: "etude",
      workspace: "main",
      command: "id",
    });
    expect(refused).toMatchObject({ ok: false });
    expect(String(refused.message)).toContain("decisions.agent.exec");
    expect(ran).toEqual([]);
  });

  test("review_node_manager_exec_reads_the_key_again_at_every_call", async () => {
    let on = true;
    const { deps, ran } = make(() => ({ etude: { exec: on } }));
    const call = () =>
      callManagerNodeTool(deps, "manager_exec", {
        project: "etude",
        workspace: "main",
        command: "true",
      });
    expect(await call()).toMatchObject({ ok: true });
    on = false;
    expect(await call()).toMatchObject({ ok: false });
    on = true;
    expect(await call()).toMatchObject({ ok: true });
    expect(ran).toHaveLength(2);
  });

  test("review_node_manager_exec_needs_a_project_when_the_node_serves_several", async () => {
    const { deps, ran } = make(() => ({ etude: { exec: true }, docs: { exec: true } }));
    const answer = await callManagerNodeTool(deps, "manager_exec", {
      workspace: "main",
      command: "true",
    });
    expect(answer).toMatchObject({ ok: false });
    expect(String(answer.message)).toContain("PROJECT_REQUIRED");
    expect(ran).toEqual([]);
  });

  test("review_node_manager_projects_shows_the_exec_right", async () => {
    const { deps } = make(() => ({ etude: { exec: true } }));
    const answer = await callManagerNodeTool(deps, "manager_projects", {});
    expect(answer).toMatchObject({
      ok: true,
      projects: [
        { project: "etude", rights: { exec: true, start_task: false } },
        {
          project: "docs",
          rights: { exec: false },
          note: "the config at HEAD has no decisions block",
        },
      ],
    });
  });
});
