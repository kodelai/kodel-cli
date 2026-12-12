/**
 * The review of a gate, done where the files are read (a file's window on the right, `viewer.tsx`) and decided from
 * the run's feed: what to look at (the files changed since the gate before, the run's attachments), the person's
 * comments on selected text (its lines, and the text itself as a quote), kept as a draft until a decision sends them,
 * the overall comment of the feed's composer, and what goes to the node on Approve or Send back. Pure, so a test
 * reads it without a browser.
 */
import {
  ApiError,
  type Comment,
  type NodeClient,
  type WebDiffRow,
  WHOLE_GATE_LOCATION,
} from "@kodel-ai/node-client";
import {
  changeWindowOf,
  type RunFeedChanges,
  type RunStep,
  type RunView,
} from "@kodel-ai/run-feed";
import { type Block, blocksOf, LIST } from "./md";

/**
 * One comment of a review: on lines of a file (`from`/`to`) or on the file as a whole, with the text the person
 * selected (`quote`) when they commented on a selection.
 */
export interface ReviewComment {
  id: string;
  /** A project file, or an attachment's key (`/attachment:<name>@<version>`). */
  path: string;
  /** The lines of the file it is about (as the file reads now), counted from 1, both included. */
  from?: number;
  to?: number;
  /** The text the person selected, as they saw it. */
  quote?: string;
  text: string;
  /** Recorded at the gate already (a decision that was not confirmed): it is not sent again. */
  sent?: true;
}

/** What a person wrote at a gate and has not decided yet; kept in the page's storage. */
export interface ReviewDraft {
  comments: ReviewComment[];
  /** The overall comment, typed in the feed's composer: the reason of a Send back, the note of an Approve. */
  overall: string;
}

export const EMPTY_REVIEW: ReviewDraft = { comments: [], overall: "" };

export const isEmptyReview = (d: ReviewDraft): boolean =>
  d.comments.length === 0 && d.overall.trim() === "";

/** Where the draft of one gate's review is kept: one per attempt of the gate. */
export const reviewDraftKey = (project: string, runId: string, gate: string, attempt: number) =>
  `review:${project}:${runId}:${gate}:${attempt}`;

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
  const path = isAttachmentKey(c.path) ? c.path.slice(1) : c.path;
  if (c.from === undefined) return path;
  const to = c.to ?? c.from;
  return to === c.from ? `${path}:${c.from}` : `${path}:${c.from}-${to}`;
}

/** A location read back (a comment the node recorded): its file or attachment key and its lines. */
export function placeOf(location: string): Pick<ReviewComment, "path" | "from" | "to"> {
  const m = /^(.*?):(\d+)(?:-(\d+))?$/.exec(location);
  const bare = m?.[1] ?? location;
  const path = bare.startsWith("attachment:") ? `/${bare}` : bare;
  if (!m?.[2]) return { path };
  const from = Number(m[2]);
  return { path, from, to: m[3] === undefined ? from : Number(m[3]) };
}

/** A comment on the gate as a whole, about no place of a file: it opens nothing. */
export const isWholeGate = (c: Pick<ReviewComment, "path" | "from">): boolean =>
  c.path === WHOLE_GATE_LOCATION && c.from === undefined;

/** The place of a comment as a person reads it: `plan.md@1:5-7`, `src/cart.js:10`, `src/cart.js`, `whole gate`. */
export const placeLabel = (c: Pick<ReviewComment, "path" | "from" | "to">): string => {
  if (isWholeGate(c)) return "whole gate";
  const at = locationOf(c);
  // An attachment's version stays in the stored location; a person reads the name.
  return at.startsWith("attachment:")
    ? at.slice("attachment:".length).replace(/@\d+(?=:|$)/, "")
    : at;
};

/** The longest quote kept with a comment; a longer selection is cut, the agent has the lines. */
export const QUOTE_MAX = 300;

/** The selected text as it is kept: its spaces and line breaks folded to one space, cut at `QUOTE_MAX`. */
export function quoteOf(selected: string): string {
  const text = selected.replace(/\s+/g, " ").trim();
  return text.length > QUOTE_MAX ? `${text.slice(0, QUOTE_MAX - 1).trimEnd()}…` : text;
}

/** A quote with no letter or digit in it (a comma, a bracket): too little to say what a comment is about. */
export const wordless = (quote: string): boolean => !/[\p{L}\p{N}]/u.test(quote);

/** A quote short enough for a line of a list. */
export const shortQuote = (quote: string, max = 80): string =>
  quote.length > max ? `${quote.slice(0, max - 1).trimEnd()}…` : quote;

/**
 * The `description` the agent reads: the comment, after the quoted text when there is one. A gate's results hold a
 * place and a text; the quote goes in the text, so it reaches the agent's prompt in the same CSV row.
 */
