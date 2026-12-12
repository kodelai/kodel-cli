import { describe, expect, test } from "bun:test";
import {
  canonicalNode,
  canonicalPipeline,
  defaultRegistry,
  docTopics,
  editPipelineText,
  KodelError,
  type NodeSpec,
  parsePipeline,
  parseSnapshot,
} from "../src";

const TEXT = [
  "name: demo",
  "nodes:",
  "  - slug: write",
  "    name: Write it",
  "    description: Writes the change the task asks for.",
  "    kind: agent",
  "    prompt: write",
  "  - slug: verify",
  "    description: Runs the tests.",
  "    kind: command",
  "    command: bun test",
  "  - slug: look",
  "    description: The person looks at the change.",
  "    kind: human",
  "    prompt: Look at it.",
  "edges:",
  "  - { from: write, to: verify }",
  "  - { from: verify, to: look }",
  "  - { from: verify, to: write, when: failed }",
  "  - { from: look, to: write, when: rejected }",
  "",
].join("\n");

const WITHOUT = TEXT.split("\n")
  .filter((line) => !line.includes("description:"))
  .join("\n");

const node = (text: string, slug: string) =>
  parsePipeline(text).nodes.find((n) => n.slug === slug) as NodeSpec;

const refusal = (text: string): string => {
  try {
    parsePipeline(text);
  } catch (error) {
    expect(error).toBeInstanceOf(KodelError);
    return (error as KodelError).message;
  }
  throw new Error("the pipeline was accepted");
};

describe("pscr_a the one-line description of a step", () => {
  test("pscr_a_a_node_of_every_kind_takes_a_description", () => {
    expect(node(TEXT, "write").description).toBe("Writes the change the task asks for.");
    expect(node(TEXT, "verify").description).toBe("Runs the tests.");
    expect(node(TEXT, "look").description).toBe("The person looks at the change.");
  });

  test("pscr_a_the_description_is_not_a_parameter_of_the_kind", () => {
    for (const slug of ["write", "verify", "look"]) {
      expect(node(TEXT, slug).params).not.toHaveProperty("description");
    }
  });

  test("pscr_a_a_node_without_a_description_has_none", () => {
    expect(node(WITHOUT, "write")).not.toHaveProperty("description");
  });

  test("pscr_a_a_description_of_two_lines_is_refused", () => {
    const text = TEXT.replace(
      "    description: Runs the tests.",
      '    description: "Runs the tests.\\nAll of them."',
    );
    expect(refusal(text)).toContain("one line");
  });

  test("pscr_a_an_empty_description_is_refused", () => {
    expect(() =>
      parsePipeline(TEXT.replace("description: Runs the tests.", 'description: ""')),
    ).toThrow(KodelError);
  });

  test("pscr_a_a_description_longer_than_200_characters_is_refused", () => {
    const long = "a".repeat(201);
    expect(() =>
      parsePipeline(TEXT.replace("description: Runs the tests.", `description: ${long}`)),
    ).toThrow(KodelError);
    expect(
      node(
        TEXT.replace("description: Runs the tests.", `description: ${"a".repeat(200)}`),
        "verify",
      ).description,
    ).toHaveLength(200);
  });

  test("pscr_a_a_description_with_a_hidden_character_is_refused", () => {
    const text = TEXT.replace("description: Runs the tests.", "description: Runs the​ tests.");
    expect(refusal(text)).toContain("not shown to a person");
  });

  test("pscr_a_the_description_is_not_part_of_what_the_step_does", () => {
    // Like the name, it is words for people: changing it redoes no work and is no change of behaviour.
    const spec = parsePipeline(TEXT);
    const bare = parsePipeline(WITHOUT);
    expect(canonicalPipeline(spec)).toBe(canonicalPipeline(bare));
    for (const n of spec.nodes) {
      expect(canonicalNode(spec, n)).toEqual(
        canonicalNode(bare, bare.nodes.find((b) => b.slug === n.slug) as NodeSpec),
      );
    }
  });

  test("pscr_a_a_snapshot_reads_with_and_without_descriptions", () => {
    const old = parseSnapshot(WITHOUT);
    expect(old.nodes.map((n) => n.description)).toEqual([undefined, undefined, undefined]);
    expect(old).toEqual(parsePipeline(WITHOUT));
    const now = parseSnapshot(TEXT);
    expect(now.nodes.map((n) => n.description)).toEqual([
      "Writes the change the task asks for.",
      "Runs the tests.",
      "The person looks at the change.",
    ]);
  });

  test("pscr_a_the_form_sets_and_clears_a_description", () => {
    const set = editPipelineText(WITHOUT, [
      { op: "set", path: ["nodes", 1, "description"], value: "Runs every test." },
    ]);
    expect(node(set, "verify").description).toBe("Runs every test.");
    const changed = editPipelineText(TEXT, [
      { op: "set", path: ["nodes", 0, "description"], value: "Writes it." },
    ]);
    expect(node(changed, "write").description).toBe("Writes it.");
    const cleared = editPipelineText(TEXT, [{ op: "set", path: ["nodes", 0, "description"] }]);
    expect(node(cleared, "write")).not.toHaveProperty("description");
    expect(cleared).not.toContain("Writes the change the task asks for.");
  });

  test("pscr_a_the_reference_for_the_agent_lists_the_field", () => {
    const spec = docTopics(defaultRegistry()).find((t) => t.topic === "pipeline-spec")?.text ?? "";
    const every = spec.slice(spec.indexOf("### Every node"));
    expect(every.slice(0, every.indexOf("### ", 4))).toContain("| `description` |");
  });
});
