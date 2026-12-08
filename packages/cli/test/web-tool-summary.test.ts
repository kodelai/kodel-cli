/** A tool line of a run's feed says in words what the call was given (`packages/ui/src/task-feed-model.ts`). */
import { describe, expect, test } from "bun:test";
import { baseEntry, type FeedEntry } from "@kodel-ai/run-feed";
import { refusalCode, stopReasonOf, toolSummary } from "../../ui/src/task-feed-model";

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

  test("e2e_left_1_a_refused_call_reads_as_its_code", () => {
    expect(refusalCode('{"ok":false,"code":"STATE_MODIFIED_EXTERNALLY","message":"…"}')).toBe(
      "STATE_MODIFIED_EXTERNALLY",
    );
    expect(refusalCode('{"ok":true,"code":"X_Y"}')).toBeUndefined();
  });

  test("e2e_left_1_other_tools_take_their_telling_field_and_words_stay_words", () => {
    expect(toolSummary("mcp__github__search", '{"limit":5,"query":"open bugs\\nmore"}').text).toBe(
      "open bugs",
    );
    expect(toolSummary("Bash", "bun test")).toEqual({ text: "bun test" });
  });
});

describe("why the agent stopped", () => {
  const at = "2026-12-07T10:00:00Z";
  const call = (id: string, tool: string, status: "ok" | "error" = "ok"): FeedEntry => ({
    ...baseEntry(id, "tool_call", at),
    tool_name: tool,
    status,
  });

  test("e2e_left_2_the_pin_names_the_last_kodel_refusal_code", () => {
    const log = [
      call("a", "Bash"),
      call("b", "mcp__kodel__pipeline_complete_step"),
      { ...baseEntry("c", "response", at), text: "I stop." },
    ];
    const bodies = {
      b: {
        title: "x",
        input: "",
        output:
          '{"ok":false,"code":"STATE_MODIFIED_EXTERNALLY","message":"the run state was changed"}',
      },
    };
    expect(stopReasonOf(log, bodies)).toBe("STATE_MODIFIED_EXTERNALLY");
  });

  test("e2e_left_2_a_failed_turn_or_tool_is_named_and_a_later_kodel_call_clears_it", () => {
    expect(
      stopReasonOf([{ ...baseEntry("t", "turn_failed", at), error_code: "rate_limited" }], {}),
    ).toBe("rate_limited");
    expect(
      stopReasonOf([call("x", "Bash", "error")], {
        x: { title: "", input: "", output: "exit 1: no such file\nmore" },
      }),
    ).toBe("exit 1: no such file");
    expect(
      stopReasonOf([call("x", "Bash", "error"), call("y", "mcp__kodel__pipeline_next_step")], {
        y: { title: "", input: "", output: '{"ok":true}' },
      }),
    ).toBeUndefined();
  });
});
