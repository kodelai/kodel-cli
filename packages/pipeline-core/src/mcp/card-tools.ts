/**
 * The `show_*` tools (`docs/plans/agent_cards.md`): a manager asks to show the person a card by ids and a query, the
 * server resolves the call through the manager's own reads (`manager_inbox`, `manager_run_report`,
 * `manager_gate_changes`, the task service), takes the snapshot of what the card shows, and answers the model with a
 * short summary only. Closed: a run that does not exist, a gate the run does not wait at, a task the tracker does not
 * know, a status or a priority that tracker does not have: nothing is shown. Handing the card to the holder is the
 * caller's (the server knows its holder; this module knows no process).
 */
import {
  CARD_LIMITS,
  CARD_URIS,
  type CardArgs,
  type CardShow,
  type CardSnapshot,
  type CardTool,
  checkCardArgs,
  checkCardSnapshot,
  type InboxCardRow,
  TASK_KEY_PATTERN,
  type TaskCardRow,
} from "../cards";
import { historyScrub } from "../history-view";
import type { ManagerHost } from "../manager-view";
import { redactText } from "../redact";
import { RUN_ID_PATTERN } from "../run-id";
import { failure, type ToolFailure, type ToolResult } from "../service";
import type { TaskService } from "../task-service";
import { TASK_LIMITS, TASK_STATES } from "../tasks";
import { invokeManagerTool, MANAGER_TOOLS } from "./manager-tools";

export interface CardToolSpec {
  name: CardTool;
  title: string;
  description: string;
}

const AFTER =
  "It shows; it decides nothing. Give ids and the query only: the card reads everything else from the node. Say before it what matters in a sentence or two; do not repeat its rows or tell the person a command for what it has a button for. The answer is a short summary; when the person decides in the card, kodel sends you a note that starts with `Kodel: from your card`.";

export const CARD_TOOL_SPECS: readonly CardToolSpec[] = [
  {
    name: "show_gate",
    title: "Show the person a gate",
    description: `Use it when the person should decide one gate (they ask about it, or it is the one that matters), instead of telling them a \`kodel gate\` command. Shows one gate of a run as a card they decide in (the step, its instructions, what to look at, Approve and Send back). Refused when the run does not wait at a gate. ${AFTER}`,
  },
  {
    name: "show_run",
    title: "Show the person a run",
    description: `Use it when the person asks about one run (how it stands, what it did, what waits in it). Shows the run as a card: its state, its steps, the task, what waits. ${AFTER}`,
  },
  {
    name: "show_task",
    title: "Show the person a task",
    description: `Use it when the person asks about one task. Shows the task as a card: key, title, status, priority, its runs. ${AFTER}`,
  },
  {
    name: "show_tasks",
    title: "Show the person a list of tasks",
    description: `Use it when the person asks for tasks (by status, priority, source, parent, or a few keys), instead of listing them in text. Shows a list of tasks as a card, by a query (\`status\`, \`priority\`, \`source\`, \`parent\`, \`projects\`) or by \`keys\` (not both). Status and priority are exact names of the project's tracker. ${AFTER}`,
  },
  {
    name: "show_inbox",
    title: "Show the person what waits for them",
    description: `Use it when the person asks what waits for them (or what they should look at), instead of listing gates, pauses and approvals with their commands in text. Shows what waits as a card (gates, pauses, changes, tasks to approve, failed runs), oldest first, grouped by project; \`kinds\` and \`projects\` narrow it. ${AFTER}`,
  },
  {
    name: "show_plugin_proposal",
    title: "Show the person a plugin you proposed",
    description: `Use it when the person asks again about a plugin you proposed (manager_propose_plugin shows it already). Shows the proposal as a card the person acts in: what it would do, why, and Start developing or Dismiss. Refused when the person started or dismissed it. ${AFTER}`,
  },
];

/** One project as a card reads it: the manager's reads and, when its tasks are on, its task service. */
export interface CardProject {
  id: string;
  host: ManagerHost;
  tasks?: TaskService;
}

