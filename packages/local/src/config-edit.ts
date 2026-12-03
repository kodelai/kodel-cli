/**
 * The one edit the node makes in a config a person wrote (`docs/daemon.md`, "Settings of a project"):
 * the value of `tasks.enabled`, changed in place, byte for byte, and checked before it is written.
 *
 * The document is never written back by a YAML library: that would drop comments, change quoting and
 * line endings, and the config parser requires `storage` and `project_id` in the form the person
 * wrote. The library only says where the nodes are; the text is cut with string offsets (UTF-16, as
 * the library counts them, never bytes). A shape that cannot be edited that way is refused, and every
 * edit is checked by parsing the text before and after: nothing but `tasks.enabled` may differ.
 */
import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  type Node,
  type Pair,
  Parser,
  parse,
  parseDocument,
  visit,
  type YAMLMap,
} from "yaml";
import { type ProjectConfig, parseConfigText } from "./config";

export type TasksEdit =
  | {
      ok: true;
      /** The new file; the same object when nothing changed. */
      bytes: Uint8Array;
      changed: boolean;
      /** The new config as the config parser reads it. */
      config: ProjectConfig;
    }
  | { ok: false; reason: string };

export type TasksEditCheck = { ok: true; config: ProjectConfig } | { ok: false; reason: string };

const BOM = "﻿";

const REASONS = {
  utf8: "the config is not valid UTF-8",
  invalid: "the config does not load; a kodel command in the project names the problem",
  documents:
    "the config has a document marker (---, ...) or a %YAML directive, or more than one document",
  yaml: "the config is not YAML that kodel can edit (a key twice, or a syntax error)",
  root: "the top level of the config is not a block of keys (key: value on lines of their own)",
  key: "a key of the config is written in a form kodel cannot edit (quoted, tagged, or with a space before the colon)",
  tasksShape: "tasks in the config is not a block of keys",
  anchors: "tasks in the config uses a YAML anchor or alias",
  noEnabled: "tasks in the config is written on one line without enabled",
  enabledShape: "tasks.enabled in the config is not a plain true or false",
  layout: "the keys under tasks are laid out in a way kodel cannot add a line to",
  differs: "the edit would change more of the config than tasks.enabled",
  notSet: "the edited config does not read tasks.enabled as asked",
} as const;

const refuse = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** Sets `tasks.enabled` in the text of a `.kodel/config.yaml` (strict UTF-8 in, the same encoding out). */
export function editTasksEnabled(bytes: Uint8Array, on: boolean): TasksEdit {
  let text: string;
  try {
    // `ignoreBOM` keeps a BOM in the text, so it is written back as it was.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refuse(REASONS.utf8);
  }
  const bom = text.startsWith(BOM) ? BOM : "";
  const body = text.slice(bom.length);
  if (!oneBareDocument(body)) return refuse(REASONS.documents);
  let before: ProjectConfig;
  try {
    before = parseConfigText(text);
  } catch {
    return refuse(REASONS.invalid);
  }
  const edited = editBody(body, on);
  if ("reason" in edited) return refuse(edited.reason);
  if (edited.body === undefined) return { ok: true, bytes, changed: false, config: before };
  const after = bom + edited.body;
  const check = verifyTasksEdit(text, after, on);
  if (!check.ok) return check;
  return { ok: true, bytes: new TextEncoder().encode(after), changed: true, config: check.config };
}

/**
 * The check every edit passes before it is written: both texts parse, they are equal as data once
 * `tasks.enabled` is taken out of both, both read as configs that are equal but for it, and the new one
 * has the value asked for. An anchor shared with another block, or a cut in the wrong place, fails it.
 */
export function verifyTasksEdit(before: string, after: string, on: boolean): TasksEditCheck {
  let oldData: unknown;
  let newData: unknown;
  let oldConfig: ProjectConfig;
  let newConfig: ProjectConfig;
  try {
    oldData = parse(before);
    newData = parse(after);
    oldConfig = parseConfigText(before);
    newConfig = parseConfigText(after);
  } catch {
    return refuse(REASONS.differs);
  }
  if (!sameData(withoutTasksEnabled(oldData), withoutTasksEnabled(newData))) {
    return refuse(REASONS.differs);
  }
  if (newConfig.tasks.enabled !== on) return refuse(REASONS.notSet);
  const mask = (config: ProjectConfig) => ({ ...config, tasks: { ...config.tasks, enabled: on } });
  if (!sameData(mask(oldConfig), mask(newConfig))) return refuse(REASONS.differs);
  return { ok: true, config: newConfig };
}

