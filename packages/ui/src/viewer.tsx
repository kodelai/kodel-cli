/** @jsxImportSource preact */
/**
 * A file of a run as a file's window shows it (`file-window.tsx`): Markdown drawn, its source, or code as a diff or
 * whole, with its line numbers. While a gate waits, it is where the review is done: selecting text (a word, a
 * sentence, lines) shows a Comment button by the selection, which opens an editor there; the comment keeps the lines
 * of the source the selection covers and the selected text as a quote. The gate's comments on the file are marked
 * where they are, and a press on a mark shows them, to edit or delete. The model is `review-model.ts`.
 */
import type { WebDiff } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { BlockView } from "./md";
import { PLAIN_TEXT } from "./prompt";
import {
  type DiffItem,
  diffItemsOf,
  type FileLine,
  type GateComment,
  isAttachmentKey,
  isImagePath,
  isMarkdownPath,
  linesOf,
  markdownBlocksOf,
  narrowSpan,
  pathLabel,
  placeLabel,
  popupOf,
  quoteOf,
  type ReviewFile,
  type SourceSpan,
  selectionSpan,
  shortQuote,
  spanOfNode,
  touches,
  wordless,
} from "./review-model";

/** What the viewer shows of a file. */
type Mode = "rendered" | "source" | "diff" | "file";

/**
 * A file's diff with the whole file as context, read once per file, and again when `version` changes (the run moved
 * on), showing the one read before meanwhile. `skip`: read nothing, the caller has it.
 */
export function useFullDiff(
  runId: string,
  path: string,
  since: { node: string; attempt: number } | undefined,
  opts: { skip?: boolean; version?: string; project?: string | undefined } = {},
): WebDiff | undefined {
  const api = useClient();
  const [diff, setDiff] = useState<{ key: string; diff: WebDiff } | undefined>();
  const key = `${path}\u0000${since ? `${since.node}:${since.attempt}` : ""}`;
  useEffect(() => {
    if (opts.skip) return;
    let on = true;
    api
      .diff(runId, path, {
        full: true,
        ...(since ? { since } : {}),
        ...(opts.project === undefined ? {} : { project: opts.project }),
      })
      .then((d) => on && setDiff({ key, diff: d }))
      .catch((e: Error) => on && setDiff({ key, diff: { kind: "error", message: e.message } }));
    return () => {
      on = false;
    };
  }, [runId, key, opts.version, opts.skip, opts.project]);
  return diff?.key === key ? diff.diff : undefined;
}

/** The gate's comments on one file, and what a person may do with them. */
export interface Commenting {
  /** The gate's comments on this file: the drafts and the ones the node recorded. */
  comments: GateComment[];
  /** A gate waits and this device may decide it: a selection takes a comment. */
  canComment: boolean;
  add: (c: { from?: number; to?: number; quote: string; text: string }) => void;
  edit: (draftId: string, text: string) => void;
  drop: (draftId: string) => void;
}

const READ_ONLY: Commenting = {
  comments: [],
  canComment: false,
  add: () => undefined,
  edit: () => undefined,
  drop: () => undefined,
};

// The marks of the comments on the text: the browser's highlights where it has them (no element is added to the
// text), else the marked lines alone.

const HIGHLIGHT = "kodel-comment";
const marked = new Map<object, Range[]>();

function paintAll(): void {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const Highlight = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry || !Highlight) return;
  const all = [...marked.values()].flat();
  if (all.length === 0) registry.delete(HIGHLIGHT);
  else registry.set(HIGHLIGHT, new Highlight(...all));
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The text of the view's parts (`data-text`) that touch `span`, in order, as text nodes and where each starts. */
function textOf(root: HTMLElement, span: SourceSpan | undefined) {
  const nodes: { node: Text; at: number }[] = [];
  let text = "";
  for (const part of root.querySelectorAll<HTMLElement>("[data-text]")) {
    const own = spanOfNode(part);
    if (span && !(own && own.from <= span.to && own.to >= span.from)) continue;
    if (text !== "") text += "\n";
    const walk = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      nodes.push({ node: n as Text, at: text.length });
      text += (n as Text).data;
    }
  }
  return { nodes, text };
}