export interface CardReads {
  /** The project a call names, or the one project of the node; throws `PROJECT_REQUIRED` / `UNKNOWN_PROJECT`. */
  one(project: string | undefined): Promise<CardProject>;
  /** The projects named, or every project of the node. */
  many(projects: readonly string[] | undefined): Promise<CardProject[]>;
  /** A plugin's proposal as the node keeps it, or nothing when it is gone; absent where the node keeps none. */
  pluginProposal?(id: string): Promise<CardSnapshot<"show_plugin_proposal"> | undefined>;
  signal?: AbortSignal;
}

/** A call resolved: the card to hand the holder (without its time) and what the model is told. */
export interface CardResolved {
  show: Omit<CardShow, "at">;
  text: string;
  structured: Record<string, number>;
}

type Obj = Record<string, unknown>;
type Answer = { ok: true; resolved: CardResolved } | { ok: false; failure: ToolFailure };

const NOT_TOLD =
  "They act in the card; kodel sends you a note when they decide there; to see how it stands otherwise, read";

// biome-ignore lint/suspicious/noControlCharactersInRegex: a name is one printable line
const CONTROL = /[\u0000-\u001f\u007f]/;

const str = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value !== "" ? value.slice(0, max) : undefined;
/** A name the card may show: one line, cut, else nothing. */
const nameOf = (value: unknown): string | undefined => {
  const text = str(value, CARD_LIMITS.name);
  return text === undefined || CONTROL.test(text) ? undefined : text;
};
const titleOf = (value: unknown): string | undefined =>
  str(value, CARD_LIMITS.title)?.replace(/[\r\n\t]+/g, " ");
const countOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
const secondsOf = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const runIdOf = (value: unknown): string | undefined =>
  typeof value === "string" && RUN_ID_PATTERN.test(value) ? value : undefined;
const keyOf = (value: unknown): string | undefined =>
  typeof value === "string" && TASK_KEY_PATTERN.test(value) ? value : undefined;
const timeOf = (value: unknown): string | undefined =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value.slice(0, 40) : undefined;

/** Keys with no value are left out: the snapshot's schemas have no `undefined`. */
const compact = <T extends Obj>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

const redactOf = (host: ManagerHost) =>
  host.historyRedact === undefined ? redactText : (t: string) => host.historyRedact?.(t) ?? t;

const scrubbed = <T>(host: ManagerHost, value: T): T =>
  historyScrub(value, redactOf(host), CARD_LIMITS.instructions);

const andList = (items: readonly string[]): string =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

const read = async (
  host: ManagerHost,
  name: string,
  input: Obj,
  signal: AbortSignal | undefined,
): Promise<ToolResult> => invokeManagerTool(host, name, input, MANAGER_TOOLS, signal);

const fail = (result: ToolResult): Answer => ({ ok: false, failure: result as ToolFailure });

/** The snapshot, checked against its card's schema; a list that is too heavy loses rows from its end. */
function snapshotOf<T extends CardTool>(
  tool: T,
  snapshot: CardSnapshot<T>,
): { ok: true; value: CardSnapshot<T> } | { ok: false; failure: ToolFailure } {
  let value = snapshot;
  for (;;) {
    const checked = checkCardSnapshot(tool, value);
    if (checked.ok) return { ok: true, value: checked.value };
    const lists = value as { groups?: { rows: unknown[] }[]; listed?: number };
    const fat = [...(lists.groups ?? [])].reverse().find((g) => g.rows.length > 0);
    if (!/weighs/.test(checked.message) || fat === undefined) {
      return {
        ok: false,
        failure: failure(
          "HISTORY_UNAVAILABLE",
          `the card cannot be shown: ${checked.message}`,
          checked.issues,
        ),
      };
    }
    fat.rows.pop();
    value = { ...value, listed: (lists.listed ?? 1) - 1 };
  }
}

