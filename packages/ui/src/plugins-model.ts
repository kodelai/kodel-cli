/**
 * What the plugins section of a project's settings works out without drawing (TASK-PC62): the lines a person reads
 * before trusting a plugin, and the options typed by the manifest's schema.
 */
import type {
  PluginDoctorEntryView,
  PluginDoctorView,
  PluginOptionsSchema,
  PluginSummaryView,
  PluginView,
  SourceAutostart,
  TaskSourcePolicy,
} from "@kodel-ai/node-client";

/** Which tasks of a source the node starts on its own, in a few words. */
export function autostartWords(a: SourceAutostart): string {
  if (a === "off") return "none: you start its tasks";
  if (a === "all") return "every task";
  const labels = a.labels.join(a.match === "all" ? " and " : " or ");
  return `tasks labelled ${labels}${a.status === undefined ? "" : ` in ${a.status}`}`;
}

/** The autostart a person chose in the form; `undefined` when a condition by labels names none. */
export function autostartOf(
  choice: "off" | "all" | "labels",
  labels: string,
  match: "any" | "all",
  status: string,
): SourceAutostart | undefined {
  if (choice !== "labels") return choice;
  const list = labels
    .split(",")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (list.length === 0) return undefined;
  const s = status.trim();
  return { labels: list, match, ...(s === "" ? {} : { status: s }) };
}

/** What the board's banner says of a project's plugin sources. */
export interface PluginBanner {
  /** The first plugin with a problem. */
  plugin: string;
  text: string;
}

const PROBLEM_WORDS: Record<PluginDoctorEntryView["problems"][number]["kind"], string> = {
  broken: "cannot be used",
  untrusted: "is off until you trust it",
  secrets: "misses a secret",
  sign_in: "needs the node's GitHub sign-in",
  verify: "is not working",
};

/** The banner of a project's board, or `undefined` when every plugin source is fine. */
export function pluginBanner(report: PluginDoctorView | undefined): PluginBanner | undefined {
  const bad = report?.plugins.filter((p) => !p.ok) ?? [];
  const first = bad[0];
  const problem = first?.problems[0];
  if (first === undefined || problem === undefined) return undefined;
  const more = bad.length > 1 ? ` (and ${bad.length - 1} more)` : "";
  return {
    plugin: first.id,
    text: `The task source ${first.source} ${PROBLEM_WORDS[problem.kind]}: ${problem.message}${more}`,
  };
}

/** The lines a person reads before trusting: the same as `kodel plugin trust` prints. */
export function summaryLines(s: PluginSummaryView): [string, string][] {
  const listed = (v: unknown) => (Array.isArray(v) ? v.join(", ") || "-" : String(v));
  return [
    ["Version", `${s.version}`],
    ["From", s.from],
    [
      "Provides",
      `${s.surfaces.join(", ")}${s.capabilities?.length ? ` (${s.capabilities.join(", ")})` : ""}`,
    ],
    ["Reads", s.reads.join(", ") || "no variable"],
    ...(s.credentials?.length
      ? [
          [
            "Signs in",
            s.credentials
              .map((n) =>
                n === "github"
                  ? "the node's GitHub sign-in (every repository that account reaches)"
                  : n,
              )
              .join(", "),
          ] as [string, string],
        ]
      : []),
    ["Talks to", s.talks_to.join(", ") || "no host declared"],
    ["Receives", s.receives.join("; ") || "-"],
    [
      "Source",
      Object.entries(s.source)
        .map(([k, v]) => `${k}: ${listed(v)}`)
        .join(" · "),
    ],
    [
      "Options",
      Object.entries(s.options)
        .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" · ") || "-",
    ],
    [
      "Code",
      `sha256 ${s.hashes.tree.slice(0, 12)}… · ${s.files} files · ${Math.ceil(s.bytes / 1024)} KB`,
    ],
  ];
}

/** The text of an option in its input: a list as comma-separated values. */
export function optionText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.join(", ");
  return typeof value === "string" ? value : String(value);
}

/** The options from the inputs, typed by the schema; an empty input is left out (its default holds). */
export function optionsFromInputs(
  schema: PluginOptionsSchema,
  texts: Record<string, string>,
  flags: Record<string, boolean>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (prop.type === "boolean") {
      if (name in flags) out[name] = flags[name];
      continue;
    }
    const text = (texts[name] ?? "").trim();
    if (text === "") continue;
    if (prop.type === "array") {
      const items = text
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t !== "");
      out[name] =
        prop.items?.type === "number" || prop.items?.type === "integer"
          ? items.map(numberOrText)
          : items;
    } else if (prop.type === "number" || prop.type === "integer") out[name] = numberOrText(text);
    else out[name] = text;
  }
  return out;
}

