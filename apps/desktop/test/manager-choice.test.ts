import { describe, expect, test } from "bun:test";
import {
  type EngineOffer,
  effortsOf,
  needsModel,
  resolveChoice,
  startOptions,
  usualEffort,
} from "../../../packages/ui/src/manager-choice.ts";

const ENGINES: EngineOffer[] = [
  {
    name: "claude",
    default: true,
    ready: true,
    models: [
      { id: "opus", label: "Opus", efforts: ["low", "high", "max"], default: true },
      { id: "sonnet", label: "Sonnet", efforts: ["low", "medium"] },
      { id: "haiku", label: "Haiku" },
    ],
  },
  { name: "codex", ready: true },
  { name: "opencode", ready: false },
  {
    name: "gpt",
    ready: true,
    models: [
      {
        id: "gpt-a",
        label: "A",
        efforts: ["low", "medium", "xhigh"],
        default_effort: "xhigh",
        default: true,
      },
    ],
  },
];

describe("mgro the choice a new manager conversation starts with", () => {
  test("mgro_the_last_choice_on_the_device_is_kept_while_the_node_offers_it", () => {
    expect(resolveChoice(ENGINES, { engine: "claude", model: "opus", effort: "high" })).toEqual({
      engine: "claude",
      model: "opus",
      effort: "high",
    });
    // nothing saved: the default engine with the model it marks as its default and that model's usual effort, both
    // named, so what is shown is what is sent
    expect(resolveChoice(ENGINES, {})).toEqual({ engine: "claude", model: "opus", effort: "high" });
    // an engine that is not ready now: the default one, and nothing of the old choice
    expect(resolveChoice(ENGINES, { engine: "opencode", model: "x", effort: "max" })).toEqual({
      engine: "claude",
      model: "opus",
      effort: "high",
    });
    // a model the engine no longer lists, an effort the model does not take
    expect(resolveChoice(ENGINES, { engine: "claude", model: "gone", effort: "max" })).toEqual({
      engine: "claude",
      model: "opus",
      effort: "max",
    });
    expect(resolveChoice(ENGINES, { engine: "claude", model: "haiku", effort: "high" })).toEqual({
      engine: "claude",
      model: "haiku",
    });
    // no "high": the middle of what the model takes; an effort the engine says it uses: that one
    expect(resolveChoice(ENGINES, { engine: "claude", model: "sonnet" })).toEqual({
      engine: "claude",
      model: "sonnet",
      effort: "medium",
    });
    expect(resolveChoice(ENGINES, { engine: "gpt" })).toEqual({
      engine: "gpt",
      model: "gpt-a",
      effort: "xhigh",
    });
    // an engine whose list is not known yet: nothing the person cannot see is sent
    expect(
      resolveChoice(ENGINES, { engine: "codex", model: "gpt-5.4", effort: "minimal" }),
    ).toEqual({ engine: "codex" });
    expect(resolveChoice([], { engine: "claude" })).toEqual({});
  });

  test("mgro_the_efforts_are_the_models_and_the_start_sends_what_is_shown", () => {
    expect(effortsOf(ENGINES[0], undefined)).toEqual(["low", "high", "max"]);
    expect(effortsOf(ENGINES[0], "haiku")).toEqual([]);
    expect(usualEffort(undefined)).toBeUndefined();
    expect(startOptions({ engine: "claude", model: "opus", effort: "max" })).toEqual({
      engine: "claude",
      model: "opus",
      effort: "max",
    });
    expect(startOptions({ engine: "codex" })).toEqual({ engine: "codex" });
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