export const descriptionOf = (c: Pick<ReviewComment, "quote" | "text">): string =>
  c.quote ? `"${c.quote}" — ${c.text.trim()}` : c.text.trim();

/** A description read back: the quote and the comment, as `descriptionOf` put them together. */
export function parseDescription(description: string): { quote?: string; text: string } {
  const m = /^"([\s\S]*?)" — ([\s\S]*)$/.exec(description);
  return m?.[1] !== undefined && m[2] !== undefined
    ? { quote: m[1], text: m[2] }
    : { text: description };
}

/** The lines of a file a part of the view stands for (a line of code, a block of Markdown). */
export interface SourceSpan {
  from: number;
  to: number;
}

/**
 * The lines a selection covers: from the first line of where it starts to the last of where it ends, in whichever
 * order the person dragged. A part with no line of the file as it is now (a deleted line of a diff) adds nothing;
 * when neither end has one, none: the comment is on the file.
 */
export function selectionSpan(
  a: SourceSpan | undefined,
  b: SourceSpan | undefined,
): SourceSpan | undefined {
  if (!a) return b;
  if (!b) return a;
  return { from: Math.min(a.from, b.from), to: Math.max(a.to, b.to) };
}

/** A node of the view, as much of it as the mapping reads (an element, or a text node under one). */
export interface SpanNode {
  parentNode: SpanNode | null;
  getAttribute?: (name: string) => string | null;
}

/** The lines the part of the view a node is in stands for: its nearest element with `data-src-from`. */
export function spanOfNode(node: SpanNode | null): SourceSpan | undefined {
  for (let n = node; n; n = n.parentNode) {
    const from = n.getAttribute?.("data-src-from");
    if (from === null || from === undefined) continue;
    const to = n.getAttribute?.("data-src-to") ?? from;
    const span = { from: Number(from), to: Number(to) };
    return Number.isInteger(span.from) && Number.isInteger(span.to) ? span : undefined;
  }
  return undefined;
}

