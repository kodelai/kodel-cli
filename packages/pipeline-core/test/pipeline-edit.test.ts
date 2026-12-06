import { describe, expect, test } from "bun:test";
import { editPipelineText, parsePipeline } from "../src";

const TEXT = [
  "# The review pipeline.",
  "name: review",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write it   # the work",
  "  - slug: build",
  "    kind: command",
  "    command: bun run build",
  "  - slug: look",
  "    kind: human",
  "    prompt: Look at it.",
  "edges:",
  "  - { from: write, to: build }",
  "  - { from: build, to: look }",
  "  - { from: build, to: write, when: failed }",
  "  - { from: look, to: write, when: rejected }",
  "",
].join("\n");

describe("pe1 the form changes the text", () => {
  test("pe1_a_value_set_from_the_form_keeps_the_comments_of_the_text", () => {
    const out = editPipelineText(TEXT, [
      { op: "set", path: ["nodes", 0, "model"], value: "opus" },
      { op: "set", path: ["nodes", 1, "command"], value: "bun run build && bun test" },
    ]);
    expect(out).toContain("# The review pipeline.");
    expect(out).toContain("# the work");
    const spec = parsePipeline(out);
    expect(spec.nodes[0]?.params.model).toBe("opus");
    expect(spec.nodes[1]?.params.command).toBe("bun run build && bun test");
    const removed = editPipelineText(out, [{ op: "set", path: ["nodes", 0, "model"] }]);
    expect(parsePipeline(removed).nodes[0]?.params.model).toBeUndefined();
  });

  test("pe1_a_step_added_after_another_takes_its_way_on", () => {
    const out = editPipelineText(TEXT, [
      { op: "add_step", after: "build", slug: "security", kind: "agent" },
    ]);
    const spec = parsePipeline(out);
    expect(spec.nodes.map((n) => n.slug)).toEqual(["write", "build", "security", "look"]);
    expect(spec.edges).toContainEqual({ from: "build", to: "security", when: "passed" });
    expect(spec.edges).toContainEqual({ from: "security", to: "look", when: "passed" });
    // The way back on a failure stays where it was.
    expect(spec.edges).toContainEqual({ from: "build", to: "write", when: "failed" });
  });

  test("pe1_a_step_removed_leaves_the_ways_around_it_joined", () => {
    const out = editPipelineText(TEXT, [{ op: "remove_step", slug: "build" }]);
    const spec = parsePipeline(out);
    expect(spec.nodes.map((n) => n.slug)).toEqual(["write", "look"]);
    expect(spec.edges).toContainEqual({ from: "write", to: "look", when: "passed" });
    expect(spec.edges.some((e) => e.from === "build" || e.to === "build")).toBe(false);
  });

  test("pe1_an_edit_that_does_not_fit_the_text_is_refused", () => {
    expect(() => editPipelineText(TEXT, [{ op: "remove_step", slug: "nope" }])).toThrow(
      'no step "nope"',
    );
    expect(() =>
      editPipelineText(TEXT, [{ op: "add_step", after: "write", slug: "Bad Slug", kind: "agent" }]),
    ).toThrow("slug");
    expect(() => editPipelineText(TEXT, [{ op: "set", path: ["version"], value: 2 }])).toThrow(
      "version",
    );
  });
});
