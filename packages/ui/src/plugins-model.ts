/**
 * What the plugins section of a project's settings works out without drawing (TASK-PC62): the lines a person reads
 * before trusting a plugin, and the options typed by the manifest's schema.
 */
import type {
  PluginDoctorEntryView,
  PluginDoctorView,
  PluginOptionsSchema,
  PluginSummaryView,
  SourceAutostart,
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
        prop.items?.type === "number" || prop.items?.type === "integer" ? items.map(Number) : items;
    } else if (prop.type === "number" || prop.type === "integer") out[name] = Number(text);
    else out[name] = text;
  }
  return out;
}
