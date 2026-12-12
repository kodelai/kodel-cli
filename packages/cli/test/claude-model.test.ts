import { describe, expect, test } from "bun:test";
import {
  encodeSetEffort,
  encodeSetModel,
  MODEL_NAME,
  parseSetEffort,
  parseSetModel,
} from "@kodel-ai/pipeline-core";
import {
  CLAUDE_CAPABILITIES,
  claudeSetEffortRequest,
  claudeSetModelRequest,
} from "../src/claude-sdk";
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
      // no entry it resolves to: kept, named by the model it stands for
      { id: "default", label: "Opus 5.5", default: true },
      { id: "sonnet", label: "Sonnet 5.5" },
    ]);
  });

  test("mgro_claudes_default_entry_marks_the_model_it_resolves_to", () => {
    // as claude 2.1.335 lists them: "Default (recommended)" is opus by another name
    expect(
      claudeModelsOf([
        {
          value: "default",
          resolvedModel: "claude-opus-5-5",
          displayName: "Default (recommended)",
          description: "Opus 5.5 · Best for everyday, complex tasks",
        },
        { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
        { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5" },
      ]),
    ).toEqual([
      { id: "opus", label: "Opus 5.5", default: true },
      { id: "sonnet", label: "Sonnet 5.5" },
    ]);
    expect(
      claudeModelsOf([
        {
          value: "default",
          resolvedModel: "claude-opus-6",
          displayName: "Default (recommended)",
          description: "Opus 6 · Best for everyday, complex tasks",
        },
        { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5" },
      ]),
    ).toEqual([
      {
        id: "default",
        label: "Opus 6",
        description: "Best for everyday, complex tasks",
        default: true,
      },
      { id: "sonnet", label: "Sonnet 5.5" },
    ]);
  });

  test("mgro_model_list_carries_the_efforts_each_model_takes", () => {
    expect(
      claudeModelsOf([
        // as claude 2.1.335 answers it: the levels only where it says it takes effort, kodel's order, known ones only
        {
          value: "opus",
          displayName: "Opus",
          supportsEffort: true,
          supportedEffortLevels: ["max", "low", "high", "turbo", "medium", "xhigh"],
        },
        {
          value: "haiku",
          displayName: "Haiku",
          supportsEffort: false,
          supportedEffortLevels: ["low"],
        },
        {
          value: "sonnet",
          displayName: "Sonnet",
          supportsEffort: true,
          supportedEffortLevels: "high",
        },
      ]),
    ).toEqual([
      { id: "opus", label: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "haiku", label: "Haiku" },
      { id: "sonnet", label: "Sonnet" },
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

  test("mgro_effort_is_set_by_a_flag_setting_request_and_claude_declares_it", () => {
    expect(CLAUDE_CAPABILITIES.setEffort).toBe(true);
    expect(claudeSetEffortRequest("kodel-4", "high")).toEqual({
      type: "control_request",
      request_id: "kodel-4",
      request: { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
    });
    // the frame carries only an effort kodel knows
    expect(parseSetEffort(encodeSetEffort("xhigh").subarray(5))).toBe("xhigh");
    expect(parseSetEffort(new TextEncoder().encode('{"effort":"turbo"}'))).toBeUndefined();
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
