/**
 * The codec of kodel's record of a task published to another source (`TaskMove`, `kodel task publish`). One small
 * machine-written YAML record per old key, under the project's folder of the state base, never in the repository:
 * the history reads a run's task key through it, so an agent must not be able to write one.
 */
import { parse, stringify } from "yaml";
import { z } from "zod";
import { KodelError } from "../errors";
import { TASK_LIMITS, type TaskMove } from "../tasks";

export const TASK_MOVE_VERSION = 1;

const place = z
  .object({
    source: z.string().min(1).max(32),
    key: z.string().min(1).max(TASK_LIMITS.key),
  })
  .strict();

const recordSchema = z
  .object({
    v: z.literal(TASK_MOVE_VERSION),
    from: place,
    to: place,
    at: z.string().min(1).max(40),
    by: z.enum(["person", "agent"]),
  })
  .strict();

/** The record from its text. Throws `UNSUPPORTED_FORMAT` for another version and `CONFIG_INVALID` for a bad one. */
export function parseTaskMove(text: string): TaskMove {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch {
    throw new KodelError("CONFIG_INVALID", "the record of a published task is not YAML");
  }
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v !== TASK_MOVE_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `the record of a published task has format ${v}; this kodel reads ${TASK_MOVE_VERSION}`,
    );
  }
  const parsed = recordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new KodelError("CONFIG_INVALID", "the record of a published task cannot be read");
  }
  const { v: _v, ...move } = parsed.data;
  return move;
}

/** The text of a record: every field held to the rules `parseTaskMove` reads by, or `INVALID_ARGUMENTS`. */
export function taskMoveText(move: TaskMove): string {
  const checked = recordSchema.safeParse({ v: TASK_MOVE_VERSION, ...move });
  if (!checked.success) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      "the record of a published task cannot be written",
      checked.error.issues,
    );
  }
  return stringify(checked.data);
}