/**
 * A number typed as a number; anything else is sent as typed, never as `NaN` (which JSON writes as `null`), so the
 * node's check of the options names the field that is wrong.
 */
function numberOrText(text: string): number | string {
  const n = Number(text);
  return Number.isFinite(n) ? n : text;
}

/** Where the GitHub plugin bundled with kodel comes from. */
export const BUILTIN_GITHUB = "builtin:github";

/** A source's name as a person reads it on its card. */
export function sourceTitle(source: { name: string; kind: string }, plugin?: PluginView): string {
  if (source.kind === "local") return "Kodel tasks";
  if (plugin?.from === BUILTIN_GITHUB) return "GitHub issues";
  return source.name;
}

/** The second line of a card: where the source is and what its keys look like. */
export function sourceOrigin(source: { name: string; kind: string }, plugin?: PluginView): string {
  if (source.kind === "local") return "Kept by kodel, with the project";
  const prefix = plugin?.summary?.source.prefix;
  const keys = typeof prefix === "string" ? ` · keys ${prefix}-12` : "";
  if (plugin === undefined) return source.kind;
  if (plugin.from === BUILTIN_GITHUB) return `Built into kodel${keys}`;
  const version = plugin.summary?.version ? ` ${plugin.summary.version}` : "";
  const git = /^git:(.+)#([0-9a-f]{7})[0-9a-f]*$/.exec(plugin.from);
  // A folder inside the repository is written after `//`, which is not the `://` of a scheme.
  const url = git ? (/^(.*?[^:/])\/\/[^/]/.exec(git[1] as string)?.[1] ?? git[1]) : undefined;
  const from = git ? `${url} at ${git[2]}` : plugin.from;
  return `Plugin ${plugin.id}${version} from ${from}${keys}`;
}

export type BadgeTone = "ok" | "wait" | "bad";

/** Whether a source works, in a word or two and a color. */
export function sourceBadge(
  plugin: PluginView | undefined,
  doctor: PluginDoctorEntryView | undefined,
): { text: string; tone: BadgeTone } {
  if (plugin === undefined) return { text: "Working", tone: "ok" };
  if (plugin.state === "broken") return { text: "Cannot be used", tone: "bad" };
  if (plugin.state === "untrusted") return { text: "Off · needs your review", tone: "wait" };
  if (plugin.state === "changed") return { text: "Off · changed", tone: "wait" };
  if (doctor !== undefined && !doctor.ok) return { text: "Needs attention", tone: "bad" };
  return { text: "Working", tone: "ok" };
}

const WORDS: Record<string, string> = {
  api: "API",
  url: "URL",
  id: "ID",
  ssh: "SSH",
  http: "HTTP",
};

/** An option's key as a field's label: `api_url` reads "API URL", `web_host` "Web host". */
export function optionLabel(key: string): string {
  const words = key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[_\-\s]+/)
    .filter((w) => w !== "")
    .map((w) => WORDS[w.toLowerCase()] ?? w.toLowerCase());
  const first = words[0];
  if (first === undefined) return key;
  words[0] = first === first.toUpperCase() ? first : first[0]?.toUpperCase() + first.slice(1);
  return words.join(" ");
}

/** A problem of a source in the person's words, where kodel knows it; the engine's message otherwise. */
export function problemText(message: string): string {
  if (/sign-in is not accepted|Bad credentials/i.test(message))
    return "GitHub no longer accepts the node's sign-in, so its issues cannot be read. Connect GitHub again.";
  if (/needs the node's GitHub sign-in|no GitHub sign-in/i.test(message))
    return "The node is not signed in to GitHub, so its issues cannot be read. Connect GitHub.";
  return message;
}

/** Whether the agent may do what a policy covers: only `agent` lets it. */
export const agentMay = (policy: TaskSourcePolicy): boolean => policy === "agent";

/** The policy a switch "the agent may" sets: the agent too, or the person alone. */
export const agentPolicy = (on: boolean): TaskSourcePolicy => (on ? "agent" : "person");

/** Kodel only reads the tracker: nobody creates tasks there or moves their status through kodel. */
export const readOnly = (create: TaskSourcePolicy, transition: TaskSourcePolicy): boolean =>
  create === "off" && transition === "off";
