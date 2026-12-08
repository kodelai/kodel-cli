/**
 * TASK-YX58: an agent proposes a plugin to develop (the node's manager, `manager_propose_plugin`; the agent of a run,
 * `pipeline_propose_plugin`); the proposal waits on the node for the person, who starts it or dismisses it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listPluginProposals,
  MAX_PLUGIN_PROPOSALS,
  proposePlugin,
  removePluginProposal,
} from "@kodel-ai/local";
import {
  type CardShow,
  checkCardShow,
  NO_MANAGER_RIGHTS,
  type NodeProjectRef,
  PIPELINE_TOOL_NAMES,
  type PipelineHost,
  PipelineService,
  ROLE_TOOLS,
} from "@kodel-ai/pipeline-core";
import {
  callManagerNodeTool,
  MANAGER_NODE_TOOL_NAMES,
  MANAGER_PROPOSE_PLUGIN_TOOL,
  type ManagerNodeDeps,
} from "../src/manager-node-server";
import type { AdminResult } from "../src/web/admin";
import { nodePluginDev } from "../src/web/plugin-dev";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-pp-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const ok = <T>(r: AdminResult<T>): { ok: true } & T => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
};

const PROJECTS: NodeProjectRef[] = [{ id: "etude", path: "/p/etude" }];
const managerDeps = (over: Partial<ManagerNodeDeps> = {}): ManagerNodeDeps => ({
  version: "0.0.0",
  projects: async () => PROJECTS,
  hostFor: async () => ({}),
  rights: async () => ({ rights: { ...NO_MANAGER_RIGHTS } }),
  refusal: () => undefined,
  session: () => "m-1",
  proposePlugin: (input) =>
    proposePlugin(base, { ...input, by: { role: "manager", session: "m-1" } }),
  ...over,
});

describe("TASK-YX58 proposals of plugins", () => {
  test("yx58_a_proposal_waits_on_the_node_redacted_until_the_person_is_done_with_it", async () => {
    const secret = "AKIAABCDEFGHIJKLMNOP";
    const first = await proposePlugin(
      base,
      {
        kind: "tools",
        idea: `Tools for the weather API (key ${secret})`,
        why: "Steps fetch the forecast by hand",
        by: { role: "worker", run: "r_1" },
      },
      { now: () => new Date("2026-12-08T10:00:00Z") },
    );
    expect(first.id).toMatch(/^pp_[0-9a-f]{12}$/);
    expect(first.idea).not.toContain(secret);
    const file = await readFile(join(base, "plugins", "proposals", `${first.id}.json`), "utf8");
    expect(file).not.toContain(secret);

    const second = await proposePlugin(
      base,
      {
        kind: "tracker",
        idea: "Jira tasks",
        why: "The team keeps its tasks there",
        by: { role: "manager" },
      },
      { now: () => new Date("2026-12-08T11:00:00Z") },
    );
    // A file that is not a proposal is not listed.
    await writeFile(join(base, "plugins", "proposals", "pp_000000000000.json"), "{}");
    expect((await listPluginProposals(base)).map((p) => p.id)).toEqual([first.id, second.id]);

    expect(await removePluginProposal(base, first.id)).toBe(true);
    expect(await removePluginProposal(base, first.id)).toBe(false);
    expect(await removePluginProposal(base, "../trust")).toBe(false);
    expect((await listPluginProposals(base)).map((p) => p.id)).toEqual([second.id]);
  });

  test("yx58_proposals_are_limited_so_an_agent_cannot_fill_the_window", async () => {
    for (let i = 0; i < MAX_PLUGIN_PROPOSALS; i++) {
      await proposePlugin(base, {
        kind: "tools",
        idea: `idea ${i}`,
        why: "why",
        by: { role: "manager" },
      });
    }
    await expect(
      proposePlugin(base, { kind: "tools", idea: "one more", why: "why", by: { role: "manager" } }),
    ).rejects.toThrow("wait for the person");
  });

  test("yx58_the_manager_proposes_a_plugin_and_names_only_a_project_of_the_node", async () => {
    expect(MANAGER_NODE_TOOL_NAMES).toContain(MANAGER_PROPOSE_PLUGIN_TOOL);
    const deps = managerDeps();
    const answer = await callManagerNodeTool(deps, MANAGER_PROPOSE_PLUGIN_TOOL, {
      kind: "code-host",
      idea: "Push branches to our Gitea",
      why: "The project's remote is a Gitea server",
      project: "etude",
    });
    expect(answer).toMatchObject({ ok: true, status: "proposed" });
    const [kept] = await listPluginProposals(base);
    expect(kept).toMatchObject({
      kind: "code-host",
      project: "etude",
      by: { role: "manager", session: "m-1" },
    });

    const unknown = await callManagerNodeTool(deps, MANAGER_PROPOSE_PLUGIN_TOOL, {
      kind: "tools",
      idea: "x",
      why: "y",
      project: "gone",
    });
    expect(String(unknown.message)).toContain("UNKNOWN_PROJECT");
    const bad = await callManagerNodeTool(deps, MANAGER_PROPOSE_PLUGIN_TOOL, {
      kind: "anything",
      idea: "x",
      why: "y",
    });
    expect(bad).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    const { proposePlugin: _none, ...without } = deps;
    expect(
      await callManagerNodeTool(without, MANAGER_PROPOSE_PLUGIN_TOOL, {
        kind: "tools",
        idea: "x",
        why: "y",
      }),
    ).toMatchObject({ ok: false, code: "HISTORY_UNAVAILABLE" });
    expect(await listPluginProposals(base)).toHaveLength(1);
  });

  test("yx58_the_managers_proposal_is_shown_as_a_card_the_person_acts_in", async () => {
    const shown: CardShow[] = [];
    const deps = managerDeps({
      showCard: async (card) => {
        shown.push(card);
      },
      pluginProposal: async (id) => {
        const p = (await listPluginProposals(base)).find((x) => x.id === id);
        return p === undefined
          ? undefined
          : {
              id: p.id,
              kind: p.kind,
              idea: p.idea,
              why: p.why,
              ...(p.project === undefined ? {} : { project: p.project }),
              by: p.by.role,
              proposed_at: p.proposed_at,
            };
      },
    });
    const answer = await callManagerNodeTool(deps, MANAGER_PROPOSE_PLUGIN_TOOL, {
      kind: "tracker",
      idea: "Jira tasks of TEAM",
      why: "Runs start from Jira keys pasted by hand",
      project: "etude",
    });
    expect(answer).toMatchObject({ ok: true, card: "shown" });
    const id = String((answer as { proposal?: unknown }).proposal);
    expect(shown).toHaveLength(1);
    const card = shown[0] as CardShow;
    // What the holder receives passes the holder's own check, and names the proposal kept.
    expect(checkCardShow(card).ok).toBe(true);
    expect(card).toMatchObject({
      tool: "show_plugin_proposal",
      uri: "ui://kodel/plugin-proposal",
      args: { proposal: id },
      snapshot: { kind: "tracker", idea: "Jira tasks of TEAM", project: "etude", by: "manager" },
    });

    // Shown again by its id while it waits; refused once the person is done with it.
    expect(await callManagerNodeTool(deps, "show_plugin_proposal", { proposal: id })).toMatchObject(
      { ok: true },
    );
    await removePluginProposal(base, id);
    const gone = await callManagerNodeTool(deps, "show_plugin_proposal", {
      proposal: id,
    });
    expect(gone).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    // A free text in place of an id is refused before anything is read.
    expect(
      await callManagerNodeTool(deps, "show_plugin_proposal", { proposal: "build me a plugin" }),
    ).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });

    // A session that cannot show a card still keeps the proposal, and says so.
    const noCard = await callManagerNodeTool(
      managerDeps({ pluginProposal: deps.pluginProposal }),
      MANAGER_PROPOSE_PLUGIN_TOOL,
      { kind: "tools", idea: "x", why: "y" },
    );
    expect(noCard).toMatchObject({ ok: true, card: "not shown" });
  });

  test("yx58_the_agent_of_a_run_proposes_a_plugin_through_its_host", async () => {
    expect(ROLE_TOOLS.worker).toContain("pipeline_propose_plugin");
    expect(ROLE_TOOLS.manager).not.toContain("pipeline_propose_plugin");
    expect(PIPELINE_TOOL_NAMES).toContain("pipeline_propose_plugin");
    const asked: unknown[] = [];
    const host = {
      proposePlugin: async (input: unknown) => {
        asked.push(input);
        return { id: "pp_0123456789ab" };
      },
    } as unknown as PipelineHost;
    const answer = await new PipelineService(host).proposePlugin({
      kind: "tools",
      idea: "A tool for the staging logs",
      why: "Each step greps them by hand",
    });
    expect(answer).toMatchObject({ ok: true, status: "proposed", proposal: "pp_0123456789ab" });
    expect(asked).toEqual([
      { kind: "tools", idea: "A tool for the staging logs", why: "Each step greps them by hand" },
    ]);
    // A host whose node keeps no proposals refuses, and the run is not touched.
    expect(
      await new PipelineService({} as unknown as PipelineHost).proposePlugin({
        kind: "tools",
        idea: "x",
        why: "y",
      }),
    ).toMatchObject({ ok: false, code: "HISTORY_UNAVAILABLE" });
  });

  test("yx58_the_window_lists_the_proposals_and_is_done_with_one", async () => {
    const kept = await proposePlugin(base, {
      kind: "tools",
      idea: "Weather",
      why: "Asked often",
      by: { role: "manager" },
    });
    const port = nodePluginDev({
      base,
      sessions: {
        of: async () => {
          throw new Error("no session in this test");
        },
      },
    });
    expect(ok(await port.proposals()).proposals.map((p) => p.id)).toEqual([kept.id]);
    expect(ok(await port.dismissProposal(kept.id)).removed).toBe(true);
    expect(ok(await port.proposals()).proposals).toEqual([]);
  });
});
