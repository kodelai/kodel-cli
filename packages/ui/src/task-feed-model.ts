/**
 * The task screen of the workspace (`task-feed.tsx`): one feed of a run, its steps as cards, the gate or the stopped
 * agent pinned above the composer, and the run's panel. The model is `@kodel-ai/run-feed`; this file only glues it to
 * the screen: which card goes where, what its collapsed row says, the rail, the changes and the time. Pure, so a test
 * reads it without a browser.
 */
import type { GateDetail, WebDiffRow } from "@kodel-ai/node-client";
import {
  baseEntry,
  currentStep,
  type FeedEntry,
  type FeedView,
  mergeRunCards,
  parseTs,
  RUN_FEED_STREAM_EVENTS,
  type RunFeedStreamEvent,
  type RunStartInfo,
  type RunStep,
  type RunView,
  showAttempt,
  stepLabel,
} from "@kodel-ai/run-feed";

/** The id of a step's card in the feed, as `runCards` of `@kodel-ai/run-feed` names it. */
export const cardIdOf = (runId: string, step: Pick<RunStep, "slug" | "attempt">): string =>
  `run:${runId}:${step.slug}:${step.attempt}`;

/** A card of the feed: one attempt of one step. */
export interface StepCard {
  entry: FeedEntry;
  runId: string;
  step: RunStep;
}

/** A grey line between the cards: the run started, went on after a decision, a step's state the node reported. */
export interface SystemLine {
  id: string;
  text: string;
  at: string;
}

/** What the person asked the run to do: the first message of the feed. */
export interface TaskAsk {
  /** The run's task, when it was started for one. */
  key?: string;
  title: string;
  body?: string;
}

export type FeedItem =
  | { kind: "ask"; ask: TaskAsk }
  | { kind: "entry"; entry: FeedEntry }
  | { kind: "card"; card: StepCard; log: FeedEntry[] }
  | { kind: "system"; line: SystemLine };

const ACTIVE = new Set(["running", "waiting"]);
const isActive = (s: RunStep) => ACTIVE.has(s.status);

/** Who works the step, as the card's label says it: an agent, a command, or the person. */
export type HolderLabel = "agent" | "command" | "you" | "kodel";

export function holderLabel(step: RunStep): HolderLabel {
  if (step.holder?.kind === "human") return "you";
  if (step.check) return "command";
  if (step.statusChange || step.holder?.kind === "platform") return "kodel";
  return "agent";
}

/** A step an agent works (this session, an earlier one of the run, or a delegate): its log is in the feed. */
export const isAgentStep = (step: RunStep): boolean => holderLabel(step) === "agent";

/**
 * The cards of a run, one per attempt, placed as `runCards` of `@kodel-ai/run-feed` places them: a step at its start,
 * a decided gate at its decision. The node serves the run as a `RunView`, not as its detail, so the cards are made
 * from the view. A gate that waits gets a card too (at its start, else at the end): the feed ends where the run is.
 */
export function stepCards(run: RunView): StepCard[] {
  const cards: StepCard[] = [];
  for (const step of run.steps) {
    if (step.status === "pending" || step.status === "skipped") continue;
    const human = step.holder?.kind === "human";
    const at =
      human && !isActive(step)
        ? (step.endedAt ?? step.startedAt)
        : (step.startedAt ?? step.endedAt ?? (human ? "" : undefined));
    if (at === undefined) continue;
    const entry = baseEntry(cardIdOf(run.runId, step), "pipeline_step", at);
    entry.title = step.slug;
    entry.between_turns = true;
    cards.push({ entry, runId: run.runId, step });
  }
  return cards;
}

const later = (at: string, ms: number): string => {
  const t = parseTs(at);
  return Number.isFinite(t) ? new Date(t + ms).toISOString() : at;
};

