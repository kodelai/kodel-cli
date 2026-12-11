import { describe, expect, test } from "bun:test";
import {
  type EngineOffer,
  effortsOf,
  needsModel,
  resolveChoice,
  startOptions,
} from "../../../packages/ui/src/manager-choice.ts";

const ENGINES: EngineOffer[] = [
  {
    name: "claude",
    default: true,
    ready: true,
    models: [
      {
        id: "default",
        label: "Default (recommended)",
        efforts: ["low", "high", "max"],
        default: true,
      },
      { id: "opus", label: "Opus", efforts: ["low", "high", "max"] },
      { id: "haiku", label: "Haiku" },
    ],
  },
  { name: "codex", ready: true },
  { name: "opencode", ready: false },
];

describe("mgro the choice a new manager conversation starts with", () => {
  test("mgro_the_last_choice_on_the_device_is_kept_while_the_node_offers_it", () => {
    expect(resolveChoice(ENGINES, { engine: "claude", model: "opus", effort: "high" })).toEqual({
      engine: "claude",
      model: "opus",
      effort: "high",
    });
    // nothing saved: the default engine with the model it starts with
    expect(resolveChoice(ENGINES, {})).toEqual({ engine: "claude" });
    // an engine that is not ready now: the default one, and nothing of the old choice
    expect(resolveChoice(ENGINES, { engine: "opencode", model: "x", effort: "high" })).toEqual({
      engine: "claude",
    });
    // a model the engine no longer lists, an effort the model does not take
    expect(resolveChoice(ENGINES, { engine: "claude", model: "gone", effort: "high" })).toEqual({
      engine: "claude",
      effort: "high",
    });
    expect(resolveChoice(ENGINES, { engine: "claude", model: "haiku", effort: "high" })).toEqual({
      engine: "claude",
      model: "haiku",
    });
    // an engine whose list is not known yet keeps the saved model and effort
    expect(
      resolveChoice(ENGINES, { engine: "codex", model: "gpt-5.4", effort: "minimal" }),
    ).toEqual({
      engine: "codex",
      model: "gpt-5.4",
      effort: "minimal",
    });
    expect(resolveChoice([], { engine: "claude" })).toEqual({});
  });

  test("mgro_the_efforts_are_the_models_and_the_engines_own_default_is_sent_as_none", () => {
    expect(effortsOf(ENGINES[0], undefined)).toEqual(["low", "high", "max"]);
    expect(effortsOf(ENGINES[0], "haiku")).toEqual([]);
    expect(startOptions(ENGINES, { engine: "claude", model: "default", effort: "max" })).toEqual({
      engine: "claude",
      effort: "max",
    });
    expect(startOptions(ENGINES, { engine: "claude", model: "opus" })).toEqual({
      engine: "claude",
      model: "opus",
    });
  });

  test("mgro_an_engine_without_a_default_model_needs_one_picked", () => {
    const opencode: EngineOffer = {
      name: "opencode",
      ready: true,
      models: [{ id: "openai/gpt-5.4-mini", label: "openai/gpt-5.4-mini" }],
    };
    expect(needsModel([opencode], { engine: "opencode" })).toBe(true);
    expect(needsModel([opencode], { engine: "opencode", model: "openai/gpt-5.4-mini" })).toBe(
      false,
    );
    expect(needsModel(ENGINES, { engine: "claude" })).toBe(false);
    // a list not known yet asks nothing: the node says what is missing at the start
    expect(needsModel(ENGINES, { engine: "codex" })).toBe(false);
  });
});
