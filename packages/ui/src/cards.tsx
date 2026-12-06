/** @jsxImportSource preact */
/**
 * The cards a manager shows in its conversation (`docs/plans/agent_cards.md`, "Rendering / Native"). A card line is
 * drawn by the component its URI names in the catalogue, after the window checked the event again with the schemas of
 * `@kodel-ai/pipeline-core`; anything else is one quiet line. A card shows the snapshot the server took when the agent
 * showed it, marks what became of it since from the node, and acts only on the live state, with the person's rights.
 * No text of the agent is ever drawn inside a card.
 */
import { ApiError, type GateDetail } from "@kodel-ai/node-client";
import {
  type CardShow,
  type CardSnapshot,
  type CardUri,
  cardVia,
} from "@kodel-ai/pipeline-core/cards";
import type { RunFeedChanges, RunView } from "@kodel-ai/run-feed";
import type { ComponentType } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import {
  cannotShowText,
  checkCardLine,
  type DecidedHere,
  decidedText,
  gateLiveOf,
  type RunNow,
  runNowOf,
  waitedText,
} from "./cards-model";
import type { CardLine } from "./chat-model";
import { useClient } from "./context";
import { CANNOT_DECIDE, GateConfirm, useGateDecide } from "./gate-decide";
import { useGateDraft } from "./gate-draft";
import type { NodeData } from "./node-data";
import { gateCommentsOf, type ReviewFile, reviewDraftKey, reviewFilesOf } from "./review-model";
import { openComment, openFileWindow } from "./task-feed";
import { artifactsOf, runChangesOf, statusMark } from "./task-feed-model";
import { pipelineHash, taskHash, workHash } from "./workspace-model";

export interface CardProps {
  show: CardShow;
  data: NodeData;
  /** The id of the card's `ui.show` event: the decisions made from it carry it (`via`). */
  id: string;
}

/** The cards this window draws, by the resource their tool points at. */
export const CARD_CATALOGUE: Partial<Record<CardUri, ComponentType<CardProps>>> = {
  "ui://kodel/gate": GateCard,
};

/** A card line of a conversation: its card, or the quiet line when this window cannot draw it. */
export function ChatCard(props: { line: CardLine; data: NodeData }) {
  const { line } = props;
  const checked = useMemo(() => checkCardLine(line), [line]);
  const Card = checked.ok ? CARD_CATALOGUE[checked.value.uri] : undefined;
  if (!checked.ok || Card === undefined) {
    return (
      <div class="ws-feedline uc-cannot" data-ui={typeof line.uri === "string" ? line.uri : ""}>
        {cannotShowText(line.uri)}
      </div>
    );
  }
  return <Card show={checked.value} data={props.data} id={line.id} />;
}

/** The most changed files a gate card names; the rest are counted. */
const FILE_CHIPS = 4;

/**
 * `ui://kodel/gate`: one gate, as `show_gate` took it, with Approve and Send back while it still waits; afterwards what
 * became of it and where the run is now.
 */
