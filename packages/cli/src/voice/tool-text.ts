/**
 * What the voice's reading tools say (`docs/voice.md`): the node's answers turned into short lines of words, because a
 * speech model reads raw JSON poorly and pays for every character of it on every turn. Pure: JSON in, text out.
 */

/** What each kind of the inbox asks of the person, as the voice says it. */
const INBOX_WORDS: Record<string, string> = {
  gate: "waits for your decision at a gate",
  paused: "is paused and waits for you",
  pipeline_change: "waits for you to accept or reject a change of its pipeline",
  proposal: "a proposed pipeline waits for you to accept or reject",
  task_approval: "an agent made or changed the task; it waits for your approval",
  task_open: "the run ended but its task is still open",
  run_failed: "the run failed and its task is still open",
  worker_gone: "its agent is gone",
  worker_stalled: "its agent has stalled",
  worker_not_moving: "its agent is not moving",
  unreadable: "cannot be read",
};

/** Kinds that say how the node stands, not what waits for the person. */
const INBOX_STATE_KINDS = new Set(["node_serving"]);

interface InboxEntry {
  project?: string;
  kind?: string;
  run_id?: string;
  task?: string;
  key?: string;
  title?: string;
  node_slug?: string;
  why?: string;
}

export function inboxText(body: string): string {
  let entries: InboxEntry[];
  try {
    const parsed = JSON.parse(body) as { entries?: InboxEntry[] };
    entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch {
    return "The inbox could not be read.";
  }
  const waiting = entries.filter((e) => !INBOX_STATE_KINDS.has(e.kind ?? ""));
  if (waiting.length === 0) return "Nothing waits for the person right now.";
  const lines = waiting.map((e) => {
    const what = [
      (e.task ?? e.key) ? `task ${e.task ?? e.key}` : undefined,
      e.run_id ? `run ${e.run_id}` : undefined,
      e.node_slug ? `step ${e.node_slug}` : undefined,
    ]
      .filter(Boolean)
      .join(", ");
    const words = INBOX_WORDS[e.kind ?? ""] ?? e.kind ?? "waits";
    const title = e.title ? ` "${e.title}"` : "";
    return `- ${e.project ?? "?"}: ${what || "the project"}${title}: ${words}${e.why ? ` (${e.why})` : ""}.`;
  });
  return `${waiting.length} thing(s) wait for the person:\n${lines.join("\n")}`;
}

export interface TaskLine {
  key: string;
  title: string;
  state: string;
  status: string;
  priority?: string;
  waitsForApproval?: boolean;
  blockedBy?: string[];
}

/** `open` is everything not done, as the board's columns before Done. */
export type TaskFilter = "open" | "todo" | "progress" | "done" | "all";

export const TASKS_SHOWN = 30;

export function tasksText(
  projects: { project: string; body: string }[],
  filter: TaskFilter,
): string {
  const out: string[] = [];
  let total = 0;
  for (const { project, body } of projects) {
    let rows: TaskLine[];
    try {
      const parsed = JSON.parse(body) as {
        tasks?: { status?: string; rows?: TaskLine[]; todo?: TaskLine[]; message?: string };
        message?: string;
      };
      const load = parsed.tasks;
      if (load === undefined) {
        out.push(`- ${project}: tasks cannot be read (${parsed.message ?? "no answer"}).`);
        continue;
      }
      if (load.status !== "ready") {
        out.push(`- ${project}: tasks cannot be read (${load.message ?? "error"}).`);
        continue;
      }
      // The unstarted ones come apart from the board's rows; a key is said once.
      const byKey = new Map<string, TaskLine>();
      for (const row of [...(load.rows ?? []), ...(load.todo ?? [])]) byKey.set(row.key, row);
      rows = [...byKey.values()];
    } catch {
      out.push(`- ${project}: tasks cannot be read.`);
      continue;
    }
    const kept = rows.filter((r) =>
      filter === "all" ? true : filter === "open" ? r.state !== "done" : r.state === filter,
    );
    for (const r of kept) {
      total++;
      if (total > TASKS_SHOWN) continue;
      const notes = [
        r.waitsForApproval ? "waits for your approval" : undefined,
        r.blockedBy && r.blockedBy.length > 0 ? `blocked by ${r.blockedBy.join(", ")}` : undefined,
        r.priority ? `priority ${r.priority}` : undefined,
      ].filter(Boolean);
      out.push(
        `- ${project} ${r.key} [${r.status}] ${r.title}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`,
      );
    }
  }
  if (total === 0 && out.length === 0) {
    return filter === "open" ? "There are no open tasks." : `There are no ${filter} tasks.`;
  }
  const more = total > TASKS_SHOWN ? `\n…and ${total - TASKS_SHOWN} more.` : "";
  return `${total} ${filter === "all" ? "" : `${filter} `}task(s):\n${out.join("\n")}${more}`;
}
