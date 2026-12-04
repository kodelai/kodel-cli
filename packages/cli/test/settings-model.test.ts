/** The settings screen of a project works out the limits of its agents without drawing (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type { ProjectSettings } from "@kodel-ai/node-client";
import { agentsProblem, draftOf, patchOf, sameDraft } from "../../ui/src/settings-model";

const saved: ProjectSettings = {
  tasks: { store: "home", adapter: "local", adapters: {} },
  agents: { max_runs: 1, max_parallel: 8 },
};

describe("ph1exec the limits on the settings screen", () => {
  test("ph1exec_the_screen_sends_only_the_limits_that_changed", () => {
    const draft = draftOf(saved);
    expect(draft).toMatchObject({ max: "", maxRuns: "1", maxParallel: "8" });
    expect(patchOf(saved, draft)).toEqual({});
    expect(patchOf(saved, { ...draft, max: "3", maxRuns: "2" })).toEqual({
      agents: { max: 3, max_runs: 2 },
    });
    // An emptied cap takes it away.
    const capped: ProjectSettings = { ...saved, agents: { ...saved.agents, max: 3 } };
    expect(patchOf(capped, { ...draftOf(capped), max: "" })).toEqual({ agents: { max: null } });
    expect(sameDraft(draft, { ...draft, maxParallel: "4" })).toBe(false);
  });

  test("ph1exec_the_screen_takes_the_nodes_bounds", () => {
    const draft = draftOf(saved);
    expect(agentsProblem(draft)).toBeUndefined();
    for (const bad of [{ max: "0" }, { maxRuns: "65" }, { maxParallel: "1.5" }, { maxRuns: "" }]) {
      expect(agentsProblem({ ...draft, ...bad })).toContain("1 to 64");
    }
    expect(agentsProblem({ ...draft, max: "64", maxRuns: "10" })).toBeUndefined();
  });
});
