/** @jsxImportSource preact */
/**
 * A file of a run in a window of the right column: a file the run changed, or one a step kept with it (a plan),
 * opened from the run's feed or its window. It shows the file (Markdown drawn, its source, code as a diff or whole),
 * and while a gate of the run waits it is where the person reviews it: they select text and comment on it, and the
 * gate's comments on the file are marked in it and counted on the window's bar.
 */
import type { Me } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import { useFilePlace, useGateDraft } from "./gate-draft";
import type { NodeData } from "./node-data";
import {
  addComment,
  commentId,
  commentsOfFile,
  dropComment,
  editComment,
  gateCommentsOf,
  isAttachmentKey,
  pathLabel,
  reviewDraftKey,
} from "./review-model";
import { openFileWindow, useDetail, useRunState } from "./task-feed";
import { artifactsOf, diffStat } from "./task-feed-model";
import { type Commenting, useFullDiff, Viewer } from "./viewer";
import { type FileRef, fileName, fileWinId, olderVersionOf } from "./workspace-model";

/** The head of a panel, given its title by what the panel shows. */
export type WindowBar = (title: ComponentChildren, tip: string) => ComponentChildren;

export function FileWindow(props: {
  project: string;
  file: FileRef;
  data: NodeData & { me: Me };
  bar: WindowBar;
}) {
  const { project, file, data } = props;
  const { run, stepsKey, gate } = useRunState(project, file.run, data);
  const since = file.since;
  const diff = useFullDiff(file.run, file.path, since, { version: stepsKey, project });
  const stat = diff?.kind === "rows" ? diffStat(diff.rows) : undefined;

  // While a gate waits, the file takes the gate's comments: this page's drafts and the ones the node recorded.
  const attempt = gate
    ? run?.steps.findLast((s) => s.slug === gate.slug && s.status === "waiting")?.attempt
    : undefined;
  const key =
    gate && attempt !== undefined
      ? reviewDraftKey(project, file.run, gate.slug, attempt)
      : undefined;
  const [draft, setDraft] = useGateDraft(key);
  const detail = useDetail(project, file.run, stepsKey);
  const recorded =
    gate && detail?.kind === "gate" && detail.node === gate.slug ? detail.comments : undefined;
  const comments = useMemo(
    () => (key === undefined ? [] : commentsOfFile(gateCommentsOf(draft, recorded), file.path)),
    [key, draft, recorded, file.path],
  );
  const at: Commenting = {
    comments,
    canComment: key !== undefined && data.me.canDecide,
    add: (c) =>
      setDraft((d) =>
        addComment(d, {
          id: commentId(),
          path: file.path,
          ...(c.from === undefined ? {} : { from: c.from, to: c.to ?? c.from }),
          quote: c.quote,
          text: c.text,
        }),
      ),
    edit: (id, text) => setDraft((d) => editComment(d, id, text)),
    drop: (id) => setDraft((d) => dropComment(d, id)),
  };
  const place = useFilePlace(fileWinId(file));
  // An attachment opened at an earlier version (a comment of an attempt sent back): it says so, and opens the latest.
  const older = useMemo(
    () => (run ? olderVersionOf(file.path, artifactsOf(run)) : undefined),
    [run, file.path],
  );

  const title = (
    <>
      <span class="ws-wfile">{fileName(file.path)}</span>
      {stat && stat.added > 0 ? <span class="a">+{stat.added}</span> : null}
      {stat && stat.removed > 0 ? <span class="d">−{stat.removed}</span> : null}
      {comments.length > 0 ? (
        <span
          class="rv-count"
          data-comments={comments.length}
          title={`${comments.length} ${comments.length === 1 ? "comment" : "comments"} on this file`}
        >
          {comments.length}
        </span>
      ) : null}
    </>
  );
  return (
    <>
      {props.bar(title, pathLabel(file.path))}
      <div class="ws-wbody ws-wfile-body">
        {older ? (
          <div class="ws-older" data-older={older.shown}>
            <span>
              A previous version (v{older.shown}). The latest is v{older.latest}.
            </span>
            <button
              type="button"
              class="ws-btn"
              data-open-latest={older.latestPath}
              onClick={() =>
                openFileWindow(project, {
                  run: file.run,
                  path: older.latestPath,
                  ...(file.since ? { since: file.since } : {}),
                })
              }
            >
              Open the latest
            </button>
          </div>
        ) : null}
        <Viewer
          runId={file.run}
          project={project}
          file={{ path: file.path, artifact: true }}
          since={since}
          sinceLabel={since ? run?.steps.find((s) => s.slug === since.node)?.name : undefined}
          diff={diff}
          bare
          at={at}
          place={place}
        />
      </div>
    </>
  );
}
