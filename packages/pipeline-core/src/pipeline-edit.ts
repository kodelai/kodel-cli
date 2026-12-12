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
  | { op: "remove_step"; slug: string }
  /**
   * A copy of a step right after it, under `as` or the first free `<slug>-copy`, `<slug>-copy-2`, ...: its lines as
   * they are written, comments included, and the ways on from it go through the copy, as for `add_step`.
   */
  | { op: "duplicate_step"; slug: string; as?: string };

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

/**
 * A value as YAML on one line: a scalar as the library writes it, a list or a mapping of scalars in flow style. What
 * the library writes on more than one line, or with a character a flow collection reads as its own (`a,b`), is
 * written as a JSON string, which YAML reads the same in a block and in a flow.
 */
function inline(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    return `{ ${Object.entries(value)
      .map(([k, v]) => `${keyText(k)}: ${inline(v)}`)
      .join(", ")} }`;
  }
  const text = stringify(value, { lineWidth: 0 }).trimEnd();
  return typeof value === "string" && /[\n,[\]{}]/.test(text) ? JSON.stringify(value) : text;
}

/** A key of a mapping as YAML: a key the library would quote, or one with a line break, is a JSON string. */
function keyText(key: string | number): string {
  if (typeof key === "number") return String(key);
  return inline(key);
}