/** Where a quote is in the view: the range of its first occurrence in the parts its lines cover. */
function rangeOfQuote(root: HTMLElement, c: GateComment): Range | undefined {
  if (!c.quote) return undefined;
  const words = c.quote.replace(/…$/, "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return undefined;
  const span = c.from === undefined ? undefined : { from: c.from, to: c.to ?? c.from };
  const { nodes, text } = textOf(root, span);
  const found = new RegExp(words.map(escapeRegex).join("\\s+")).exec(text);
  if (!found) return undefined;
  const at = (offset: number, end: boolean) => {
    const i = nodes.findLastIndex((n) =>
      end ? n.at < offset : n.at <= offset && offset <= n.at + n.node.data.length,
    );
    const n = nodes[i];
    return n ? { node: n.node, offset: Math.min(offset - n.at, n.node.data.length) } : undefined;
  };
  const start = at(found.index, false);
  const end = at(found.index + found[0].length, true);
  if (!start || !end) return undefined;
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

/** The selected text of the view: only what the file says, without its line numbers and diff signs. */
function selectedText(root: HTMLElement, range: Range): string {
  let out = "";
  let part: Element | null = null;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    if (!range.intersectsNode(n)) continue;
    const own = n.parentElement?.closest("[data-text]") ?? null;
    if (!own) continue;
    let s = n.data;
    if (n === range.endContainer) s = s.slice(0, range.endOffset);
    if (n === range.startContainer) s = s.slice(range.startOffset);
    if (part !== null && own !== part) out += "\n";
    part = own;
    out += s;
  }
  return out === "" ? range.toString() : out;
}

/** Where a selection or a press is, in the coordinates of the view's body. */
interface At {
  x: number;
  y: number;
}

type Popup =
  | { kind: "button"; at: At; span: SourceSpan | undefined; quote: string }
  | { kind: "edit"; at: At; span: SourceSpan | undefined; quote: string }
  | { kind: "show"; at: At; span: SourceSpan | undefined };

/** A popup with the text it was made over (`Commentable`'s `version`): it shows over that text only. */
type HeldPopup = Popup & { version: string };

function CommentEditor(props: {
  initial?: string;
  quote?: string;
  where: string;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(props.initial ?? "");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <div class="rv-edit" data-editor={props.where}>
      <div class="rv-edit-top">
        <span class="rv-ref">{props.where}</span>
      </div>
      {props.quote ? <div class="rv-quote">“{shortQuote(props.quote, 160)}”</div> : null}
      <textarea
        ref={field}
        class="tf-pin-text"
        rows={2}
        value={text}
        placeholder="What should change here?"
        aria-label={`Comment on ${props.where}`}
        {...PLAIN_TEXT}
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") props.onCancel();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim()) {
            props.onSave(text.trim());
          }
        }}
      />
      <div class="tf-pin-acts">
        <button type="button" class="ws-btn" onClick={props.onCancel}>
          Cancel
        </button>
        <button
          type="button"
          class="ws-btn primary"
          data-save-comment
          disabled={text.trim() === ""}
          onClick={() => props.onSave(text.trim())}
        >
          {props.initial === undefined ? "Comment" : "Save"}
        </button>
      </div>
    </div>
  );
}

/** A comment of the gate where it is: its place, the quote and the text; a draft can be edited or deleted. */
function CommentCard(props: { c: GateComment; at: Commenting; path: string }) {
  const { c } = props;
  const [editing, setEditing] = useState(false);
  const where = placeLabel(c);
  const id = c.draft;
  if (editing && id !== undefined) {
    return (
      <CommentEditor
        initial={c.text}
        {...(c.quote === undefined ? {} : { quote: c.quote })}
        where={where}
        onCancel={() => setEditing(false)}
        onSave={(text) => {
          props.at.edit(id, text);
          setEditing(false);
        }}
      />
    );
  }
  return (
    <div
      class={`rv-comment${id === undefined ? " sent" : ""}`}
      data-comment={c.key}
      data-at={where}
    >
      <div class="rv-comment-top">
        <span class="rv-ref">{where}</span>
        <span class="ws-sp" />
        {id === undefined ? (
          <span class="ws-faint tf-small">recorded</span>
        ) : props.at.canComment ? (
          <>
            <button type="button" class="rv-link" onClick={() => setEditing(true)}>
              Edit
            </button>
            <button
              type="button"
              class="rv-link"
              aria-label={`Delete the comment on ${where}`}
              onClick={() => props.at.drop(id)}
            >
              Delete
            </button>
          </>
        ) : null}
      </div>
      {c.quote ? <div class="rv-quote">“{shortQuote(c.quote, 160)}”</div> : null}
      <div class="rv-comment-text">{c.text}</div>
    </div>
  );
}