/** The grey lines of a run: its start, and the run going on after each decision of the person. */
export function systemLines(run: RunView, start: RunStartInfo | null): SystemLine[] {
  const lines: SystemLine[] = [];
  if (start) {
    lines.push({
      id: `sys:start:${run.runId}`,
      text: `run started · pipeline ${start.pipelineName}`,
      at: start.startedAt,
    });
  }
  const started = run.steps.filter((s) => s.startedAt !== undefined);
  for (const gate of run.steps) {
    if (gate.holder?.kind !== "human" || !gate.endedAt) continue;
    if (gate.status !== "approved" && gate.status !== "rejected") continue;
    const decided = parseTs(gate.endedAt);
    const next = started
      .filter((s) => s !== gate && parseTs(s.startedAt) >= decided)
      .sort((a, b) => parseTs(a.startedAt) - parseTs(b.startedAt))[0];
    if (!next) continue;
    lines.push({
      id: `sys:decided:${run.runId}:${gate.slug}:${gate.attempt}`,
      text:
        gate.status === "approved"
          ? `approved, on to ${stepLabel(next)}`
          : `sent back to ${stepLabel(next)} after your decision`,
      // Just after the gate's card, which stands at the same moment.
      at: later(gate.endedAt, 1),
    });
  }
  const end = runEndLine(run);
  if (end) lines.push(end);
  return lines;
}

/** The last line of a run that is over: how it ended, after everything else it did. */
function runEndLine(run: RunView): SystemLine | undefined {
  if (run.status === "running") return undefined;
  const times = run.steps
    .flatMap((s) => [s.endedAt, s.startedAt])
    .filter((t): t is string => t !== undefined && Number.isFinite(parseTs(t)));
  const last = times.sort((a, b) => parseTs(a) - parseTs(b)).at(-1);
  const at =
    run.endedAt !== undefined && (last === undefined || parseTs(run.endedAt) > parseTs(last))
      ? run.endedAt
      : last === undefined
        ? (run.endedAt ?? run.startedAt)
        : later(last, 2);
  if (at === undefined) return undefined;
  return { id: `sys:end:${run.runId}`, text: `run ${run.status}`, at };
}

/** What the panel says of the run's agent: once the run is over its session ended with it, however it was closed. */
export function agentStateWord(state: string, live: boolean): string {
  return live ? state : "finished";
}

/** What a `pipeline.step` line the node sent and no card took says: a restart, a resume. */
function stepEventText(entry: FeedEntry): string {
  const word = entry.decision === "restarted" ? "agent restarted" : entry.decision || "changed";
  return `${entry.title} · ${word}`;
}

/**
 * The log of a step's card: the agent's lines of that attempt. `stepLogs` keeps one list per attempt of the run's
 * sessions; they are matched to the agent's attempts of the step from the end, as `pairStepSubagents` does, since an
 * early attempt may have left no lines.
 */
export function cardLog(run: RunView, view: FeedView, step: RunStep): FeedEntry[] {
  if (!isAgentStep(step)) return [];
  const chunks = view.stepLogs[`${run.runId}:${step.slug}`] ?? [];
  const attempts = run.steps
    .filter((s) => s.slug === step.slug && isAgentStep(s))
    .sort((a, b) => a.attempt - b.attempt);
  const at = attempts.findIndex((s) => s.attempt === step.attempt);
  const idx = chunks.length - attempts.length + at;
  return idx >= 0 && at >= 0 ? (chunks[idx] ?? []) : [];
}

/**
 * What the person asked, from the run's task text (a task's title, a blank line, its body): the first line is the
 * title. Nothing when the node sent no text.
 */
export function taskAskOf(run: RunView, start: RunStartInfo | null): TaskAsk | null {
  const text = start?.task?.trim();
  if (!text) return null;
  const [first = "", ...rest] = text.split("\n");
  const body = rest.join("\n").trim();
  const key = run.taskKey ?? start?.taskKey;
  return {
    ...(key ? { key } : {}),
    title: first.trim(),
    ...(body ? { body } : {}),
  };
}

/**
 * The feed in order: what the person asked, the run's start, then the person's and the agent's lines outside steps,
 * the cards and the grey lines, by time. The start goes first whatever its time says: a step entered in the same
 * moment (or a clock that put it a little earlier) must not stand above it.
 */
