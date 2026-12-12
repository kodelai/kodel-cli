import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { editPipelineText, KodelError, parsePipeline } from "../src";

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
  test("pe1_an_edit_from_the_form_changes_only_its_own_lines", () => {
    const aligned = TEXT.replace(
      "  - { from: write, to: build }",
      "  - { from: write,  to: build }",
    );
    const model = editPipelineText(aligned, [
      { op: "set", path: ["nodes", 0, "model"], value: "opus" },
    ]);
    expect(model).toBe(
      aligned.replace(
        "    prompt: write it   # the work\n",
        "    prompt: write it   # the work\n    model: opus\n",
      ),
    );
    const command = editPipelineText(aligned, [
      { op: "set", path: ["nodes", 1, "command"], value: "bun test" },
    ]);
    expect(command).toBe(aligned.replace("command: bun run build", "command: bun test"));
    const route = editPipelineText(aligned, [
      { op: "set", path: ["edges", 2, "to"], value: "look" },
    ]);
    expect(route).toBe(
      aligned.replace(
        "{ from: build, to: write, when: failed }",
        "{ from: build, to: look, when: failed }",
      ),
    );
    const prompt = editPipelineText(aligned, [
      { op: "set", path: ["nodes", 2, "prompt"], value: "Look at it.\nThen decide." },
    ]);
    expect(prompt).toBe(
      aligned.replace(
        "    prompt: Look at it.\n",
        "    prompt: |-\n      Look at it.\n      Then decide.\n",
      ),
    );
    expect(parsePipeline(prompt).nodes[2]?.params.prompt).toBe("Look at it.\nThen decide.");
  });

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

  test("pe1_a_value_reads_back_as_it_was_set_with_its_line_breaks_and_flow_characters", () => {
    const prompt = (out: string) =>
      (parse(out) as { nodes: { prompt?: unknown; env?: unknown }[] }).nodes[0];
    for (const value of ["a\n", "a\n\n\n", "\n  b\nc", "   \nx", "line\n\tx"]) {
      const out = editPipelineText(TEXT, [{ op: "set", path: ["nodes", 0, "prompt"], value }]);
      expect(prompt(out)?.prompt).toBe(value);
      expect(parsePipeline(out).nodes.map((n) => n.slug)).toEqual(["write", "build", "look"]);
    }
    const list = ["a,b", "c]", "{d}", "e\nf"];
    const out = editPipelineText(TEXT, [{ op: "set", path: ["nodes", 0, "env"], value: list }]);
    expect(prompt(out)?.env).toEqual(list);
  });

  test("pe1_a_path_through_a_scalar_is_refused_as_an_edit", () => {
    let error: unknown;
    try {
      editPipelineText(TEXT, [{ op: "set", path: ["name", "x"], value: 1 }]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(KodelError);
    expect((error as KodelError).code).toBe("INVALID_ARGUMENTS");
  });
});

describe("pscr_e a step duplicated from the form", () => {
  test("pscr_e_a_duplicated_step_is_a_copy_after_it_that_takes_its_way_on", () => {
    const out = editPipelineText(TEXT, [{ op: "duplicate_step", slug: "write" }]);
    const spec = parsePipeline(out);
    expect(spec.nodes.map((n) => n.slug)).toEqual(["write", "write-copy", "build", "look"]);
    expect(spec.nodes[1]?.kind).toBe("agent");
    expect(spec.nodes[1]?.params.prompt).toBe("write it");
    // The copy keeps the comments of the original's lines.
    expect(out.match(/# the work/g)?.length).toBe(2);
    expect(spec.edges).toContainEqual({ from: "write", to: "write-copy", when: "passed" });
    expect(spec.edges).toContainEqual({ from: "write-copy", to: "build", when: "passed" });
    // Only the original's lines are there twice: the rest of the text is as it was.
    expect(out.startsWith(TEXT.slice(0, TEXT.indexOf("  - slug: build")))).toBe(true);
  });

  test("pscr_e_a_duplicate_takes_the_slug_asked_for_or_the_next_free_one", () => {
    const named = editPipelineText(TEXT, [{ op: "duplicate_step", slug: "build", as: "build-2" }]);
    expect(parsePipeline(named).nodes.map((n) => n.slug)).toEqual([
      "write",
      "build",
      "build-2",
      "look",
    ]);
    expect(parsePipeline(named).nodes[2]?.params.command).toBe("bun run build");
    // The copy goes back where its original goes on a failure.
    expect(parsePipeline(named).edges).toContainEqual({
      from: "build-2",
      to: "write",
      when: "failed",
    });
    const twice = editPipelineText(TEXT, [
      { op: "duplicate_step", slug: "look" },
      { op: "duplicate_step", slug: "look" },
    ]);
    expect(parsePipeline(twice).nodes.map((n) => n.slug)).toEqual([
      "write",
      "build",
      "look",
      "look-copy-2",
      "look-copy",
    ]);
  });

  test("pscr_e_a_duplicate_that_does_not_fit_is_refused", () => {
    expect(() => editPipelineText(TEXT, [{ op: "duplicate_step", slug: "nope" }])).toThrow(
      'no step "nope"',
    );
    expect(() =>
      editPipelineText(TEXT, [{ op: "duplicate_step", slug: "write", as: "build" }]),
    ).toThrow("already there");
    expect(() =>
      editPipelineText(TEXT, [{ op: "duplicate_step", slug: "write", as: "Bad Slug" }]),
    ).toThrow("slug");
  });
});