/** Rows of several projects, oldest first, at most `CARD_LIMITS.rows`; groups in the order of their oldest row. */
function grouped<R extends { at?: string; created_at?: string }>(
  parts: { project: string; count: number; truncated?: boolean; rows: R[] }[],
): {
  groups: { project: string; count: number; truncated?: true; rows: R[] }[];
  listed: number;
} {
  const when = (row: R): number => {
    const time = Date.parse(row.at ?? row.created_at ?? "");
    return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
  };
  const all = parts
    .flatMap((part) => part.rows.map((row) => ({ project: part.project, row })))
    .sort((a, b) => when(a.row) - when(b.row))
    .slice(0, CARD_LIMITS.rows);
  const order: string[] = [];
  for (const { project } of all) if (!order.includes(project)) order.push(project);
  for (const part of parts)
    if (part.count > 0 && !order.includes(part.project)) order.push(part.project);
  const groups = order.slice(0, CARD_LIMITS.rows).map((project) => {
    const part = parts.find((p) => p.project === project);
    return {
      project,
      count: part?.count ?? 0,
      ...(part?.truncated === true ? { truncated: true as const } : {}),
      rows: all.filter((entry) => entry.project === project).map((entry) => entry.row),
    };
  });
  return { groups, listed: all.length };
}

const listText = (
  what: string,
  total: number,
  groups: readonly { project: string }[],
  readWith: string,
): string => {
  const shown = Math.min(CARD_LIMITS.firstRows, total);
  const more = total - shown;
  const where = groups.length > 0 ? ` in ${andList(groups.map((g) => g.project))}` : "";
  const counted =
    total === 0 ? "nothing" : `${total} (${shown} shown${more > 0 ? `, ${more} more` : ""})`;
  return `Shown to the person: ${what}, ${counted}${where}. ${NOT_TOLD} ${readWith}.`;
};

// ── the cards ───────────────────────────────────────────────────────────────

const inboxRowOf = (item: Obj): InboxCardRow | undefined => {
  const kind = nameOf(item.kind);
  if (kind === undefined) return undefined;
  return compact({
    kind,
    id: nameOf(item.id),
    run_id: runIdOf(item.run_id),
    task_key: keyOf(item.task_key) ?? keyOf(item.key),
    title: titleOf(item.title),
    pipeline: nameOf(item.pipeline),
    node_slug: nameOf(item.node_slug),
    attempt: countOf(item.attempt),
    quiet_s: typeof item.quiet_s === "number" ? secondsOf(item.quiet_s) : undefined,
    why: nameOf(item.why),
    at: timeOf(item.at),
  });
};

async function inboxCard(args: CardArgs<"show_inbox">, reads: CardReads): Promise<Answer> {
  const projects = await reads.many(args.projects);
  const parts: { project: string; count: number; rows: InboxCardRow[] }[] = [];
  const problems: { project: string; reason: string }[] = [];
  for (const project of projects) {
    const answer = await read(project.host, "manager_inbox", {}, reads.signal);
    if (!answer.ok) {
      problems.push({ project: project.id, reason: str(answer.message, CARD_LIMITS.reason) ?? "" });
      continue;
    }
    const waiting = (Array.isArray(answer.waiting) ? answer.waiting : []) as Obj[];
    const kept = waiting.filter(
      (item) => args.kinds === undefined || (args.kinds as readonly unknown[]).includes(item.kind),
    );
    const rows = scrubbed(
      project.host,
      kept.map(inboxRowOf).filter((row): row is InboxCardRow => row !== undefined),
    );
    const total = args.kinds === undefined ? (countOf(answer.count) ?? rows.length) : rows.length;
    parts.push({ project: project.id, count: total, rows });
  }
  if (parts.length === 0 && problems.length > 0) {
    return fail(failure("HISTORY_UNAVAILABLE", `the inbox cannot be read: ${problems[0]?.reason}`));
  }
  const { groups, listed } = grouped(parts);
  const total = parts.reduce((sum, part) => sum + part.count, 0);
  const snapshot = snapshotOf("show_inbox", {
    total,
    listed,
    groups,
    ...(problems.length > 0 ? { problems: problems.slice(0, CARD_LIMITS.problems) } : {}),
  });
  if (!snapshot.ok) return snapshot;
  return {
    ok: true,
    resolved: {
      show: { tool: "show_inbox", uri: CARD_URIS.show_inbox, args, snapshot: snapshot.value },
      text: listText("the inbox, waiting", total, groups, "manager_inbox"),
      structured: { count: total, listed: Math.min(CARD_LIMITS.firstRows, total) },
    },
  };
}