export function feedItems(run: RunView, start: RunStartInfo | null, view: FeedView): FeedItem[] {
  const cards = stepCards(run);
  const all = systemLines(run, start);
  const startId = `sys:start:${run.runId}`;
  const head = all.find((l) => l.id === startId);
  const lines = all.filter((l) => l !== head);
  const byId = new Map(cards.map((c) => [c.entry.id, c]));
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const merged = mergeRunCards(
    view.entries,
    [
      ...cards,
      ...lines.map((l) => ({
        entry: { ...baseEntry(l.id, "pipeline_step", l.at), between_turns: true },
        runId: run.runId,
      })),
    ],
    view.steps,
  );
  const ask = taskAskOf(run, start);
  const asked = start?.task?.trim();
  // The person's messages the run opened with (a session that kept the first message as a turn) go before the
  // start, as what was asked; one that says what the ask already says is not shown twice.
  const startAt = parseTs(head?.at);
  const opening: FeedEntry[] = [];
  let i = 0;
  for (let e = merged[i]; e?.kind === "prompt" && parseTs(e.at) <= startAt; e = merged[++i]) {
    if (!asked || e.text?.trim() !== asked) opening.push(e);
  }
  const top: FeedItem[] = [
    ...(ask ? [{ kind: "ask", ask } as const] : []),
    ...opening.map((entry) => ({ kind: "entry", entry }) as const),
    ...(head ? [{ kind: "system", line: head } as const] : []),
  ];
  const rest = merged.slice(i).map((entry): FeedItem => {
    const card = byId.get(entry.id);
    if (card) return { kind: "card", card, log: cardLog(run, view, card.step) };
    const line = lineById.get(entry.id);
    if (line) return { kind: "system", line };
    if (entry.kind === "pipeline_step" && view.steps[entry.id]) {
      return { kind: "system", line: { id: entry.id, text: stepEventText(entry), at: entry.at } };
    }
    return { kind: "entry", entry };
  });
  return [...top, ...rest];
}

// Words and numbers.

/** Tools of the engines whose names say nothing to a person, by their raw name. */
const TOOL_WORDS: Record<string, string> = {
  ToolSearch: "load tools",
};

/**
 * A tool's name as a person reads it: a tool of an MCP server is `<server> · <tool words>` (`kodel · next step` for
 * `mcp__kodel__pipeline_next_step`: kodel's `pipeline_` says nothing), an engine's own tool keeps its name with a capital
 * (`Read`, `Bash`). The raw name stays for a tooltip and the technical details.
 */
export function toolLabel(raw: string): string {
  const name = raw.trim();
  if (!name) return "tool";
  const known = TOOL_WORDS[name];
  if (known) return known;
  const mcp = /^mcp__(.+?)__(.+)$/i.exec(name);
  if (mcp) {
    const server = mcp[1] ?? "";
    const tool = server === "kodel" ? (mcp[2] ?? "").replace(/^pipeline_/, "") : (mcp[2] ?? "");
    const words = tool.replace(/[_-]+/g, " ").trim();
    return words ? `${server} · ${words}` : server;
  }
  return name[0]?.toUpperCase() + name.slice(1);
}

/**
 * The comments the agent recorded at a gate, as far as the feed shows them: one mark for each of its calls of
 * `pipeline_report_result`, which changes when the call has its result. The gate's detail is read again when it changes, so what the agent
 * wrote while the gate waits shows in its comments without a step of the run changing.
 */
export function reportsKey(view: Pick<FeedView, "entries"> | undefined): string {
  if (view === undefined) return "";
  return view.entries
    .filter((e) => e.kind === "tool_call" && /(^|__)pipeline_report_result$/.test(e.tool_name))
    .map((e) => `${e.id}${e.pending ? "" : "+"}`)
    .join(",");
}