/** The new text (without the BOM), `undefined` when the value is already the one asked for. */
function editBody(body: string, on: boolean): { body: string | undefined } | { reason: string } {
  const value = on ? "true" : "false";
  const doc = parseDocument(body);
  if (doc.errors.length > 0) return { reason: REASONS.yaml };
  const eol = lineEnding(body);
  const root = doc.contents;
  if (root === null || root === undefined)
    return { body: on ? append(body, eol, value) : undefined };
  if (!isMap(root) || root.flow === true) return { reason: REASONS.root };
  const tasksPair = findKey(root, "tasks", body);
  if (tasksPair === "odd") return { reason: REASONS.key };
  if (tasksPair === undefined) return { body: on ? append(body, eol, value) : undefined };
  const tasks = tasksPair.value;
  if (isAlias(tasks) || (isNode(tasks) && hasAnchorOrAlias(tasks)))
    return { reason: REASONS.anchors };
  if (!isMap(tasks)) return { reason: REASONS.tasksShape };
  const enabledPair = findKey(tasks, "enabled", body);
  if (enabledPair === "odd") return { reason: REASONS.key };
  if (enabledPair === undefined) {
    // Absent is off: asking for off changes nothing.
    if (!on) return { body: undefined };
    if (tasks.flow === true) return { reason: REASONS.noEnabled };
    return insertEnabled(body, tasks, eol, value);
  }
  const current = enabledPair.value;
  if (!isScalar(current) || current.type !== "PLAIN" || typeof current.value !== "boolean") {
    return { reason: REASONS.enabledShape };
  }
  if (current.value === on) return { body: undefined };
  const [start, end] = rangeOf(current);
  return { body: body.slice(0, start) + value + body.slice(end) };
}

/** Exactly one document with no `---`, `...` or directive: a marker would make the cuts ambiguous. */
function oneBareDocument(body: string): boolean {
  let documents = 0;
  for (const token of new Parser().parse(body)) {
    if (token.type === "directive" || token.type === "doc-end") return false;
    if (token.type === "document") {
      documents += 1;
      if (token.start.some((part) => part.type === "doc-start")) return false;
    }
  }
  return documents <= 1;
}

/**
 * The pair of a key of `map` spelled `name`, `undefined` when there is none, `"odd"` when a key is not
 * a plain scalar written as itself and followed by its colon (a quoted, tagged or complex key could
 * be the one asked for, or hide it).
 */
function findKey(map: YAMLMap, name: string, body: string): Pair | undefined | "odd" {
  let found: Pair | undefined;
  for (const pair of map.items) {
    const key = pair.key;
    if (!isScalar(key)) return "odd";
    if (key.value !== name && body.slice(...rangeOf(key)) !== name) continue;
    const [start, end] = rangeOf(key);
    if (
      key.type !== "PLAIN" ||
      key.tag !== undefined ||
      key.anchor !== undefined ||
      body.slice(start, end) !== name ||
      body[end] !== ":"
    ) {
      return "odd";
    }
    found = pair;
  }
  return found;
}

function hasAnchorOrAlias(node: Node): boolean {
  let seen = node.anchor !== undefined;
  visit(node, {
    Alias: () => {
      seen = true;
      return visit.BREAK;
    },
    Node: (_key, child) => {
      if (child.anchor !== undefined) {
        seen = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  return seen;
}

/** One `enabled` line after the last key of a block `tasks`, at the indent of its keys. */
function insertEnabled(
  body: string,
  tasks: YAMLMap,
  eol: string,
  value: string,
): { body: string } | { reason: string } {
  const first = tasks.items[0];
  const last = tasks.items[tasks.items.length - 1];
  if (first === undefined || last === undefined || !isNode(first.key) || !isNode(last.key)) {
    return { reason: REASONS.layout };
  }
  const keyStart = rangeOf(first.key)[0];
  const lineStart = body.lastIndexOf("\n", keyStart - 1) + 1;
  const indent = body.slice(lineStart, keyStart);
  if (indent.length === 0 || !/^ +$/.test(indent)) return { reason: REASONS.layout };
  let end = rangeOf(last.key)[1];
  if (isNode(last.value)) end = Math.max(end, rangeOf(last.value)[1]);
  const line = `${indent}enabled: ${value}`;
  if (end > 0 && body[end - 1] === "\n")
    return { body: body.slice(0, end) + line + eol + body.slice(end) };
  const next = body.indexOf("\n", end);
  if (next === -1) return { body: body + eol + line };
  return { body: body.slice(0, next + 1) + line + eol + body.slice(next + 1) };
}

/** A `tasks` block at the end of the file, after a line break the file may lack. */
function append(body: string, eol: string, value: string): string {
  const gap = body.length === 0 || body.endsWith("\n") ? "" : eol;
  return `${body}${gap}tasks:${eol}  enabled: ${value}${eol}`;
}

function lineEnding(body: string): string {
  const first = body.indexOf("\n");
  return first > 0 && body[first - 1] === "\r" ? "\r\n" : "\n";
}

function rangeOf(node: Node): [number, number] {
  const range = node.range;
  if (range === undefined || range === null) return [0, 0];
  return [range[0], range[1]];
}

function withoutTasksEnabled(data: unknown): unknown {
  // An empty or comment-only file is the empty config, as the loader reads it.
  if (data === null || data === undefined) return {};
  if (!isPlainObject(data)) return data;
  const tasks = data.tasks;
  if (!isPlainObject(tasks)) return data;
  const { enabled: _enabled, ...rest } = tasks;
  const { tasks: _tasks, ...others } = data;
  return Object.keys(rest).length === 0 ? others : { ...others, tasks: rest };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => sameData(item, b[i]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && sameData(a[key], b[key]));
}
