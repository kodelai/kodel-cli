/**
 * The cards a manager shows in its conversation (`docs/plans/agent_cards.md`), without the page: the check of a card
 * line, what a gate card says of the gate and the run now, and how a list draws its rows and marks what changed. A
 * card is the snapshot of when it was shown; what became of it since is read from the node and only marks it.
 */
import {
  type CardCheck,
  type CardShow,
  type CardSnapshot,
  checkCardShow,
  type InboxCardRow,
  type TaskCardRow,
} from "@kodel-ai/pipeline-core/cards";
import type { RunStatus, RunStepStatus, RunView } from "@kodel-ai/run-feed";
import type { CardLine } from "./chat-model";

/** The longest URI the "cannot show" line repeats. */
const URI_CHARS = 120;

/** A card line, checked again as the holder had to check it: the event is trusted only as far as its schema. */
export const checkCardLine = (line: CardLine): CardCheck<CardShow> =>
  checkCardShow({
    tool: line.tool,
    uri: line.uri,
    args: line.args,
    snapshot: line.snapshot,
    at: line.at,
  });

/** The quiet line of a card this window does not draw. */
export function cannotShowText(uri: unknown): string {
  const text = typeof uri === "string" ? uri : "an unknown card";
  return `A card this app cannot show: ${text.length > URI_CHARS ? `${text.slice(0, URI_CHARS - 1)}…` : text}`;
}