function GateCard(props: CardProps) {
  const api = useClient();
  const { data } = props;
  const snap = props.show.snapshot as CardSnapshot<"show_gate">;
  const { project, run_id: runId, node_slug: slug } = snap;
  const attempt = snap.attempt ?? 1;

  // The node's stream says when the project's runs change: then the run is read again, and once at the start.
  const session = data.runs.get(project)?.sessions.find((s) => s.id === runId);
  const changed = session ? `${session.status}:${session.step}:${session.since}` : "";
  const [run, setRun] = useState<RunView | null | undefined>();
  const [windows, setWindows] = useState<RunFeedChanges | undefined>();
  const [here, setHere] = useState<DecidedHere | undefined>();
  useEffect(() => {
    let on = true;
    api
      .runFeed(runId, project)
      .then((a) => {
        if (!on) return;
        setRun(a.run);
        setWindows(a.changes);
      })
      .catch((e: unknown) => {
        if (on && e instanceof ApiError && e.status === 404) setRun(null);
      });
    return () => {
      on = false;
    };
  }, [runId, project, changed, here]);

  const live = gateLiveOf(snap, run, here, data.me?.device.name);
  const waiting = live.state === "waiting";

  // What the person looks at while it waits: the comments and the files, live.
  const [detail, setDetail] = useState<GateDetail | undefined>();
  useEffect(() => {
    if (!waiting) return;
    let on = true;
    api
      .detail(runId, { kind: "gate", node: slug, attempt, prompt: "", command: "" }, project)
      .then((d) => on && setDetail(d))
      .catch(() => on && setDetail(undefined));
    return () => {
      on = false;
    };
  }, [waiting, runId, project, slug, attempt, changed]);
  const draftKey = reviewDraftKey(project, runId, slug, attempt);
  const [draft] = useGateDraft(draftKey);
  const recorded = detail?.kind === "gate" && detail.node === slug ? detail.comments : undefined;
  const comments = useMemo(() => gateCommentsOf(draft, recorded), [draft, recorded]);
  const files = useMemo(
    () =>
      detail === undefined
        ? undefined
        : reviewFilesOf(windows, { slug, attempt }, run ?? undefined, runChangesOf(detail)?.files),
    [detail, windows, run, slug, attempt],
  );

  const decision =
    session?.decisions?.find((d) => d.kind === "gate" && d.node === slug) ??
    ({ kind: "gate", node: slug, attempt, prompt: "", command: "" } as const);
  const flow = useGateDecide({
    project,
    runId,
    slug,
    decision,
    draftKey,
    comments,
    notify: data.notify,
    onDecided: (done) => {
      if (done) setHere({ decision: done.decision, sent: done.sent, at: done.at });
    },
    via: cardVia(props.id),
  });
  const cannot = data.me?.canDecide === true ? undefined : CANNOT_DECIDE;
  const confirming = flow.opening !== undefined || flow.confirm !== undefined;

  const since = snap.since === undefined ? Number.NaN : Date.parse(snap.since);
  const mark =
    live.state === "approved" || live.state === "rejected"
      ? { cls: live.state, sign: statusMark({ status: live.state }) }
      : waiting
        ? { cls: "waiting", sign: "!" }
        : { cls: "", sign: "·" };
  const now = run && !waiting ? runNowOf(run) : undefined;
  const sent = "sent" in live && live.sent !== undefined && live.sent > 0 ? live.sent : 0;

  return (
    <section
      class={`uc uc-gatecard ${waiting ? "waiting" : "decided"}`}
      data-ui={props.show.uri}
      data-run={runId}
      data-gate={slug}
      data-state={live.state}
    >
      <div class="uc-gate">
        <div class="uc-gtop">
          <span class={`tf-st ${mark.cls}`}>{mark.sign}</span>
          <span>
            Gate <b>{slug}</b>
          </span>
          {waiting ? (
            Number.isFinite(since) ? (
              <span class="uc-since">· waiting {waitedText(data.now - since)}</span>
            ) : null
          ) : (
            <span>
              ·{" "}
              <span class={`uc-done ${live.state}`}>
                {live.state === "approved" || live.state === "rejected"
                  ? decidedText(live)
                  : live.state === "gone"
                    ? "the run is no longer kept"
                    : "no longer waits"}
              </span>
            </span>
          )}
          <a class="uc-ref" href={workHash(project, runId)} title="Open the run">
            {runId}
          </a>
        </div>
        <div class="uc-gtitle">
          <span>{snap.title ?? (snap.task_key === undefined ? `Run ${runId}` : "")}</span>
          {snap.task_key === undefined ? null : (
            <a class="uc-ref" href={taskHash(snap.task_key, project)} title="Open the task">
              {snap.task_key}
            </a>
          )}
        </div>
        <div class="uc-meta">
          <span>{project}</span>
          {snap.pipeline === undefined ? null : (
            <span>
              pipeline <b>{snap.pipeline}</b>
            </span>
          )}
          {waiting && snap.step ? (
            <span>
              step {snap.step.index} of {snap.step.of}
            </span>
          ) : null}
          {waiting && snap.attempt !== undefined ? <span>attempt {snap.attempt}</span> : null}
          {sent > 0 ? (
            <span>
              {sent} {sent === 1 ? "comment" : "comments"} sent to the agent
            </span>
          ) : null}
        </div>
        {waiting ? (
          <div>
            {snap.instructions ? (
              <>
                <div class="uc-lbl">What to decide</div>
                <div class="uc-words">{snap.instructions}</div>
              </>
            ) : null}
            <GateLook
              project={project}
              runId={runId}
              snap={snap}
              run={run ?? undefined}
              files={files?.files}
              comments={comments.length}
            />
          </div>
        ) : null}
        <div class="uc-acts">
          <a class="ws-btn" href={workHash(project, runId)}>
            Open run
          </a>
          {snap.pipeline === undefined ? null : (
            <a class="ws-btn" href={pipelineHash(project, snap.pipeline)}>
              Pipeline
            </a>
          )}
          {waiting && !confirming ? (
            <>
              <span class="ws-sp" />
              <button
                type="button"
                class="ws-btn uc-sendback"
                disabled={flow.busy || cannot !== undefined}
                title={cannot ?? "Send it back to the agent, with the comments"}
                onClick={() => flow.open("reject")}
              >
                Send back
              </button>
              <button
                type="button"
                class="ws-btn primary uc-approve"
                disabled={flow.busy || cannot !== undefined}
                title={cannot ?? "Approve the gate"}
                onClick={() => flow.open("approve")}
              >
                Approve
              </button>
            </>
          ) : null}
        </div>
      </div>
      {waiting && confirming ? (
        <div class="uc-confirm">
          <GateConfirm
            flow={flow}
            comments={comments}
            onOpen={(c) => openComment(project, runId, c, files)}
          />
        </div>
      ) : null}
      {now ? <RunNowLine now={now} at={data.now} /> : null}
    </section>
  );
}

