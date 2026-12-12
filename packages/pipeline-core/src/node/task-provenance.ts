/**
 * The codec of kodel's own record of a task's provenance (`TaskProvenanceRecord`), for a task source that does not
 * keep who made or changed a task (`docs/tasks.md`, "Who may create and move"). One small machine-written YAML
 * record per task, under the project's folder of the state base, never in the repository: it decides whether a task
 * waits for a person's approval, so an agent must not be able to edit it.
 */
import { parse, stringify } from "yaml";
import { z } from "zod";
import { KodelError } from "../errors";
import type { TaskProvenanceRecord } from "../tasks";

export const TASK_PROVENANCE_VERSION = 1;

const iso = z.string().min(1).max(40);

const recordSchema = z
  .object({
    v: z.literal(TASK_PROVENANCE_VERSION),
    created_by: z.literal("agent").optional(),
    created_at: iso.optional(),
    created_in_run: z.string().min(1).max(200).optional(),
    agent_edited_at: iso.optional(),
    approved_at: iso.optional(),
  })
  .strict();

/** The record from its text. Throws `UNSUPPORTED_FORMAT` for another version and `CONFIG_INVALID` for a bad one. */
export function parseTaskProvenance(text: string): TaskProvenanceRecord {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch {
    throw new KodelError("CONFIG_INVALID", "the provenance record is not YAML");
  }
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v !== TASK_PROVENANCE_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `the provenance record has format ${v}; this kodel reads ${TASK_PROVENANCE_VERSION}`,
    );
  }
  const parsed = recordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new KodelError("CONFIG_INVALID", "the provenance record cannot be read");
  }
  const { v: _v, ...record } = parsed.data;
  return record;
}

/** The text of a record: every field held to the rules `parseTaskProvenance` reads by, or `INVALID_ARGUMENTS`. */
export function taskProvenanceText(record: TaskProvenanceRecord): string {
  const checked = recordSchema.safeParse({ v: TASK_PROVENANCE_VERSION, ...record });
  if (!checked.success) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      "the provenance record cannot be written",
      checked.error.issues,
    );
  }
  return stringify(checked.data);
}
