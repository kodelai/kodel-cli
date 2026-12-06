/**
 * A change of a pipeline's text made from a form (`docs/pipelines.md`, "The window"): a value set or removed at a path,
 * a step added after another or removed, each applied to the YAML document so that its comments and its layout stay.
 * The form is a view over the text: what it changes is the text, and the engine reads that text as it reads a file.
 * Pure.
 */
import { isMap, isSeq, parseDocument, YAMLMap, type YAMLSeq } from "yaml";
import { KodelError } from "./errors";

export type PipelineEdit =
  /** Set the value at `path` (`["nodes", 2, "prompt"]`); `value` absent removes the key. */
  | { op: "set"; path: (string | number)[]; value?: unknown }
  /** A new step after `after`: the ways on from `after` that the step's success took now go through it. */
  | { op: "add_step"; after: string; slug: string; kind: string }
  /** Remove a step and every way to or from it; a step that led to it now leads where it led. */
  | { op: "remove_step"; slug: string };

const MAX_EDITS = 64;

const refuse = (message: string) => new KodelError("INVALID_ARGUMENTS", message);

/** A new step's own fields, so that it reads as a pipeline at once. */
function stepOf(slug: string, kind: string): Record<string, unknown> {
  switch (kind) {
    case "command":
      return { slug, kind, command: "true" };
    case "human":
      return { slug, kind, prompt: "Look at the work. Approve to go on, or reject with a reason." };
    default:
      return { slug, kind, prompt: "Describe the work of this step." };
  }
}

/** The text with the edits applied, in order. Throws `INVALID_ARGUMENTS` for an edit that does not fit the text. */
export function editPipelineText(text: string, edits: PipelineEdit[]): string {
  if (edits.length > MAX_EDITS) throw refuse(`at most ${MAX_EDITS} edits at once`);
  const doc = parseDocument(text, { keepSourceTokens: false });
  if (doc.errors.length > 0) {
    throw refuse(`the text is not YAML a form can change: ${doc.errors[0]?.message ?? "invalid"}`);
  }
  if (!isMap(doc.contents)) throw refuse("the text is not a pipeline (a mapping)");
  const nodesOf = (): YAMLSeq => {
    const nodes = doc.get("nodes");
    if (!isSeq(nodes)) throw refuse("the pipeline has no list of nodes");
    return nodes;
  };
  const edgesOf = (): YAMLSeq => {
    let edges = doc.get("edges");
    if (edges === undefined) {
      doc.set("edges", doc.createNode([]));
      edges = doc.get("edges");
    }
    if (!isSeq(edges)) throw refuse("the edges of the pipeline are not a list");
    return edges;
  };
  const slugAt = (item: unknown): string | undefined =>
    isMap(item) ? (item.get("slug") as string | undefined) : undefined;
  const edgeField = (item: unknown, key: string): string | undefined =>
    isMap(item) ? (item.get(key) as string | undefined) : undefined;

  for (const edit of edits) {
    if (edit.op === "set") {
      if (edit.path.length === 0) throw refuse("set needs a path");
      if (edit.path[0] === "version") throw refuse("the version of the format is not changed here");
      if (edit.value === undefined) {
        doc.deleteIn(edit.path);
      } else {
        doc.setIn(edit.path, doc.createNode(edit.value));
      }
      continue;
    }
    const nodes = nodesOf();
    if (edit.op === "add_step") {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(edit.slug)) {
        throw refuse(
          `"${edit.slug}" cannot be a step's slug: lowercase letters, digits and dashes`,
        );
      }
      const at = nodes.items.findIndex((item) => slugAt(item) === edit.after);
      if (at < 0) throw refuse(`there is no step "${edit.after}"`);
      if (nodes.items.some((item) => slugAt(item) === edit.slug)) {
        throw refuse(`a step "${edit.slug}" is already there`);
      }
      nodes.items.splice(at + 1, 0, doc.createNode(stepOf(edit.slug, edit.kind)));
      const edges = edgesOf();
      // The ways on from `after` on its success (no `when`, or `passed`/`approved`) now go through the new step.
      const onward = edges.items.filter((item) => {
        if (edgeField(item, "from") !== edit.after) return false;
        const when = edgeField(item, "when");
        return when === undefined || when === "passed" || when === "approved";
      });
      for (const item of onward) {
        const target = edgeField(item, "to");
        (item as YAMLMap).set("to", edit.slug);
        if (target !== undefined) {
          const way = new YAMLMap();
          way.set("from", edit.slug);
          way.set("to", target);
          way.flow = (item as YAMLMap).flow;
          edges.items.push(way);
        }
      }
      if (onward.length === 0) {
        const way = new YAMLMap();
        way.set("from", edit.after);
        way.set("to", edit.slug);
        way.flow = true;
        edges.items.push(way);
      }
      continue;
    }
    // remove_step
    const at = nodes.items.findIndex((item) => slugAt(item) === edit.slug);
    if (at < 0) throw refuse(`there is no step "${edit.slug}"`);
    if (nodes.items.length === 1) throw refuse("a pipeline needs at least one step");
    nodes.items.splice(at, 1);
    const edges = doc.get("edges");
    if (!isSeq(edges)) continue;
    const onward = edges.items
      .filter((item) => edgeField(item, "from") === edit.slug)
      .map((item) => ({ to: edgeField(item, "to"), when: edgeField(item, "when") }));
    const next = onward.find(
      (e) => e.when === undefined || e.when === "passed" || e.when === "approved",
    )?.to;
    for (const item of edges.items) {
      if (
        edgeField(item, "to") === edit.slug &&
        edgeField(item, "from") !== edit.slug &&
        next !== undefined
      ) {
        (item as YAMLMap).set("to", next);
      }
    }
    edges.items = edges.items.filter(
      (item) => edgeField(item, "from") !== edit.slug && edgeField(item, "to") !== edit.slug,
    );
  }
  return doc.toString({ lineWidth: 0 });
}
