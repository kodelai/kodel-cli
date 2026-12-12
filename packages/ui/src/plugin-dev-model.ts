/**
 * The Plugins window (TASK-YX58, `docs/plugins.md`, "Developing a plugin on the node"): the words and the choices of
 * its cards, from the node's answers. Pure, so a test reads it without a browser.
 */
import type { DevPluginCheckView, DevPluginView, NodeConnectorView } from "@kodel-ai/node-client";

export type PluginTone = "done" | "wait" | "off";

const PLUGIN_ID = /^[a-z][a-z0-9-]{1,30}$/;

/** Whether `id` can name a plugin of the node. */
export const pluginIdOk = (id: string): boolean => PLUGIN_ID.test(id) && id !== "kodel";

/** A plugin of the list in a few words, with its tone: what a person scans the list for. */
export function devPluginBadge(p: DevPluginView): { tone: PluginTone; text: string } {
  if (p.changed === null) return { tone: "wait", text: "Needs attention" };
  if (p.last === undefined) return { tone: "off", text: "No version yet" };
  if (p.changed > 0) return { tone: "wait", text: `Changed since v${p.last}` };
  return { tone: "done", text: `v${p.last}` };
}

/** The mark the node ends a diff with when it cut a long one short. */
const DIFF_CUT = "\n… (cut)\n";

/** The heading of the version card's diff: it says "in full" only of a diff the node did not cut. */
export function diffLabel(diff: string): string {
  return diff.endsWith(DIFF_CUT)
    ? "The changes, cut short: the rest is in the folder"
    : "The changes in full";
}

/** What the version card says of the folder against the last version. */
export function checkHeadline(c: DevPluginCheckView): string {
  if (c.changes.length === 0) {
    return c.last === undefined ? "The folder is empty" : `Nothing changed since v${c.last}`;
  }
  const files = `${c.changes.length} ${c.changes.length === 1 ? "file" : "files"}`;
  return c.last === undefined
    ? `v${c.next} is ready to accept: ${files}`
    : `v${c.next} is ready to accept: ${files} changed since v${c.last}`;
}

export const changeWord = (status: "A" | "M" | "D"): string =>
  status === "A" ? "Added" : status === "D" ? "Removed" : "Changed";

/** What the plugin may do once a version of it runs, in the person's words; an empty list is said too. */
export function abilityLines(c: DevPluginCheckView): { label: string; value: string }[] {
  const s = c.summary;
  const list = (items: readonly string[] | undefined, none: string) =>
    items !== undefined && items.length > 0 ? items.join(", ") : none;
  const lines = [
    { label: "Tools", value: list(c.tools, "none") },
    { label: "Reads", value: list(s.reads, "no variables") },
    { label: "Goes to", value: list(s.talks_to, "no address on the network") },
  ];
  if (s.credentials.length > 0)
    lines.push({ label: "Signs in with", value: s.credentials.join(", ") });
  if (s.capabilities !== undefined && s.capabilities.length > 0) {
    lines.push({ label: "As a tracker", value: s.capabilities.join(", ") });
  }
  if (s.code_hosts !== undefined && s.code_hosts.length > 0) {
    lines.push({ label: "Code host of", value: s.code_hosts.join(", ") });
  }
  return lines;
}

/** The version a plugin's connector of the catalog runs, from its `plugin:<id>@v<N>`; absent for another source. */
export function connectorVersion(c: NodeConnectorView, plugin: string): number | undefined {
  if (c.entry.transport.kind !== "plugin") return undefined;
  const m = /^plugin:([a-z][a-z0-9-]{1,30})@v([1-9][0-9]{0,5})$/.exec(c.entry.transport.from);
  return m?.[1] === plugin && m[2] !== undefined ? Number(m[2]) : undefined;
}

/**
 * What the window offers for a version of a plugin of tools as a connector of the catalog (its id is the plugin's):
 * add it, move the connector to this version, nothing (it already runs it), or nothing because the id is another
 * connector's. A plugin with no tools is no connector.
 */
export type ConnectorOffer =
  | { kind: "add" }
  | { kind: "move"; from: number }
  | { kind: "current" }
  | { kind: "taken" }
  | { kind: "none" };

export function connectorOffer(
  connectors: readonly NodeConnectorView[] | undefined,
  plugin: string,
  version: number,
  hasTools: boolean,
): ConnectorOffer {
  if (!hasTools || connectors === undefined) return { kind: "none" };
  const c = connectors.find((x) => x.id === plugin);
  if (c === undefined) return { kind: "add" };
  const runs = connectorVersion(c, plugin);
  if (runs === undefined) return { kind: "taken" };
  return runs === version ? { kind: "current" } : { kind: "move", from: runs };
}

/**
 * An id to start from, out of the person's words: the first latin words, joined by `-`; a plugin's own id is kept
 * apart from those the node has. The person may change it before the start.
 */
export function suggestPluginId(idea: string, taken: readonly string[]): string {
  const words = idea
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w.length > 1 && !STOP.has(w));
  let base = "";
  for (const w of words) {
    const next = base === "" ? w : `${base}-${w}`;
    if (next.length > 24) break;
    base = next;
    if (base.split("-").length >= 3) break;
  }
  base = base.replace(/^[^a-z]+/, "");
  if (!pluginIdOk(base)) base = "my-tools";
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}-${n}`;
    if (!taken.includes(id)) return id;
  }
}

const STOP = new Set([
  "a",
  "an",
  "the",
  "to",
  "of",
  "for",
  "and",
  "or",
  "in",
  "on",
  "my",
  "me",
  "that",
  "which",
  "with",
  "from",
  "tool",
  "tools",
  "plugin",
  "make",
  "write",
  "create",
  "add",
  "please",
  "our",
  "we",
  "us",
  "your",
  "this",
  "as",
  "into",
  "by",
  "is",
  "be",
]);

/** What a new plugin is for: the known kinds first, each with the line that tells the agent so. */
export type PluginKind = "tools" | "tracker" | "code-host";

export const PLUGIN_KINDS: { id: PluginKind; label: string; note: string }[] = [
  { id: "tools", label: "Tools for agents", note: "Agents call them in a step, like a connector." },
  { id: "tracker", label: "Task tracker", note: "Tasks from another tracker, as a task source." },
  {
    id: "code-host",
    label: "Code host",
    note: "Where branches are pushed and pull requests opened.",
  },
];

const KIND_LINE: Record<PluginKind, string> = {
  tools: "A plugin of tools for agents.",
  tracker: "A plugin that serves tasks from a tracker (the tasks surface).",
  "code-host": "A plugin that serves a code host (the code_host surface).",
};

/** The first message of the conversation that develops a new plugin: its kind, then the person's words. */
export const firstMessage = (kind: PluginKind, idea: string, why?: string): string =>
  `${KIND_LINE[kind]}\n\n${idea.trim()}${
    why === undefined || why.trim() === "" ? "" : `\n\nWhy an agent proposed it: ${why.trim()}`
  }`;

/** Who proposed a plugin, in a few words: the manager, or the agent of a run, and for which project. */
export function proposedBy(p: {
  project?: string;
  by: { role: "manager" | "worker"; run?: string };
  proposed_at: string;
}): string {
  const who =
    p.by.role === "manager"
      ? "The manager"
      : p.by.run === undefined
        ? "An agent"
        : `The agent of ${p.by.run}`;
  return `${who} proposed it${p.project === undefined ? "" : ` for ${p.project}`} · ${p.proposed_at.slice(0, 10)}`;
}

export const kindLabel = (kind: PluginKind): string =>
  PLUGIN_KINDS.find((k) => k.id === kind)?.label ?? kind;
