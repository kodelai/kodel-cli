import { describe, expect, test } from "bun:test";
import { matching, type PickerOption } from "../../../packages/ui/src/picker.tsx";

const MODELS: PickerOption[] = [
  { value: "opus", label: "Opus 5.5", note: "For complex work and everyday tasks" },
  { value: "sonnet", label: "Sonnet 5.5", note: "Most efficient for simpler tasks" },
  { value: "claude-opus-4-8", label: "Opus 4.8", note: "Best for everyday, complex tasks" },
  { value: "openai/gpt-5.4-mini", label: "openai/gpt-5.4-mini" },
];

describe("mgro the search of a long picker", () => {
  test("mgro_picker_search_keeps_the_options_that_have_every_word_typed", () => {
    expect(matching(MODELS, "")).toEqual(MODELS);
    expect(matching(MODELS, "  ")).toEqual(MODELS);
    // the name, the value and the note are searched, case aside, in the list's order
    expect(matching(MODELS, "OPUS").map((o) => o.value)).toEqual(["opus", "claude-opus-4-8"]);
    expect(matching(MODELS, "opus 4.8").map((o) => o.value)).toEqual(["claude-opus-4-8"]);
    expect(matching(MODELS, "simpler").map((o) => o.value)).toEqual(["sonnet"]);
    expect(matching(MODELS, "gpt mini").map((o) => o.value)).toEqual(["openai/gpt-5.4-mini"]);
    expect(matching(MODELS, "haiku")).toEqual([]);
  });
});
