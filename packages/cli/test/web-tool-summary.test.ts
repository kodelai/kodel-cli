/** A tool line of a run's feed says in words what the call was given (`packages/ui/src/task-feed-model.ts`). */
import { describe, expect, test } from "bun:test";
import { toolSummary } from "../../ui/src/task-feed-model";

describe("tool lines of the feed", () => {
  test("e2e_left_1_kodel_next_step_shows_no_json", () => {
    const s = toolSummary("mcp__kodel__pipeline_next_step", '{"run_id":"run_01J"}');
    expect(s.text).toBe("");
    expect(s.raw).toBe('{"run_id":"run_01J"}');
  });

  test("e2e_left_1_a_cut_propose_change_with_the_name_prefix_reads_as_a_pipeline_change", () => {
    const s = toolSummary(
      "mcp__kodel__pipeline_propose_change",
      'mcp__kodel__pipeline_propose_change: {"pipeline":"# A GitHub flow\\nversion: 1\\nnodes:…',
    );
    expect(s.text).toBe("a change of the pipeline");
    expect(s.raw?.startsWith('{"pipeline"')).toBe(true);
  });

  test("e2e_left_1_complete_step_names_the_step_and_codex_names_work_too", () => {
    expect(
      toolSummary("kodel.pipeline_complete_step", '{"run_id":"r","node_slug":"plan","attempt":1}')
        .text,
    ).toBe("step plan");
  });

  test("e2e_left_1_other_tools_take_their_telling_field_and_words_stay_words", () => {
    expect(toolSummary("mcp__github__search", '{"limit":5,"query":"open bugs\\nmore"}').text).toBe(
      "open bugs",
    );
    expect(toolSummary("Bash", "bun test")).toEqual({ text: "bun test" });
  });
});