const taskRowOf = (task: Obj): TaskCardRow | undefined => {
  const key = keyOf(task.key);
  const title = titleOf(task.title) ?? "";
  const status = nameOf(task.status);
  if (key === undefined || status === undefined) return undefined;
  return compact({
    key,
    title,
    status,
    state: nameOf(task.state),
    priority: nameOf(task.priority),
    source: nameOf(task.source),
    parent: keyOf(task.parent),
    run_count: countOf(task.run_count),
    needs_approval: task.needs_approval === true ? (true as const) : undefined,
    created_at: timeOf(task.created_at),
  });
};

/** The names a project's tracker has, from its schema; nothing when the tracker cannot say. */
async function trackerNames(
  service: TaskService,
  sources: readonly (string | undefined)[],
): Promise<{ statuses: Set<string>; priorities: Set<string> } | undefined> {
  const statuses = new Set<string>();
  const priorities = new Set<string>();
  for (const source of sources) {
    const schema = await service.schema(source === undefined ? {} : { source });
    if (!schema.ok) return undefined;
    for (const s of (schema.statuses ?? []) as { name?: unknown }[]) {
      if (typeof s.name === "string") statuses.add(s.name);
    }
    for (const p of (schema.priorities ?? []) as { name?: unknown }[]) {
      if (typeof p.name === "string") priorities.add(p.name);
    }
  }
  return { statuses, priorities };
}

