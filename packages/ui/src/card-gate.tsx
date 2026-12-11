/** @jsxImportSource preact */
/**
 * The gate card (`ui://kodel/gate`) and what the other cards share with it: reading a run from the node while the
 * stream says it changes, deciding the gate it waits at through the gate pin's flow, and what this device may do in a
 * card's project. A gate card alone in the conversation has its own header; opened in a list's row it has none (the
 * row says it).
 */
import {
  ApiError,
  type DecisionRef,
  type GateDetail,
  type Me,
  type Session,
} from "@kodel-ai/node-client";
import type { CardSnapshot } from "@kodel-ai/pipeline-core/cards";
import type { RunFeedChanges, RunView } from "@kodel-ai/run-feed";
import { createContext } from "preact";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import {
  type DecidedHere,
  decidedText,
  gateLiveOf,
  type RunNow,
  runNowOf,
  stepPlaceOf,
  waitedText,
} from "./cards-model";
import { useClient } from "./context";
import { GateCodeBlock } from "./gate-code";
import type { GateDecision } from "./gate-comments";
import {
  CANNOT_DECIDE,
  GateConfirm,
  type GateDecideFlow,
  NOT_SHOWN_YET,
  useGateDecide,
} from "./gate-decide";
import { useGateDraft } from "./gate-draft";
import type { NodeData } from "./node-data";
import {
  type GateComment,
  gateCommentsOf,
  type ReviewFile,
  type ReviewFiles,
  reviewDraftKey,
  reviewFilesOf,
} from "./review-model";
import { openComment, openFileWindow } from "./task-feed";
import { artifactsOf, runChangesOf, statusMark } from "./task-feed-model";
import { pipelineHash, taskHash, workHash } from "./workspace-model";

/** What this device was told it may do, by project, per client: one question a project, whatever cards ask. */
const asked = new WeakMap<object, Map<string, Promise<Me | undefined>>>();

/**
 * What this device may do in `project`: the open project's flags as the page has them, another project's read once
 * from the node. `undefined` until known: a card then offers nothing that needs a right.
 */
export function useProjectMe(project: string, data: NodeData): Me | undefined {
  const api = useClient();
  const open = data.project === project;
  const [me, setMe] = useState<Me | undefined>();
  useEffect(() => {
    if (open) return;
    let cache = asked.get(api);
    if (cache === undefined) {
      cache = new Map();
      asked.set(api, cache);
    }
    const known = cache;
    let answer = known.get(project);
    if (answer === undefined) {
      answer = api.me(project).then(
        (m) => m,
        () => {
          known.delete(project);
          return undefined;
        },
      );
      known.set(project, answer);
    }
    let on = true;
    answer.then((m) => on && setMe(m));
    return () => {
      on = false;
    };
  }, [api, project, open]);
  return open ? (data.me ?? undefined) : me;
}

/** The run's line in the node's list of its project's runs: it changes when the stream says the run did. */
export const sessionOf = (data: NodeData, project: string, runId: string): Session | undefined =>
  data.runs.get(project)?.sessions.find((s) => s.id === runId);

const changeOf = (s: Session | undefined): string => (s ? `${s.status}:${s.step}:${s.since}` : "");

/**
 * A run as the node has it (`null`: no longer kept; `undefined`: not read yet), read once and again whenever the
 * node's stream says the project's runs changed it, or `again` changes.
 */
export function useRunFeed(
  data: NodeData,
  project: string,
  runId: string,
  again?: unknown,
): { run: RunView | null | undefined; windows: RunFeedChanges | undefined; session?: Session } {
  const api = useClient();
  const session = sessionOf(data, project, runId);
  const changed = changeOf(session);
  const [run, setRun] = useState<RunView | null | undefined>();
  const [windows, setWindows] = useState<RunFeedChanges | undefined>();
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
  }, [runId, project, changed, again]);
  return { run, windows, ...(session === undefined ? {} : { session }) };
}

/** Deciding a gate from a card: its comments and files read live while it waits, and the gate pin's flow. */
export interface CardGate {
  flow: GateDecideFlow;
  comments: GateComment[];
  files: ReviewFiles | undefined;
  detail: GateDetail | undefined;
  /** The gate's detail is read at the attempt shown: Approve waits for it. */
  shown: boolean;
}

