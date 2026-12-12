/**
 * What the pipeline screens work out without drawing (pe1): where each step stands in the diagram, which ways are its
 * ways back, the differences of two texts, the addresses of the screens, and the setting of where pipelines are kept.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { localRegistry } from "@kodel-ai/local";
import type { ProjectSettings } from "@kodel-ai/node-client";
import { parsePipeline } from "@kodel-ai/pipeline-core";
import {
  backMark,
  diffCounts,
  hunks,
  layoutPipeline,
  lineDiff,
  placeText,
  stepLineOf,
  TEMPLATES,
  unchangedSteps,
} from "../../ui/src/pipelines-model";
import { draftOf, patchOf, pipelinesLeft } from "../../ui/src/settings-model";
import { hashOf, stepRefOf, stepWinId, targetOf } from "../../ui/src/workspace-model";
import { specView } from "../src/web/pipelines";

const registry = localRegistry();
const viewOf = (text: string) => specView(parsePipeline(text, { registry }), { registry } as never);
const ROOT = join(import.meta.dir, "..", "..", "..");

describe("pe1 the diagram of a pipeline", () => {
  test("pe1_the_main_path_goes_down_and_a_detour_rejoins_it_below", () => {
    const layout = layoutPipeline(
      viewOf(readFileSync(join(ROOT, "examples/pipelines/dev.yaml"), "utf8")),
    );
    const at = (slug: string) => layout.nodes.find((n) => n.slug === slug);
    // The main path is the first column, one row after another.
    for (const slug of [
      "plan",
      "plan-critique",
      "plan-revise",
      "plan-approval",
      "impl",
      "review",
      "pr",
      "ci",
      "settle",
      "finish",
    ]) {
      expect(at(slug)?.col).toBe(0);
    }
    // The detour of the critique stands beside it and comes back below it.
    expect(at("plan-fix")?.col).toBeGreaterThan(0);
    expect(at("plan-recheck")?.row).toBeGreaterThan(at("plan-fix")?.row ?? 0);
    expect(at("plan-revise")?.row).toBeGreaterThan(at("plan-recheck")?.row ?? 0);
    // The fork: the person's look beside CI, on the same row.
    expect(at("final-approval")?.row).toBe(at("ci")?.row);
    expect(layout.forks.get("pr")).toEqual(["ci", "final-approval"]);
    // A way back is a mark on its step, not a line down.
    expect(backMark("review", layout)).toBe("↺ impl");
    expect(backMark("plan-approval", layout)).toBe("↺ plan");
    expect(layout.edges.find((e) => e.from === "plan-recheck" && e.to === "plan-revise")?.way).toBe(
      "down",
    );
    expect(backMark("plan-recheck", layout)).toBeUndefined();
  });

  test("pe1_every_template_is_a_pipeline_the_engine_reads", () => {
    for (const t of TEMPLATES) {
      const spec = parsePipeline(t.yaml, { registry });
      expect(spec.name).toBe(t.name);
      const layout = layoutPipeline(viewOf(t.yaml));
      expect(layout.nodes).toHaveLength(spec.nodes.length);
    }
  });
});

describe("pe1 the differences of two texts", () => {
  test("pe1_a_diff_shows_the_changed_lines_and_folds_the_rest", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
    const after = ["a", "b", "c", "d", "E", "f", "g", "h", "i", "j", "k"].join("\n");
    const lines = lineDiff(before, after);
    expect(diffCounts(lines)).toEqual({ add: 2, del: 1 });
    const changed = lines.filter((l) => l.kind !== "same").map((l) => `${l.kind}:${l.text}`);
    expect(changed).toEqual(["del:e", "add:E", "add:k"]);
    const parts = hunks(lines, 1);
    expect(parts[0]).toEqual({ fold: 3 });
  });
});

describe("pe1 the addresses of the pipeline screens", () => {
  test("pe1_each_screen_has_an_address_that_reads_back", () => {
    for (const route of [
      { kind: "pipelines" as const },
      { kind: "pipeline" as const, project: "my app", name: "dev" },
      { kind: "proposal" as const, project: "etude", name: "dev" },
      { kind: "pipeline-new" as const },
      { kind: "pipeline-new" as const, project: "etude" },
    ]) {
      expect(targetOf(hashOf(route))).toEqual({ route });
    }
    expect(stepRefOf(stepWinId("dev", "review"))).toEqual({ pipeline: "dev", slug: "review" });
  });
});

describe("pe1 where the pipelines are kept, in the settings", () => {
  const settings: ProjectSettings = {
    tasks: {
      store: "home",
      sources: [
        { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
      ],
      default_create: "local",
    },
    agents: { max_runs: 1, max_parallel: 8 },
    pipelines: { store: "home", chosen: false },
  };

  test("pe1_the_screen_sends_the_place_only_when_the_person_changes_it", () => {
    const draft = draftOf(settings);
    expect(draft.pipelines).toBe("home");
    expect(patchOf(settings, draft)).toEqual({});
    expect(patchOf(settings, { ...draft, pipelines: "project" })).toEqual({
      pipelines: { store: "project", bring: true },
    });
    expect(patchOf(settings, { ...draft, pipelines: "project", bringPipelines: false })).toEqual({
      pipelines: { store: "project" },
    });
  });

  test("e2e_left_13_the_screen_offers_to_bring_the_pipelines_only_into_an_empty_place", () => {
    const view = { pipelines: { in_project: [], on_machine: ["dev", "fix"] } };
    expect(pipelinesLeft(view, "home", "project")).toEqual({
      names: ["dev", "fix"],
      canBring: true,
    });
    expect(
      pipelinesLeft({ pipelines: { in_project: ["dev"], on_machine: ["dev"] } }, "home", "project"),
    ).toEqual({
      names: ["dev"],
      canBring: false,
    });
    expect(pipelinesLeft(view, "home", "home")).toBeUndefined();
    expect(pipelinesLeft(view, "project", "home")).toBeUndefined();
  });
});

describe("e2e what a change leaves as it is", () => {
  test("e2e_left_14_unchanged_steps_count_the_new_pipelines_steps_the_change_leaves", () => {
    // 13 steps after the change: 2 added, 2 changed, 1 removed from the old text.
    const changes = [
      { changes: ["added"] },
      { changes: ["added"] },
      { changes: ["work"] },
      { changes: ["checks", "routing"] },
      { changes: ["removed"] },
    ];
    expect(unchangedSteps(changes, 13)).toBe(9);
    expect(unchangedSteps([], 13)).toBe(13);
    expect(unchangedSteps([{ changes: ["removed"] }], 12)).toBe(12);
  });
});

describe("e2e where the pipelines are kept", () => {
  test("e2e_left_12_the_window_says_a_save_in_the_repository_is_not_committed", () => {
    expect(placeText("project")).toContain("commits nothing");
    expect(placeText("project")).not.toContain("committed like any other");
    expect(placeText("home")).toContain("needs no commit");
    const doc = readFileSync(join(import.meta.dir, "../../../docs/pipelines.md"), "utf8");
    expect(doc).toContain("the node commits nothing, the person commits it like any other change");
  });
});

describe("pscr_a the one-line description of a step in the window", () => {
  test("pscr_a_the_node_view_carries_the_description_and_the_window_reads_it", () => {
    const view = viewOf(
      [
        "name: demo",
        "nodes:",
        "  - slug: write",
        "    description: Writes the change.",
        "    kind: agent",
        "    prompt: write",
        "  - slug: verify",
        "    kind: command",
        "    command: bun test",
        "edges:",
        "  - { from: write, to: verify }",
        "  - { from: verify, to: write, when: failed }",
        "",
      ].join("\n"),
    );
    const [write, verify] = view.nodes;
    expect(write?.description).toBe("Writes the change.");
    expect(verify).not.toHaveProperty("description");
    expect(write && stepLineOf(write)).toBe("Writes the change.");
    expect(verify && stepLineOf(verify)).toBeUndefined();
  });
});