/** A line of Markdown without its marks, to find the words a person selected in the drawn text. */
const plain = (line: string): string =>
  line
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/, "")
    .replace(/[*_`~]|\[|\]\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * A selection in drawn Markdown maps to whole blocks; a quote found on one line of them only is narrowed to that line
 * (a word of a list item is about that item, not the whole list).
 */
export function narrowSpan(
  lines: readonly FileLine[],
  span: SourceSpan,
  quote: string,
): SourceSpan {
  if (span.from === span.to || quote === "") return span;
  const words = quote.replace(/…$/, "").trim();
  const on = lines.filter(
    (l) => l.n >= span.from && l.n <= span.to && plain(l.text).includes(words),
  );
  return on.length === 1 && on[0] ? { from: on[0].n, to: on[0].n } : span;
}

/**
 * The popup of a file's view (the Comment button by a selection, its editor, the comments of a mark) as it shows over
 * the text drawn now (`version`): one made over another text (another mode, the file read again) shows no more.
 */
export const popupOf = <T extends { version: string }>(
  held: T | undefined,
  version: string,
): T | undefined => (held?.version === version ? held : undefined);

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

/**
 * A comment of a gate as its lists show it: a draft of this page (`draft`), editable until it is sent, or one the
 * node recorded at the gate (from another page, the TUI, a decision that was not confirmed).
 */
export interface GateComment {
  key: string;
  path: string;
  from?: number;
  to?: number;
  quote?: string;
  text: string;
  /** Not sent to the node yet: the id of the draft. */
  draft?: string;
}

/**
 * Every comment of a gate: the ones the node recorded, then this page's drafts in the order they were made. A draft
 * sent already is the node's, and shown once.
 */
export function gateCommentsOf(
  draft: ReviewDraft | undefined,
  recorded: readonly Comment[] = [],
): GateComment[] {
  const own = draft?.comments ?? [];
  const recordedKeys = new Set(recorded.map((r) => `${r.location}\u0000${r.description}`));
  const fromNode = recorded.map((c, i): GateComment => {
    const said = parseDescription(c.description);
    return {
      key: `n${i}`,
      ...placeOf(c.location),
      ...(said.quote === undefined ? {} : { quote: said.quote }),
      text: said.text,
    };
  });
  const sentOnly = own
    .filter((c) => c.sent && !recordedKeys.has(`${locationOf(c)}\u0000${descriptionOf(c)}`))
    .map((c): GateComment => ({ ...gateItem(c), key: c.id }));
  const drafts = own
    .filter((c) => !c.sent && c.text.trim() !== "")
    .map((c): GateComment => ({ ...gateItem(c), key: c.id, draft: c.id }));
  return [...fromNode, ...sentOnly, ...drafts];
}

/**
 * Where a comment of a gate's list can be taken out: a draft from the page's draft, one the node recorded by its place
 * in the node's list (`n<i>`). One this page sent and the node has not listed yet is neither until it does.
 */
export function removalOf(c: GateComment): { draft: string } | { recorded: number } | undefined {
  if (c.draft !== undefined) return { draft: c.draft };
  const m = /^n(\d+)$/.exec(c.key);
  return m?.[1] === undefined ? undefined : { recorded: Number(m[1]) };
}

/** A comment on the whole gate, typed in the confirmation, as a draft of the page. */
export const wholeGateComment = (text: string, id = commentId()): ReviewComment => ({
  id,
  path: WHOLE_GATE_LOCATION,
  text: text.trim(),
});

/**
 * The attempt of a gate the person sent back last, before `gate`: its comments on files and its overall comment.
 * Nothing when there is none, or it was sent back without a word.
 */
export function previousOf(
  steps: readonly RunStep[],
  gate: { slug: string; attempt: number },
): { previous?: { attempt: number; comments: GateComment[]; overall?: string } } {
  const last = steps.findLast(
    (s) => s.slug === gate.slug && s.attempt < gate.attempt && s.status !== "waiting",
  );
  if (last === undefined) return {};
  const comments = gateCommentsOf(undefined, last.comments ?? []);
  const overall = (last.summary ?? last.note)?.trim() || undefined;
  if (comments.length === 0 && overall === undefined) return {};
  return {
    previous: {
      attempt: last.attempt,
      comments,
      ...(overall === undefined ? {} : { overall }),
    },
  };
}

/**
 * Whether the place a comment of an earlier attempt points at changed since that attempt was sent back: a file in
 * the gate's list of files changed since, an attachment with a newer version. A sign the comment was taken up, not
 * proof. Undefined where it cannot be told (no list of changes since that gate, an attachment nobody kept again).
 */
export function sentBackMark(
  c: Pick<GateComment, "path">,
  files: ReviewFiles | undefined,
  artifacts: readonly { name: string; fileId: string }[],
): "changed" | "unchanged" | undefined {
  if (isAttachmentKey(c.path)) {
    const name = pathLabel(c.path).replace(/@\d+$/, "");
    const latest = artifacts.find((a) => a.name === name)?.fileId;
    if (latest === undefined) return undefined;
    return latest === c.path ? "unchanged" : "changed";
  }
  if (files?.since === undefined) return undefined;
  return files.files.some((f) => f.path === c.path && !f.earlier) ? "changed" : "unchanged";
}

const gateItem = (c: ReviewComment): Omit<GateComment, "key"> => ({
  path: c.path,
  ...(c.from === undefined ? {} : { from: c.from, to: c.to ?? c.from }),
  ...(c.quote === undefined ? {} : { quote: c.quote }),
  text: c.text,
});

/** The comments of one file, in the order of their lines, the ones on the whole file first. */
export const commentsOfFile = (list: readonly GateComment[], path: string): GateComment[] =>
  list
    .filter((c) => c.path === path)
    .sort((a, b) => (a.from ?? 0) - (b.from ?? 0) || (a.to ?? 0) - (b.to ?? 0));

/** Whether a comment is about any of lines `from`..`to`; one on the whole file is about none of them. */
export const touches = (c: Pick<GateComment, "from" | "to">, span: SourceSpan): boolean =>
  c.from !== undefined && c.from <= span.to && (c.to ?? c.from) >= span.from;

/** What a decision sends: the comments to record at the gate, then the decision with its reason. */
export interface Outgoing {
  /** The comments not recorded yet, as the node takes them. */
  comments: { id: string; comment: Comment }[];
  /** The overall comment; for Send back its reason. */
  reason: string | undefined;
}

export function outgoingOf(draft: ReviewDraft): Outgoing {
  const overall = draft.overall.trim();
  return {
    comments: draft.comments
      .filter((c) => !c.sent && c.text.trim() !== "")
      .map((c) => ({
        id: c.id,
        comment: { location: locationOf(c), description: descriptionOf(c) },
      })),
    reason: overall === "" ? undefined : overall,
  };
}

/** Send back needs something to say: the overall comment, or a comment on a file. */
export const canSendBack = (draft: ReviewDraft, recorded = 0): boolean =>
  recorded > 0 || draft.overall.trim() !== "" || draft.comments.some((c) => c.text.trim() !== "");

/**
 * The reason with the comments the gate did not take (a gate that records none): they go in its text instead, one
 * line each, so the agent still reads them.
 */
export function reasonWith(reason: string | undefined, folded: Comment[]): string | undefined {
  if (folded.length === 0) return reason;
  const lines = folded.map((c) => `- ${c.location}: ${c.description}`);
  return [reason, `The person's comments on this gate. Address every one:\n${lines.join("\n")}`]
    .filter(Boolean)
    .join("\n\n");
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
 * A refusal that stops the decision while its comments were being recorded: `sent` are the ids the node recorded
 * before it, so a retry does not record them twice.
 */
export class SendDraftedError extends ApiError {
  readonly sent: string[];
  constructor(cause: ApiError, sent: string[]) {
    super(cause.status, cause.code, cause.message);
    this.sent = sent;
  }
}

/** A refusal of a comment that is about the gate: anything else (the node, the device's rights) stops the decision. */
const foldable = (e: unknown): boolean =>
  e instanceof ApiError &&
  e.status >= 400 &&
  e.status < 500 &&
  e.status !== 401 &&
  e.status !== 403;

/**
 * Records the drafted comments at the gate, one by one. A gate that records no comments refuses them: they come back
 * as `folded`, for the decision's reason. `sent` are the ids recorded, for `markSent`. Any other failure stops it with
 * a `SendDraftedError` that names what was recorded already.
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
      if (!foldable(e)) {
        const cause =
          e instanceof ApiError
            ? e
            : new ApiError(0, "no_answer", e instanceof Error ? e.message : String(e));
        throw new SendDraftedError(cause, sent);
      }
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
  return blocksOf(lines.map((l) => l.text).join("\n"))
    .flatMap((block): Block[] => (block.kind === "list" ? itemsOf(block, lines) : [block]))
    .map((block) => {
      const own = lines.slice(block.from, block.to + 1);
      return {
        block,
        from: own[0]?.n ?? block.from + 1,
        to: own.at(-1)?.n ?? block.to + 1,
        added: own.some((l) => l.added),
      };
    });
}

/**
 * A list as one block per item, each over its own lines, so a comment, a mark and a change are of the item, as in
 * the source. An ordered list keeps its numbers. A list whose items cannot be told by their lines stays whole.
 */
function itemsOf(
  list: Extract<Block, { kind: "list" }>,
  lines: readonly FileLine[],
): Extract<Block, { kind: "list" }>[] {
  const starts: number[] = [];
  for (let i = list.from; i <= list.to; i++) if (LIST.test(lines[i]?.text ?? "")) starts.push(i);
  if (starts.length !== list.items.length) return [list];
  // An ordered list counts on from its first number, whatever the others say (`1.` on every item is common).
  const first = Number(LIST.exec(lines[starts[0] ?? list.from]?.text ?? "")?.[2] ?? 1);
  return list.items.map((text, k) => {
    const from = starts[k] ?? list.from;
    let to = (starts[k + 1] ?? list.to + 1) - 1;
    while (to > from && (lines[to]?.text ?? "").trim() === "") to--;
    return {
      kind: "list",
      ordered: list.ordered,
      items: [text],
      ...(list.ordered ? { start: first + k } : {}),
      from,
      to,
    };
  });
}

export const isMarkdownPath = (path: string): boolean => /\.(md|markdown|mdx)(@\d+)?$/i.test(path);

export const isImagePath = (path: string): boolean =>
  /\.(png|jpe?g|gif|webp|svg)(@\d+)?$/i.test(path);

/**
 * The visit of a gate a waiting gate shows the run's attachments against: the gate the person looked at before (the
 * one its changed files count from), else the attempt of this gate before, else this visit, where nothing has changed
 * yet. Not the version before: what the steps between two looks wrote is one change to the person. The steps are
 * enough without the change windows (a project without git, windows not read yet): attachments need no git. A step's
 * own version opens without one: its change.
 */
export function attachmentsSinceOf(
  files: ReviewFiles | undefined,
  gate: { slug: string; attempt: number },
  steps: readonly RunStep[] = [],
): { node: string; attempt: number } {
  if (files?.since) return { node: files.since.node, attempt: files.since.attempt };
  const before = steps.findLast(
    (s) => s.slug === gate.slug && s.attempt < gate.attempt && s.status !== "waiting",
  );
  return { node: gate.slug, attempt: before?.attempt ?? gate.attempt };
}

/**
 * What a comment's file is read over when it opens from a gate: a project file changed since the gate before over
 * those changes, an attachment from where the gate shows it (`attachmentsSinceOf`), anything else from the run's start.
 */
export function commentSinceOf(
  path: string,
  files: ReviewFiles | undefined,
  attachmentsSince: { node: string; attempt: number } | undefined,
): { node: string; attempt: number } | undefined {
  if (isAttachmentKey(path)) return attachmentsSince;
  const recent = files?.since && files.files.some((f) => f.path === path && !f.earlier);
  return recent && files?.since
    ? { node: files.since.node, attempt: files.since.attempt }
    : undefined;
}
