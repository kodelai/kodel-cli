/**
 * The review of a gate (`review.tsx`): what to look at (the files changed since the gate before, the run's
 * attachments), the person's comments on a line or a range, a file or the whole, kept as a draft until they are sent,
 * and what goes to the node on Approve or Send back. Pure, so a test reads it without a browser.
 */
import { ApiError, type Comment, type NodeClient, type WebDiffRow } from "@kodel-ai/node-client";
import { changeWindowOf, type RunFeedChanges, type RunView } from "@kodel-ai/run-feed";
import { type Block, blocksOf } from "./md";

export const SEVERITIES = ["blocker", "critical", "major", "minor", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** One comment of a review. A line comment has `from`/`to`, a file comment only `path`, the overall one neither. */
export interface ReviewComment {
  id: string;
  /** A project file, or an attachment's key (`/attachment:<name>@<version>`). */
  path?: string;
  /** The lines of the file it is about (as the file reads now), counted from 1, both included. */
  from?: number;
  to?: number;
  text: string;
  severity: Severity;
  /** Recorded at the gate already (a decision that was not confirmed): it is not sent again. */
  sent?: true;
}

/** What a person wrote in a review and has not decided yet; kept in the page's storage. */
export interface ReviewDraft {
  comments: ReviewComment[];
  /** The overall comment: the reason of a Send back, the note of an Approve. */
  overall: string;
}

export const EMPTY_REVIEW: ReviewDraft = { comments: [], overall: "" };

export const isEmptyReview = (d: ReviewDraft): boolean =>
  d.comments.length === 0 && d.overall.trim() === "";

/** Where the draft of one gate's review is kept: one per attempt of the gate. */
export const reviewDraftKey = (project: string, runId: string, gate: string, attempt: number) =>
  `review:${project}:${runId}:${gate}:${attempt}`;

export type CommentLevel = "line" | "file";

export const levelOf = (c: Pick<ReviewComment, "from">): CommentLevel =>
  c.from === undefined ? "file" : "line";

/** An attachment's key, as the files list names it. */
export const isAttachmentKey = (path: string): boolean => path.startsWith("/attachment:");

/** A path as a person reads it: an attachment by its name and version, a file as it is. */
export const pathLabel = (path: string): string =>
  isAttachmentKey(path) ? path.slice("/attachment:".length) : path;

/**
 * The `location` of a comment at the gate, the column the agent reads: `path:12`, `path:12-15` or `path`; an
 * attachment's as the engine names one, `attachment:<name>@<version>:<line>`.
 */
export function locationOf(c: Pick<ReviewComment, "path" | "from" | "to">): string {
  const path = c.path === undefined ? "" : isAttachmentKey(c.path) ? c.path.slice(1) : c.path;
  if (c.from === undefined) return path;
  const to = c.to ?? c.from;
  return to === c.from ? `${path}:${c.from}` : `${path}:${c.from}-${to}`;
}

/** The lines a comment is about, as its card shows them. */
export function lineRef(c: Pick<ReviewComment, "from" | "to">): string {
  if (c.from === undefined) return "file";
  const to = c.to ?? c.from;
  return to === c.from ? `line ${c.from}` : `lines ${c.from}–${to}`;
}

/** The lines a person picked to comment on: a click picks one, Shift+click extends from where they began. */
export interface LinePick {
  path: string;
  anchor: number;
  from: number;
  to: number;
}

export function pickLines(
  current: LinePick | undefined,
  path: string,
  from: number,
  to: number,
  extend: boolean,
): LinePick {
  if (extend && current?.path === path) {
    const lo = Math.min(current.anchor, from);
    const hi = Math.max(current.anchor, to);
    return { path, anchor: current.anchor, from: lo, to: hi };
  }
  return { path, anchor: from, from, to };
}

let made = 0;
/** A fresh id for a comment: unique in the page, and across reloads by its time. */
export const commentId = (now = Date.now()): string =>
  `c${now.toString(36)}${(made++).toString(36)}`;

export function addComment(draft: ReviewDraft, c: ReviewComment): ReviewDraft {
  return { ...draft, comments: [...draft.comments, c] };
}

export function editComment(draft: ReviewDraft, id: string, text: string): ReviewDraft {
  return {
    ...draft,
    comments: draft.comments.map((c) => (c.id === id && !c.sent ? { ...c, text } : c)),
  };
}

export function dropComment(draft: ReviewDraft, id: string): ReviewDraft {
  return { ...draft, comments: draft.comments.filter((c) => c.id !== id || c.sent) };
}

/** The comments of one file, in the order of their lines, the file comments first. */
export function commentsOf(draft: ReviewDraft, path: string): ReviewComment[] {
  return draft.comments
    .filter((c) => c.path === path)
    .sort((a, b) => (a.from ?? 0) - (b.from ?? 0) || (a.to ?? 0) - (b.to ?? 0));
}

/** The comments that end on `line` of `path`: they are shown under it. */
export const commentsEndingAt = (draft: ReviewDraft, path: string, line: number) =>
  draft.comments.filter((c) => c.path === path && (c.to ?? c.from) === line);

/** What a decision sends: the comments to record at the gate, then the decision with its reason. */
export interface Outgoing {
  /** The line and file comments not recorded yet, as the node takes them. */
  comments: { id: string; comment: Comment }[];
  /** The overall comment; for Send back its reason. */
  reason: string | undefined;
}

export function outgoingOf(draft: ReviewDraft): Outgoing {
  const overall = draft.overall.trim();
  return {
    comments: draft.comments
      .filter((c) => !c.sent && c.text.trim() !== "" && c.path !== undefined)
      .map((c) => ({
        id: c.id,
        comment: { severity: c.severity, location: locationOf(c), description: c.text.trim() },
      })),
    reason: overall === "" ? undefined : overall,
  };
}

/** Send back needs something to say: the overall comment, or a comment on a line or a file. */
export const canSendBack = (draft: ReviewDraft): boolean =>
  draft.overall.trim() !== "" || draft.comments.some((c) => c.text.trim() !== "");

/**
 * The reason with the comments the gate did not take (a gate that records none): they go in its text instead, one
 * line each, so the agent still reads them.
 */
export function reasonWith(reason: string | undefined, folded: Comment[]): string | undefined {
  if (folded.length === 0) return reason;
  const lines = folded.map((c) => `- ${c.location} (${c.severity}): ${c.description}`);
  return [reason, `Comments:\n${lines.join("\n")}`].filter(Boolean).join("\n\n");
}

/** Marks the comments recorded at the gate: a decision checked again does not send them twice. */
export function markSent(draft: ReviewDraft, ids: readonly string[]): ReviewDraft {
  const done = new Set(ids);
  return {
    ...draft,
    comments: draft.comments.map((c) => (done.has(c.id) ? { ...c, sent: true } : c)),
  };
}

/**
 * Records the drafted comments at the gate, one by one. A gate that records no comments refuses them: they come back
 * as `folded`, for the decision's reason. `sent` are the ids recorded, for `markSent`.
 */
export async function sendDrafted(
  api: Pick<NodeClient, "addComment">,
  runId: string,
  gate: string,
  attempt: number,
  draft: ReviewDraft,
): Promise<{ sent: string[]; folded: Comment[]; reason: string | undefined }> {
  const out = outgoingOf(draft);
  const sent: string[] = [];
  const folded: Comment[] = [];
  for (const { id, comment } of out.comments) {
    try {
      await api.addComment(runId, gate, attempt, comment);
      sent.push(id);
    } catch (e) {
      if (e instanceof ApiError && e.status >= 500) throw e;
      folded.push(comment);
    }
  }
  return { sent, folded, reason: out.reason };
}

/**
 * How many comments an Approve decides about: those recorded at the gate (`recorded`, as the node counts them) and
 * the drafts not sent yet.
 */
export const approvalComments = (recorded: number, draft: ReviewDraft | undefined): number =>
  recorded + (draft === undefined ? 0 : outgoingOf(draft).comments.length);

/** The question an Approve asks when the gate has comments, recorded or drafted. */
export const commentsQuestion = (count: number): string =>
  count === 1
    ? "1 comment on this gate. What to do with it?"
    : `${count} comments on this gate. What to do with them?`;

// What to review.

/** A file in the list: its lines added and removed when the node counted them. */
export interface ReviewFile {
  path: string;
  added?: number;
  removed?: number;
  binary?: boolean;
  /** Lines changed, when only the total is known. */
  lines?: number;
  /** Changed earlier in the run, not since the gate before: its diff is from the run's start. */
  earlier?: true;
}

export interface ReviewFiles {
  /** The gate the list counts from; none: from the run's start. */
  since?: { node: string; attempt: number; label: string };
  files: ReviewFile[];
  /** Why the list is of the whole run, when the node could not tell what changed since the gate before. */
  note?: string;
}

/**
 * The files to review at a gate: those changed since the run reached the gate before (the node's change window of
 * this gate), then the rest of what the run changed, marked `earlier`. Without a window (an older node, a run in a
 * folder without git) the run's files from its start.
 */
export function reviewFilesOf(
  changes: RunFeedChanges | undefined,
  gate: { slug: string; attempt: number },
  run: RunView | undefined,
  runFiles: { path: string; lines: number }[] | undefined,
): ReviewFiles {
  const window = changeWindowOf(changes, "gate", gate.slug, gate.attempt);
  const all = (runFiles ?? []).map((f): ReviewFile => ({ path: f.path, lines: f.lines }));
  if (!window?.files) {
    return {
      files: all,
      ...(window?.unavailable ? { note: `Since the last gate: ${window.unavailable}` } : {}),
    };
  }
  const named = new Set(window.files.map((f) => f.path));
  const since = window.since;
  const step = since && run?.steps.find((s) => s.slug === since.node_slug);
  return {
    ...(since
      ? {
          since: {
            node: since.node_slug,
            attempt: since.attempt,
            label: step?.name ?? since.node_slug,
          },
        }
      : {}),
    files: [
      ...window.files.map(
        (f): ReviewFile => ({
          path: f.path,
          added: f.added,
          removed: f.removed,
          ...(f.binary ? { binary: true } : {}),
        }),
      ),
      ...all.filter((f) => !named.has(f.path)).map((f) => ({ ...f, earlier: true as const })),
    ],
  };
}

/** An attachment of the run to review: its latest version. */
export interface ReviewArtifact {
  name: string;
  fileId: string;
  /** The step that wrote it. */
  step: string;
}

/** The run's attachments, the latest version of each name, in the order they were first written. */
export function reviewArtifactsOf(run: RunView | undefined): ReviewArtifact[] {
  const byName = new Map<string, ReviewArtifact>();
  for (const step of run?.steps ?? []) {
    for (const a of step.artifacts ?? []) {
      if (a.fileId === undefined) continue;
      byName.set(a.name, { name: a.name, fileId: a.fileId, step: step.name ?? step.slug });
    }
  }
  return [...byName.values()];
}

// The viewer.

/** A line of a file as it reads now. */
export interface FileLine {
  n: number;
  text: string;
  added: boolean;
}

const textOf = (r: WebDiffRow) => r.segs.map((s) => s.text).join("");

/** The file as it reads now, from a diff with the whole file as context (`full`): its lines, the new ones marked. */
export function linesOf(rows: readonly WebDiffRow[]): FileLine[] {
  return rows
    .filter((r) => (r.kind === "ctx" || r.kind === "add") && r.new !== undefined)
    .map((r) => ({ n: r.new as number, text: textOf(r), added: r.kind === "add" }));
}

/** A row of the diff to draw, or a gap where unchanged lines are left out. */
export type DiffItem = { row: WebDiffRow; index: number } | { gap: number };

/**
 * The diff as a person reads it: the changed lines and `context` lines around them; the rest of a whole-file diff
 * folded into gaps. The node's own hunk lines are left out: a gap says the same.
 */
export function diffItemsOf(rows: readonly WebDiffRow[], context = 3): DiffItem[] {
  const lines = rows.map((row, index) => ({ row, index })).filter((x) => x.row.kind !== "hunk");
  const changed = lines.map((x) => x.row.kind === "add" || x.row.kind === "del");
  const keep = lines.map((x, i) => {
    if (x.row.kind !== "ctx") return true;
    for (let d = -context; d <= context; d++) if (changed[i + d]) return true;
    return false;
  });
  const out: DiffItem[] = [];
  let skipped = 0;
  lines.forEach((x, i) => {
    if (!keep[i]) {
      skipped++;
      return;
    }
    if (skipped > 0) out.push({ gap: skipped });
    skipped = 0;
    out.push(x);
  });
  if (skipped > 0) out.push({ gap: skipped });
  return out;
}

/** A block of a Markdown file as drawn, with the lines of the file it was made of. */
export interface SourceBlock {
  block: Block;
  from: number;
  to: number;
  added: boolean;
}

/** A Markdown file drawn block by block: a comment on a block is a comment on its lines of the source. */
export function markdownBlocksOf(lines: readonly FileLine[]): SourceBlock[] {
  return blocksOf(lines.map((l) => l.text).join("\n")).map((block) => {
    const own = lines.slice(block.from, block.to + 1);
    return {
      block,
      from: own[0]?.n ?? block.from + 1,
      to: own.at(-1)?.n ?? block.to + 1,
      added: own.some((l) => l.added),
    };
  });
}

export const isMarkdownPath = (path: string): boolean => /\.(md|markdown|mdx)(@\d+)?$/i.test(path);

export const isImagePath = (path: string): boolean =>
  /\.(png|jpe?g|gif|webp|svg)(@\d+)?$/i.test(path);
