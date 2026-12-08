/**
 * The versions of a plugin developed on the node (TASK-YX58, `docs/plugins.md`, "Developing a plugin on the node").
 *
 * A plugin is developed in a folder of the node (`<base>/plugins/dev/<id>`), with an agent, and a person accepts what
 * it holds as a version: one step that commits it, tags it `v<N>` and keeps the copy that runs. The acceptance is the
 * trust of that code on the whole node: a place that uses the plugin names the version (`from: plugin:<id>@v<N>`),
 * and going back is naming an older one. This module only says what a record of acceptance holds; the host keeps it
 * where no agent writes (`<base>/trust/plugins/<id>/v<N>.json`).
 */
import { z } from "zod";
import { KodelError } from "../errors";
import { PLUGIN_ID } from "./manifest";
import { trustViaSchema } from "./trust";

export const PLUGIN_VERSION_RECORD_VERSION = 1;

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const gitId = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/);

export const pluginVersionRecordSchema = z
  .object({
    v: z.literal(PLUGIN_VERSION_RECORD_VERSION),
    plugin: z.string().regex(PLUGIN_ID),
    version: z.number().int().min(1).max(999_999),
    /** The commit of the plugin's repository the version is, tagged `v<N>`. */
    commit: gitId,
    accepted_at: z.string(),
    via: trustViaSchema,
    /** The tree of files that runs (`hashTree`) and its manifest: what the acceptance pins. */
    hashes: z.object({ tree: hash, manifest: hash }).strict(),
    /** The `version` its manifest says, for a reader. */
    manifest_version: z.string().max(64),
    /** One line the person or the agent gave for what changed. */
    note: z.string().max(500).optional(),
  })
  .strict();

export type PluginVersionRecord = z.infer<typeof pluginVersionRecordSchema>;

export function parsePluginVersionRecord(text: string): PluginVersionRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", "a plugin version record is not JSON");
  }
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v > PLUGIN_VERSION_RECORD_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `a plugin version record of version ${v}: upgrade kodel`,
    );
  }
  const parsed = pluginVersionRecordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      "a plugin version record cannot be read",
      parsed.error.issues,
    );
  }
  return parsed.data;
}

/** `plugin:<id>@v<N>`, what a place that uses the version names. */
export const pluginVersionRef = (id: string, version: number): string => `plugin:${id}@v${version}`;

/** The tag of a version in the plugin's repository. */
export const versionTag = (version: number): string => `v${version}`;
