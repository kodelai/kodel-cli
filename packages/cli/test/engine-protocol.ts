/**
 * The protocol of an engine as its recordings show it: every kind of message it wrote, one short signature each
 * (claude: `type:subtype`, and the kinds of blocks and stream events; codex: the JSON-RPC method, with the kind of
 * item; opencode: the event's type, with the kind of part). Kept per version (`protocol.txt`), so what a new version
 * sends that the one before did not stands out, whatever kodel's reader does with it.
 */

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const word = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const join = (...parts: (string | undefined)[]): string =>
  parts.filter((p): p is string => p !== undefined).join(":");

const blockTypes = (message: unknown): string[] => {
  const content = isObject(message) ? message.content : undefined;
  return Array.isArray(content)
    ? content.flatMap((b) => (isObject(b) && word(b.type) ? [word(b.type) as string] : []))
    : [];
};

const SIGNATURES: Readonly<Record<string, (line: Json) => string[]>> = {
  claude: (line) => {
    const type = word(line.type);
    if (type === "assistant" || type === "user") {
      const blocks = blockTypes(line.message);
      return blocks.length > 0 ? blocks.map((b) => join(type, b)) : [join(type, "text")];
    }
    if (type === "stream_event" && isObject(line.event)) {
      const event = line.event;
      const inner = isObject(event.delta) ? word(event.delta.type) : undefined;
      const block = isObject(event.content_block) ? word(event.content_block.type) : undefined;
      return [join(type, word(event.type), inner ?? block)];
    }
    return [join(type, word(line.subtype))];
  },
  codex: (line) => {
    const method = word(line.method);
    if (method === undefined) return [line.error !== undefined ? "response:error" : "response"];
    const params = isObject(line.params) ? line.params : undefined;
    const item = params && isObject(params.item) ? word(params.item.type) : undefined;
    return [join(line.id !== undefined ? "request" : undefined, method, item)];
  },
  opencode: (line) => {
    const properties = isObject(line.properties) ? line.properties : undefined;
    const part = properties && isObject(properties.part) ? word(properties.part.type) : undefined;
    return [join(word(line.type) ?? "(no type)", part)];
  },
};

/** The signatures of what the engine wrote in one recording; kodel's own lines are left out. */
export function protocolOf(engine: string, text: string): Set<string> {
  const of = SIGNATURES[engine];
  if (of === undefined) throw new Error(`no signatures for the engine ${engine}`);
  const out = new Set<string>();
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      out.add("(not JSON)");
      continue;
    }
    if (!isObject(line)) {
      out.add("(not an object)");
      continue;
    }
    if ("kodel_sent" in line) continue;
    for (const s of of(line)) out.add(s);
  }
  return out;
}

/** The text of a version's protocol: one signature a line, sorted. */
export const protocolText = (signatures: Iterable<string>): string =>
  `${[...signatures].sort().join("\n")}\n`;

/** Version folders (`v1.2.3`) in the order of their numbers. */
export function byVersion(a: string, b: string): number {
  const pa = a.slice(1).split(/[.-]/).map(Number);
  const pb = b.slice(1).split(/[.-]/).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (Number.isNaN(d)) return a.localeCompare(b);
    if (d !== 0) return d;
  }
  return 0;
}