/** `2m 40s`, `3s`, `1h 05m`. */
export function spanText(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** `2:40` on the rail. */
export function clockSpan(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  if (m >= 60) return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}h`;
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

/** `38k`, `1.2M`, `950`. */
export function tokensText(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export const costText = (usd: number | undefined): string =>
  usd === undefined || !Number.isFinite(usd) ? "" : `$${usd.toFixed(2)}`;

/** How long an attempt took, or has taken so far. */
export function stepSpan(step: RunStep, now: number): number | undefined {
  if (step.metrics?.durationMs !== undefined && !isActive(step)) return step.metrics.durationMs;
  const from = parseTs(step.startedAt);
  if (!Number.isFinite(from)) return step.metrics?.durationMs;
  const to = isActive(step) ? now : parseTs(step.endedAt);
  return Number.isFinite(to) && to >= from ? to - from : step.metrics?.durationMs;
}

/** `21:36`, in the time of this device. */
export function clockOf(at: string | undefined): string {
  const t = parseTs(at);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** The symbol in a status circle. */
export function statusMark(step: Pick<RunStep, "status">): string {
  switch (step.status) {
    case "passed":
    case "approved":
      return "✓";
    case "failed":
      return "✕";
    case "rejected":
      return "↩";
    case "running":
      return "●";
    case "waiting":
      return "!";
    case "skipped":
      return "–";
    default:
      return "";
  }
}

/** One piece of a card's collapsed row; `art` is the name of what the step left. */
export interface MetaPart {
  text: string;
  art?: boolean;
}

const lines = (step: RunStep) =>
  step.metrics?.linesAdded !== undefined || step.metrics?.linesRemoved !== undefined
    ? `+${step.metrics?.linesAdded ?? 0} −${step.metrics?.linesRemoved ?? 0}`
    : "";

/** What a card says on its collapsed row: time, tokens, cost, lines, what it left, or how a gate was decided. */
export function cardMeta(step: RunStep, now: number): MetaPart[] {
  const parts: string[] = [];
  const label = holderLabel(step);
  if (label === "you") {
    if (step.status === "waiting") return [{ text: "waiting for you" }];
    const word = step.status === "approved" ? "approved" : "sent back";
    return [{ text: `${word} ${clockOf(step.endedAt)}`.trim() }];
  }
  const span = spanText(stepSpan(step, now));
  if (label === "command") {
    const c = step.metrics?.checks;
    if (c) {
      const total = c.passed + c.failed;
      parts.push(c.failed > 0 ? `${c.failed} of ${total} failed` : `${c.passed} of ${total}`);
    } else if (step.status === "failed" && step.check?.exitCode !== undefined) {
      parts.push(`exit ${step.check.exitCode}`);
    }
    if (step.status === "running") parts.push(`running ${span}`.trim());
    else parts.push(span);
    return parts.filter(Boolean).map((text) => ({ text }));
  }
  if (step.status === "running" && step.agentStopped !== undefined) {
    parts.push(agentStoppedWords(step));
  } else if (step.status === "running") parts.push(`running ${span}`.trim());
  else if (step.status === "failed" && step.stopped) parts.push("stopped");
  else parts.push(span);
  const tok = tokensText(step.metrics?.tokens);
  if (tok) parts.push(`${tok} tok`);
  if (step.status !== "running") {
    parts.push(costText(step.metrics?.costUsd));
    parts.push(lines(step));
  }
  const out: MetaPart[] = parts.filter(Boolean).map((text) => ({ text }));
  const art = step.artifacts?.[0];
  if (art && step.status !== "running") out.push({ text: art.name, art: true });
  return out;
}

/** One element of the run panel's rail: an attempt, the card it scrolls the feed to. */
export interface RailItem {
  key: string;
  step: RunStep;
  label: string;
  /** The attempt, when the step has more than one. */
  attempt?: number;
  meta: string;
  /** The step the run is at. */
  current: boolean;
  /** Not started yet: nothing to scroll to. */
  todo: boolean;
}

export function railOf(run: RunView, now: number): RailItem[] {
  const cur = currentStep(run);
  const live = run.status === "running";
  return run.steps.map((step) => {
    const label = holderLabel(step);
    let meta = "";
    if (
      step.status === "waiting" ||
      (step.status === "running" && step.agentStopped !== undefined)
    ) {
      meta = "waiting";
    } else if (label === "you" && step.status === "approved") meta = "approved";
    else if (label === "you" && step.status === "rejected") meta = "sent back";
    else if (step.status === "failed") meta = "failed";
    else if (step.status === "running") {
      meta = ["running", tokensText(step.metrics?.tokens)].filter(Boolean).join(" · ");
    } else if (step.status === "passed") {
      const c = step.metrics?.checks;
      meta = [
        label === "command" && c ? `${c.passed}/${c.passed + c.failed}` : "",
        label === "command" ? spanText(stepSpan(step, now)) : clockSpan(stepSpan(step, now)),
        tokensText(step.metrics?.tokens),
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (step.status === "skipped") meta = "skipped";
    return {
      key: `${step.slug}:${step.attempt}`,
      step,
      label: stepLabel(step),
      ...(showAttempt(step) ? { attempt: step.attempt } : {}),
      meta,
      current: live && step === cur && isActive(step),
      todo: step.status === "pending",
    };
  });
}

/** A file the run changed, as the node reads it from the working copy: the path and the lines it changed. */
export interface ChangedFile {
  path: string;
  lines: number;
}

/** The run's changed files as the node gives them, or why it gives none (`note`). */
export interface RunChanges {
  files: ChangedFile[];
  /** Files the node counted but did not list. */
  more: number;
  note?: string;
}

/**
 * The files the run changed, from the node (its detail's `changes`, read from the working copy), not from the agent's
 * calls in the feed: a file written by a shell command or a tool the feed does not read as an edit is still there.
 * Nothing while the detail is not read.
 */
export function runChangesOf(detail: GateDetail | undefined): RunChanges | undefined {
  const c = detail?.changes;
  if (!c) return undefined;
  switch (c.kind) {
    case "files":
      return {
        files: c.files.map(([path, lines]) => ({ path, lines })),
        more: Math.max(0, c.totalFiles - c.files.length),
      };
    case "none":
      return { files: [], more: 0 };
    case "no_repo":
      return { files: [], more: 0, note: "This project is not a git repository." };
    default:
      return { files: [], more: 0, note: `Changes can't be read: ${c.reason}` };
  }
}

