/**
 * Which tasks of a source the node may start on its own (`autostart`, a policy of the source kept by the node, not
 * by the project: `docs/plugins.md`, "Policies"). The core checks it where the daemon chooses what to start, for
 * every tracker alike; a plugin takes no part in it. A task it does not take stays in the backlog: a person still
 * starts it by hand. It comes on top of the approval rule (`needsApproval`), never in place of it.
 */
import { z } from "zod";
import { KodelError } from "./errors";
import { TASK_LIMITS } from "./tasks";

/** `labels`: the task carries one of them (`any`) or all of them (`all`); `status`: and it has this status. */
export interface AutostartCondition {
  labels: string[];
  match: "any" | "all";
  status?: string;
}

export type SourceAutostart = "off" | "all" | AutostartCondition;

export const sourceAutostartSchema: z.ZodType<SourceAutostart> = z.union([
  z.literal("off"),
  z.literal("all"),
  z
    .object({
      labels: z
        .array(z.string().trim().min(1).max(TASK_LIMITS.label))
        .min(1)
        .max(TASK_LIMITS.labels),
      match: z.enum(["any", "all"]),
      status: z.string().trim().min(1).max(TASK_LIMITS.name).optional(),
    })
    .strict(),
]);

/** The autostart of a source the person did not set: the local tracker's tasks start, another tracker's do not. */
export const defaultAutostart = (kind: string): SourceAutostart =>
  kind === "local" ? "all" : "off";

/** A policy as given (the window, a command); refuses with `INVALID_ARGUMENTS` naming what is wrong. */
export function parseSourceAutostart(value: unknown): SourceAutostart {
  const parsed = sourceAutostartSchema.safeParse(value);
  if (!parsed.success) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      'autostart is "off", "all" or { labels: [...], match: "any" | "all", status?: "<status>" }',
    );
  }
  return parsed.data;
}

const norm = (label: string): string => label.trim().toLowerCase();

/**
 * Whether the node may start this task on its own under its source's policy. Labels compare without case (trackers
 * such as GitHub treat them so); a task without labels meets no condition on labels.
 */
export function autostartAdmits(
  policy: SourceAutostart | undefined,
  task: { labels?: readonly string[]; status: string },
): boolean {
  if (policy === undefined || policy === "all") return true;
  if (policy === "off") return false;
  if (policy.status !== undefined && task.status !== policy.status) return false;
  const has = new Set((task.labels ?? []).map(norm));
  const wanted = policy.labels.map(norm);
  return policy.match === "all" ? wanted.every((l) => has.has(l)) : wanted.some((l) => has.has(l));
}

/** The policy in a few words, for a command's output and the window. */
export function autostartText(policy: SourceAutostart): string {
  if (policy === "off") return "off";
  if (policy === "all") return "all";
  const labels = policy.labels.join(policy.match === "all" ? " and " : " or ");
  return `labels ${labels}${policy.status === undefined ? "" : `, status ${policy.status}`}`;
}
