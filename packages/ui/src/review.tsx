/** @jsxImportSource preact */
/**
 * The review of a gate, in the centre of the workspace where the run's feed was (the run's window stays on the right):
 * what to look at on the left (the files changed since the gate before, the run's attachments such as the plan), the
 * file on the right (Markdown drawn, code with its line numbers, as a diff or whole), and the person's comments on a
 * line or a range, on a file, or on the whole. They stay a draft (in the page's storage) until the person approves or
 * sends back; then the line and file comments are recorded at the gate and the overall one is the decision's reason.
 * The model is `review-model.ts`.
 */
import { ApiError, type CommentsChoice, type Me, type WebDiff } from "@kodel-ai/node-client";
import { stepLabel } from "@kodel-ai/run-feed";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { useDraft } from "./draft";
import { CommentsChoicePanel } from "./gate-comments";
import { BlockView } from "./md";
import type { NodeData } from "./node-data";
import { PLAIN_TEXT } from "./prompt";
import {
  addComment,
  approvalComments,
  canSendBack,
  commentId,
  commentsOf,
  type DiffItem,
  diffItemsOf,
  dropComment,
  EMPTY_REVIEW,
  editComment,
  isAttachmentKey,
  isEmptyReview,
  isImagePath,
  isMarkdownPath,
  type LinePick,
  levelOf,
  lineRef,
  linesOf,
  markdownBlocksOf,
  markSent,
  outgoingOf,
  pathLabel,
  pickLines,
  type ReviewComment,
  type ReviewDraft,
  type ReviewFile,
  reasonWith,
  reviewArtifactsOf,
  reviewDraftKey,
  reviewFilesOf,
  SEVERITIES,
  type Severity,
  sendDrafted,
} from "./review-model";
import { gateRefOf, useChanges, useDetail, useRunState } from "./task-feed";
import { runChangesOf } from "./task-feed-model";
import { reviewHash, workHash } from "./workspace-model";

/** The file the next review of a run opens at (a file's window's Review link). */
let fileAfterOpen: { runId: string; path: string } | undefined;
const REVIEW_FILE_EVENT = "kodel:review-file";

/** Opens the review of a run's gate at one of its files. */
export function openReviewAt(project: string, runId: string, gate: string, path: string): void {
  fileAfterOpen = { runId, path };
  location.hash = reviewHash(project, runId, gate);
  // The review that is open already (no change of the address) takes the file at once.
  window.dispatchEvent(new CustomEvent(REVIEW_FILE_EVENT));
}

type SetDraft = (next: (d: ReviewDraft) => ReviewDraft) => void;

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
  opts: { skip?: boolean; version?: string } = {},
): WebDiff | undefined {
  const api = useClient();
  const [diff, setDiff] = useState<{ key: string; diff: WebDiff } | undefined>();
  const key = `${path}\u0000${since ? `${since.node}:${since.attempt}` : ""}`;
  useEffect(() => {
    if (opts.skip) return;
    let on = true;
    api
      .diff(runId, path, { full: true, ...(since ? { since } : {}) })
      .then((d) => on && setDiff({ key, diff: d }))
      .catch((e: Error) => on && setDiff({ key, diff: { kind: "error", message: e.message } }));
    return () => {
      on = false;
    };
  }, [runId, key, opts.version, opts.skip]);
  return diff?.key === key ? diff.diff : undefined;
}

// The comments.

