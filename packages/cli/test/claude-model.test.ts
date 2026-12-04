import { describe, expect, test } from "bun:test";
import { encodeSetModel, MODEL_NAME, parseSetModel } from "@kodel-ai/pipeline-core";
import { CLAUDE_CAPABILITIES, claudeSetModelRequest } from "../src/claude-sdk";
import { claudeModelsOf } from "../src/claude-stream";

describe("the model of a claude session", () => {
  test("model_list_is_read_from_claudes_answer_to_initialize", () => {
    expect(
      claudeModelsOf([
        { value: "default", displayName: "Default (recommended)", description: "Opus 5.5" },
        { value: "sonnet", displayName: "Sonnet 5.5" },
        { value: "" },
        { displayName: "no value" },
        "opus",
      ]),
    ).toEqual([
      { id: "default", label: "Default (recommended)", description: "Opus 5.5" },
      { id: "sonnet", label: "Sonnet 5.5" },
    ]);
  });

  test("model_is_set_by_a_set_model_control_request_and_claude_declares_it", () => {
    expect(CLAUDE_CAPABILITIES.setModel).toBe(true);
    expect(claudeSetModelRequest("kodel-3", "opus")).toEqual({
      type: "control_request",
      request_id: "kodel-3",
      request: { subtype: "set_model", model: "opus" },
    });
  });

  test("model_name_is_a_plain_engine_id_in_the_socket_frame", () => {
    for (const ok of ["sonnet", "claude-opus-5-5", "claude-opus-5-5[1m]", "openai/gpt-5.1"]) {
      expect([ok, MODEL_NAME.test(ok)]).toEqual([ok, true]);
      const frame = encodeSetModel(ok);
      expect(parseSetModel(frame.subarray(5))).toBe(ok);
    }
    for (const bad of ["", "-x", "a b", "a\nb", "x".repeat(200)]) {
      expect([bad, MODEL_NAME.test(bad)]).toEqual([bad, false]);
    }
  });
});
