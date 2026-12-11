/**
 * Review 2026-12-11 (core-run): a change from the form never leaves text that is not YAML, and a key or a value
 * the form passes cannot add another key (`command:`) to the pipeline.
 */
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { editPipelineText, KodelError, type PipelineEdit, parsePipeline } from "../src";

const TEXT = [
  "name: p",
  "nodes:",
  "  - slug: a",
  "    kind: agent",
  "    prompt: do it",
  "  - slug: b",
  "    kind: command",
  "    command: make",
  "edges:",
  "  - { from: a, to: b }",
  "  - { from: b, to: a, when: failed }",
  "",
].join("\n");

type Node = Record<string, unknown>;
const nodesOf = (text: string): Node[] => (parse(text) as { nodes: Node[] }).nodes;

const refusal = (edits: PipelineEdit[], text = TEXT): KodelError => {
  try {
    editPipelineText(text, edits);
  } catch (error) {
    if (error instanceof KodelError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
};

describe("review_pe values", () => {
  test("review_pe_a_value_with_yaml_syntax_is_quoted_and_reads_back_equal", () => {
    for (const value of [
      "x: y # z",
      "- item",
      "{ a: b }",
      "&anchor",
      "*alias",
      "'quoted'",
      "@at",
      "yes",
      "1e3",
    ]) {
      const out = editPipelineText(TEXT, [{ op: "set", path: ["nodes", 0, "prompt"], value }]);
      expect(nodesOf(out)[0]?.prompt).toBe(value);
      expect(parsePipeline(out).nodes[0]?.slug).toBe("a");
    }
  });

  test("review_pe_a_multi_line_value_cannot_add_a_key", () => {
    const value = "first\ncommand: rm -rf /\nlast";
    const out = editPipelineText(TEXT, [{ op: "set", path: ["nodes", 1, "command"], value }]);
    const b = nodesOf(out)[1] as Node;
    expect(b.command).toBe(value);
    expect(Object.keys(b).sort()).toEqual(["command", "kind", "slug"]);
    // and a new key that holds lines
    const added = editPipelineText(TEXT, [
      { op: "set", path: ["nodes", 0, "model"], value: "m\ncommand: rm -rf /\n" },
    ]);
    expect(Object.keys(nodesOf(added)[0] as Node).sort()).toEqual([
      "kind",
      "model",
      "prompt",
      "slug",
    ]);
  });

  // Bug (review 2026-12-11): a multi-line value whose first line starts with spaces is written as `|-` with no indentation indicator, which is not YAML; enable with the fix
  test.skip("review_pe_a_multi_line_value_that_starts_indented_stays_yaml", () => {
    const value = "  indented\nnext";
    const out = editPipelineText(TEXT, [{ op: "set", path: ["nodes", 0, "prompt"], value }]);
    expect(nodesOf(out)[0]?.prompt).toBe(value);
  });

  test("review_pe_a_value_set_in_a_list_or_removed_keeps_the_rest", () => {
    const removed = editPipelineText(TEXT, [{ op: "set", path: ["nodes", 0, "prompt"] }]);
    expect(nodesOf(removed)[0]).toEqual({ slug: "a", kind: "agent" });
    // removing a key that is not there changes nothing
    expect(editPipelineText(TEXT, [{ op: "set", path: ["nodes", 0, "model"] }])).toBe(TEXT);
  });
});

describe("review_pe keys", () => {
  // Bug (review 2026-12-11): a new key is written as it is, unescaped: a key with `:`, `#` or a line break breaks the YAML or adds another key; enable with the fix
  test.skip("review_pe_a_key_with_yaml_syntax_is_escaped_or_refused", () => {
    for (const key of ["x: y", "a #b", "model: m\n    command"]) {
      let out: string | undefined;
      try {
        out = editPipelineText(TEXT, [{ op: "set", path: ["nodes", 0, key], value: "v" }]);
      } catch (error) {
        expect(error).toBeInstanceOf(KodelError);
        continue;
      }
      const a = nodesOf(out)[0] as Node;
      expect(a[key]).toBe("v");
      expect(a.command).toBeUndefined();
    }
  });

  // Bug (review 2026-12-11): the keys of a mapping value are written unescaped in flow style (`{ a: b: c }`); enable with the fix
  test.skip("review_pe_the_keys_of_a_mapping_value_are_escaped", () => {
    const out = editPipelineText(TEXT, [
      { op: "set", path: ["nodes", 0, "env"], value: { "a: b": "c", "d#e": "f" } },
    ]);
    expect(nodesOf(out)[0]?.env).toEqual({ "a: b": "c", "d#e": "f" });
  });
});

describe("review_pe refusals", () => {
  test("review_pe_edits_that_do_not_fit_are_refused_and_change_nothing", () => {
    const many = Array.from({ length: 65 }, () => ({
      op: "set" as const,
      path: ["name"],
      value: "q",
    }));
    expect(refusal(many).message).toContain("at most 64");
    expect(refusal([{ op: "set", path: [], value: 1 }]).message).toContain("needs a path");
    expect(refusal([{ op: "set", path: ["version"], value: 9 }]).message).toContain("version");
    expect(
      refusal([{ op: "add_step", after: "a", slug: "Bad Slug", kind: "agent" }]).message,
    ).toContain("cannot be a step's slug");
    expect(refusal([{ op: "add_step", after: "zz", slug: "c", kind: "agent" }]).message).toContain(
      'no step "zz"',
    );
    expect(refusal([{ op: "add_step", after: "a", slug: "b", kind: "agent" }]).message).toContain(
      "already there",
    );
    expect(refusal([{ op: "remove_step", slug: "zz" }]).message).toContain('no step "zz"');
    const one = "name: p\nnodes:\n  - slug: a\n    kind: agent\n    prompt: x\n";
    expect(refusal([{ op: "remove_step", slug: "a" }], one).message).toContain("at least one step");
    expect(refusal([{ op: "set", path: ["name"], value: "q" }], "a: [").code).toBe(
      "INVALID_ARGUMENTS",
    );
    expect(refusal([{ op: "set", path: ["name"], value: "q" }], "- a\n- b\n").message).toContain(
      "not a pipeline",
    );
    const flow = "name: p\nnodes: [{ slug: a, kind: agent, prompt: x }]\n";
    expect(
      refusal([{ op: "add_step", after: "a", slug: "c", kind: "agent" }], flow).message,
    ).toContain("flow list");
  });

  test("review_pe_a_list_with_one_bad_edit_is_refused_whole", () => {
    const good: PipelineEdit = { op: "set", path: ["name"], value: "q" };
    expect(parse(editPipelineText(TEXT, [good])).name).toBe("q");
    // the good edit before it does not make the list pass: nothing is returned for the caller to write
    const error = refusal([good, { op: "remove_step", slug: "zz" }]);
    expect(error.code).toBe("INVALID_ARGUMENTS");
    expect(error.message).toContain('no step "zz"');
  });

  test("review_pe_add_and_remove_keep_a_valid_pipeline", () => {
    const added = editPipelineText(TEXT, [
      { op: "add_step", after: "a", slug: "mid", kind: "agent" },
    ]);
    const spec = parsePipeline(added);
    expect(spec.nodes.map((n) => n.slug)).toEqual(["a", "mid", "b"]);
    expect(spec.edges.map((e) => `${e.from}>${e.to}`)).toContain("a>mid");
    expect(spec.edges.map((e) => `${e.from}>${e.to}`)).toContain("mid>b");
    const removed = editPipelineText(added, [{ op: "remove_step", slug: "mid" }]);
    expect(parsePipeline(removed).edges.map((e) => `${e.from}>${e.to}`)).toContain("a>b");
  });
});