/** A value as it follows `key: ` in a block mapping whose keys are at `indent`. */
function rendered(value: unknown, indent: number): string {
  if (typeof value === "string" && value.includes("\n")) {
    const pad = " ".repeat(indent + 2);
    const ends = /\n*$/.exec(value)?.[0].length ?? 0;
    // Strip no final line break, clip one, keep more.
    const chomp = ends === 0 ? "-" : ends === 1 ? "" : "+";
    const body = value.slice(0, value.length - ends);
    const lines = body.split("\n").map((l) => (l === "" ? "" : pad + l));
    // A first line that starts with a space would be read as the indentation of the block: say it instead.
    const first = lines.find((l) => l !== "");
    const indicator = first !== undefined && first[pad.length] === " " ? "2" : "";
    return `|${indicator}${chomp}\n${lines.join("\n")}\n${"\n".repeat(Math.max(0, ends - 1))}`;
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

  if (edit.op === "add_step" || edit.op === "duplicate_step") {
    const after = edit.op === "add_step" ? edit.after : edit.slug;
    const at = nodes.items.findIndex((item) => slugOf(item) === after);
    if (at < 0) throw refuse(`there is no step "${after}"`);
    const taken = new Set(nodes.items.map(slugOf));
    const slug =
      edit.op === "add_step" ? edit.slug : (edit.as ?? freeSlug(`${edit.slug}-copy`, taken));
    if (!SLUG.test(slug)) {
      throw refuse(`"${slug}" cannot be a step's slug: lowercase letters, digits and dashes`);
    }
    if (taken.has(slug)) throw refuse(`a step "${slug}" is already there`);
    if (nodes.flow) throw refuse("the nodes are written as a flow list; add the step in YAML");
    const item = nodes.items[at];
    const r = range(item);
    if (!r) throw refuse("the step has no place in the text; add the step in YAML");
    const block =
      edit.op === "add_step" ? newStep(text, r, slug, edit.kind) : copiedStep(text, item, r, slug);
    const end = endOfLine(text, r[2]);
    const spaced = text.slice(end).startsWith("\n") || text.slice(end).startsWith("\r\n");
    const changes: Splice[] = [{ from: end, to: end, text: spaced ? `\n${block}` : block }];
    // The ways on from `after` on its success now go through the new step.
    const onward = edgeItems.filter((e) => field(e, "from") === after && onSuccess(e));
    const added: { from: string; to: string; when?: string }[] = onward
      .map((e) => field(e, "to"))
      .filter((to): to is string => to !== undefined)
      .map((to) => ({ from: slug, to }));
    for (const e of onward) changes.push(retarget(e, slug));
    if (onward.length === 0) added.push({ from: after, to: slug });
    // A copy goes where its original goes on every other outcome (a failure, a rejection).
    if (edit.op === "duplicate_step") {
      for (const e of edgeItems) {
        const to = field(e, "to");
        const when = field(e, "when");
        if (field(e, "from") === after && !onSuccess(e) && to !== undefined && when !== undefined) {
          added.push({ from: slug, to, when });
        }
      }
    }
    changes.push(...appendEdges(text, doc, edgeItems, added));
    const out = splice(text, changes);
    if (edit.op === "duplicate_step") checkCopy(out, item, slug);
    return out;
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

/** The first of `base`, `base-2`, `base-3`, ... that no step has. */
function freeSlug(base: string, taken: Set<string | undefined>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** A new step's lines, at the indentation of the step at `r`. */
function newStep(text: string, r: [number, number, number], slug: string, kind: string): string {
  const dash = " ".repeat(Math.max(0, columnOf(text, r[0]) - 2));
  return stepOf(slug, kind)
    .map(([k, v], i) => `${dash}${i === 0 ? "- " : "  "}${k}: ${inline(v)}\n`)
    .join("");
}

/** The lines of the step at `r` as they are written, its slug changed. */
function copiedStep(
  text: string,
  item: unknown,
  r: [number, number, number],
  slug: string,
): string {
  const from = lineStart(text, r[0]);
  const to = endOfLine(text, r[2]);
  const value = isMap(item) ? (pairOf(item, "slug")?.value as Node | undefined) : undefined;
  const v = range(value);
  if (!v || v[0] < from || v[1] > to)
    throw refuse("the step's slug has no place in the text; copy it in YAML");
  let lines = text.slice(from, v[0]) + inline(slug) + text.slice(v[1], to);
  if (!lines.endsWith("\n")) lines += "\n";
  return lines;
}

/** The copy must read as the step it was made from, with only its slug changed. */
function checkCopy(out: string, item: unknown, slug: string): void {
  const doc = parseDocument(out);
  const nodes = doc.errors.length === 0 ? (doc.toJS() as { nodes?: unknown }).nodes : undefined;
  const original = isMap(item) ? (item.toJSON() as Record<string, unknown>) : undefined;
  const copy = Array.isArray(nodes)
    ? nodes.find((n) => (n as { slug?: unknown } | null)?.slug === slug)
    : undefined;
  if (original === undefined || !sameValue(copy, { ...original, slug })) {
    throw refuse("the step cannot be copied in the text as it is written; copy it in YAML");
  }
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
  edges: { from: string; to: string; when?: string }[],
): Splice[] {
  if (edges.length === 0) return [];
  const last = items.at(-1);
  const r = range(last);
  if (last === undefined || r === undefined) {
    const lines = edges
      .map((e) => `  - { from: ${e.from}, to: ${e.to}${e.when ? `, when: ${e.when}` : ""} }\n`)
      .join("");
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
      if (!flow) {
        const when = e.when ? `${dash}  when: ${e.when}\n` : "";
        return `${dash}- from: ${e.from}\n${dash}  to: ${e.to}\n${when}`;
      }
      const start = `{ from: ${e.from},`;
      const pad = toAt > start.length ? " ".repeat(toAt - start.length) : " ";
      return `${dash}- ${start}${pad}to: ${e.to}${e.when ? `, when: ${e.when}` : ""} }\n`;
    })
    .join("");
  const at = endOfLine(text, r[2]);
  return [{ from: at, to: at, text: lines }];
}

/**
 * The text with the value set, checked: it must read as the document with only that change made. A change made in
 * the text that reads otherwise (a key or a value the text took as syntax) is made on the parsed document instead,
 * and one that does not read right even then is refused.
 */
function setValue(text: string, doc: Document, path: (string | number)[], value: unknown): string {
  if (path.length === 0) throw refuse("set needs a path");
  if (path[0] === "version") throw refuse("the version of the format is not changed here");
  const expected = parsed(text);
  try {
    if (value === undefined) expected.deleteIn(path);
    else expected.setIn(path, expected.createNode(value));
  } catch (error) {
    throw refuse(`there is no place for a value at ${path.join(".")}: ${(error as Error).message}`);
  }
  const want = expected.toJS();
  const out = setInText(text, doc, path, value);
  if (readsAs(out, want)) return out;
  const anew = expected.toString({ lineWidth: 0, flowCollectionPadding: true });
  if (readsAs(anew, want)) return anew;
  throw refuse("the value cannot be written at that place; change it in YAML");
}

function readsAs(text: string, want: unknown): boolean {
  const doc = parseDocument(text);
  return doc.errors.length === 0 && sameValue(doc.toJS(), want);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => sameValue(item, b[i]))
    );
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return (
    ak.length === bk.length &&
    ak.every(
      (k) =>
        Object.hasOwn(b, k) &&
        sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}

function setInText(text: string, doc: Document, path: (string | number)[], value: unknown): string {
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
  let line = `${" ".repeat(indent)}${keyText(key)}: ${rendered(value, indent)}`;
  if (!line.endsWith("\n")) line += "\n";
  return splice(text, [{ from: at, to: at, text: line }]);
}
