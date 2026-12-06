/**
 * A change of a pipeline's text made from a form (`docs/pipelines.md`, "The window"): a value set or removed at a path,
 * a step added after another or removed. Each is made in the text itself, at the places the YAML parser says the
 * values are, so that everything else (comments, blank lines, the alignment of the edges, the style of each value)
 * stays as the person wrote it, and the diff shows only what the form changed. A change the text does not allow that
 * way (a value inside a flow mapping that is not there yet, a path that does not exist) is made on the parsed document
 * instead, which keeps the comments but may lay out the rest anew. The engine reads the result as it reads a file.
 * Pure.
 */
import {
  type Document,
  isMap,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  parseDocument,
  stringify,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";
import { KodelError } from "./errors";

export type PipelineEdit =
  /** Set the value at `path` (`["nodes", 2, "prompt"]`); `value` absent removes the key. */
  | { op: "set"; path: (string | number)[]; value?: unknown }
  /** A new step after `after`: the ways on from `after` that the step's success took now go through it. */
  | { op: "add_step"; after: string; slug: string; kind: string }
  /** Remove a step and every way to or from it; a step that led to it now leads where it led. */
  | { op: "remove_step"; slug: string };

const MAX_EDITS = 64;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

const refuse = (message: string) => new KodelError("INVALID_ARGUMENTS", message);

/** A new step's own fields, so that it reads as a pipeline at once. */
function stepOf(slug: string, kind: string): [string, string][] {
  switch (kind) {
    case "command":
      return [
        ["slug", slug],
        ["kind", kind],
        ["command", "true"],
      ];
    case "human":
      return [
        ["slug", slug],
        ["kind", kind],
        ["prompt", "Look at the work. Approve to go on, or reject with a reason."],
      ];
    default:
      return [
        ["slug", slug],
        ["kind", kind],
        ["prompt", "Describe the work of this step."],
      ];
  }
}

/** The text with the edits applied, in order. Throws `INVALID_ARGUMENTS` for an edit that does not fit the text. */
export function editPipelineText(text: string, edits: PipelineEdit[]): string {
  if (edits.length > MAX_EDITS) throw refuse(`at most ${MAX_EDITS} edits at once`);
  let out = text;
  for (const edit of edits) out = applyOne(out, edit);
  return out;
}

// ── the text ─────────────────────────────────────────────────────────────────

interface Splice {
  from: number;
  to: number;
  text: string;
}

function splice(text: string, changes: Splice[]): string {
  let out = text;
  for (const c of [...changes].sort((a, b) => b.from - a.from)) {
    out = out.slice(0, c.from) + c.text + out.slice(c.to);
  }
  return out;
}

const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1;
const columnOf = (text: string, at: number) => at - lineStart(text, at);
/** The end of the line `at` is on, after its newline; `at` just after a newline is that end already. */
function endOfLine(text: string, at: number): number {
  if (at > 0 && text[at - 1] === "\n") return at;
  const nl = text.indexOf("\n", at);
  return nl < 0 ? text.length : nl + 1;
}

const range = (node: unknown): [number, number, number] | undefined => {
  const r = (node as { range?: [number, number, number] } | null | undefined)?.range;
  return r ?? undefined;
};

/** A value as YAML on one line: a scalar as the library writes it, a list or a mapping of scalars in flow style. */
function inline(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    return `{ ${Object.entries(value)
      .map(([k, v]) => `${k}: ${inline(v)}`)
      .join(", ")} }`;
  }
  return stringify(value, { lineWidth: 0 }).trimEnd();
}

/** A value as it follows `key: ` in a block mapping whose keys are at `indent`. */
function rendered(value: unknown, indent: number): string {
  if (typeof value === "string" && value.includes("\n")) {
    const pad = " ".repeat(indent + 2);
    const body = value.endsWith("\n") ? value.slice(0, -1) : value;
    const lines = body.split("\n").map((l) => (l === "" ? "" : pad + l));
    return `${value.endsWith("\n") ? "|" : "|-"}\n${lines.join("\n")}\n`;
  }
  return inline(value);
}

const keyOf = (pair: Pair): unknown => (isScalar(pair.key) ? pair.key.value : pair.key);

function pairOf(map: YAMLMap, key: string | number): Pair | undefined {
  return (map.items as Pair[]).find((p) => keyOf(p) === key);
}

function parsed(text: string): Document {
  const doc = parseDocument(text, { keepSourceTokens: true });
  if (doc.errors.length > 0) {
    throw refuse(`the text is not YAML a form can change: ${doc.errors[0]?.message ?? "invalid"}`);
  }
  if (!isMap(doc.contents)) throw refuse("the text is not a pipeline (a mapping)");
  return doc;
}

