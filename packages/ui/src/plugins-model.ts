/**
 * What the plugins section of a project's settings works out without drawing (TASK-PC62): the lines a person reads
 * before trusting a plugin, and the options typed by the manifest's schema.
 */
import type { PluginOptionsSchema, PluginSummaryView } from "@kodel-ai/node-client";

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