/** What the gate asks to look at: the run's attachments, the files it changed and the comments so far. */
function GateLook(props: {
  project: string;
  runId: string;
  snap: CardSnapshot<"show_gate">;
  run: RunView | undefined;
  files: ReviewFile[] | undefined;
  comments: number;
}) {
  const { project, runId, snap } = props;
  const open = (path: string) => openFileWindow(project, { run: runId, path });
  const attachments = props.run ? artifactsOf(props.run) : undefined;
  const files = props.files?.filter((f) => !f.earlier);
  const shown = files?.slice(0, FILE_CHIPS) ?? [];
  const more = (files?.length ?? 0) - shown.length;
  return (
    <div class="uc-look">
      {attachments === undefined ? (
        snap.attachments > 0 ? (
          <span class="uc-item">
            <span class="n">
              {snap.attachments} {snap.attachments === 1 ? "attachment" : "attachments"}
            </span>
          </span>
        ) : null
      ) : (
        attachments.map((a) =>
          a.fileId === undefined ? (
            <span key={a.name} class="uc-item">
              <span class="m">{a.name}</span>
              <span class="n">attachment</span>
            </span>
          ) : (
            <button
              type="button"
              key={a.name}
              class="uc-item"
              title={`Open ${a.name}`}
              onClick={() => open(a.fileId ?? a.name)}
            >
              <span class="m">{a.name}</span>
              <span class="n">attachment</span>
            </button>
          ),
        )
      )}
      {files === undefined ? (
        snap.changes.kind === "changes" && snap.changes.files > 0 ? (
          <span class="uc-item">
            <span class="n">
              {snap.changes.files} {snap.changes.files === 1 ? "file" : "files"} ·{" "}
              {snap.changes.lines} {snap.changes.lines === 1 ? "line" : "lines"}
            </span>
          </span>
        ) : null
      ) : (
        shown.map((f) => (
          <button
            type="button"
            key={f.path}
            class="uc-item"
            data-path={f.path}
            title={`Open ${f.path}`}
            onClick={() => open(f.path)}
          >
            <span class="m">{f.path.slice(f.path.lastIndexOf("/") + 1)}</span>
            {f.added === undefined ? (
              f.lines === undefined ? null : (
                <span class="n">{f.lines} lines</span>
              )
            ) : (
              <>
                <span class="add">+{f.added}</span>
                <span class="del">−{f.removed ?? 0}</span>
              </>
            )}
          </button>
        ))
      )}
      {more > 0 ? (
        <span class="uc-item">
          <span class="n">{more} more</span>
        </span>
      ) : null}
      {props.comments > 0 ? (
        <span class="uc-item">
          <span class="n">
            {props.comments} {props.comments === 1 ? "comment" : "comments"}
          </span>
        </span>
      ) : null}
    </div>
  );
}

/** Where the run is now, under a gate that no longer waits. */
function RunNowLine(props: { now: RunNow; at: number }) {
  const { now } = props;
  if (now.kind === "over") {
    const word = now.status === "canceled" ? "was canceled" : now.status;
    return (
      <div class="uc-now">
        <span class={`tf-st ${now.status === "completed" ? "passed" : "failed"}`}>
          {now.status === "completed" ? "✓" : "✕"}
        </span>
        <span>The run {word}</span>
      </div>
    );
  }
  return (
    <div class="uc-now">
      <span class={`tf-st ${now.status}`}>{statusMark({ status: now.status })}</span>
      <span>
        Now at <b>{now.name}</b>
        {now.of > 0 ? `, step ${now.index} of ${now.of}` : ""}
        {now.since === undefined
          ? ""
          : ` · ${now.status === "waiting" ? "waiting" : "running"} ${waitedText(props.at - now.since)}`}
      </span>
    </div>
  );
}