/** The change on the parsed document, its comments kept and the rest laid out anew: for what the text cannot take. */
function onDocument(doc: Document, path: (string | number)[], value: unknown): string {
  if (value === undefined) doc.deleteIn(path);
  else doc.setIn(path, doc.createNode(value));
  return doc.toString({ lineWidth: 0, flowCollectionPadding: true });
}

// ── the edits ────────────────────────────────────────────────────────────────

function applyOne(text: string, edit: PipelineEdit): string {
  const doc = parsed(text);
  if (edit.op === "set") return setValue(text, doc, edit.path, edit.value);
  const nodes = doc.get("nodes", true);
  if (!isSeq(nodes)) throw refuse("the pipeline has no list of nodes");
  const slugOf = (item: unknown): string | undefined =>
    isMap(item) ? (item.get("slug") as string | undefined) : undefined;
  const edges = doc.get("edges", true);
  const edgeItems = isSeq(edges) ? (edges.items as Node[]) : [];
  const field = (item: unknown, key: string): string | undefined =>
    isMap(item) ? (item.get(key) as string | undefined) : undefined;
  const onSuccess = (item: unknown) => {
    const when = field(item, "when");
    return when === undefined || when === "passed" || when === "approved";
  };
  /** The place of an edge's `to`, to put another step there. */
  const retarget = (item: Node, to: string): Splice => {
    const value = isMap(item) ? (pairOf(item, "to")?.value as Node | undefined) : undefined;
    const r = range(value);
    if (!r) throw refuse("an edge has no `to` the form can change; change it in YAML");
    return { from: r[0], to: r[1], text: inline(to) };
  };

  if (edit.op === "add_step") {
    if (!SLUG.test(edit.slug)) {
      throw refuse(`"${edit.slug}" cannot be a step's slug: lowercase letters, digits and dashes`);
    }
    const at = nodes.items.findIndex((item) => slugOf(item) === edit.after);
    if (at < 0) throw refuse(`there is no step "${edit.after}"`);
    if (nodes.items.some((item) => slugOf(item) === edit.slug)) {
      throw refuse(`a step "${edit.slug}" is already there`);
    }
    if (nodes.flow) throw refuse("the nodes are written as a flow list; add the step in YAML");
    const item = nodes.items[at];
    const r = range(item);
    if (!r) throw refuse("the step has no place in the text; add the step in YAML");
    const dash = " ".repeat(Math.max(0, columnOf(text, r[0]) - 2));
    const fields = stepOf(edit.slug, edit.kind);
    const block = fields
      .map(([k, v], i) => `${dash}${i === 0 ? "- " : "  "}${k}: ${inline(v)}\n`)
      .join("");
    const after = endOfLine(text, r[2]);
    const spaced = text.slice(after).startsWith("\n") || text.slice(after).startsWith("\r\n");
    const changes: Splice[] = [{ from: after, to: after, text: spaced ? `\n${block}` : block }];
    // The ways on from `after` on its success now go through the new step.
    const onward = edgeItems.filter((e) => field(e, "from") === edit.after && onSuccess(e));
    const added = onward
      .map((e) => field(e, "to"))
      .filter((to): to is string => to !== undefined)
      .map((to) => ({ from: edit.slug, to }));
    for (const e of onward) changes.push(retarget(e, edit.slug));
    if (onward.length === 0) added.push({ from: edit.after, to: edit.slug });
    changes.push(...appendEdges(text, doc, edgeItems, added));
    return splice(text, changes);
  }

  // remove_step
  const at = nodes.items.findIndex((item) => slugOf(item) === edit.slug);
  if (at < 0) throw refuse(`there is no step "${edit.slug}"`);
  if (nodes.items.length === 1) throw refuse("a pipeline needs at least one step");
  if (nodes.flow) throw refuse("the nodes are written as a flow list; remove the step in YAML");
  const changes: Splice[] = [removeItem(text, nodes.items[at])];
  const next = edgeItems.find((e) => field(e, "from") === edit.slug && onSuccess(e));
  const nextTo = next === undefined ? undefined : field(next, "to");
  for (const e of edgeItems) {
    const from = field(e, "from");
    const to = field(e, "to");
    if (from === edit.slug || (to === edit.slug && nextTo === undefined)) {
      changes.push(removeItem(text, e));
    } else if (to === edit.slug && nextTo !== undefined) {
      changes.push(retarget(e, nextTo));
    }
  }
  return splice(text, changes);
}

/** The lines of a list item, and one blank line after it when the items are spaced out. */
function removeItem(text: string, item: unknown): Splice {
  const r = range(item);
  if (!r) throw refuse("a part of the pipeline has no place in the text; change it in YAML");
  const from = lineStart(text, r[0]);
  let to = endOfLine(text, r[2]);
  const blankBefore = from >= 2 && text[from - 1] === "\n" && text[from - 2] === "\n";
  if (blankBefore && text[to] === "\n") to += 1;
  return { from, to, text: "" };
}