export function useCardGate(input: {
  data: NodeData;
  project: string;
  runId: string;
  /** The gate; absent while the card does not know of one (a run that waits at none). */
  slug: string | undefined;
  /** The attempt the card shows; absent while it is not known (nothing is decided then). */
  attempt: number | undefined;
  waiting: boolean;
  run: RunView | undefined;
  windows: RunFeedChanges | undefined;
  onDecided: (here: DecidedHere) => void;
}): CardGate {
  const api = useClient();
  const { data, project, runId, attempt, run, windows } = input;
  const slug = input.slug ?? "";
  const session = sessionOf(data, project, runId);
  const changed = changeOf(session);
  const asks = input.waiting && input.slug !== undefined && attempt !== undefined;
  const [detail, setDetail] = useState<GateDetail | undefined>();
  const [commentsTick, setCommentsTick] = useState(0);
  useEffect(() => {
    if (!asks) return;
    let on = true;
    api
      .detail(runId, { kind: "gate", node: slug, attempt, prompt: "", command: "" }, project)
      .then((d) => on && setDetail(d))
      .catch(() => on && setDetail(undefined));
    return () => {
      on = false;
    };
  }, [asks, runId, project, slug, attempt, changed, commentsTick]);
  const draftKey = reviewDraftKey(project, runId, slug, attempt ?? 0);
  const [draft] = useGateDraft(draftKey);
  const recorded = detail?.kind === "gate" && detail.node === slug ? detail.comments : undefined;
  const comments = useMemo(() => gateCommentsOf(draft, recorded), [draft, recorded]);
  const files = useMemo(
    () =>
      detail === undefined
        ? undefined
        : reviewFilesOf(windows, { slug, attempt: attempt ?? 0 }, run, runChangesOf(detail)?.files),
    [detail, windows, run, slug, attempt],
  );
  // The gate as the card shows it, at its attempt: the session's decision of a later attempt is not this one.
  const decision: DecisionRef = session?.decisions?.find(
    (d) => d.kind === "gate" && d.node === slug && d.attempt === attempt,
  ) ?? {
    kind: "gate",
    node: slug,
    ...(attempt === undefined ? {} : { attempt }),
    prompt: "",
    command: "",
  };
  const via = useContext(CardVia);
  const shown =
    attempt !== undefined &&
    detail?.kind === "gate" &&
    detail.node === slug &&
    detail.attempt === attempt;
  const head = shown ? detail.head : undefined;
  const flow = useGateDecide({
    ...(via === undefined ? {} : { via }),
    ...(head === undefined ? {} : { head }),
    shown,
    project,
    runId,
    slug,
    decision,
    draftKey,
    comments,
    notify: data.notify,
    onDecided: (done) => {
      if (done) input.onDecided({ decision: done.decision, sent: done.sent, at: done.at });
    },
    onCommentsChanged: () => setCommentsTick((t) => t + 1),
  });
  return { flow, comments, files, detail, shown };
}

/** Why a card's decision buttons are off: `""` while the project's rights are not known yet. */
export const cannotDecideOf = (me: Me | undefined): string | undefined =>
  me === undefined ? "" : me.canDecide ? undefined : CANNOT_DECIDE;

/** Send back and Approve of a gate a card shows, while it waits and nothing is being confirmed. */
export function GateButtons(props: { gate: CardGate; cannot: string | undefined }) {
  const { flow, shown } = props.gate;
  const off = flow.busy || props.cannot !== undefined;
  return (
    <>
      <span class="ws-sp" />
      <button
        type="button"
        class="ws-btn uc-sendback"
        disabled={off}
        title={props.cannot || "Send it back to the agent, with the comments"}
        onClick={() => flow.open("reject")}
      >
        Send back
      </button>
      <button
        type="button"
        class="ws-btn primary uc-approve"
        disabled={off || !shown}
        title={props.cannot || (shown ? "Approve the gate" : NOT_SHOWN_YET)}
        onClick={() => flow.open("approve")}
      >
        Approve
      </button>
    </>
  );
}

/** The confirmation of a gate's decision, opened in a card. */
export function CardConfirm(props: {
  gate: CardGate;
  project: string;
  runId: string;
  idSuffix: string;
}) {
  const { gate, project, runId } = props;
  return (
    <div class="uc-confirm">
      <GateConfirm
        flow={gate.flow}
        comments={gate.comments}
        onOpen={(c) => openComment(project, runId, c, gate.files)}
        idSuffix={props.idSuffix}
      />
    </div>
  );
}

const confirming = (flow: GateDecideFlow): boolean =>
  flow.opening !== undefined || flow.confirm !== undefined;

/** The most changed files a gate card names; the rest are counted. */
const FILE_CHIPS = 4;

/**
 * One gate, as it was shown, with Approve and Send back while it still waits; afterwards what became of it and where
 * the run is now. `embedded`: opened in a list's row, without the header the row already has. `start`: the decision
 * the row's own button asked for, opened at once.
 */
/** The `via` of the card being drawn: decisions made in it, or in a row opened in it, name it to the node. */
export const CardVia = createContext<string | undefined>(undefined);

