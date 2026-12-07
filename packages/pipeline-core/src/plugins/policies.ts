/**
 * The policies of a project's task sources, kept by the node and changed only by a person (the window's plugin
 * settings, `kodel plugin policy`), never by the project's settings file or an agent's tool: who may create tasks in
 * a source (`create`), who may move their status (`transition`) and which of its tasks the node starts on its own
 * (`autostart`). They are outside a plugin's trust (T-48 as revised on 2026-12-07, `docs/plugins.md`, "Policies"):
 * changing one never turns a plugin off.
 *
 * Machine-local state with the rules of the node's records (AGENTS.md): a `v` on the record, this codec, fixtures in
 * `fixtures/policy-formats/`; `decode` ignores unknown optional fields of a known `v` and refuses a newer `v` with
 * "upgrade kodel", `encode` writes every field or refuses.
 */
import { z } from "zod";
import { KodelError } from "../errors";
import { type SourceAutostart, sourceAutostartSchema } from "../task-autostart";
import { TASK_SOURCE_POLICIES, type TaskSourcePolicy } from "../tasks";

export const SOURCE_POLICIES_VERSION = 1;

/** The keys of a source entry that are policies: kept by the node, outside the trust hash. */
export const POLICY_KEYS = ["create", "transition", "autostart"] as const;

export interface SourcePolicyEntry {
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  autostart?: SourceAutostart;
  /** ISO 8601: the last change. */
  changed_at: string;
  /** Who changed it last: `terminal`, `local` (the window on this machine) or `device <id>`. */
  changed_by: string;
}

export interface SourcePolicies {
  v: typeof SOURCE_POLICIES_VERSION;
  /** By the kind of the source: `local`, `plugin:<id>`. */
  sources: Record<string, SourcePolicyEntry>;
}

const policy = z.enum(TASK_SOURCE_POLICIES);

const entrySchema = z.object({
  create: policy.optional(),
  transition: policy.optional(),
  autostart: sourceAutostartSchema.optional(),
  changed_at: z.string().min(1).max(40),
  changed_by: z.string().min(1).max(240),
});

const recordSchema = z.object({
  v: z.literal(SOURCE_POLICIES_VERSION),
  sources: z.record(z.string().regex(/^(?:plugin:)?[a-z][a-z0-9_-]{0,31}$/), entrySchema),
});

export const emptySourcePolicies = (): SourcePolicies => ({
  v: SOURCE_POLICIES_VERSION,
  sources: {},
});

export function decodeSourcePolicies(text: string): SourcePolicies {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", "the policies of the task sources are not JSON");
  }
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v > SOURCE_POLICIES_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `the policies of the task sources are of version ${v}: upgrade kodel`,
    );
  }
  const parsed = recordSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `the policies of the task sources cannot be read (${first?.path.join(".") || "?"}: ${first?.message ?? "invalid"})`,
    );
  }
  const sources: Record<string, SourcePolicyEntry> = {};
  for (const [kind, e] of Object.entries(parsed.data.sources)) {
    sources[kind] = {
      ...(e.create === undefined ? {} : { create: e.create }),
      ...(e.transition === undefined ? {} : { transition: e.transition }),
      ...(e.autostart === undefined ? {} : { autostart: e.autostart }),
      changed_at: e.changed_at,
      changed_by: e.changed_by,
    };
  }
  return { v: SOURCE_POLICIES_VERSION, sources };
}

export function encodeSourcePolicies(record: SourcePolicies): string {
  const checked = recordSchema.strict().safeParse(record);
  if (!checked.success) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      "the policies of the task sources cannot be written",
      checked.error.issues,
    );
  }
  const sources: Record<string, unknown> = {};
  for (const kind of Object.keys(record.sources).sort()) {
    const e = record.sources[kind] as SourcePolicyEntry;
    sources[kind] = {
      ...(e.create === undefined ? {} : { create: e.create }),
      ...(e.transition === undefined ? {} : { transition: e.transition }),
      ...(e.autostart === undefined ? {} : { autostart: e.autostart }),
      changed_at: e.changed_at,
      changed_by: e.changed_by,
    };
  }
  return `${JSON.stringify({ v: record.v, sources }, null, 2)}\n`;
}

/** What a source does now: the node's record, else the value its settings held (the initial value), else the default. */
export interface EffectivePolicies {
  create: TaskSourcePolicy;
  transition: TaskSourcePolicy;
  autostart: SourceAutostart;
  /** `node`: a person set them on the node; `settings`: read from the project's settings, as before the record. */
  from: "node" | "settings";
}

export function effectivePolicies(
  entry: SourcePolicyEntry | undefined,
  settings: { create: TaskSourcePolicy; transition: TaskSourcePolicy },
  defaultAutostart: SourceAutostart,
): EffectivePolicies {
  return {
    create: entry?.create ?? settings.create,
    transition: entry?.transition ?? settings.transition,
    autostart: entry?.autostart ?? defaultAutostart,
    from: entry === undefined ? "settings" : "node",
  };
}