function CommentEditor(props: {
  initial?: string;
  initialSeverity?: Severity;
  where: string;
  onSave: (text: string, severity: Severity) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(props.initial ?? "");
  const [severity, setSeverity] = useState<Severity>(props.initialSeverity ?? "major");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <div class="rv-edit" data-editor={props.where}>
      <div class="rv-edit-top">
        <span class="rv-ref">{props.where}</span>
        <select
          class="rv-sev"
          aria-label="Severity"
          value={severity}
          onChange={(e) => setSeverity((e.target as HTMLSelectElement).value as Severity)}
        >
          {SEVERITIES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </div>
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
            props.onSave(text.trim(), severity);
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
          onClick={() => props.onSave(text.trim(), severity)}
        >
          {props.initial === undefined ? "Add comment" : "Save"}
        </button>
      </div>
    </div>
  );
}

/** A comment in place, with its line ref; a draft can be edited or removed, a sent one only read. */
function CommentCard(props: { c: ReviewComment; setDraft: SetDraft }) {
  const { c } = props;
  const [editing, setEditing] = useState(false);
  const where = lineRef(c);
  if (editing) {
    return (
      <CommentEditor
        initial={c.text}
        initialSeverity={c.severity}
        where={where}
        onCancel={() => setEditing(false)}
        onSave={(text, severity) => {
          props.setDraft((d) => {
            const edited = editComment(d, c.id, text);
            return {
              ...edited,
              comments: edited.comments.map((x) => (x.id === c.id ? { ...x, severity } : x)),
            };
          });
          setEditing(false);
        }}
      />
    );
  }
  return (
    <div class={`rv-comment${c.sent ? " sent" : ""}`} data-comment={c.id} data-at={where}>
      <div class="rv-comment-top">
        <span class="rv-ref">{where}</span>
        <span class={`sev sev-${c.severity}`}>{c.severity}</span>
        <span class="ws-sp" />
        {c.sent ? (
          <span class="ws-faint tf-small">sent</span>
        ) : (
          <>
            <button type="button" class="rv-link" onClick={() => setEditing(true)}>
              Edit
            </button>
            <button
              type="button"
              class="rv-link"
              aria-label={`Delete the comment on ${where}`}
              onClick={() => props.setDraft((d) => dropComment(d, c.id))}
            >
              Delete
            </button>
          </>
        )}
      </div>
      <div class="rv-comment-text">{c.text}</div>
    </div>
  );
}

// The viewer.

interface Commenting {
  path: string;
  draft: ReviewDraft;
  setDraft: SetDraft;
  pick: LinePick | undefined;
  setPick: (p: LinePick | undefined) => void;
  canComment: boolean;
}

/** The comments that end in lines `from`..`to`, and the editor when the pick ends there. */
function UnderLines(props: { from: number; to: number; at: Commenting }) {
  const { at } = props;
  const own = commentsOf(at.draft, at.path).filter((c) => {
    const end = c.to ?? c.from;
    return c.from !== undefined && end !== undefined && end >= props.from && end <= props.to;
  });
  const editing = at.pick && at.pick.to >= props.from && at.pick.to <= props.to;
  if (own.length === 0 && !editing) return null;
  return (
    <div class="rv-under">
      {own.map((c) => (
        <CommentCard key={c.id} c={c} setDraft={at.setDraft} />
      ))}
      {editing && at.pick ? (
        <CommentEditor
          where={lineRef(at.pick)}
          onCancel={() => at.setPick(undefined)}
          onSave={(text, severity) => {
            const p = at.pick;
            if (!p) return;
            at.setDraft((d) =>
              addComment(d, {
                id: commentId(),
                path: at.path,
                from: p.from,
                to: p.to,
                text,
                severity,
              }),
            );
            at.setPick(undefined);
          }}
        />
      ) : null}
    </div>
  );
}

/** A line number that picks its line (Shift: extends the pick) for a comment. */
function LineNo(props: { n: number; to?: number; at: Commenting; label?: string }) {
  const { at, n } = props;
  const to = props.to ?? n;
  const picked = at.pick !== undefined && at.pick.from <= n && to <= at.pick.to;
  if (!at.canComment) return <span class="rv-no">{props.label ?? n}</span>;
  return (
    <button
      type="button"
      class={`rv-no${picked ? " on" : ""}`}
      data-line={n}
      title="Comment on this line (Shift+click extends the lines)"
      onClick={(e) => at.setPick(pickLines(at.pick, at.path, n, to, e.shiftKey))}
    >
      {props.label ?? n}
    </button>
  );
}

const noted = (at: Commenting, from: number, to: number) =>
  commentsOf(at.draft, at.path).some(
    (c) => c.from !== undefined && c.from <= to && (c.to ?? c.from) >= from,
  );

function RenderedView(props: { diff: Extract<WebDiff, { kind: "rows" }>; at: Commenting }) {
  const blocks = useMemo(() => markdownBlocksOf(linesOf(props.diff.rows)), [props.diff]);
  const { at } = props;
  return (
    <div class="rv-md">
      {blocks.map((b) => {
        const picked = at.pick !== undefined && at.pick.from <= b.from && b.to <= at.pick.to;
        return (
          <div key={`${b.from}-${b.to}`}>
            <div
              class={`rv-block${b.added ? " add" : ""}${picked ? " on" : ""}${noted(at, b.from, b.to) ? " noted" : ""}`}
              data-block={`${b.from}-${b.to}`}
            >
              <LineNo n={b.from} to={b.to} at={at} />
              <div class="md">
                <BlockView b={b.block} />
              </div>
            </div>
            <UnderLines from={b.from} to={b.to} at={at} />
          </div>
        );
      })}
    </div>
  );
}

function CodeRow(props: { item: Extract<DiffItem, { row: unknown }>; at: Commenting }) {
  const { row } = props.item;
  const n = row.kind === "del" ? undefined : row.new;
  const { at } = props;
  const picked = n !== undefined && at.pick !== undefined && at.pick.from <= n && n <= at.pick.to;
  return (
    <>
      <div
        class={`rv-row d-${row.kind}${picked ? " on" : ""}${n !== undefined && noted(at, n, n) ? " noted" : ""}`}
      >
        {n === undefined ? (
          <span class="rv-no off">{row.old ?? ""}</span>
        ) : (
          <LineNo n={n} at={at} />
        )}
        <span class="d-sign">{row.kind === "add" ? "+" : row.kind === "del" ? "−" : ""}</span>
        <span class="d-code">
          {row.segs.map((s, j) => (
            <span key={j} class={s.type ? `hl-${s.type}` : undefined}>
              {s.text}
            </span>
          ))}
        </span>
      </div>
      {n === undefined ? null : <UnderLines from={n} to={n} at={at} />}
    </>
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

function FileComment(props: { at: Commenting }) {
  const { at } = props;
  const [open, setOpen] = useState(false);
  const own = commentsOf(at.draft, at.path).filter((c) => levelOf(c) === "file");
  if (own.length === 0 && !at.canComment) return null;
  return (
    <div class="rv-fcomments">
      {own.map((c) => (
        <CommentCard key={c.id} c={c} setDraft={at.setDraft} />
      ))}
      {open ? (
        <CommentEditor
          where="file"
          onCancel={() => setOpen(false)}
          onSave={(text, severity) => {
            at.setDraft((d) => addComment(d, { id: commentId(), path: at.path, text, severity }));
            setOpen(false);
          }}
        />
      ) : null}
      {!open && at.canComment ? (
        <button type="button" class="rv-link" id="rv-file-comment" onClick={() => setOpen(true)}>
          Comment on this file
        </button>
      ) : null}
    </div>
  );
}

const NO_DRAFT_CHANGE: SetDraft = () => undefined;

/** A file shown to read only: no line picks, no comments. */
const readOnly = (path: string): Commenting => ({
  path,
  draft: EMPTY_REVIEW,
  setDraft: NO_DRAFT_CHANGE,
  pick: undefined,
  setPick: () => undefined,
  canComment: false,
});

/**
 * A file of a run: Markdown drawn, code with its line numbers, as a diff or whole. With `at`, its lines take comments
 * (the review); without, it is only read (a file's window). `aside` goes at the end of its head.
 */
export function Viewer(props: {
  runId: string;
  file: ReviewFile | { path: string; artifact: true };
  since: { node: string; attempt: number } | undefined;
  at?: Commenting | undefined;
  /** Without the path and the +/− counts in the head: the window's bar has them. */
  bare?: boolean;
  /** The diff, read by the caller; without it the viewer reads it. */
  diff?: WebDiff | undefined;
  aside?: ComponentChildren;
}) {
  const { file } = props;
  const path = file.path;
  const at = props.at ?? readOnly(path);
  const md = isMarkdownPath(path);
  const [mode, setMode] = useState<Mode>(md ? "rendered" : "diff");
  useEffect(() => setMode(md ? "rendered" : "diff"), [path]);
  const since = "earlier" in file && file.earlier ? undefined : props.since;
  const read = useFullDiff(props.runId, path, isAttachmentKey(path) ? undefined : since, {
    skip: "diff" in props,
  });
  const diff = "diff" in props ? props.diff : read;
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
  let body = null;
  if (diff === undefined) body = <p class="ws-faint rv-pad">Loading…</p>;
  else if (diff.kind === "error") body = <p class="tf-bad rv-pad">{diff.message}</p>;
  else if (diff.kind === "missing") {
    body = (
      <p class="ws-faint rv-pad">
        {isImagePath(path)
          ? "An image: it is not shown here yet. Open it with kodel attachment show."
          : "There is nothing to show of this file."}
      </p>
    );
  } else if (mode === "rendered") body = <RenderedView diff={diff} at={at} />;
  else body = <CodeView diff={diff} whole={mode !== "diff"} at={at} />;
  const stat =
    "added" in file && file.added !== undefined ? (
      <>
        {file.added > 0 ? <span class="a">+{file.added}</span> : null}
        {file.removed ? <span class="d">−{file.removed}</span> : null}
      </>
    ) : null;
  return (
    <div class={`rv-file${props.bare ? " bare" : ""}`} data-path={path}>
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
      ) : null}
      <FileComment at={at} />
      <div class="rv-fbody">{body}</div>
      {diff?.kind === "rows" && diff.truncated ? (
        <div class="tf-note rv-pad">The file is cut here: it is too long.</div>
      ) : null}
    </div>
  );
}

// The screen.

function FileItem(props: {
  label: string;
  path: string;
  on: boolean;
  count: number;
  stat?: ReviewFile;
  onOpen: () => void;
}) {
  const f = props.stat;
  const slash = props.label.lastIndexOf("/");
  return (
    <button
      type="button"
      class={`rv-item${props.on ? " on" : ""}`}
      data-file={props.path}
      aria-current={props.on}
      title={props.label}
      onClick={props.onOpen}
    >
      <span class="p">
        {slash >= 0 ? <span class="ws-faint">{props.label.slice(0, slash + 1)}</span> : null}
        {props.label.slice(slash + 1)}
      </span>
      {f?.binary ? <span class="l">binary</span> : null}
      {f?.added ? <span class="a">+{f.added}</span> : null}
      {f?.removed ? <span class="d">−{f.removed}</span> : null}
      {f && f.added === undefined && f.lines !== undefined ? (
        <span class="l">{f.lines}</span>
      ) : null}
      {props.count > 0 ? <span class="rv-count">{props.count}</span> : null}
    </button>
  );
}

/**
 * The review of gate `gate` of a run: the list of what to look at, the viewer, the comments and the decision. Back
 * to the feed with "← Feed"; the run's window stays on the right.
 */
export function ReviewScreen(props: {
  project: string;
  runId: string;
  gate: string;
  data: NodeData & { me: Me };
}) {
  const api = useClient();
  const { project, runId, data } = props;
  const { me } = data;
  const { run, stepsKey, session, gate: waiting, load } = useRunState(project, runId, data);
  const detail = useDetail(runId, stepsKey);
  const { changes, read } = useChanges(runId, project, stepsKey);
  const step =
    run?.steps.find((s) => s.slug === props.gate && s.status === "waiting") ??
    run?.steps.filter((s) => s.slug === props.gate).at(-1);
  const attempt = step?.attempt ?? 1;
  const open = waiting !== null && waiting.slug === props.gate && step?.status === "waiting";

  const [draft, setDraftValue, clearDraft] = useDraft<ReviewDraft>(
    reviewDraftKey(project, runId, props.gate, attempt),
    EMPTY_REVIEW,
    isEmptyReview,
  );
  const latest = useRef(draft);
  latest.current = draft;
  const setDraft: SetDraft = (next) => {
    const value = next(latest.current);
    latest.current = value;
    setDraftValue(value);
  };

  const files = useMemo(
    () => reviewFilesOf(changes, { slug: props.gate, attempt }, run, runChangesOf(detail)?.files),
    [changes, props.gate, attempt, run, detail],
  );
  const artifacts = useMemo(() => reviewArtifactsOf(run), [run]);
  const [chosen, setChosen] = useState<string | undefined>(() => {
    const at = fileAfterOpen?.runId === runId ? fileAfterOpen.path : undefined;
    fileAfterOpen = undefined;
    return at;
  });
  useEffect(() => {
    const onFile = () => {
      if (fileAfterOpen?.runId !== runId) return;
      setChosen(fileAfterOpen.path);
      fileAfterOpen = undefined;
    };
    window.addEventListener(REVIEW_FILE_EVENT, onFile);
    return () => window.removeEventListener(REVIEW_FILE_EVENT, onFile);
  }, [runId]);
  const first =
    artifacts.find((a) => isMarkdownPath(a.name))?.fileId ??
    files.files[0]?.path ??
    artifacts[0]?.fileId;
  const path = chosen ?? first;
  const [pick, setPick] = useState<LinePick | undefined>();
  useEffect(() => setPick(undefined), [path]);

  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<
    { decision: "approve" | "reject"; flow: number; questions: string[] } | undefined
  >();
  /** How many comments an Approve is asked about, while it is. */
  const [choosing, setChoosing] = useState<number | undefined>();
  const back = () => {
    location.hash = workHash(project, runId);
  };

  const finish = async (flow: number) => {
    const outcome = await api.decide(runId, flow);
    data.notify(outcome.message, outcome.ok);
    setConfirm(undefined);
    if (outcome.ok) {
      clearDraft();
      back();
    }
  };
  /**
   * An Approve with comments, recorded or drafted, first asks what becomes of them (`comments`): sent to the agent of
   * the next step (the drafts are recorded first), or deleted (the drafts are not sent). A Send back records them.
   */
  const decide = async (decision: "approve" | "reject", comments?: CommentsChoice) => {
    if (!waiting || !step) return;
    setBusy(true);
    try {
      const ref = gateRefOf(session, waiting, run);
      let reason = outgoingOf(latest.current).reason;
      // Drafts not sent yet are comments too: asked about before anything is recorded.
      const drafted = approvalComments(0, latest.current);
      if (decision === "approve" && comments === undefined) {
        const first = await api.check(runId, ref, decision, reason);
        const recorded =
          !first.result.ok && first.result.code === "GATE_COMMENTS_UNDECIDED"
            ? (first.result.comments ?? 0)
            : 0;
        if (recorded + drafted > 0) {
          setChoosing(recorded + drafted);
          return;
        }
        if (!first.result.ok) {
          data.notify(first.result.message, false);
          return;
        }
        // No comments at all: that check is the decision's.
        if (first.result.questions.length > 0) {
          setConfirm({ decision, flow: first.flow, questions: first.result.questions });
        } else await finish(first.flow);
        return;
      }
      if (decision === "reject" || comments === "carry") {
        const out = await sendDrafted(api, runId, props.gate, attempt, latest.current);
        if (out.sent.length > 0) setDraft((d) => markSent(d, out.sent));
        // A gate that records no comments refuses them: they go in the decision's reason instead.
        reason = reasonWith(out.reason, out.folded);
      }
      const { flow, result } = await api.check(runId, ref, decision, reason, comments);
      if (!result.ok) {
        if (result.code === "GATE_COMMENTS_UNDECIDED") {
          setChoosing(result.comments ?? 0);
          return;
        }
        data.notify(result.message, false);
        return;
      }
      setChoosing(undefined);
      if (result.questions.length > 0) setConfirm({ decision, flow, questions: result.questions });
      else await finish(flow);
    } catch (e) {
      data.notify(e instanceof ApiError ? e.message : String(e), false);
    } finally {
      setBusy(false);
    }
  };

  const title = step ? stepLabel(step) : props.gate;
  const head = (
    <header class="ws-head tf-head" data-tauri-drag-region>
      <button type="button" class="ws-chip tf-hbtn" id="rv-back" onClick={back}>
        ← Feed
      </button>
      <h1 class="tf-title" title={title}>
        Review: {title}
      </h1>
      {attempt > 1 ? <span class="tf-key">attempt {attempt}</span> : null}
      <span class="ws-sp" />
      {session?.title ? (
        <span class="ws-faint tf-small tf-sub" title={session.title}>
          {session.title}
        </span>
      ) : null}
    </header>
  );
  if (!run) {
    return (
      <div class="ws-view tf rv" id="ws-review" data-run={runId}>
        {head}
        <p class="ws-pad ws-faint tf-empty">
          {load.status === "error" ? load.message : "Loading…"}
        </p>
      </div>
    );
  }

  const countOf = (p: string) => draft.comments.filter((c) => c.path === p).length;
  const earlier = files.files.filter((f) => f.earlier);
  const recent = files.files.filter((f) => !f.earlier);
  const current: ReviewFile | { path: string; artifact: true } | undefined =
    path === undefined
      ? undefined
      : (files.files.find((f) => f.path === path) ?? { path, artifact: true });
  const since = files.since ? { node: files.since.node, attempt: files.since.attempt } : undefined;
  const commenting: Commenting | undefined =
    path === undefined
      ? undefined
      : { path, draft, setDraft, pick, setPick, canComment: open && me.canDecide };
  const lineComments = draft.comments.filter((c) => c.path !== undefined && !c.sent).length;
  const cannot = !me.canDecide ? "This device may not decide gates" : undefined;

  return (
    <div class="ws-view tf rv" id="ws-review" data-run={runId} data-gate={props.gate}>
      {head}
      <div class="rv-body">
        <nav class="rv-list" aria-label="What to review">
          {step?.prompt ? <div class="rv-ask">{step.prompt}</div> : null}
          <div class="tf-rh">
            {files.since ? `Changed since ${files.since.label}` : "Changed in this run"}
            {recent.length > 0 ? <span class="ws-faint"> · {recent.length}</span> : null}
          </div>
          {files.note ? <p class="ws-faint tf-small">{files.note}</p> : null}
          {recent.length === 0 ? (
            <p class="ws-faint tf-small">{read ? "No files changed." : "Loading…"}</p>
          ) : null}
          {recent.map((f) => (
            <FileItem
              key={f.path}
              label={f.path}
              path={f.path}
              stat={f}
              on={f.path === path}
              count={countOf(f.path)}
              onOpen={() => setChosen(f.path)}
            />
          ))}
          {earlier.length > 0 ? (
            <>
              <div class="tf-rh">Earlier in the run</div>
              {earlier.map((f) => (
                <FileItem
                  key={f.path}
                  label={f.path}
                  path={f.path}
                  stat={f}
                  on={f.path === path}
                  count={countOf(f.path)}
                  onOpen={() => setChosen(f.path)}
                />
              ))}
            </>
          ) : null}
          {artifacts.length > 0 ? (
            <>
              <div class="tf-rh">Artifacts</div>
              {artifacts.map((a) => (
                <FileItem
                  key={a.fileId}
                  label={a.name}
                  path={a.fileId}
                  on={a.fileId === path}
                  count={countOf(a.fileId)}
                  onOpen={() => setChosen(a.fileId)}
                />
              ))}
            </>
          ) : null}
        </nav>
        <section class="rv-view" aria-label="File">
          {current && commenting ? (
            <Viewer key={current.path} runId={runId} file={current} since={since} at={commenting} />
          ) : (
            <p class="ws-faint rv-pad">Nothing to review.</p>
          )}
        </section>
      </div>
      <div class="ws-composer tf-dock rv-decide">
        <div class="ws-comp">
          <div class="tf-pin" id="rv-decision">
            {!open ? (
              <div class="tf-pin-top">
                <b>
                  {step?.status === "approved"
                    ? "This gate was approved."
                    : step?.status === "rejected"
                      ? "This gate was sent back."
                      : "This gate does not wait for a decision now."}
                </b>
              </div>
            ) : choosing !== undefined && !confirm ? (
              <CommentsChoicePanel
                prefix="rv"
                count={choosing}
                busy={busy}
                onChoose={(choice) => void decide("approve", choice)}
                onCancel={() => setChoosing(undefined)}
              />
            ) : confirm ? (
              <>
                <ul class="tf-pin-q">
                  {confirm.questions.map((q) => (
                    <li key={q}>{q}</li>
                  ))}
                </ul>
                <div class="tf-pin-acts">
                  <button
                    type="button"
                    class="ws-btn"
                    disabled={busy}
                    onClick={() => {
                      setConfirm(undefined);
                      setChoosing(undefined);
                    }}
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    class="ws-btn primary"
                    id="rv-confirm"
                    disabled={busy}
                    onClick={() => {
                      setBusy(true);
                      finish(confirm.flow)
                        .catch((e: unknown) => data.notify((e as Error).message, false))
                        .finally(() => setBusy(false));
                    }}
                  >
                    {confirm.decision === "approve" ? "Approve anyway" : "Send back anyway"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <textarea
                  class="tf-pin-text"
                  id="rv-overall"
                  rows={2}
                  value={draft.overall}
                  placeholder="Overall comment: the reason to send it back, or a note with the approval"
                  aria-label="Overall comment"
                  {...PLAIN_TEXT}
                  onInput={(e) => {
                    const overall = (e.target as HTMLTextAreaElement).value;
                    setDraft((d) => ({ ...d, overall }));
                  }}
                />
                <div class="tf-pin-acts">
                  <span class="tf-note" id="rv-summary">
                    {lineComments > 0
                      ? `${lineComments} ${lineComments === 1 ? "comment" : "comments"} on the files go with the decision`
                      : "Click a line number to comment on it; Shift+click for several lines."}
                  </span>
                  <button
                    type="button"
                    class="ws-btn"
                    id="rv-send-back"
                    disabled={busy || cannot !== undefined || !canSendBack(draft)}
                    title={cannot ?? (canSendBack(draft) ? undefined : "Say what should change")}
                    onClick={() => void decide("reject")}
                  >
                    Send back
                  </button>
                  <button
                    type="button"
                    class="ws-btn primary"
                    id="rv-approve"
                    disabled={busy || cannot !== undefined}
                    title={cannot}
                    onClick={() => void decide("approve")}
                  >
                    Approve
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