/** A shell line that only decides a gate (`kodel gate approve <run> …`): the window has the buttons for that. */
const DECISION_HINT =
  /^(?:(?:node|bun|bunx|npx)\s+)?\S*kodel(?:\.js)?\s+(?:--?[\w-]+(?:[ =]\S+)?\s+)*gate\s+(?:approve|reject)\b/;

const isDecisionHint = (line: string): boolean =>
  DECISION_HINT.test(
    line
      .trim()
      .replace(/^(?:[-*+]\s+|>\s*)/, "")
      .replace(/^`+|`+$/g, "")
      .replace(/^\$\s*/, "")
      .trim(),
  );

/**
 * The agent's text without the commands that decide a gate: a code block of nothing else, or a line that is only
 * one. The person decides with the buttons of the window, not in a terminal.
 */
export function withoutDecisionHints(text: string): string {
  const out: string[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = /^\s*(```|~~~)/.exec(line)?.[1];
    if (fence) {
      let end = i + 1;
      while (end < lines.length && !(lines[end] ?? "").trim().startsWith(fence)) end++;
      const body = lines.slice(i + 1, end).filter((l) => l.trim() !== "");
      if (!(body.length > 0 && body.every(isDecisionHint))) out.push(...lines.slice(i, end + 1));
      i = end;
      continue;
    }
    if (line.trim() !== "" && isDecisionHint(line)) continue;
    out.push(line);
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The agent's note of one attempt that leads into a gate. */
export interface GateNote {
  /** The card of the attempt. */
  key: string;
  step: RunStep;
  text: string;
  /** The step's summary (its note to the person), or, with none, the agent's last words in the attempt. */
  from: "summary" | "log";
}

/** What a gate asks the person to look at: the notes of the steps that lead into it, and the files the run changed. */
export interface GateReview {
  notes: GateNote[];
  /** Nothing while the node's detail is not read. */
  changes: RunChanges | undefined;
}

const closedBy = (s: RunStep, until: number) =>
  s.endedAt !== undefined && !isActive(s) && !(parseTs(s.endedAt) > until);

/** The last attempt of `slug` that closed by `until`. */
function lastClosed(run: RunView, slug: string, until: number): RunStep | undefined {
  return run.steps
    .filter((s) => s.slug === slug && closedBy(s, until))
    .sort((a, b) => a.attempt - b.attempt)
    .at(-1);
}

/**
 * The agent attempts that lead into a gate by the pipeline's graph: back along the incoming edges, through the steps
 * no agent works (a command, a join), never past another gate; one per branch, in the order they closed. A step not
 * run on this way (an edge not taken) leads nowhere. With no graph from the source, the last agent attempt before it.
 */
export function leadsOf(run: RunView, gate: RunStep): RunStep[] {
  const at = parseTs(gate.startedAt);
  const until = Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
  const byEnd = (a: RunStep, b: RunStep) => parseTs(a.endedAt) - parseTs(b.endedAt);
  if (gate.inputs === undefined) {
    const last = run.steps
      .filter((s) => isAgentStep(s) && closedBy(s, until))
      .sort(byEnd)
      .at(-1);
    return last ? [last] : [];
  }
  const out: RunStep[] = [];
  const seen = new Set<string>([gate.slug]);
  const walk = (slugs: string[]) => {
    for (const slug of slugs) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      const step = lastClosed(run, slug, until);
      if (!step) continue;
      if (isAgentStep(step)) out.push(step);
      else if (holderLabel(step) !== "you") walk(step.inputs ?? []);
    }
  };
  walk(gate.inputs);
  return out.sort(byEnd);
}

/** The agent's last words in an attempt, from its log in the feed. */
function lastWords(run: RunView, view: FeedView, step: RunStep): string {
  const said = cardLog(run, view, step).filter((e) => e.kind === "response" && e.text?.trim());
  return said.at(-1)?.text ?? "";
}

/**
 * The review of the gate that waits: the note of each attempt that leads into it (its summary, else its last words;
 * the commands that decide a gate taken out), and the run's changed files from the node. With no note at all, the
 * agent's last message the node read before the gate.
 */
export function gateReviewOf(
  run: RunView,
  view: FeedView,
  gate: { slug: string } | null,
  detail: GateDetail | undefined,
): GateReview | undefined {
  if (!gate) return undefined;
  const step = run.steps.findLast((s) => s.slug === gate.slug && s.status === "waiting");
  if (!step) return undefined;
  const notes: GateNote[] = [];
  for (const lead of leadsOf(run, step)) {
    const summary = withoutDecisionHints(lead.summary ?? "");
    const text = summary || withoutDecisionHints(lastWords(run, view, lead));
    if (!text) continue;
    notes.push({
      key: cardIdOf(run.runId, lead),
      step: lead,
      text,
      from: summary ? "summary" : "log",
    });
  }
  const report =
    detail?.kind === "gate" && detail.node === gate.slug ? detail.report?.text : undefined;
  const fallback = report ? withoutDecisionHints(report) : "";
  if (notes.length === 0 && fallback) {
    notes.push({ key: cardIdOf(run.runId, step), step, text: fallback, from: "log" });
  }
  return { notes, changes: runChangesOf(detail) };
}

const sameFile = (called: string, changed: string) =>
  called === changed || called.endsWith(`/${changed}`);

const isWrite = (e: FeedEntry) =>
  e.kind === "tool_call" &&
  e.status !== "error" &&
  e.file_path !== undefined &&
  (e.edit === true ||
    e.change_kind !== undefined ||
    e.lines_added !== undefined ||
    e.lines_removed !== undefined);

/**
 * The changed files each finished agent attempt shows, by card id. The node says which files the run changed, not which
 * attempt changed them: an attempt gets the files its own edits name, and a file no edit names (written by a command)
 * goes to the last finished agent attempt.
 */
export function filesOfAttempts(
  run: RunView,
  view: FeedView,
  changes: RunChanges | undefined,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!changes || changes.files.length === 0) return out;
  const done = run.steps.filter(
    (s) => isAgentStep(s) && s.endedAt !== undefined && !isActive(s) && s.status !== "pending",
  );
  const named = new Set<string>();
  for (const step of done) {
    const written = cardLog(run, view, step).filter(isWrite);
    const mine = changes.files
      .map((f) => f.path)
      .filter((p) => written.some((e) => e.file_path !== undefined && sameFile(e.file_path, p)));
    for (const p of mine) named.add(p);
    if (mine.length > 0) out.set(cardIdOf(run.runId, step), mine);
  }
  const last = done.at(-1);
  const rest = changes.files.map((f) => f.path).filter((p) => !named.has(p));
  if (last && rest.length > 0) {
    const id = cardIdOf(run.runId, last);
    out.set(id, [...(out.get(id) ?? []), ...rest]);
  }
  return out;
}

/** The lines a file's diff adds and removes. */
export function diffStat(rows: WebDiffRow[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const r of rows) {
    if (r.kind === "add") added++;
    else if (r.kind === "del") removed++;
  }
  return { added, removed };
}

/** What the steps of the run left, each name once, with the file of its latest version where it has one. */
export function artifactsOf(run: RunView): { name: string; fileId?: string }[] {
  const byName = new Map<string, { name: string; fileId?: string }>();
  for (const s of run.steps) {
    for (const a of s.artifacts ?? []) {
      const was = byName.get(a.name);
      const fileId = a.fileId ?? was?.fileId;
      // A name keeps its first place; a later version only changes its file.
      byName.set(a.name, fileId === undefined ? { name: a.name } : { name: a.name, fileId });
    }
  }
  return [...byName.values()];
}

/** A part of the run's time: a step's work (all its attempts), or the time it waited for the person. */
export interface TimePart {
  key: string;
  label: string;
  ms: number;
  wait: boolean;
}

export interface RunTime {
  parts: TimePart[];
  totalMs: number;
  tokens: number;
  costUsd: number;
}

/** Where the run's time went, step by step in the order they first ran, and what it spent. */
export function timeOf(run: RunView, now: number): RunTime {
  const parts = new Map<string, TimePart>();
  let tokens = 0;
  let costUsd = 0;
  for (const s of run.steps) {
    tokens += s.metrics?.tokens ?? 0;
    costUsd += s.metrics?.costUsd ?? 0;
    const ms = stepSpan(s, now);
    if (ms === undefined || ms <= 0) continue;
    const wait = s.holder?.kind === "human";
    const key = wait ? "wait" : s.slug;
    const p = parts.get(key) ?? {
      key,
      label: wait ? "waited for you" : stepLabel(s).toLowerCase(),
      ms: 0,
      wait,
    };
    p.ms += ms;
    parts.set(key, p);
  }
  // The wait goes last, as the legend reads it.
  const list = [...parts.values()].sort((a, b) => Number(a.wait) - Number(b.wait));
  return { parts: list, totalMs: list.reduce((n, p) => n + p.ms, 0), tokens, costUsd };
}

/**
 * The step whose agent ended its turn without handing it in, as the node marks it (`agentStopped`): the agent lives
 * but nothing wakes it, so the run waits for the person to write to it. Nothing once the run ended.
 */
export function idleAgentStep(run: RunView): RunStep | null {
  if (run.status !== "running") return null;
  const cur = currentStep(run);
  return cur?.status === "running" && cur.agentStopped !== undefined ? cur : null;
}

/** `Waiting for you · the agent stopped (17:37)`: what an idle agent's step and the run say. */
export function agentStoppedWords(step: RunStep): string {
  const at = clockOf(step.agentStopped);
  return `Waiting for you · the agent stopped${at === "" ? "" : ` (${at})`}`;
}

/** The states of an agent that is gone: its holder ended, was killed or lost. */
const GONE = new Set(["exited", "killed", "lost"]);

/**
 * The step whose agent is gone while the run still goes: the card the pinned "the agent stopped" refers to. Nothing
 * when a gate waits (the person decides there), when the run ended, or when no agent works the current step.
 */
export function stoppedAgentStep(
  run: RunView,
  agent: { state: string } | undefined,
): RunStep | null {
  if (run.status !== "running" || agent === undefined || !GONE.has(agent.state)) return null;
  const cur = currentStep(run);
  if (cur?.status !== "running" || !isAgentStep(cur)) return null;
  return cur;
}

/**
 * Whether a card opens by itself: the step that runs, an agent's step that stopped, and the gate the run waits at
 * (its card holds what to decide; the pinned bar only the buttons).
 */
export function openByDefault(
  step: RunStep,
  stopped: RunStep | null,
  gate: { slug: string } | null = null,
): boolean {
  return (
    step.status === "running" ||
    step === stopped ||
    (step.status === "waiting" && gate?.slug === step.slug)
  );
}

/** The first and last lines of a long output: a card shows the tail. */
export function tail(text: string | undefined, max = 30): string {
  if (!text) return "";
  const all = text.replace(/\s+$/, "").split("\n");
  return all.length <= max ? all.join("\n") : ["…", ...all.slice(-max)].join("\n");
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * One frame of the run's stream, from its SSE event name and data; null for a name that is not one of the frames or
 * data that is not of its shape (a client must not fail on a foreign line). The cursor of an `events` frame is kept by
 * the stream itself (`Last-Event-ID`), so the frame's `id` is left empty.
 */
export function frameOf(name: string, data: string): RunFeedStreamEvent | null {
  if (!(RUN_FEED_STREAM_EVENTS as readonly string[]).includes(name)) return null;
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return null;
  }
  const r = record(v);
  if (!r) return null;
  switch (name) {
    case "run":
      return typeof r.runId === "string" && Array.isArray(r.steps)
        ? { event: "run", data: r as unknown as RunView }
        : null;
    case "events":
      return Array.isArray(r.events)
        ? { event: "events", id: "", data: { events: r.events as never } }
        : null;
    case "turns":
      return Array.isArray(r.turns) ? { event: "turns", data: { turns: r.turns as never } } : null;
    case "delta":
      return typeof r.messageId === "string" && typeof r.text === "string"
        ? { event: "delta", data: { messageId: r.messageId, text: r.text } }
        : null;
    case "reset":
      return { event: "reset", data: {} };
    case "end":
      return typeof r.status === "string"
        ? { event: "end", data: { status: r.status as RunView["status"] } }
        : null;
    default:
      return null;
  }
}

// What a tool call was given, in a person's words.

/** The string fields of a tool's input, read leniently: the input may be cut (`…`) and no longer parse. */
function stringFields(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of raw.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*"((?:[^"\\]|\\.)*)/g)) {
    const key = m[1] ?? "";
    if (out.has(key)) continue;
    let value = m[2] ?? "";
    try {
      value = JSON.parse(`"${value.replace(/\\$/, "")}"`) as string;
    } catch {
      // A value cut inside an escape: keep it as written.
    }
    out.set(key, value);
  }
  return out;
}

const firstOf = (s: string): string => (s.trim().split("\n")[0] ?? "").trim();

/** The few kodel tools whose input says more in words than as a field. */
const KODEL_SUMMARY: Record<string, (f: Map<string, string>) => string> = {
  next_step: () => "",
  complete_step: (f) => (f.get("node_slug") ? `step ${f.get("node_slug")}` : ""),
  take_step: (f) => (f.get("node_slug") ? `step ${f.get("node_slug")}` : ""),
  report_result: (f) => (f.get("node_slug") ? `step ${f.get("node_slug")}` : ""),
  propose_change: (f) => {
    const why = f.get("reason") ?? f.get("summary") ?? f.get("description");
    return why ? `pipeline change: ${firstOf(why)}` : "a change of the pipeline";
  },
  start: (f) =>
    [f.get("pipeline"), f.get("task_key") ?? f.get("task")]
      .filter((x) => x && !x.includes("\n"))
      .join(" · "),
  attachment_write: (f) => f.get("name") ?? f.get("path") ?? "",
};

/** The fields that name what a call is about, most telling first. */
const SUMMARY_KEYS = [
  "command",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "title",
  "key",
  "task_key",
  "node_slug",
  "description",
  "prompt",
  "name",
];

/**
 * A tool line's words: a short summary of the call (`step plan`, `pipeline change: …`, a command), and the raw arguments
 * when they were JSON, to be folded under it. A preview that is already words stays as it is.
 */
export function toolSummary(tool: string, preview: string): { text: string; raw?: string } {
  const trimmed = preview.trim();
  // Some engines write `<tool>: {…}`.
  const body = trimmed.replace(/^[A-Za-z0-9_.:-]+:\s*(?=[{[])/, "");
  if (!/^[{[]/.test(body)) return { text: trimmed };
  const fields = stringFields(body);
  const mcp = /^mcp__(.+?)__(.+)$/i.exec(tool.trim()) ?? /^(kodel)[.](.+)$/i.exec(tool.trim());
  const kodelTool =
    mcp && mcp[1] === "kodel" ? (mcp[2] ?? "").replace(/^pipeline_/, "") : undefined;
  const known = kodelTool === undefined ? undefined : KODEL_SUMMARY[kodelTool];
  let text = known ? known(fields) : "";
  if (!known) {
    for (const k of SUMMARY_KEYS) {
      const v = fields.get(k);
      if (v?.trim()) {
        text = firstOf(v);
        break;
      }
    }
  }
  return { text: text.slice(0, 160), raw: body };
}

/** The code a refusal of kodel carries in its answer (`{"ok":false,"code":"STATE_MODIFIED_EXTERNALLY",…}`). */
export function refusalCode(output: string): string | undefined {
  if (!/"ok"\s*:\s*false/.test(output)) return undefined;
  return /"code"\s*:\s*"([A-Z][A-Z0-9_]+)"/.exec(output)?.[1];
}

/**
 * Why an agent stopped at its step, as far as its feed tells: the last refusal or error of the attempt (a kodel code
 * such as `STATE_MODIFIED_EXTERNALLY`, a failed turn, a failed tool) when its last turn ended with one. Nothing when
 * the turn ended on words after its last error, or when the feed has no such line.
 */
export function stopReasonOf(
  log: readonly FeedEntry[],
  bodies: FeedView["bodies"],
): string | undefined {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (!e) continue;
    if (e.kind === "turn_failed") {
      if (e.decision === "aborted") return undefined;
      return e.error_code || e.preview || undefined;
    }
    if (e.kind === "tool_call") {
      const out = bodies[e.id]?.output ?? "";
      const code = refusalCode(out);
      if (code) return code;
      if (e.status === "error") {
        const first = out.trim().split("\n")[0]?.trim();
        return first ? first.slice(0, 160) : `${toolLabel(e.tool_name)} failed`;
      }
      // A call that went through after the error: the agent went on.
      if (/^mcp__kodel__|^kodel\./.test(e.tool_name)) return undefined;
    }
  }
  return undefined;
}