async function tasksCard(args: CardArgs<"show_tasks">, reads: CardReads): Promise<Answer> {
  const projects = await reads.many(args.projects);
  const parts: { project: string; count: number; truncated?: boolean; rows: TaskCardRow[] }[] = [];
  const problems: { project: string; reason: string }[] = [];
  const problem = (project: string, reason: unknown) =>
    problems.push({ project, reason: str(reason, CARD_LIMITS.reason) ?? "it cannot be read" });
  const on = projects.filter((project) => {
    if (project.tasks !== undefined) return true;
    problem(project.id, "its tasks are off or cannot be opened");
    return false;
  });
  if (on.length === 0) {
    return fail(failure("TASKS_DISABLED", "no project named has tasks that can be opened"));
  }
  if (args.keys !== undefined) {
    const found = new Set<string>();
    const unread: string[] = [];
    for (const project of on) {
      const service = project.tasks as TaskService;
      const rows: TaskCardRow[] = [];
      for (const key of args.keys) {
        const answer = await service.get({ key });
        if (answer.ok) {
          const row = taskRowOf(answer.task as Obj);
          if (row !== undefined) {
            rows.push(row);
            found.add(key);
          }
        } else if (answer.code !== "TASK_NOT_FOUND") {
          unread.push(project.id);
          problem(project.id, answer.message);
          break;
        }
      }
      if (rows.length > 0) {
        parts.push({ project: project.id, count: rows.length, rows: scrubbed(project.host, rows) });
      }
    }
    const missing = args.keys.filter((key) => !found.has(key));
    if (missing.length > 0) {
      return fail(
        failure(
          "TASK_NOT_FOUND",
          `no tracker ${unread.length > 0 ? "that could be read " : ""}knows ${missing.join(", ")}: nothing is shown`,
        ),
      );
    }
  } else {
    // One list per source and status, each a call of the tracker: their number is bounded before the first one.
    // Several priorities are one list, filtered here, so they do not multiply the calls.
    const calls = (args.source?.length ?? 1) * (args.status?.length ?? 1);
    if (calls > CARD_LIMITS.values) {
      return fail(
        failure(
          "INVALID_ARGUMENTS",
          `${calls} lists of the tracker for one project are too many (at most ${CARD_LIMITS.values}): name fewer sources or statuses`,
        ),
      );
    }
    // Closed: a status or a priority is a name of the tracker, checked where the tracker can say.
    let checkable = 0;
    const statuses = new Set<string>();
    const priorities = new Set<string>();
    const sourceNames = new Set<string>();
    for (const project of on) {
      const service = project.tasks as TaskService;
      for (const source of service.sources) sourceNames.add(source.name);
      const own = (args.source ?? [undefined]).filter(
        (s) => s === undefined || service.sources.some((known) => known.name === s),
      );
      const names = own.length === 0 ? undefined : await trackerNames(service, own);
      if (names === undefined) continue;
      checkable++;
      for (const s of names.statuses) statuses.add(s);
      for (const p of names.priorities) priorities.add(p);
    }
    const unknownSource = (args.source ?? []).filter((s) => !sourceNames.has(s));
    if (unknownSource.length > 0) {
      return fail(
        failure(
          "INVALID_ARGUMENTS",
          `no project named has the task source ${unknownSource.join(", ")} (it has: ${[...sourceNames].join(", ")})`,
        ),
      );
    }
    if (checkable > 0) {
      const badStatus = (args.status ?? []).filter((s) => !statuses.has(s));
      if (badStatus.length > 0) {
        return fail(
          failure(
            "INVALID_ARGUMENTS",
            `the tracker has no status ${badStatus.join(", ")} (it has: ${[...statuses].join(", ")})`,
          ),
        );
      }
      const badPriority = (args.priority ?? []).filter((p) => !priorities.has(p));
      if (badPriority.length > 0) {
        return fail(
          failure(
            "INVALID_ARGUMENTS",
            priorities.size === 0
              ? "the tracker has no priorities"
              : `the tracker has no priority ${badPriority.join(", ")} (it has: ${[...priorities].join(", ")})`,
          ),
        );
      }
    }
    // One priority is the tracker's filter, as it matches it; several are matched here by name.
    const onePriority = args.priority?.length === 1 ? args.priority[0] : undefined;
    const asked =
      args.priority !== undefined && args.priority.length > 1 ? new Set(args.priority) : undefined;
    for (const project of on) {
      const service = project.tasks as TaskService;
      const byKey = new Map<string, TaskCardRow>();
      let truncated = false;
      let failed: unknown;
      const sources = (args.source ?? [undefined]).filter(
        (s) => s === undefined || service.sources.some((known) => known.name === s),
      );
      for (const source of sources) {
        for (const status of args.status ?? [undefined]) {
          if (reads.signal?.aborted === true) {
            return fail(failure("TASK_ADAPTER_FAILED", "the call was cancelled"));
          }
          const answer = await service.list({
            // A status names its own state: the tasks that are done are listed when asked for by status.
            state: status === undefined ? ["todo", "progress"] : [...TASK_STATES],
            limit: TASK_LIMITS.listMax,
            ...(status === undefined ? {} : { status }),
            ...(onePriority === undefined ? {} : { priority: onePriority }),
            ...(source === undefined ? {} : { source }),
            ...(args.parent === undefined ? {} : { parent: args.parent }),
          });
          if (!answer.ok) {
            failed = answer.message;
            continue;
          }
          if (answer.truncated === true || answer.next !== undefined) truncated = true;
          for (const task of (Array.isArray(answer.tasks) ? answer.tasks : []) as Obj[]) {
            const row = taskRowOf(task);
            if (row === undefined) continue;
            if (asked !== undefined && !asked.has(row.priority ?? "")) continue;
            byKey.set(row.key, row);
          }
        }
      }
      if (failed !== undefined && byKey.size === 0) {
        problem(project.id, failed);
        continue;
      }
      const rows = [...byKey.values()];
      parts.push({
        project: project.id,
        count: rows.length,
        ...(truncated ? { truncated } : {}),
        rows: scrubbed(project.host, rows),
      });
    }
    if (parts.length === 0) {
      return fail(
        failure("TASK_ADAPTER_FAILED", `the tasks cannot be listed: ${problems[0]?.reason ?? ""}`),
      );
    }
  }
  const { groups, listed } = grouped(parts);
  const total = parts.reduce((sum, part) => sum + part.count, 0);
  const snapshot = snapshotOf("show_tasks", {
    total,
    listed,
    groups,
    ...(problems.length > 0 ? { problems: problems.slice(0, CARD_LIMITS.problems) } : {}),
  });
  if (!snapshot.ok) return snapshot;
  return {
    ok: true,
    resolved: {
      show: { tool: "show_tasks", uri: CARD_URIS.show_tasks, args, snapshot: snapshot.value },
      text: listText("tasks", total, groups, "task_list"),
      structured: { count: total, listed: Math.min(CARD_LIMITS.firstRows, total) },
    },
  };
}

