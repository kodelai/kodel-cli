/** @jsxImportSource preact */
/**
 * A file of a run in a window of the right column: a file the run changed, or one a step kept with it (a plan),
 * opened from the run's feed or its window. It shows the file as the review does (Markdown drawn, code as a diff or
 * whole, with its line numbers), only to read: the comments are the review's, which a link opens at the file.
 */
import type { Me } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import type { NodeData } from "./node-data";
import { openReviewAt, useFullDiff, Viewer } from "./review";
import { isAttachmentKey, pathLabel } from "./review-model";
import { useRunState } from "./task-feed";
import { diffStat } from "./task-feed-model";
import { type FileRef, fileName } from "./workspace-model";

/** The bar of a window, given its title by the window's content. */
export type WindowBar = (title: ComponentChildren, tip: string) => ComponentChildren;

export function FileWindow(props: {
  project: string;
  file: FileRef;
  folded: boolean;
  data: NodeData & { me: Me };
  bar: WindowBar;
}) {
  const { project, file, data } = props;
  const { stepsKey, gate } = useRunState(project, file.run, data);
  const since = isAttachmentKey(file.path) ? undefined : file.since;
  const diff = useFullDiff(file.run, file.path, since, { version: stepsKey });
  const stat = diff?.kind === "rows" ? diffStat(diff.rows) : undefined;
  const title = (
    <>
      <span class="ws-wfile">{fileName(file.path)}</span>
      {stat && stat.added > 0 ? <span class="a">+{stat.added}</span> : null}
      {stat && stat.removed > 0 ? <span class="d">−{stat.removed}</span> : null}
    </>
  );
  const review = gate ? () => openReviewAt(project, file.run, gate.slug, file.path) : undefined;
  return (
    <>
      {props.bar(title, pathLabel(file.path))}
      {props.folded ? null : (
        <div class="ws-wbody ws-wfile-body">
          <Viewer
            runId={file.run}
            file={{ path: file.path, artifact: true }}
            since={since}
            diff={diff}
            bare
            aside={
              review ? (
                <button
                  type="button"
                  class="rv-link"
                  data-review-file={file.path}
                  title="Open the review of the gate at this file, to comment on its lines"
                  onClick={review}
                >
                  Review
                </button>
              ) : null
            }
          />
        </div>
      )}
    </>
  );
}