/** How long something has waited, the way a list says it: `<1 min`, `14 min`, `3 h`, `2 d`. */
export function waitedText(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return "<1 min";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

/** `12:40`, in the page's time zone. */
export function clockText(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** What a gate card shows was decided here, before the node's own record of it is read. */
export interface DecidedHere {
  decision: "approve" | "reject";
  /** The comments that went to the agent with it. */
  sent: number;
  at: number;
}

/** What became of the gate a card shows. */
export type GateLive =
  /** It still waits (or nothing could be read yet: the snapshot stands). */
  | { state: "waiting" }
  | {
      state: "approved" | "rejected";
      /** The person's name as the node recorded it; `you` when it is this device's, or it was decided here. */
      by?: string;
      you: boolean;
      at?: number;
      /** Comments that went to the agent, when decided here. */
      sent?: number;
    }
  /** The run goes on, or ended, without this gate waiting: decided in a way the record does not say, or canceled. */
  | { state: "moved" }
  /** The node no longer keeps the run. */
  | { state: "gone" };

const parsed = (at: string | undefined): number | undefined => {
  const t = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isFinite(t) ? t : undefined;
};

/**
 * The gate now: `run` is the run as the node has it (`null`: the node no longer keeps it; `undefined`: not read yet),
 * `here` what this card decided, `me` this device's name.
 */
export function gateLiveOf(
  snapshot: Pick<CardSnapshot<"show_gate">, "node_slug" | "attempt">,
  run: RunView | null | undefined,
  here: DecidedHere | undefined,
  me: string | undefined,
): GateLive {
  if (here !== undefined) {
    return {
      state: here.decision === "approve" ? "approved" : "rejected",
      you: true,
      at: here.at,
      sent: here.sent,
    };
  }
  if (run === null) return { state: "gone" };
  if (run === undefined) return { state: "waiting" };
  const step = run.steps.findLast(
    (s) =>
      s.slug === snapshot.node_slug &&
      (snapshot.attempt === undefined || s.attempt === snapshot.attempt),
  );
  if (step === undefined) return { state: "moved" };
  if (step.status === "waiting")
    return run.status === "running" ? { state: "waiting" } : { state: "moved" };
  if (step.status === "approved" || step.status === "rejected") {
    const by = step.holder?.kind === "human" ? step.holder.decidedBy : undefined;
    const at = parsed(step.endedAt);
    return {
      state: step.status,
      ...(by === undefined ? {} : { by }),
      you: by !== undefined && by === me,
      ...(at === undefined ? {} : { at }),
    };
  }
  return { state: "moved" };
}

/** The words of a decided gate: `approved by you · 12:40`. */
export function decidedText(live: Extract<GateLive, { by?: string }>): string {
  const what = live.state === "approved" ? "approved" : "sent back";
  const who = live.you ? " by you" : live.by !== undefined ? ` by ${live.by}` : "";
  return `${what}${who}${live.at === undefined ? "" : ` · ${clockText(live.at)}`}`;
}

/** Where the run stands now: the step it is at, or how it ended. */
export type RunNow =
  | {
      kind: "at";
      name: string;
      status: RunStepStatus;
      /** Its place among the run's steps, and how many those are. */
      index: number;
      of: number;
      since?: number;
    }
  | { kind: "over"; status: RunStatus };

export function runNowOf(run: RunView): RunNow | undefined {
  if (run.status !== "running") return { kind: "over", status: run.status };
  const step = run.steps.findLast((s) => s.status === "running" || s.status === "waiting");
  if (step === undefined) return undefined;
  const slugs = [...new Set(run.steps.map((s) => s.slug))];
  const since = parsed(step.startedAt);
  return {
    kind: "at",
    name: step.name,
    status: step.status,
    index: slugs.indexOf(step.slug) + 1,
    of: slugs.length,
    ...(since === undefined ? {} : { since }),
  };
}

/** The place of a step among the steps a run has visited, and how many those are; nothing when it has none. */
export function stepPlaceOf(
  run: RunView | undefined,
  slug: string,
): { index: number; of: number } | undefined {
  if (run === undefined) return undefined;
  const slugs = [...new Set(run.steps.map((s) => s.slug))];
  const index = slugs.indexOf(slug);
  return index < 0 ? undefined : { index: index + 1, of: slugs.length };
}

// ── lists (`ui://kodel/inbox`, `ui://kodel/tasks`) ──────────────────────────

/** A part of a list's snapshot: one project, with everything of it that matched and the rows kept. */
export interface ListGroup<R> {
  project: string;
  count: number;
  truncated?: true;
  rows: R[];
}

/** A row as a list draws it: its project, and a key that stays the same whatever is shown. */
export interface ListRow<R> {
  key: string;
  project: string;
  row: R;
}

export interface ListView<R> {
  groups: { project: string; count: number; rows: ListRow<R>[] }[];
  /** Rows drawn. */
  visible: number;
  /** Rows the snapshot keeps. */
  listed: number;
  /** Every row the snapshot keeps, oldest first, drawn or not. */
  all: ListRow<R>[];
}

/**
 * The first `shown` rows of a list, oldest first across the projects, grouped by project: a group's header keeps the
 * project's full count, and the groups follow their oldest row. A row with no time comes after those with one.
 */
export function listViewOf<R>(
  groups: readonly ListGroup<R>[],
  shown: number,
  when: (row: R) => string | undefined,
): ListView<R> {
  const time = (row: R): number => {
    const t = Date.parse(when(row) ?? "");
    return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
  };
  const all = groups
    .flatMap((g) => g.rows.map((row, i) => ({ key: `${g.project}/${i}`, project: g.project, row })))
    .map((entry, order) => ({ entry, order, at: time(entry.row) }))
    .sort((a, b) => a.at - b.at || a.order - b.order)
    .map((x) => x.entry);
  const visible = all.slice(0, Math.max(0, shown));
  const order: string[] = [];
  for (const r of visible) if (!order.includes(r.project)) order.push(r.project);
  return {
    groups: order.map((project) => ({
      project,
      count: groups.find((g) => g.project === project)?.count ?? 0,
      rows: visible.filter((r) => r.project === project),
    })),
    visible: visible.length,
    listed: all.length,
    all,
  };
}

/** Rows a press of "Show all" or "Show more" adds. */
export const LIST_PAGE = 20;

/** The foot of a list: how many are not drawn, and what its button does about it. */
export type ListMore =
  | { kind: "none" }
  /** More rows of the snapshot, opened in place: `next` of them; `all` on the first press ("Show all N"). */
  | { kind: "more"; left: number; next: number; all: boolean }
  /** The snapshot keeps no more rows than these: the rest is on the full screen. */
  | { kind: "screen"; left: number };

export function listMoreOf(
  total: number,
  view: Pick<ListView<unknown>, "visible" | "listed">,
  first: boolean,
): ListMore {
  const left = Math.max(0, total - view.visible);
  if (left === 0) return { kind: "none" };
  if (view.visible < view.listed) {
    const next = Math.min(LIST_PAGE, view.listed - view.visible);
    return { kind: "more", left, next, all: first };
  }
  return { kind: "screen", left };
}

/** An entry of the node's inbox now (`/v1/inbox` sends each as the manager's inbox has it). */
export interface LiveInboxEntry {
  project: string;
  kind: string;
  id?: string;
  run_id?: string;
  task?: string;
  task_key?: string;
  key?: string;
  node_slug?: string;
  /** The attempt of a gate that waits. */
  attempt?: number;
}

/** Whether a row of the inbox the card was shown still waits, by the node's inbox now. */
export function stillWaits(
  project: string,
  row: InboxCardRow,
  live: readonly LiveInboxEntry[],
): boolean {
  return live.some((e) => {
    if (e.project !== project || e.kind !== row.kind) return false;
    if (row.id !== undefined && e.id !== undefined) return e.id === row.id;
    if (row.run_id !== undefined || e.run_id !== undefined) {
      if (e.run_id !== row.run_id) return false;
      // A gate sent back and waiting again is another attempt: the row of the earlier one no longer waits.
      if (row.attempt !== undefined && e.attempt !== undefined && e.attempt !== row.attempt) {
        return false;
      }
      return (
        row.node_slug === undefined || e.node_slug === undefined || e.node_slug === row.node_slug
      );
    }
    return (e.task_key ?? e.task ?? e.key) === row.task_key;
  });
}

/** What became of a row since it was shown: nothing (it stands), or what, in a few words. */
export type RowMark =
  | { live: true }
  | { live: false; text: string; tone: "approved" | "rejected" | "started" | "" };

const STANDS: RowMark = { live: true };

/**
 * A row of the inbox now: `live` is the node's inbox (`undefined` before it was read: the snapshot stands), `here`
 * what this card decided of a gate, `gate` what the run says of the gate once it no longer waits.
 */
export function inboxRowMark(
  project: string,
  row: InboxCardRow,
  live: readonly LiveInboxEntry[] | undefined,
  here?: DecidedHere,
  gate?: GateLive,
): RowMark {
  if (here !== undefined) {
    const state = here.decision === "approve" ? "approved" : "rejected";
    return {
      live: false,
      text: decidedText({ state, you: true, at: here.at }),
      tone: state,
    };
  }
  if (live === undefined || stillWaits(project, row, live)) return STANDS;
  if (gate?.state === "approved" || gate?.state === "rejected") {
    return { live: false, text: decidedText(gate), tone: gate.state };
  }
  if (gate?.state === "gone" && row.run_id !== undefined) {
    return { live: false, text: `run ${row.run_id} is no longer kept`, tone: "" };
  }
  return { live: false, text: "no longer waits", tone: "" };
}

/** A task as the node's board has it now, as far as a row of a list compares it. */
export interface LiveTask {
  status: string;
  state: string;
  runCount: number;
  waitsForApproval?: boolean;
}

/**
 * A row of a tasks list now: `live` is the task on the board (`null`: the board no longer has it; `undefined`: not
 * read yet, the snapshot stands).
 */
export function taskRowMark(row: TaskCardRow, live: LiveTask | null | undefined): RowMark {
  if (live === undefined) return STANDS;
  if (live === null) return { live: false, text: "no longer on the board", tone: "" };
  if (live.runCount > (row.run_count ?? 0))
    return { live: false, text: "started", tone: "started" };
  if (live.status !== row.status) {
    return live.state === "done"
      ? { live: false, text: "done", tone: "approved" }
      : { live: false, text: `now ${live.status}`, tone: "" };
  }
  if (row.needs_approval === true && live.waitsForApproval !== true) {
    return { live: false, text: "approved", tone: "approved" };
  }
  return STANDS;
}

/** The words of a list's header: what it counted when shown and, once anything changed, what stands now. */
export function listCountText(
  list: "inbox" | "tasks",
  total: number,
  changed: number,
): { text: string; changed: boolean } {
  if (changed === 0) {
    return {
      text: list === "inbox" ? `${total} waiting · oldest first` : String(total),
      changed: false,
    };
  }
  return {
    text:
      list === "inbox"
        ? `${total} when shown · ${Math.max(0, total - changed)} still waiting`
        : `${total} when shown · ${changed} changed since`,
    changed: true,
  };
}

const KINDS: Record<string, { label: string; mark: string; tone: string }> = {
  gate: { label: "Gate", mark: "!", tone: "waiting" },
  paused: { label: "Paused", mark: "‖", tone: "waiting" },
  pipeline_change: { label: "Pipeline change", mark: "~", tone: "" },
  proposal: { label: "Pipeline proposal", mark: "~", tone: "" },
  task_approval: { label: "Task approval", mark: "?", tone: "" },
  task_open: { label: "Task still open", mark: "○", tone: "" },
  run_failed: { label: "Run failed", mark: "✕", tone: "failed" },
  repo_request: { label: "Repository asked for", mark: "+", tone: "waiting" },
  worker_gone: { label: "Agent gone", mark: "✕", tone: "failed" },
  worker_stalled: { label: "Agent stalled", mark: "⋯", tone: "" },
  worker_not_moving: { label: "Agent not moving", mark: "⋯", tone: "" },
  unreadable: { label: "Can't be read", mark: "?", tone: "failed" },
};

/** An agent that ended its turn at a step open for it: nobody wakes it, so it waits for the person. */
const AGENT_STOPPED = { label: "Agent stopped · waiting for you", mark: "!", tone: "waiting" };

/** How a row of the inbox names its kind, and the mark before it. */
export const inboxKindOf = (
  kind: string,
  why?: string,
): { label: string; mark: string; tone: string } =>
  kind === "worker_not_moving" && why === "agent_stopped"
    ? AGENT_STOPPED
    : (KINDS[kind] ?? { label: kind.replace(/_/g, " "), mark: "·", tone: "" });

/** The few words after a row's title: the gate's slug, the failed step, how long an agent was quiet. */
export function inboxSubOf(row: InboxCardRow): string | undefined {
  if (row.quiet_s !== undefined) return `quiet ${waitedText(row.quiet_s * 1000)}`;
  if (row.node_slug === undefined) return undefined;
  return row.kind === "gate" || row.kind === "paused" ? row.node_slug : `step ${row.node_slug}`;
}

/** What a row of the inbox opens into in place: the card of its gate, its run or its task; nothing else. */
export function inboxOpensAs(row: InboxCardRow): "gate" | "run" | "task" | undefined {
  if (row.kind === "gate" && row.run_id !== undefined && row.node_slug !== undefined) return "gate";
  if (row.run_id !== undefined) return "run";
  if (row.task_key !== undefined) return "task";
  return undefined;
}

/** A gate's snapshot made of a row of the inbox, for the gate card the row opens into; the rest is read live. */
export function gateSnapshotOfRow(
  project: string,
  row: InboxCardRow,
): CardSnapshot<"show_gate"> | undefined {
  if (row.run_id === undefined || row.node_slug === undefined) return undefined;
  return {
    project,
    run_id: row.run_id,
    node_slug: row.node_slug,
    ...(row.pipeline === undefined ? {} : { pipeline: row.pipeline }),
    ...(row.task_key === undefined ? {} : { task_key: row.task_key }),
    ...(row.title === undefined ? {} : { title: row.title }),
    ...(row.attempt === undefined ? {} : { attempt: row.attempt }),
    ...(row.at === undefined ? {} : { since: row.at }),
    changes: { kind: "changes", files: 0, lines: 0 },
    attachments: 0,
  };
}

/** The query of a tasks card, as chips: `status review`, `every project`. */
export function queryChipsOf(args: Record<string, unknown>): { name: string; value?: string }[] {
  const list = (v: unknown): string | undefined =>
    Array.isArray(v) && v.length > 0 ? v.map(String).join(", ") : undefined;
  const chips: { name: string; value?: string }[] = [];
  const keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
  if (keys.length > 0) {
    chips.push({
      name: keys.length === 1 ? "task" : `${keys.length} tasks`,
      value: keys.length <= 3 ? keys.join(", ") : `${keys.slice(0, 3).join(", ")}, …`,
    });
  }
  for (const name of ["status", "priority", "source"] as const) {
    const value = list(args[name]);
    if (value !== undefined) chips.push({ name, value });
  }
  if (typeof args.parent === "string") chips.push({ name: "under", value: args.parent });
  const projects = list(args.projects);
  chips.push(projects === undefined ? { name: "every project" } : { name: "in", value: projects });
  return chips;
}

/** Where a task's latest run stands, from the node's runs of its project; `no run` for a task that has none. */
export function taskRunStateOf(
  sessions:
    | readonly { taskKey?: string; status: string; step: string; since: number }[]
    | undefined,
  key: string,
  runCount: number | undefined,
): { cls: string; text: string } | undefined {
  let last: { status: string; step: string; since: number } | undefined;
  for (const s of sessions ?? []) {
    if (s.taskKey === key && (last === undefined || s.since > last.since)) last = s;
  }
  if (last === undefined) {
    return (runCount ?? 0) === 0 ? { cls: "p-backlog", text: "no run" } : undefined;
  }
  switch (last.status) {
    case "waiting":
      return { cls: "p-waiting", text: last.step === "" ? "waiting" : `waiting at ${last.step}` };
    case "running":
      return { cls: "p-running", text: "running" };
    case "failed":
      return { cls: "p-failed", text: "failed" };
    case "done":
      return { cls: "p-done", text: "done" };
    case "canceled":
      return { cls: "p-canceled", text: "canceled" };
    default:
      return { cls: "p-backlog", text: last.status };
  }
}

/** A length of time as a run's report says it: `40 s`, `14 min`, `1 h 20 min`, `2 d`. */
export function durationText(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 60) return `${Math.max(0, Math.round(seconds))} s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d`;
}