/** What waits in one run, as the inbox lists it. */
const waitsOf = (inbox: ToolResult, run: string): Obj[] =>
  inbox.ok && Array.isArray(inbox.waiting)
    ? (inbox.waiting as Obj[]).filter((item) => item.run_id === run)
    : [];

async function gateCard(args: CardArgs<"show_gate">, reads: CardReads): Promise<Answer> {
  const project = await reads.one(args.project);
  const { host } = project;
  const report = await read(host, "manager_run_report", { run_id: args.run }, reads.signal);
  if (!report.ok) return fail(report);
  const changes = await read(host, "manager_gate_changes", { run_id: args.run }, reads.signal);
  if (!changes.ok) return fail(changes);
  const gates = (Array.isArray(changes.gates) ? changes.gates : []) as {
    node_slug?: unknown;
    attempt?: unknown;
  }[];
  const at = gates.filter((g) => args.node === undefined || g.node_slug === args.node);
  if (at.length === 0) {
    return fail(
      failure(
        "NOT_AT_GATE",
        args.node === undefined
          ? `run ${args.run} does not wait at a gate: nothing is shown`
          : `run ${args.run} does not wait at the gate ${args.node}${gates.length > 0 ? ` (it waits at ${gates.map((g) => String(g.node_slug)).join(", ")})` : ""}: nothing is shown`,
      ),
    );
  }
  if (at.length > 1) {
    return fail(
      failure(
        "INVALID_ARGUMENTS",
        `run ${args.run} waits at several gates (${at.map((g) => String(g.node_slug)).join(", ")}): say which with node`,
      ),
    );
  }
  const gate = at[0] as { node_slug?: unknown; attempt?: unknown };
  const slug = nameOf(gate.node_slug) ?? "";
  const inbox = await read(host, "manager_inbox", {}, reads.signal);
  const fact = waitsOf(inbox, args.run).find(
    (item) => item.kind === "gate" && item.node_slug === slug,
  );
  const nodes = (Array.isArray(report.nodes) ? report.nodes : []) as { node?: unknown }[];
  const index = nodes.findIndex((n) => n.node === slug);
  const files = Array.isArray(changes.files) ? (changes.files as { lines?: unknown }[]) : [];
  const kind =
    changes.kind === "unavailable" || changes.kind === "no_repo" ? changes.kind : "changes";
  const tracker = report.tracker_task as { key?: unknown } | undefined;
  const snapshot = snapshotOf(
    "show_gate",
    scrubbed(
      host,
      compact({
        project: project.id,
        run_id: args.run,
        pipeline: nameOf(report.pipeline),
        slug: nameOf(report.slug),
        status: nameOf(report.status),
        task_key: keyOf(tracker?.key) ?? keyOf(fact?.task_key),
        title: titleOf(fact?.title),
        node_slug: slug,
        attempt: countOf(gate.attempt),
        since: timeOf(fact?.at),
        instructions: str(fact?.prompt, CARD_LIMITS.instructions),
        step: index < 0 ? undefined : { index: index + 1, of: nodes.length },
        changes: {
          kind,
          files: files.length + (countOf(changes.files_omitted) ?? 0),
          lines: files.reduce((sum, f) => sum + (countOf(f.lines) ?? 0), 0),
        },
        attachments:
          (Array.isArray(changes.attachments) ? changes.attachments.length : 0) +
          (countOf(changes.attachments_omitted) ?? 0),
      }) as CardSnapshot<"show_gate">,
    ),
  );
  if (!snapshot.ok) return snapshot;
  return {
    ok: true,
    resolved: {
      show: { tool: "show_gate", uri: CARD_URIS.show_gate, args, snapshot: snapshot.value },
      text: `Shown to the person: the gate ${slug} of run ${args.run} in ${project.id}. ${NOT_TOLD} manager_inbox.`,
      structured: {
        files: snapshot.value.changes.files,
        attachments: snapshot.value.attachments,
      },
    },
  };
}