const notedClass = (at: Commenting, span: SourceSpan) =>
  at.comments.some((c) => touches(c, span)) ? " noted" : "";

function RenderedView(props: { diff: Extract<WebDiff, { kind: "rows" }>; at: Commenting }) {
  const blocks = useMemo(() => markdownBlocksOf(linesOf(props.diff.rows)), [props.diff]);
  return (
    <div class="rv-md">
      {blocks.map((b) => (
        <div
          key={`${b.from}-${b.to}`}
          class={`rv-block${b.added ? " add" : ""}${notedClass(props.at, b)}`}
          data-block={`${b.from}-${b.to}`}
          data-src-from={b.from}
          data-src-to={b.to}
        >
          <span
            class="rv-no"
            {...(props.at.canComment ? { title: `Comment on line ${b.from}` } : {})}
          >
            {b.from}
          </span>
          <div class="md" data-text>
            <BlockView b={b.block} />
          </div>
        </div>
      ))}
    </div>
  );
}

function CodeRow(props: { item: Extract<DiffItem, { row: unknown }>; at: Commenting }) {
  const { row } = props.item;
  const n = row.kind === "del" ? undefined : row.new;
  const span = n === undefined ? undefined : { from: n, to: n };
  return (
    <div
      class={`rv-row d-${row.kind}${span ? notedClass(props.at, span) : ""}`}
      {...(n === undefined ? {} : { "data-line": n, "data-src-from": n, "data-src-to": n })}
    >
      <span
        class={`rv-no${n === undefined ? " off" : ""}`}
        {...(n !== undefined && props.at.canComment ? { title: `Comment on line ${n}` } : {})}
      >
        {n ?? row.old ?? ""}
      </span>
      <span class="d-sign">{row.kind === "add" ? "+" : row.kind === "del" ? "−" : ""}</span>
      <span class="d-code" data-text>
        {row.segs.map((s, j) => (
          <span key={j} class={s.type ? `hl-${s.type}` : undefined}>
            {s.text}
          </span>
        ))}
      </span>
    </div>
  );
}

function CodeView(props: {
  diff: Extract<WebDiff, { kind: "rows" }>;
  whole: boolean;
  at: Commenting;
}) {
  const items = useMemo(
    () =>
      props.whole
        ? props.diff.rows
            .map((row, index) => ({ row, index }))
            .filter((x) => x.row.kind === "ctx" || x.row.kind === "add")
        : diffItemsOf(props.diff.rows),
    [props.diff, props.whole],
  );
  return (
    <div class="diff rv-code">
      {items.map((item, i) =>
        "gap" in item ? (
          <div key={`gap${i}`} class="rv-gap">
            ⋯ {item.gap} unchanged {item.gap === 1 ? "line" : "lines"}
          </div>
        ) : item.row.kind === "note" ? (
          <div key={item.index} class="d-note">
            {item.row.segs.map((s) => s.text).join("")}
          </div>
        ) : (
          <CodeRow key={item.index} item={item} at={props.at} />
        ),
      )}
    </div>
  );
}

/** How wide a popup of the view is at most; it keeps inside the view. */
const POPUP_W = 320;

/**
 * The body of the viewer, where text is selected: the Comment button by a selection, the editor it opens, the marks
 * of the comments and what a press on one shows.
 */