/** New edges at the end of the list, in the style of the last one; a list of edges when there is none. */
function appendEdges(
  text: string,
  doc: Document,
  items: Node[],
  edges: { from: string; to: string }[],
): Splice[] {
  if (edges.length === 0) return [];
  const last = items.at(-1);
  const r = range(last);
  if (last === undefined || r === undefined) {
    const lines = edges.map((e) => `  - { from: ${e.from}, to: ${e.to} }\n`).join("");
    const end = text.endsWith("\n") ? text.length : text.length;
    const head = doc.has("edges") ? "" : `${text.endsWith("\n") ? "" : "\n"}\nedges:\n`;
    if (doc.has("edges")) {
      throw refuse(
        "the edges of the pipeline are not a list the form can add to; add the way in YAML",
      );
    }
    return [{ from: end, to: end, text: head + lines }];
  }
  const dash = " ".repeat(Math.max(0, columnOf(text, r[0]) - 2));
  const flow = isMap(last) && last.flow;
  // A flow edge is aligned like the one before it: the same width up to `to:`.
  const lastText = text.slice(r[0], r[1]);
  const toAt = lastText.indexOf("to:");
  const lines = edges
    .map((e) => {
      if (!flow) return `${dash}- from: ${e.from}\n${dash}  to: ${e.to}\n`;
      const start = `{ from: ${e.from},`;
      const pad = toAt > start.length ? " ".repeat(toAt - start.length) : " ";
      return `${dash}- ${start}${pad}to: ${e.to} }\n`;
    })
    .join("");
  const at = endOfLine(text, r[2]);
  return [{ from: at, to: at, text: lines }];
}

function setValue(text: string, doc: Document, path: (string | number)[], value: unknown): string {
  if (path.length === 0) throw refuse("set needs a path");
  if (path[0] === "version") throw refuse("the version of the format is not changed here");
  const key = path[path.length - 1] as string | number;
  const parent = doc.getIn(path.slice(0, -1), true);
  if (isSeq(parent) && typeof key === "number") {
    const item = (parent as YAMLSeq).items[key];
    const r = range(item);
    if (value !== undefined && r && isScalar(item)) {
      return splice(text, [{ from: r[0], to: r[1], text: inline(value) }]);
    }
    return onDocument(doc, path, value);
  }
  if (!isMap(parent)) return onDocument(doc, path, value);
  const map = parent as YAMLMap;
  const pair = pairOf(map, key);
  if (value === undefined) {
    if (pair === undefined) return text;
    if (map.flow) return onDocument(doc, path, value);
    const keyRange = range(pair.key);
    const end = range(pair.value)?.[2] ?? keyRange?.[2];
    if (!keyRange || end === undefined) return onDocument(doc, path, value);
    const from = lineStart(text, keyRange[0]);
    // The key may share its line with the dash of a list item: then only the key goes.
    const before = text.slice(from, keyRange[0]);
    if (before.trim() !== "") return onDocument(doc, path, value);
    return splice(text, [{ from, to: endOfLine(text, end), text: "" }]);
  }
  if (pair !== undefined && pair.value !== null && pair.value !== undefined) {
    const r = range(pair.value);
    const keyRange = range(pair.key);
    if (!r || !keyRange) return onDocument(doc, path, value);
    if (map.flow && typeof value === "string" && value.includes("\n"))
      return onDocument(doc, path, value);
    const indent = columnOf(text, keyRange[0]);
    let next = map.flow ? inline(value) : rendered(value, indent);
    // A block scalar runs to the end of its last line: what replaces it does too, and a line value ends there.
    const old = text.slice(r[0], r[1]);
    if (old.endsWith("\n") && !next.endsWith("\n")) next += "\n";
    if (!old.endsWith("\n") && next.endsWith("\n")) {
      const end = endOfLine(text, r[1]);
      return splice(text, [{ from: r[0], to: end, text: next }]);
    }
    return splice(text, [{ from: r[0], to: r[1], text: next }]);
  }
  if (map.flow || map.items.length === 0) return onDocument(doc, path, value);
  const first = range((map.items[0] as Pair).key);
  const lastPair = map.items[map.items.length - 1] as Pair;
  const end = range(lastPair.value)?.[2] ?? range(lastPair.key)?.[2];
  if (!first || end === undefined) return onDocument(doc, path, value);
  const indent = columnOf(text, first[0]);
  const at = endOfLine(text, end);
  let line = `${" ".repeat(indent)}${key}: ${rendered(value, indent)}`;
  if (!line.endsWith("\n")) line += "\n";
  return splice(text, [{ from: at, to: at, text: line }]);
}