async function runCard(args: CardArgs<"show_run">, reads: CardReads): Promise<Answer> {
  const project = await reads.one(args.project);
  const { host } = project;
  const report = await read(host, "manager_run_report", { run_id: args.run }, reads.signal);
  if (!report.ok) return fail(report);
  const inbox = await read(host, "manager_inbox", {}, reads.signal);
  const nodes = (Array.isArray(report.nodes) ? report.nodes : []) as Obj[];
  const steps = nodes
    .map((node) => {
      const name = nameOf(node.node);
      return name === undefined
        ? undefined
        : {
            node: name,
            gate: node.gate === true,
            attempts: countOf(node.attempts) ?? 0,
            seconds: secondsOf(node.seconds),
          };
    })
    .filter((step) => step !== undefined);
  const kept = steps.slice(0, CARD_LIMITS.steps);
  const omitted = steps.length - kept.length + (countOf(report.nodes_omitted) ?? 0);
  const tracker = report.tracker_task as { key?: unknown } | undefined;
  const waiting = waitsOf(inbox, args.run)
    .slice(0, CARD_LIMITS.steps)
    .map((item) =>
      compact({
        kind: nameOf(item.kind) ?? "waiting",
        node_slug: nameOf(item.node_slug),
        attempt: countOf(item.attempt),
      }),
    );
  const snapshot = snapshotOf(
    "show_run",
    scrubbed(
      host,
      compact({
        project: project.id,
        run_id: args.run,
        pipeline: nameOf(report.pipeline),
        slug: nameOf(report.slug),
        status: nameOf(report.status) ?? "unknown",
        task_key: keyOf(tracker?.key),
        total_s: secondsOf(report.total_s),
        work_s: secondsOf(report.work_s),
        waiting_s: secondsOf(report.waiting_s),
        steps: kept,
        steps_omitted: omitted > 0 ? omitted : undefined,
        waiting,
      }) as CardSnapshot<"show_run">,
    ),
  );
  if (!snapshot.ok) return snapshot;
  return {
    ok: true,
    resolved: {
      show: { tool: "show_run", uri: CARD_URIS.show_run, args, snapshot: snapshot.value },
      text: `Shown to the person: run ${args.run} (${snapshot.value.status}) in ${project.id}. ${NOT_TOLD} manager_run_report.`,
      structured: { steps: steps.length, waiting: waiting.length },
    },
  };
}