function Commentable(props: {
  path: string;
  at: Commenting;
  lines: readonly FileLine[] | undefined;
  rendered: boolean;
  /** The text drawn changed (another mode, the file read again): the marks are laid again. */
  version: string;
  children: ComponentChildren;
}) {
  const { at } = props;
  const box = useRef<HTMLDivElement>(null);
  // A popup belongs to the text it was made over and is shown only while that text is drawn. It is not cleared by an
  // effect after a new text renders: that effect runs after the paint, so a selection made in between (as soon as the
  // text shows) would have its Comment button taken away again.
  const [held, hold] = useState<HeldPopup | undefined>();
  const popup = popupOf(held, props.version);
  const setPopup = (next: Popup | undefined) =>
    hold(next === undefined ? undefined : { ...next, version: props.version });
  const self = useRef({});

  // The marks of the comments that quote text, laid again whenever the text or the comments change.
  useLayoutEffect(() => {
    const root = box.current;
    if (!root) return;
    const ranges = at.comments
      .map((c) => rangeOfQuote(root, c))
      .filter((r): r is Range => r !== undefined);
    marked.set(self.current, ranges);
    paintAll();
  }, [at.comments, props.version]);
  useEffect(
    () => () => {
      marked.delete(self.current);
      paintAll();
    },
    [],
  );

  /** Where a popup `width` wide goes below `rect`, kept inside the view. */
  const where = (rect: DOMRect | { left: number; bottom: number }, width = POPUP_W): At => {
    const b = box.current?.getBoundingClientRect();
    if (!b) return { x: 0, y: 0 };
    const x = Math.max(0, Math.min(rect.left - b.left, b.width - width));
    return { x, y: rect.bottom - b.top + 4 };
  };

  const onUp = (e: MouseEvent | KeyboardEvent) => {
    if (popup?.kind === "edit") return;
    const root = box.current;
    // A press on a line's number comments on that line (a block's, in drawn Markdown), its text the quote.
    const no = e instanceof MouseEvent ? (e.target as Element | null)?.closest?.(".rv-no") : null;
    if (root && no && root.contains(no) && at.canComment && !no.classList.contains("off")) {
      const span = spanOfNode(no);
      if (span) {
        window.getSelection()?.removeAllRanges();
        setPopup({
          kind: "edit",
          at: where(no.getBoundingClientRect()),
          span,
          quote: quoteOf(textOf(root, span).text),
        });
        return;
      }
    }
    const sel = window.getSelection();
    if (!root || !sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (sel.isCollapsed || !root.contains(range.commonAncestorContainer)) {
      // A press, not a selection: on a marked place it shows the comments there.
      if (e instanceof MouseEvent && (e.target as Element | null)?.closest?.(".rv-pop")) return;
      const noted = (e.target as Element | null)?.closest?.(".noted");
      const span = noted ? spanOfNode(noted) : undefined;
      if (span && e instanceof MouseEvent && root.contains(noted as Node)) {
        setPopup({ kind: "show", at: where({ left: e.clientX, bottom: e.clientY }), span });
      } else setPopup(undefined);
      return;
    }
    if (!at.canComment) return;
    let quote = quoteOf(selectedText(root, range));
    if (quote === "") return;
    let span = selectionSpan(spanOfNode(range.startContainer), spanOfNode(range.endContainer));
    if (span && props.rendered && props.lines) span = narrowSpan(props.lines, span, quote);
    // A selection of no word (a comma a double-click took) stands for its lines: they are the quote.
    if (span && wordless(quote)) quote = quoteOf(textOf(root, span).text);
    const rects = range.getClientRects();
    const last = rects[rects.length - 1] ?? range.getBoundingClientRect();
    // By the end of the selection, where the drag stopped.
    setPopup({
      kind: "button",
      at: where({ left: last.right - 8, bottom: last.bottom }, 96),
      span,
      quote,
    });
  };

  const here = (span: SourceSpan | undefined) =>
    placeLabel({ path: props.path, ...(span ? { from: span.from, to: span.to } : {}) });
  const shown =
    popup?.kind === "show"
      ? at.comments.filter((c) => popup.span !== undefined && touches(c, popup.span))
      : [];
  const style = (p: At) => ({
    left: `max(0px, min(${p.x}px, calc(100% - ${POPUP_W}px)))`,
    top: `${p.y}px`,
    maxWidth: `${POPUP_W}px`,
  });

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a selection of the text ends here; the Comment button it shows is the control
    <div
      class={`rv-fbody${at.canComment ? " can-comment" : ""}`}
      ref={box}
      onMouseUp={onUp}
      onKeyUp={(e) => {
        if (e.key === "Escape") setPopup(undefined);
        else if (e.shiftKey) onUp(e);
      }}
    >
      {props.children}
      {popup?.kind === "button" ? (
        <button
          type="button"
          class="ws-btn primary rv-selbtn"
          id="rv-sel-comment"
          style={{ left: `${popup.at.x}px`, top: `${popup.at.y}px` }}
          title={`Comment on ${here(popup.span)}`}
          // The selection stays while the button is pressed.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setPopup({ ...popup, kind: "edit" })}
        >
          Comment
        </button>
      ) : popup?.kind === "edit" ? (
        <div class="rv-pop" style={style(popup.at)}>
          <CommentEditor
            quote={popup.quote}
            where={here(popup.span)}
            onCancel={() => setPopup(undefined)}
            onSave={(text) => {
              at.add({
                ...(popup.span ? { from: popup.span.from, to: popup.span.to } : {}),
                quote: popup.quote,
                text,
              });
              window.getSelection()?.removeAllRanges();
              setPopup(undefined);
            }}
          />
        </div>
      ) : popup?.kind === "show" && shown.length > 0 ? (
        <div class="rv-pop rv-pop-list" style={style(popup.at)}>
          {shown.map((c) => (
            <CommentCard key={c.key} c={c} at={at} path={props.path} />
          ))}
          <button type="button" class="rv-link" onClick={() => setPopup(undefined)}>
            Close
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Shows `place` of the view: scrolled to its lines and flashed; a whole-file diff when a diff folds them away. */
function useShowPlace(
  box: { current: HTMLElement | null },
  place: { from?: number; to?: number; seq: number } | undefined,
  ready: boolean,
  mode: Mode,
  wholeFile: () => void,
) {
  const shown = useRef<number | undefined>();
  useEffect(() => {
    if (!place || !ready || shown.current === place.seq || !box.current) return;
    const root = box.current;
    const span =
      place.from === undefined ? undefined : { from: place.from, to: place.to ?? place.from };
    const el = span
      ? [...root.querySelectorAll<HTMLElement>("[data-src-from]")].find((x) => {
          const own = spanOfNode(x);
          return own !== undefined && own.from <= span.to && own.to >= span.from;
        })
      : root;
    if (!el && mode === "diff") {
      wholeFile();
      return;
    }
    shown.current = place.seq;
    const target = el ?? root;
    target.scrollIntoView({ block: "center" });
    // An attribute, not a class: a render that changes the element's class (its comments arrive) keeps it.
    target.removeAttribute("data-flash");
    void target.offsetWidth;
    target.setAttribute("data-flash", "");
  }, [place?.seq, ready, mode]);
}

/**
 * A file of a run: Markdown drawn, its source, or code as a diff or whole. With `at`, the gate's comments on it are
 * marked and a selection takes a new one. `aside` goes at the end of its head.
 */
export function Viewer(props: {
  runId: string;
  /** The project of the run; the client's open project when absent. */
  project?: string | undefined;
  file: ReviewFile | { path: string; artifact: true };
  since: { node: string; attempt: number } | undefined;
  at?: Commenting | undefined;
  /** Without the path and the +/− counts in the head: the window's bar has them. */
  bare?: boolean;
  /** The diff, read by the caller; without it the viewer reads it. */
  diff?: WebDiff | undefined;
  /** The name of the step `since` names, for the line that says what the changes count from. */
  sinceLabel?: string | undefined;
  /** A place to show: scrolled to and flashed each time its `seq` changes. */
  place?: { from?: number; to?: number; seq: number } | undefined;
  aside?: ComponentChildren;
}) {
  const { file } = props;
  const path = file.path;
  const at = props.at ?? READ_ONLY;
  const md = isMarkdownPath(path);
  const [mode, setMode] = useState<Mode>(md ? "rendered" : "diff");
  useEffect(() => setMode(md ? "rendered" : "diff"), [path]);
  const since = "earlier" in file && file.earlier ? undefined : props.since;
  const read = useFullDiff(props.runId, path, since, {
    skip: "diff" in props,
    project: props.project,
  });
  const diff = "diff" in props ? props.diff : read;
  const lines = useMemo(() => (diff?.kind === "rows" ? linesOf(diff.rows) : undefined), [diff]);
  const changed =
    diff?.kind === "rows" && diff.rows.some((r) => r.kind === "add" || r.kind === "del");
  const body = useRef<HTMLDivElement>(null);
  useShowPlace(body, props.place, diff?.kind === "rows", mode, () => setMode("file"));
  const modes: [Mode, string][] = md
    ? [
        ["rendered", "Rendered"],
        ["source", "Source"],
        ["diff", "Diff"],
      ]
    : [
        ["diff", "Diff"],
        ["file", "Whole file"],
      ];
  let content = null;
  if (diff === undefined) content = <p class="ws-faint rv-pad">Loading…</p>;
  else if (diff.kind === "error") content = <p class="tf-bad rv-pad">{diff.message}</p>;
  else if (diff.kind === "missing") {
    content = (
      <p class="ws-faint rv-pad">
        {isImagePath(path)
          ? "An image: it is not shown here yet. Open it with kodel attachment show."
          : "There is nothing to show of this file."}
      </p>
    );
  } else if (mode === "rendered") content = <RenderedView diff={diff} at={at} />;
  else content = <CodeView diff={diff} whole={mode !== "diff"} at={at} />;
  const stat =
    "added" in file && file.added !== undefined ? (
      <>
        {file.added > 0 ? <span class="a">+{file.added}</span> : null}
        {file.removed ? <span class="d">−{file.removed}</span> : null}
      </>
    ) : null;
  const whole = at.comments.filter((c) => c.from === undefined);
  return (
    <div class={`rv-file${props.bare ? " bare" : ""}`} data-path={path} ref={body}>
      <div class="rv-fhead">
        {props.bare ? null : (
          <>
            <span class="rv-fpath" title={pathLabel(path)}>
              {pathLabel(path)}
            </span>
            <span class="tf-fh">{stat}</span>
            <span class="ws-sp" />
          </>
        )}
        <span class="rv-modes">
          {modes.map(([m, label]) => (
            <button
              type="button"
              key={m}
              class="ws-chip"
              aria-pressed={mode === m}
              data-mode={m}
              onClick={() => setMode(m)}
            >
              {label}
            </button>
          ))}
        </span>
        {props.aside ? (
          <>
            <span class="ws-sp" />
            {props.aside}
          </>
        ) : null}
      </div>
      {since && !isAttachmentKey(path) ? (
        <div class="rv-since ws-faint tf-small">
          Changes since the run reached the gate before; line numbers are of the file as it is now.
        </div>
      ) : since && changed ? (
        <div class="rv-since ws-faint tf-small" id="rv-since-gate">
          Changes since the run reached {props.sinceLabel ?? since.node}
          {since.attempt > 1 ? `, attempt ${since.attempt}` : ""}.
        </div>
      ) : null}
      {at.canComment && diff?.kind === "rows" && at.comments.length === 0 ? (
        <div class="rv-since ws-faint tf-small" id="rv-hint">
          Press a line's number to comment on it, or select text: a word, a sentence or lines.
        </div>
      ) : null}
      {whole.length > 0 ? (
        <div class="rv-fcomments">
          {whole.map((c) => (
            <CommentCard key={c.key} c={c} at={at} path={path} />
          ))}
        </div>
      ) : null}
      <Commentable
        path={path}
        at={at}
        lines={lines}
        rendered={mode === "rendered"}
        version={`${mode}:${diff?.kind ?? ""}:${lines?.length ?? 0}`}
      >
        {content}
      </Commentable>
      {diff?.kind === "rows" && diff.truncated ? (
        <div class="tf-note rv-pad">The file is cut here: it is too long.</div>
      ) : null}
    </div>
  );
}