export function GateBody(props: {
  snap: CardSnapshot<"show_gate">;
  data: NodeData;
  uri?: string;
  embedded?: boolean;
  start?: GateDecision;
  onDecided?: (here: DecidedHere) => void;
}) {
  const { data, snap } = props;
  const { project, run_id: runId, node_slug: slug } = snap;
  const ids = useId();
  const [here, setHere] = useState<DecidedHere | undefined>();
  const { run, windows } = useRunFeed(data, project, runId, here);
  // A card that names no attempt shows the gate's attempt that waits now, once the run is read; never a guessed one.
  const attempt =
    snap.attempt ?? run?.steps.findLast((s) => s.slug === slug && s.status === "waiting")?.attempt;
  const live = gateLiveOf(snap, run, here, data.me?.device.name);
  const waiting = live.state === "waiting";
  const gate = useCardGate({
    data,
    project,
    runId,
    slug,
    attempt,
    waiting,
    run: run ?? undefined,
    windows,
    onDecided: (h) => {
      setHere(h);
      props.onDecided?.(h);
    },
  });
  const { flow } = gate;
  const cannot = cannotDecideOf(useProjectMe(project, data));
  const started = useRef(false);
  useEffect(() => {
    if (started.current || props.start === undefined || cannot !== undefined || !waiting) return;
    started.current = true;
    flow.open(props.start);
  }, [props.start, cannot, waiting]);
  const open = confirming(flow);

  const since = snap.since === undefined ? Number.NaN : Date.parse(snap.since);
  const mark =
    live.state === "approved" || live.state === "rejected"
      ? { cls: live.state, sign: statusMark({ status: live.state }) }
      : waiting
        ? { cls: "waiting", sign: "!" }
        : { cls: "", sign: "·" };
  const now = run && !waiting ? runNowOf(run) : undefined;
  const sent = "sent" in live && live.sent !== undefined && live.sent > 0 ? live.sent : 0;
  const step = snap.step ?? stepPlaceOf(run ?? undefined, slug);
  const instructions =
    snap.instructions ?? (gate.detail?.prompt === "" ? undefined : gate.detail?.prompt);
  const runRef = (
    <a class="uc-ref" href={workHash(project, runId)} title="Open the run">
      {runId}
    </a>
  );

  const body = (
    <div class="uc-gate">
      {props.embedded ? null : (
        <>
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
            {runRef}
          </div>
          <div class="uc-gtitle">
            <span>{snap.title ?? (snap.task_key === undefined ? `Run ${runId}` : "")}</span>
            {snap.task_key === undefined ? null : (
              <a class="uc-ref" href={taskHash(snap.task_key, project)} title="Open the task">
                {snap.task_key}
              </a>
            )}
          </div>
        </>
      )}
      <div class="uc-meta">
        {props.embedded ? null : <span>{project}</span>}
        {snap.pipeline === undefined ? null : (
          <span>
            pipeline <b>{snap.pipeline}</b>
          </span>
        )}
        {waiting && step ? (
          <span>
            step {step.index} of {step.of}
          </span>
        ) : null}
        {waiting && snap.attempt !== undefined ? <span>attempt {snap.attempt}</span> : null}
        {sent > 0 ? (
          <span>
            {sent} {sent === 1 ? "comment" : "comments"} sent to the agent
          </span>
        ) : null}
        {props.embedded ? runRef : null}
      </div>
      {waiting ? (
        <div>
          {instructions ? (
            <>
              <div class="uc-lbl">What to decide</div>
              <div class="uc-words">{instructions}</div>
            </>
          ) : null}
          <GateLook
            project={project}
            runId={runId}
            snap={snap}
            run={run ?? undefined}
            files={gate.files?.files}
            comments={gate.comments.length}
          />
          {gate.detail?.code ? (
            <GateCodeBlock code={gate.detail.code} head={gate.detail.head} />
          ) : null}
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
        {waiting && !open ? <GateButtons gate={gate} cannot={cannot} /> : null}
      </div>
    </div>
  );
  const rest = (
    <>
      {waiting && open ? (
        <CardConfirm gate={gate} project={project} runId={runId} idSuffix={ids} />
      ) : null}
      {now ? <RunNowLine now={now} at={data.now} /> : null}
    </>
  );
  if (props.embedded) {
    return (
      <div class="uc-body" data-run={runId} data-gate={slug} data-state={live.state}>
        {body}
        {rest}
      </div>
    );
  }
  return (
    <section
      class={`uc uc-gatecard ${waiting ? "waiting" : "decided"}`}
      data-ui={props.uri}
      data-run={runId}
      data-gate={slug}
      data-state={live.state}
    >
      {body}
      {rest}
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
export function RunNowLine(props: { now: RunNow; at: number }) {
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