async function taskCard(args: CardArgs<"show_task">, reads: CardReads): Promise<Answer> {
  const project = await reads.one(args.project);
  if (project.tasks === undefined) {
    return fail(
      failure("TASKS_DISABLED", `the tasks of project ${project.id} are off or cannot be opened`),
    );
  }
  const answer = await project.tasks.get({ key: args.key });
  if (!answer.ok) return fail(answer);
  const task = answer.task as Obj;
  const row = taskRowOf(task);
  if (row === undefined) {
    return fail(failure("TASK_ADAPTER_FAILED", `task ${args.key} cannot be shown`));
  }
  const subtasks = task.subtasks as { done?: unknown; total?: unknown } | undefined;
  const done = countOf(subtasks?.done);
  const total = countOf(subtasks?.total);
  const snapshot = snapshotOf(
    "show_task",
    scrubbed(
      project.host,
      compact({
        project: project.id,
        key: row.key,
        title: row.title,
        status: row.status,
        state: row.state,
        priority: row.priority,
        type: nameOf(task.type),
        source: row.source,
        parent: row.parent,
        url: str(task.url, 1_000),
        runs: Array.isArray(task.runs) ? task.runs.length : 0,
        subtasks: done === undefined || total === undefined ? undefined : { done, total },
        needs_approval: row.needs_approval,
      }) as CardSnapshot<"show_task">,
    ),
  );
  if (!snapshot.ok) return snapshot;
  return {
    ok: true,
    resolved: {
      show: { tool: "show_task", uri: CARD_URIS.show_task, args, snapshot: snapshot.value },
      text: `Shown to the person: task ${row.key} (${snapshot.value.status}) in ${project.id}. ${NOT_TOLD} task_get.`,
      structured: { runs: snapshot.value.runs },
    },
  };
}

async function proposalCard(
  args: CardArgs<"show_plugin_proposal">,
  reads: CardReads,
): Promise<Answer> {
  if (reads.pluginProposal === undefined) {
    return {
      ok: false,
      failure: failure("HISTORY_UNAVAILABLE", "this node keeps no proposals of plugins"),
    };
  }
  const found = await reads.pluginProposal(args.proposal);
  if (found === undefined) {
    return {
      ok: false,
      failure: failure(
        "INVALID_ARGUMENTS",
        `no proposal ${args.proposal} waits: the person started developing it or dismissed it`,
      ),
    };
  }
  const snapshot = checkCardSnapshot("show_plugin_proposal", found);
  if (!snapshot.ok) {
    return { ok: false, failure: failure("INVALID_ARGUMENTS", snapshot.message, snapshot.issues) };
  }
  return {
    ok: true,
    resolved: {
      show: {
        tool: "show_plugin_proposal",
        uri: CARD_URIS.show_plugin_proposal,
        args,
        snapshot: snapshot.value,
      },
      text: `Shown to the person: the proposal ${args.proposal} of a plugin (${snapshot.value.kind}). They start developing it or dismiss it in the card; nothing is built until they start it.`,
      structured: {},
    },
  };
}

/**
 * One call of a card's tool, resolved: the arguments checked strictly, the things they name found, the snapshot
 * taken. Never throws for a bad call; a `KodelError` of the reads (an unknown project) is the caller's to shape.
 */
export async function resolveCard(
  tool: CardTool,
  raw: unknown,
  reads: CardReads,
): Promise<{ ok: true; resolved: CardResolved } | ToolFailure> {
  const checked = checkCardArgs(tool, raw);
  if (!checked.ok) return failure("INVALID_ARGUMENTS", checked.message, checked.issues);
  let answer: Answer;
  switch (tool) {
    case "show_inbox":
      answer = await inboxCard(checked.value as CardArgs<"show_inbox">, reads);
      break;
    case "show_tasks":
      answer = await tasksCard(checked.value as CardArgs<"show_tasks">, reads);
      break;
    case "show_gate":
      answer = await gateCard(checked.value as CardArgs<"show_gate">, reads);
      break;
    case "show_run":
      answer = await runCard(checked.value as CardArgs<"show_run">, reads);
      break;
    case "show_task":
      answer = await taskCard(checked.value as CardArgs<"show_task">, reads);
      break;
    case "show_plugin_proposal":
      answer = await proposalCard(checked.value as CardArgs<"show_plugin_proposal">, reads);
      break;
  }
  return answer.ok ? answer : answer.failure;
}
