/** The settings screen of a project works out the limits of its agents without drawing (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type { ProjectSettings } from "@kodel-ai/node-client";
import {
  agentsProblem,
  draftOf,
  patchOf,
  policyText,
  sameDraft,
} from "../../ui/src/settings-model";

const saved: ProjectSettings = {
  tasks: {
    store: "home",
    sources: [{ kind: "local", name: "local", options: {}, create: "agent", transition: "agent" }],
    default_create: "local",
  },
  agents: { max_runs: 1, max_parallel: 8 },
  pipelines: { store: "home" as const, chosen: false },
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

describe("task_8hwk the task sources on the settings screen", () => {
  const two: ProjectSettings = {
    ...saved,
    tasks: {
      store: "home",
      sources: [
        { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
        {
          kind: "plugin:tracker",
          name: "tracker",
          prefix: "MDA",
          options: { space: "MDA" },
          create: "person",
          transition: "person",
        },
      ],
      default_create: "local",
    },
  };

  test("task_8hwk_the_screen_sends_the_sources_back_with_the_new_prefix_and_the_default", () => {
    const draft = draftOf(two);
    expect(draft).toMatchObject({ prefix: "", defaultCreate: "local" });
    expect(patchOf(two, { ...draft, defaultCreate: "tracker" })).toEqual({
      tasks: { default_create: "tracker" },
    });
    // A new prefix of the local source keeps the other sources as they were.
    expect(patchOf(two, { ...draft, prefix: "KDL" })).toEqual({
      tasks: {
        sources: [
          {
            kind: "local",
            name: "local",
            options: {},
            create: "agent",
            transition: "agent",
            prefix: "KDL",
          },
          {
            kind: "plugin:tracker",
            name: "tracker",
            prefix: "MDA",
            options: { space: "MDA" },
            create: "person",
            transition: "person",
          },
        ],
      },
    });
  });
});

describe("task_v6xe the policies of a source on the settings screen", () => {
  test("task_v6xe_the_screen_says_who_may_create_and_move", () => {
    expect(policyText({ kind: "local", create: "agent", transition: "agent" })).toBe(
      "create and status: you and the agent",
    );
    expect(policyText({ kind: "plugin:t", create: "person", transition: "off" })).toBe(
      "create: you · status: nobody",
    );
  });
});
