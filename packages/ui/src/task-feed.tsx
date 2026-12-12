/** @jsxImportSource preact */
/**
 * The screen a person opens to follow the agent doing a task: one feed of the run, where every attempt of every step is
 * a card (the one that runs open, like a chat), the gate that waits or the agent that stopped pinned above the
 * composer; and the run's panel (the rail of attempts, the changes, what the steps left, the time and the actions), a
 * window of the workspace's right column. The model is `@kodel-ai/run-feed`, glued to the screen by
 * `task-feed-model.ts`.
 */
import type {
  AgentView,
  DecisionRef,
  EventStream,
  GateCode,
  GateDetail,
  HandEditLook,
  Me,
  Session,
} from "@kodel-ai/node-client";
import {
  createFeedBatcher,
  createFeedViewCache,
  EMPTY_FEED,
  type FeedAction,
  type FeedEntry,
  type FeedState,
  type FeedTurn,
  type FeedView,
  feedActionOf,
  feedActionsOfAnswer,
  feedReducer,
  isRunLive,
  type PendingGate,
  pendingGate,
  RUN_FEED_STREAM_EVENTS,
  type RunFeedChanges,
  type RunStartInfo,
  type RunStep,
  type RunView,
  sameTurns,
  showAttempt,
  stepLabel,
} from "@kodel-ai/run-feed";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { useDraft } from "./draft";
import { GateCodeBlock } from "./gate-code";
import { CommentList } from "./gate-comments";
import { CANNOT_DECIDE, GateConfirm, NOT_SHOWN_YET, useGateDecide } from "./gate-decide";
import { showFilePlace, useGateDraft } from "./gate-draft";
import { Icon } from "./icons";
import { Markdown } from "./md";
import type { NodeData } from "./node-data";
import { PLAIN_TEXT } from "./prompt";
import { PromptBox } from "./prompt-box";
import { QuestionPin } from "./question-answer";
import { questionOfRun } from "./question-model";
import {
  approvalComments,
  attachmentsSinceOf,
  canSendBack,
  commentSinceOf,
  type GateComment,
  gateCommentsOf,
  isAttachmentKey,
  placeLabel,
  previousOf,
  type ReviewFile,
  type ReviewFiles,
  reviewDraftKey,
  reviewFilesOf,
  sentBackMark,
  shortQuote,
} from "./review-model";
import {
  agentStateWord,
  agentStoppedWords,
  artifactsOf,
  cardIdOf,
  cardLog,
  cardMeta,
  clockOf,
  costText,
  type FeedItem,
  feedItems,
  filesOfAttempts,
  frameOf,
  type GateReview,
  gateReviewOf,
  holderLabel,
  idleAgentStep,
  openByDefault,
  type RailItem,
  type RunChanges,
  railOf,
  refusalCode,
  reportsKey,
  runChangesOf,
  type StepCard,
  spanText,
  statusMark,
  stoppedAgentStep,
  stopReasonOf,
  tail,
  timeOf,
  tokensText,
  toolLabel,
  toolSummary,
  withoutDecisionHints,
} from "./task-feed-model";
import { WhereLine } from "./where";
import { runWorkspace } from "./where-model";
import { type FileRef, fileWinId, pipelineHash, workHash } from "./workspace-model";

type Notify = (text: string, ok: boolean) => void;

type Load = { status: "loading" } | { status: "ready" } | { status: "error"; message: string };

/** How often a client that cannot hold a stream reads a run that goes on again. */
const POLL_MS = 5_000;
/** How often the run's agent is looked at again while the run goes on: an agent that exits says nothing. */
const AGENT_POLL_MS = 15_000;

/** What a run's feed holds: the answer first, then every frame, gathered by the batcher. */
interface FeedShared {
  feed: FeedState;
  run: RunView | undefined;
  start: RunStartInfo | null;
  turns: FeedTurn[];
  load: Load;
}

/**
 * One run's feed and stream, shared by every screen that shows it (the feed in the centre and the run's window on the
 * right read one stream, not two). It lives while one of them does.
 */
interface FeedHub {
  state: FeedShared;
  subs: Set<() => void>;
  stopped: boolean;
  reload: () => void;
  stop: () => void;
}

type Client = ReturnType<typeof useClient>;

const hubs = new WeakMap<Client, Map<string, FeedHub>>();

function openHub(api: Client, runId: string, project: string): FeedHub {
  let state: FeedShared = {
    feed: EMPTY_FEED,
    run: undefined,
    start: null,
    turns: [],
    load: { status: "loading" },
  };
  const subs = new Set<() => void>();
  const set = (patch: (s: FeedShared) => Partial<FeedShared>) => {
    state = { ...state, ...patch(state) };
    hub.state = state;
    for (const s of subs) s();
  };
  const dispatch = (a: FeedAction) => set((s) => ({ feed: feedReducer(s.feed, a) }));
  let round = 0;
  let close = (): void => undefined;
  const begin = () => {
    const mine = ++round;
    let stream: EventStream | undefined;
    let poll: ReturnType<typeof setTimeout> | undefined;
    const live = () => mine === round;
    const batcher = createFeedBatcher(dispatch);
    close = () => {
      round += 1;
      stream?.close();
      if (poll) clearTimeout(poll);
      batcher.dispose();
    };
    api
      .runFeed(runId, project)
      .then((answer) => {
        if (!live()) return;
        set((s) => ({
          feed: feedActionsOfAnswer(answer).reduce(feedReducer, s.feed),
          run: answer.run,
          start: answer.start,
          turns: sameTurns(s.turns, answer.turns) ? s.turns : answer.turns,
          load: { status: "ready" },
        }));
        if (!isRunLive(answer.run.status)) return;
        if (!api.canStream) {
          poll = setTimeout(() => live() && hub.reload(), POLL_MS);
          return;
        }
        const handlers = Object.fromEntries(
          RUN_FEED_STREAM_EVENTS.map((name) => [
            name,
            (data: string) => {
              const frame = frameOf(name, data);
              if (!frame || !live()) return;
              switch (frame.event) {
                case "run":
                  set(() => ({ run: frame.data }));
                  return;
                case "turns":
                  set((s) => ({
                    turns: sameTurns(s.turns, frame.data.turns) ? s.turns : frame.data.turns,
                  }));
                  return;
                case "reset":
                  // The cursor is not known any more: the answer is read again.
                  hub.reload();
                  return;
                case "end":
                  batcher.flush();
                  set((s) => ({ run: s.run ? { ...s.run, status: frame.data.status } : s.run }));
                  stream?.close();
                  return;
                default: {
                  const action = feedActionOf(frame);
                  if (action) batcher.push(action);
                }
              }
            },
          ]),
        );
        stream = api.runFeedEvents(runId, answer.cursor, { events: handlers }, project);
      })
      .catch((e: unknown) => {
        if (live()) set(() => ({ load: { status: "error", message: (e as Error).message } }));
      });
  };
  const hub: FeedHub = {
    state,
    subs,
    stopped: false,
    reload: () => {
      close();
      begin();
    },
    stop: () => close(),
  };
  begin();
  return hub;
}

/** The run, its feed and its stream, shared with every other screen of the same run. */
function useRunFeed(runId: string, project: string) {
  const api = useClient();
  const key = `${project}\u0000${runId}`;
  const [, setTick] = useState(0);
  const hub = useMemo(() => {
    let byKey = hubs.get(api);
    if (!byKey) {
      byKey = new Map();
      hubs.set(api, byKey);
    }
    let got = byKey.get(key);
    if (!got) {
      got = openHub(api, runId, project);
      byKey.set(key, got);
    }
    return got;
  }, [api, key]);
  useEffect(() => {
    const changed = () => setTick((t) => t + 1);
    const byKey = hubs.get(api);
    if (hub.stopped) {
      // The last screen of the run went in the same render this one came in: the stream starts again.
      hub.stopped = false;
      if (byKey && !byKey.has(key)) byKey.set(key, hub);
      hub.reload();
    }
    hub.subs.add(changed);
    changed();
    return () => {
      hub.subs.delete(changed);
      if (hub.subs.size > 0) return;
      hub.stop();
      hub.stopped = true;
      if (hubs.get(api)?.get(key) === hub) hubs.get(api)?.delete(key);
    };
  }, [hub]);
  const viewOf = useMemo(() => createFeedViewCache(), [hub]);
  const { feed, turns, run, start, load } = hub.state;
  const view = useMemo(() => viewOf(feed, turns), [feed, turns, viewOf]);
  return { load, run, start, view, reload: hub.reload };
}

/** Whether the technical details show, on every screen of a run at once. */
let techOn = false;
const techSubs = new Set<(on: boolean) => void>();

function useTech(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(techOn);
  useEffect(() => {
    techSubs.add(setOn);
    setOn(techOn);
    return () => {
      techSubs.delete(setOn);
    };
  }, []);
  return [
    on,
    (next) => {
      techOn = next;
      for (const s of techSubs) s(next);
    },
  ];
}

/** A rail click of a run's window asks the feed of that run to show an attempt: `detail` names the run and the card. */
export const RUN_STEP_EVENT = "kodel:run-step";
export interface RunStepDetail {
  runId: string;
  key: string;
}

/** A press on a file in a run's feed or window opens the file's window: `detail` names it and its project. */
export const FILE_WINDOW_EVENT = "kodel:file-window";
export interface FileWindowDetail {
  project: string;
  file: FileRef;
}

/** Opens the window of a file, or brings the one already open to the top. */
export function openFileWindow(project: string, file: FileRef): void {
  window.dispatchEvent(
    new CustomEvent<FileWindowDetail>(FILE_WINDOW_EVENT, { detail: { project, file } }),
  );
}

/** A card to open once the feed of its run is shown (a rail click while the centre showed something else). */
let goAfterOpen: RunStepDetail | undefined;

/** The run's agent of `worker: sdk`, looked at again while the run goes on; none when it has none. */
function useAgent(
  project: string,
  runId: string,
  key: string,
  live: boolean,
  here: boolean,
): AgentView | undefined {
  const api = useClient();
  const [agent, setAgent] = useState<AgentView | undefined>();
  useEffect(() => {
    if (!here) {
      setAgent(undefined);
      return;
    }
    let on = true;
    const look = () =>
      api
        .agentSession(runId, project)
        .then((a) => on && setAgent(a))
        .catch(() => on && setAgent(undefined));
    void look();
    const t = live ? setInterval(() => void look(), AGENT_POLL_MS) : undefined;
    return () => {
      on = false;
      if (t) clearInterval(t);
    };
  }, [project, runId, key, live, here]);
  return agent;
}

/**
 * The change windows of the run (what changed since each gate's gate before), read with its feed's answer again when
 * `key` changes; none where the node keeps none.
 */
export function useChanges(
  runId: string,
  project: string,
  key: string,
): { changes: RunFeedChanges | undefined; read: boolean } {
  const api = useClient();
  const [got, setGot] = useState<{ changes: RunFeedChanges | undefined; read: boolean }>({
    changes: undefined,
    read: false,
  });
  useEffect(() => {
    let on = true;
    api
      .runFeed(runId, project)
      .then((a) => on && setGot({ changes: a.changes, read: true }))
      .catch(() => on && setGot({ changes: undefined, read: true }));
    return () => {
      on = false;
    };
  }, [runId, project, key]);
  return got;
}

/** The run's detail, for the files it changed and the agent's words at a gate; nothing where the node cannot give it. */
export function useDetail(project: string, runId: string, key: string): GateDetail | undefined {
  const api = useClient();
  const of = `${project}\n${runId}`;
  // The detail of another run (the window moved to one) is never shown for this one while it is read.
  const [got, setGot] = useState<{ of: string; detail: GateDetail | undefined }>();
  useEffect(() => {
    let on = true;
    api
      .detail(runId, undefined, project)
      .then((d) => on && setGot({ of, detail: d }))
      .catch(() => on && setGot({ of, detail: undefined }));
    return () => {
      on = false;
    };
  }, [of, key]);
  return got?.of === of ? got.detail : undefined;
}

// The lines of the feed.

const lastLine = (text: string | undefined) =>
  (text ?? "")
    .trim()
    .split("\n")
    .filter((l) => l.trim() !== "")
    .at(-1)
    ?.replace(/^#\s*/, "")
    .slice(0, 80) ?? "";

function Typing() {
  return (
    <span class="tf-typing" role="img" aria-label="working">
      <i />
      <i />
      <i />
    </span>
  );
}

function EntryLine(props: { entry: FeedEntry; view: FeedView; tech: boolean }) {
  const { entry: e, view } = props;
  switch (e.kind) {
    case "prompt":
      return (
        <div class="tf-msg you" data-entry={e.id}>
          {e.text}
        </div>
      );
    case "response":
      return (
        <div class={`tf-msg${e.streaming ? " tf-live" : ""}`} data-entry={e.id}>
          <Markdown text={withoutDecisionHints(e.text ?? "")} />
        </div>
      );
    case "tool_call": {
      const out = view.bodies[e.id]?.output;
      const lines =
        e.lines_added !== undefined || e.lines_removed !== undefined
          ? `+${e.lines_added ?? 0}${e.lines_removed ? ` −${e.lines_removed}` : ""}`
          : "";
      const said = e.file_path ? { text: e.file_path } : toolSummary(e.tool_name, e.preview ?? "");
      return (
        <div class={`tf-tool${e.status === "error" ? " bad" : ""}`} data-entry={e.id}>
          <span class="t" title={e.tool_name}>
            {toolLabel(e.tool_name)}
          </span>
          {props.tech && e.tool_name.toLowerCase() !== toolLabel(e.tool_name).toLowerCase() ? (
            <span class="tf-tech">{e.tool_name}</span>
          ) : null}
          {said.raw === undefined ? (
            <span class="o">{said.text}</span>
          ) : (
            <details class="o tf-args">
              <summary>{said.text || "arguments"}</summary>
              <pre>{said.raw}</pre>
            </details>
          )}
          {e.pending ? (
            <Typing />
          ) : e.status === "error" ? (
            <span class="x">failed</span>
          ) : lines ? (
            <span class="x">{lines}</span>
          ) : out && !e.file_path ? (
            <span class="x" title={lastLine(out)}>
              {refusalCode(out) ? `refused: ${refusalCode(out)}` : lastLine(out)}
            </span>
          ) : null}
        </div>
      );
    }
    case "reasoning":
      return (
        <div class="tf-tool faint" data-entry={e.id}>
          thought {e.duration_ms ? spanText(e.duration_ms) : ""}
        </div>
      );
    case "subagent":
      return (
        <div class={`tf-tool${e.status === "error" ? " bad" : ""}`} data-entry={e.id}>
          <span class="t">Subagent</span>
          <span class="o">{e.title}</span>
        </div>
      );
    case "turn_failed":
      return e.decision === "aborted" ? (
        <div class="tf-tool faint" data-entry={e.id}>
          stopped
        </div>
      ) : (
        <div class="tf-tool bad" data-entry={e.id}>
          <span class="o">{e.preview || e.error_code || "the turn failed"}</span>
        </div>
      );
    case "pipeline_step":
      return view.bodies[e.id]?.output ? (
        <div class="tf-tool faint" data-entry={e.id}>
          {view.bodies[e.id]?.output}
        </div>
      ) : null;
    default:
      return null;
  }
}

// A step's card.

const statusClass = (step: RunStep, stopped: boolean, asking = false) =>
  asking
    ? "waiting"
    : stopped
      ? "failed"
      : step.status === "rejected"
        ? "failed"
        : step.status === "running" && step.agentStopped !== undefined
          ? "waiting"
          : step.status;

// The files the run changed or kept, each opening in a window of its own on the right.

/** Where a file of a run opens: the run, its project and the window of changes it is read over. */
interface FileWhere {
  project: string;
  runId: string;
  since?: { node: string; attempt: number } | undefined;
}

const openFile = (at: FileWhere, path: string) =>
  openFileWindow(at.project, {
    run: at.runId,
    path,
    ...(at.since ? { since: at.since } : {}),
  });

/** A changed file: its path and what changed in it; a press opens it in its window. */
function FileRow(props: { at: FileWhere; file: ReviewFile }) {
  const { file } = props;
  const slash = file.path.lastIndexOf("/");
  return (
    <button
      type="button"
      class="tf-file"
      data-path={file.path}
      title={`Open ${file.path}`}
      onClick={() => openFile(props.at, file.path)}
    >
      <span class="p">
        {slash >= 0 ? <span class="ws-faint">{file.path.slice(0, slash + 1)}</span> : null}
        {file.path.slice(slash + 1)}
      </span>
      {file.binary ? <span class="l">binary</span> : null}
      {file.added ? <span class="a">+{file.added}</span> : null}
      {file.removed ? <span class="d">−{file.removed}</span> : null}
      {file.added === undefined && file.lines !== undefined ? (
        <span class="l">
          {file.lines} {file.lines === 1 ? "line" : "lines"}
        </span>
      ) : null}
    </button>
  );
}

function FileRows(props: { at: FileWhere; files: ReviewFile[]; id?: string }) {
  return (
    <div class="tf-files" id={props.id}>
      {props.files.map((f) => (
        <FileRow key={f.path} at={props.at} file={f} />
      ))}
    </div>
  );
}

/** The run's changed files from the node, each opening in its window. */
function ChangedFiles(props: { at: FileWhere; changes: RunChanges | undefined; id?: string }) {
  const { changes } = props;
  if (!changes) return <p class="ws-faint tf-small">Loading…</p>;
  if (changes.note) return <p class="ws-faint tf-small">{changes.note}</p>;
  if (changes.files.length === 0) return <p class="ws-faint tf-small">No changes yet.</p>;
  return (
    <>
      <FileRows at={props.at} files={changes.files} {...(props.id ? { id: props.id } : {})} />
      {changes.more > 0 ? <p class="ws-faint tf-small">…and {changes.more} more</p> : null}
    </>
  );
}

/** What steps kept with the run (a plan): a press opens one in its window; one with no file to read stays a name. */
function ArtifactChips(props: { at: FileWhere; artifacts: { name: string; fileId?: string }[] }) {
  if (props.artifacts.length === 0) return null;
  return (
    <div class="tf-arts" data-files="artifacts">
      {props.artifacts.map((a) =>
        a.fileId === undefined ? (
          <span key={a.name} class="tf-art">
            {a.name}
          </span>
        ) : (
          <button
            type="button"
            key={a.name}
            class="tf-art"
            data-file={a.fileId}
            title={`Open ${a.name}`}
            onClick={() => openFile(props.at, a.fileId ?? a.name)}
          >
            {a.name}
          </button>
        ),
      )}
    </div>
  );
}

/** Where the agent's words are cut until the person opens them: about a dozen lines. */
const LONG_WORDS = 700;

/** The agent's last message before the gate: what it asks the person to decide. Long, it opens on a press. */
function AgentWords(props: { text: string }) {
  const long = props.text.length > LONG_WORDS || props.text.split("\n").length > 14;
  const [all, setAll] = useState(false);
  return (
    <div class={`tf-words${long && !all ? " cut" : ""}`}>
      <div class="tf-words-text">
        <Markdown text={props.text} />
      </div>
      {long ? (
        <button type="button" class="tf-more" onClick={() => setAll(!all)}>
          {all ? "Show less" : "Show all"}
        </button>
      ) : null}
    </div>
  );
}

/**
 * What a gate asks to look at, for its card: the notes that lead into it, the person's comments so far and the files
 * changed since the gate before.
 */
export interface GateLook {
  notes: GateReview["notes"];
  /** The gate's comments: the ones the node recorded and this page's drafts. */
  comments: GateComment[];
  /** Nothing while the change windows are not read. */
  files: ReviewFiles | undefined;
  /** What the run's steps kept with it that can be read (a plan), the latest of each name. */
  artifacts: { name: string; fileId: string }[];
  /** The visit of a gate the attachments are shown against (`attachmentsSinceOf`). */
  artifactsSince: { node: string; attempt: number };
  /** The attempt of this gate the person sent back last, with what they said then. */
  previous?: { attempt: number; comments: GateComment[]; overall?: string };
  /** The commit the run is at: what an approval names. */
  head?: string;
  /** The pull request and checks of the run, from its `pr` and `ci` steps. */
  code?: GateCode;
}

/**
 * At the next attempt of a gate: what the person sent the last one back with, each comment marked by whether its file
 * changed since (a sign it was taken up; the agent's own words say how).
 */
function PreviousComments(props: { project: string; runId: string; look: GateLook }) {
  const { previous } = props.look;
  if (previous === undefined) return null;
  const count = previous.comments.length + (previous.overall === undefined ? 0 : 1);
  return (
    <div class="tf-gcomments tf-gprev" id="tf-gate-previous" data-attempt={previous.attempt}>
      <div class="tf-rh">
        Sent back at attempt {previous.attempt}
        <span class="ws-faint"> · {count}</span>
      </div>
      {previous.overall === undefined ? null : (
        <p class="tf-gprev-all" data-overall="">
          <q>{previous.overall}</q>
        </p>
      )}
      {previous.comments.length > 0 ? (
        <CommentList
          comments={previous.comments}
          onOpen={(c) => openComment(props.project, props.runId, c, undefined)}
          mark={(c) => {
            const mark = sentBackMark(c, props.look.files, props.look.artifacts);
            return mark === undefined ? null : (
              <span
                class={`tf-gc-mark m-${mark}`}
                data-mark={mark}
                title={
                  mark === "changed"
                    ? "Its file changed since it was sent back"
                    : "Its file did not change since it was sent back"
                }
              >
                {mark === "changed" ? "changed since" : "not changed"}
              </span>
            );
          }}
        />
      ) : null}
    </div>
  );
}

/** Opens a comment's file in its window, at the comment's lines. */
export function openComment(
  project: string,
  runId: string,
  c: GateComment,
  files: ReviewFiles | undefined,
  /** Where a waiting gate shows the attachments from (`GateLook.artifactsSince`). */
  artifactsSince?: { node: string; attempt: number },
) {
  const since = commentSinceOf(c.path, files, artifactsSince);
  const ref: FileRef = { run: runId, path: c.path, ...(since ? { since } : {}) };
  openFileWindow(project, ref);
  showFilePlace({
    winId: fileWinId(ref),
    ...(c.from === undefined ? {} : { from: c.from, to: c.to ?? c.from }),
  });
}

/** The gate's comments in its card: each with its place, the text it quotes and what it says; a press shows it. */
function GateComments(props: { project: string; runId: string; look: GateLook }) {
  const { comments } = props.look;
  return (
    <div class="tf-gcomments" id="tf-gate-comments" data-count={comments.length}>
      <div class="tf-rh">
        Comments{comments.length > 0 ? <span class="ws-faint"> · {comments.length}</span> : null}
      </div>
      {comments.length === 0 ? (
        <p class="ws-faint tf-small">
          None yet. Open a file below and press a line's number, or select text, to comment.
        </p>
      ) : (
        <CommentList
          comments={comments}
          onOpen={(c) =>
            openComment(props.project, props.runId, c, props.look.files, props.look.artifactsSince)
          }
        />
      )}
    </div>
  );
}

/**
 * What a gate asks to look at: the notes of the steps that lead into it by the pipeline (one per branch after a join),
 * the person's comments, then the files changed since the gate before, and the ones changed earlier in the run on a
 * press.
 */
function GateReviewView(props: { project: string; runId: string; look: GateLook | undefined }) {
  const { look } = props;
  const notes = look?.notes ?? [];
  const [earlierOpen, setEarlierOpen] = useState(false);
  const files = look?.files;
  const recent = files?.files.filter((f) => !f.earlier) ?? [];
  const earlier = files?.files.filter((f) => f.earlier) ?? [];
  const since = files?.since ? { node: files.since.node, attempt: files.since.attempt } : undefined;
  return (
    <div class="tf-review" data-review="gate">
      {notes.length > 0 ? <div class="tf-rh">What to decide</div> : null}
      {notes.map((note) => (
        <div key={note.key} class="tf-note-of" data-note={`${note.step.slug}:${note.step.attempt}`}>
          {notes.length > 1 ? (
            <div class="tf-note-from">
              {stepLabel(note.step)}
              {showAttempt(note.step) ? `, attempt ${note.step.attempt}` : ""}
            </div>
          ) : null}
          <AgentWords text={note.text} />
        </div>
      ))}
      {look?.code ? <GateCodeBlock code={look.code} head={look.head} /> : null}
      {look ? <PreviousComments project={props.project} runId={props.runId} look={look} /> : null}
      {look ? <GateComments project={props.project} runId={props.runId} look={look} /> : null}
      <div class="tf-rh">
        {files?.since ? `Changed since ${files.since.label}` : "Changed in this run"}
        {recent.length > 0 ? <span class="ws-faint"> · {recent.length}</span> : null}
      </div>
      {files?.note ? <p class="ws-faint tf-small">{files.note}</p> : null}
      {files === undefined ? (
        <p class="ws-faint tf-small">Loading…</p>
      ) : recent.length === 0 ? (
        <p class="ws-faint tf-small">No files changed.</p>
      ) : (
        <FileRows
          at={{ project: props.project, runId: props.runId, since }}
          files={recent}
          id="tf-gate-files"
        />
      )}
      {earlier.length > 0 ? (
        <>
          <button
            type="button"
            class="tf-more"
            aria-expanded={earlierOpen}
            onClick={() => setEarlierOpen(!earlierOpen)}
          >
            {earlierOpen
              ? "Hide the files changed earlier"
              : `${earlier.length} more changed earlier in the run`}
          </button>
          {earlierOpen ? (
            <FileRows at={{ project: props.project, runId: props.runId }} files={earlier} />
          ) : null}
        </>
      ) : null}
      {look && look.artifacts.length > 0 ? (
        <>
          <div class="tf-rh">Artifacts</div>
          <ArtifactChips
            at={{ project: props.project, runId: props.runId, since: look.artifactsSince }}
            artifacts={look.artifacts}
          />
        </>
      ) : null}
    </div>
  );
}

/** Where a finished card's log starts until the person asks for the rest. */
const LOG_TAIL = 30;

/** A finished attempt's log, inline like the feed: its last entries, the earlier ones on a press. */
function CardLog(props: { log: FeedEntry[]; view: FeedView; tech: boolean }) {
  const [all, setAll] = useState(false);
  const hidden = all ? 0 : Math.max(0, props.log.length - LOG_TAIL);
  return (
    <div class="tf-log">
      <div class="tf-logh">Agent log</div>
      {hidden > 0 ? (
        <button type="button" class="tf-more" onClick={() => setAll(true)}>
          Show {hidden} earlier
        </button>
      ) : null}
      {props.log.slice(hidden).map((e) => (
        <EntryLine key={e.id} entry={e} view={props.view} tech={props.tech} />
      ))}
    </div>
  );
}

/** The files a finished attempt changed, as chips; a press opens one in its window. */
function FileChips(props: { at: FileWhere; paths: string[] }) {
  if (props.paths.length === 0) return null;
  return (
    <div class="tf-arts" data-files="attempt">
      {props.paths.map((p) => (
        <button
          type="button"
          key={p}
          class="tf-art"
          data-file={p}
          title={`Open ${p}`}
          onClick={() => openFile(props.at, p)}
        >
          {p.slice(p.lastIndexOf("/") + 1)}
        </button>
      ))}
    </div>
  );
}

function CardView(props: {
  card: StepCard;
  log: FeedEntry[];
  view: FeedView;
  open: boolean;
  onToggle: () => void;
  now: number;
  tech: boolean;
  stopped: RunStep | null;
  agent: AgentView | undefined;
  project: string;
  /** For the gate that waits: what it asks to look at. */
  look?: GateLook | undefined;
  /** For the gate that waits: the last tests, as "tests 3 of 4". */
  tests?: string | undefined;
  /** For a finished agent attempt: the changed files it shows. */
  files?: string[] | undefined;
  /** The run's artifacts with their files: a gate lists a plan by name only, and opens it by the file found here. */
  known?: { name: string; fileId?: string }[] | undefined;
  /** The step asks the person a question (TASK-F8Y4): it waits for the answer, it does not work. */
  asking?: boolean | undefined;
  refOf: (el: HTMLElement | null) => void;
}) {
  const { card, log, view, now } = props;
  const { step, runId } = card;
  const at: FileWhere = { project: props.project, runId };
  const arts = (
    <ArtifactChips
      at={at}
      artifacts={(step.artifacts ?? []).map((a) =>
        a.fileId !== undefined ? a : (props.known?.find((k) => k.name === a.name) ?? a),
      )}
    />
  );
  const stopped = props.stopped === step;
  const label = holderLabel(step);
  const asking = props.asking === true && !stopped;
  const meta = stopped
    ? [{ text: "agent stopped" }, ...cardMeta(step, now).slice(1)]
    : asking
      ? [{ text: "waits for your answer" }, ...cardMeta(step, now).slice(1)]
      : cardMeta(step, now);
  const id = cardIdOf(runId, step);
  const running = step.status === "running" && !stopped;
  const calls = log.filter((e) => e.kind === "tool_call").length;
  const session =
    step.holder?.kind === "other_session" || step.holder?.kind === "delegate"
      ? step.holder.sessionId
      : step.holder?.kind === "this_session"
        ? props.agent?.name
        : undefined;
  const result = label === "agent" ? withoutDecisionHints(step.summary ?? "") : "";
  const deep = (
    <div class="tf-deep">
      <span class="tf-tech">
        {[
          `${step.slug}:${step.attempt}`,
          session ? `conversation ${session}` : "",
          ...(step.params ?? []).map((p) => `${p.key} ${p.value}`),
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </div>
  );

  let body: ComponentChildren = null;
  if (label === "you") {
    const comment = step.summary ?? step.note;
    body = (
      <>
        {step.status === "waiting" ? (
          <>
            <div class="tf-sum">{step.prompt || "Waiting for your decision."}</div>
            {props.tests ? <div class="tf-small ws-faint">{props.tests}</div> : null}
            <GateReviewView project={props.project} runId={runId} look={props.look} />
          </>
        ) : (
          <div class="tf-decision">
            {step.status === "approved" ? "Approved" : "Sent back"}
            {step.holder?.kind === "human" && step.holder.decidedBy
              ? ` by ${step.holder.decidedBy}`
              : ""}
            {comment ? (
              <>
                : <q>{comment}</q>
              </>
            ) : null}
          </div>
        )}
        {step.status !== "waiting" && step.comments && step.comments.length > 0 ? (
          <div class="tf-gcomments tf-gsent" data-sent={`${step.slug}:${step.attempt}`}>
            <div class="tf-rh">
              Comments sent back<span class="ws-faint"> · {step.comments.length}</span>
            </div>
            <CommentList
              comments={gateCommentsOf(undefined, step.comments)}
              onOpen={(c) => openComment(props.project, runId, c, undefined)}
            />
          </div>
        ) : null}
        {arts}
        {props.tech ? deep : null}
      </>
    );
  } else if (label === "command" || label === "kodel") {
    const c = step.check;
    const out = tail(c?.output ?? step.output);
    body = (
      <>
        <div class="tf-sum">
          {c ? (
            <>
              <span class="tf-mono">{c.command}</span>
              {c.exitCode === undefined ? " runs" : ` exited ${c.exitCode}`}
            </>
          ) : step.statusChange ? (
            `Task status: ${step.statusChange.from ?? "—"} → ${step.statusChange.to}`
          ) : null}
          {step.summary ? <> · {step.summary}</> : null}
        </div>
        {out ? <pre class="tf-out">{out}</pre> : null}
        {arts}
        {props.tech ? deep : null}
      </>
    );
  } else if (running) {
    // The step that runs reads as a chat: the agent's words and calls as they come.
    body = (
      <>
        {log.length === 0 && !asking ? <div class="tf-tool faint">Starting…</div> : null}
        {log.map((e) => (
          <EntryLine key={e.id} entry={e} view={view} tech={props.tech} />
        ))}
        {asking ? (
          <div class="tf-tool faint">Waits for your answer below.</div>
        ) : log.at(-1)?.streaming || step.agentStopped !== undefined ? null : (
          <div class="tf-tool faint">
            <Typing />
          </div>
        )}
      </>
    );
  } else {
    const m = step.metrics;
    body = (
      <>
        {stopped ? (
          <div class="tf-sum tf-bad">
            The agent stopped: <span class="tf-mono">{props.agent?.state ?? "gone"}</span>
          </div>
        ) : null}
        {step.error?.message ? <div class="tf-sum tf-bad">{step.error.message}</div> : null}
        <div class="tf-metrics">
          {m?.tokens !== undefined ? (
            <span>
              <b>{tokensText(m.tokens)}</b> tokens
            </span>
          ) : null}
          {m?.costUsd !== undefined ? (
            <span>
              <b>{costText(m.costUsd)}</b>
            </span>
          ) : null}
          {calls > 0 ? (
            <span>
              <b>{calls}</b> {calls === 1 ? "call" : "calls"}
            </span>
          ) : null}
          {m?.linesAdded !== undefined || m?.linesRemoved !== undefined ? (
            <span>
              <b>
                +{m?.linesAdded ?? 0} −{m?.linesRemoved ?? 0}
              </b>{" "}
              lines
            </span>
          ) : null}
          {m?.checks ? (
            <span>
              checks{" "}
              <b>
                {m.checks.passed}/{m.checks.passed + m.checks.failed}
              </b>
            </span>
          ) : null}
        </div>
        {arts}
        <FileChips at={at} paths={props.files ?? []} />
        {log.length > 0 ? <CardLog log={log} view={view} tech={props.tech} /> : null}
        {result ? (
          <div class="tf-result" data-result={`${step.slug}:${step.attempt}`}>
            <div class="tf-rh">Result</div>
            <div class="tf-sum">
              <Markdown text={result} />
            </div>
          </div>
        ) : null}
        {props.tech ? deep : null}
      </>
    );
  }

  return (
    <section
      ref={props.refOf}
      class={`tf-card ${statusClass(step, stopped, asking)}${props.open ? " open" : ""}`}
      id={`tf-${id}`}
      data-card={`${step.slug}:${step.attempt}`}
      data-status={stopped ? "stopped" : step.status}
    >
      <button type="button" class="tf-ch" aria-expanded={props.open} onClick={props.onToggle}>
        <span class="tf-chev">▶</span>
        <span class={`tf-st ${statusClass(step, stopped, asking)}`}>
          {stopped ? "✕" : step.agentStopped !== undefined ? "!" : statusMark(step)}
        </span>
        <span class="tf-name">{stepLabel(step)}</span>
        <span class="tf-holder">{label}</span>
        {showAttempt(step) ? <span class="tf-att">attempt {step.attempt}</span> : null}
        <span class="tf-meta">
          {meta.map((p) => (
            <span key={p.text} class={p.art ? "art" : undefined}>
              {p.text}
            </span>
          ))}
        </span>
      </button>
      {props.open ? <div class={`tf-cb${running ? " chat" : ""}`}>{body}</div> : null}
    </section>
  );
}

// The pinned bar above the composer.

/**
 * The gate the run waits at, pinned above the composer as one bar: its name and the decision's buttons. What to look
 * at is in the gate's card of the feed, which is open while the gate waits, and the comments are made in the windows
 * of the files. Send back and Approve open a confirmation here: every comment of the gate, an overall comment and
 * "Are you sure?"; an Approve with comments says there whether they go to the agent or are deleted. The drafts are
 * recorded at the gate only when the person confirms.
 */
function GatePin(props: {
  project: string;
  runId: string;
  gate: PendingGate;
  decision: DecisionRef;
  /** Where the gate's draft is kept (`reviewDraftKey`). */
  draftKey: string;
  /** Every comment of the gate: the ones the node recorded and this page's drafts. */
  comments: GateComment[];
  onOpen: (c: GateComment) => void;
  canDecide: boolean;
  notify: Notify;
  onDecided: () => void;
  /** A comment the node recorded was taken out: the gate's comments are read again. */
  onCommentsChanged: () => void;
  /** The commit the person is shown: the approval names it. */
  head?: string | undefined;
  /** The gate's detail is read at the attempt that waits: Approve waits for it. */
  shown: boolean;
}) {
  const flow = useGateDecide({
    ...(props.head === undefined ? {} : { head: props.head }),
    shown: props.shown,
    project: props.project,
    runId: props.runId,
    slug: props.gate.slug,
    decision: props.decision,
    draftKey: props.draftKey,
    comments: props.comments,
    notify: props.notify,
    onDecided: () => props.onDecided(),
    onCommentsChanged: props.onCommentsChanged,
  });
  const { busy } = flow;
  const cannot = props.canDecide ? undefined : CANNOT_DECIDE;
  return (
    <div class="tf-pin gate" id="tf-pin-gate" data-gate={props.gate.slug}>
      <div class="tf-pin-bar">
        <span class="tf-st waiting">!</span>
        <span class="tf-pin-name" title={props.gate.name}>
          Waiting for you: <b>{props.gate.name}</b>
        </span>
        {flow.opening !== undefined ? null : (
          <span class="tf-pin-acts">
            <button
              type="button"
              class="ws-btn"
              id="tf-gate-reject"
              disabled={busy || cannot !== undefined}
              title={cannot ?? "Send it back to the agent, with the comments"}
              onClick={() => flow.open("reject")}
            >
              Send back
            </button>
            <button
              type="button"
              class="ws-btn primary"
              id="tf-gate-approve"
              disabled={busy || cannot !== undefined || !props.shown}
              title={cannot ?? (props.shown ? "Approve the gate" : NOT_SHOWN_YET)}
              onClick={() => flow.open("approve")}
            >
              Approve
            </button>
          </span>
        )}
      </div>
      <GateConfirm flow={flow} comments={props.comments} onOpen={props.onOpen} />
    </div>
  );
}

/** The pin of a run whose agent ended its turn without handing in its step: the person writes to it below. */
function IdlePin(props: { step: RunStep; reason: string | undefined }) {
  const { step, reason } = props;
  return (
    <div class="tf-pin" id="tf-pin-idle">
      <div class="tf-pin-top">
        <span class="tf-st waiting">!</span>
        <b>{agentStoppedWords(step)}</b>
      </div>
      <div class="tf-pin-why">
        The agent ended its turn without handing in {stepLabel(step)}
        {showAttempt(step) ? `, attempt ${step.attempt}` : ""}, and nothing wakes it. Tell it what
        to do next below.
      </div>
      {reason ? (
        <div class="tf-pin-why" id="tf-pin-idle-reason">
          Its last error: <code>{reason}</code>
        </div>
      ) : null}
    </div>
  );
}

/**
 * A run that stopped and waits for the person to go on: why, as the engine says it, and Resume, the same decision as
 * `kodel resume` (asked first, then confirmed).
 */
function PausePin(props: {
  project: string;
  runId: string;
  pause: DecisionRef;
  canDecide: boolean;
  notify: (text: string, ok: boolean) => void;
  onResumed: () => void;
}) {
  const api = useClient();
  const [asked, setAsked] = useState<{ flow: number; questions: string[] } | undefined>();
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    setBusy(true);
    try {
      const { flow, result } = await api.check(
        props.runId,
        props.pause,
        "resume",
        undefined,
        undefined,
        props.project,
      );
      if (!result.ok) {
        props.notify(result.message, false);
        return;
      }
      setAsked({ flow, questions: result.questions });
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const resume = async () => {
    if (!asked) return;
    setBusy(true);
    try {
      const outcome = await api.decide(props.runId, asked.flow, props.project);
      props.notify(outcome.message, outcome.ok);
      setAsked(undefined);
      props.onResumed();
    } catch (e) {
      props.notify((e as Error).message, false);
      setAsked(undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="tf-pin" id="tf-pin-pause">
      <div class="tf-pin-top">
        <span class="tf-st waiting">‖</span>
        <b>The run is paused</b>
      </div>
      {props.pause.prompt ? <div class="tf-pin-why">{props.pause.prompt}</div> : null}
      {asked && asked.questions.length > 0 ? (
        <ul class="tf-pin-why tf-pin-q" id="tf-resume-questions">
          {asked.questions.map((q) => (
            <li key={q}>{q}</li>
          ))}
        </ul>
      ) : null}
      <div class="tf-pin-acts">
        {!props.canDecide ? (
          <span class="tf-note">This device may not resume the run.</span>
        ) : asked ? (
          <>
            <button
              type="button"
              class="ws-btn"
              disabled={busy}
              onClick={() => setAsked(undefined)}
            >
              Cancel
            </button>
            <button
              type="button"
              class="ws-btn primary"
              id="tf-resume-confirm"
              disabled={busy}
              onClick={() => void resume()}
            >
              Resume now
            </button>
          </>
        ) : (
          <button
            type="button"
            class="ws-btn primary"
            id="tf-resume"
            disabled={busy}
            onClick={() => void ask()}
          >
            Resume
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * A run whose state was changed outside kodel: nothing moves it until a person accepts the state as it is now
 * (`kodel ack`). The pin says so; "Show and accept the changes" shows the state as it reads now and accepts it.
 */
function HandEditPin(props: {
  project: string;
  runId: string;
  prompt: string | undefined;
  canAck: boolean;
  notify: (text: string, ok: boolean) => void;
  onAccepted: () => void;
}) {
  const api = useClient();
  const [shown, setShown] = useState<{ flow: number; look: HandEditLook } | undefined>();
  const [note, setNote] = useDraft(
    `hand-edit.${props.project}.${props.runId}`,
    "",
    (v) => v === "",
  );
  const [busy, setBusy] = useState(false);
  const look = async () => {
    setBusy(true);
    try {
      setShown(await api.checkAck(props.runId, props.project));
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const accept = async () => {
    if (!shown) return;
    setBusy(true);
    try {
      await api.ack(props.runId, shown.flow, note.trim(), props.project);
      props.notify(`Accepted the state of ${props.runId} as it is now`, true);
      setNote("");
      setShown(undefined);
      props.onAccepted();
    } catch (e) {
      props.notify((e as Error).message, false);
      setShown(undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="tf-pin err" id="tf-pin-hand-edit">
      <div class="tf-pin-top">
        <span class="tf-st failed">!</span>
        <b>Its state was changed outside kodel</b>
      </div>
      <div class="tf-pin-why">
        {props.prompt ??
          "Files of this run are not as kodel wrote them. Nothing moves the run until you accept them as they are now."}
      </div>
      {shown ? (
        <div class="tf-hand-edit" id="tf-hand-edit-look">
          <p class="tf-small">{shown.look.message}</p>
          <p class="tf-small">
            Status: <b>{shown.look.status}</b>
            {shown.look.at.length > 0 ? <> · at {shown.look.at.join(", ")}</> : null}
          </p>
          <details>
            <summary class="tf-small">The state as it reads now</summary>
            <pre class="tf-out tf-hand-edit-state">{shown.look.state}</pre>
          </details>
          <input
            class="tf-hand-edit-note"
            type="text"
            value={note}
            placeholder="What you changed (optional)"
            aria-label="What you changed"
            onInput={(e) => setNote((e.target as HTMLInputElement).value)}
          />
        </div>
      ) : null}
      <div class="tf-pin-acts">
        {!props.canAck ? (
          <span class="tf-note">
            Accept it at the node's machine: <code>kodel ack {props.runId}</code>
          </span>
        ) : shown ? (
          <>
            <button
              type="button"
              class="ws-btn"
              disabled={busy}
              onClick={() => setShown(undefined)}
            >
              Cancel
            </button>
            <button
              type="button"
              class="ws-btn primary"
              id="tf-hand-edit-accept"
              disabled={busy}
              onClick={accept}
            >
              Accept the state as it is now
            </button>
          </>
        ) : (
          <button
            type="button"
            class="ws-btn primary"
            id="tf-hand-edit-show"
            disabled={busy}
            onClick={look}
          >
            Show and accept the changes
          </button>
        )}
      </div>
    </div>
  );
}

function AgentPin(props: {
  step: RunStep;
  agent: AgentView;
  canCancel: boolean;
  onCancel: () => void;
  /** The cancel of the run, once pressed. */
  children?: ComponentChildren;
}) {
  const { step, agent } = props;
  return (
    <div class="tf-pin err" id="tf-pin-agent">
      <div class="tf-pin-top">
        <span class="tf-st failed">✕</span>
        <b>The agent stopped</b>
        <span class="ws-faint">
          · {stepLabel(step)}
          {showAttempt(step) ? `, attempt ${step.attempt}` : ""}
        </span>
      </div>
      <div class="tf-pin-why tf-mono">
        {agent.name} {agent.state}
        {agent.engine ? ` · ${agent.engine}` : ""}
      </div>
      <div class="tf-pin-acts">
        <span class="tf-note">Restarting an agent needs a newer node.</span>
        <button
          type="button"
          class="ws-btn danger"
          disabled={!props.canCancel}
          onClick={props.onCancel}
        >
          Cancel run
        </button>
        <button
          type="button"
          class="ws-btn primary"
          id="tf-agent-restart"
          disabled
          title="This node cannot restart a run's agent yet"
        >
          Restart agent
        </button>
      </div>
      {props.children}
    </div>
  );
}

// The run's panel.

const PALETTE = ["var(--ws-mgr)", "var(--ws-run)", "var(--ws-accent)", "var(--ws-done)"];

function Rail(props: { items: RailItem[]; onGo: (step: RunStep) => void }) {
  return (
    <div class="tf-rail" id="tf-rail">
      {props.items.map((r) => (
        <button
          type="button"
          key={r.key}
          class={`tf-ri${r.current ? " cur" : ""}${r.todo ? " todo" : ""}`}
          data-go={r.key}
          disabled={r.todo}
          onClick={() => props.onGo(r.step)}
        >
          <span class={`tf-st ${r.step.status === "rejected" ? "failed" : r.step.status}`}>
            {statusMark(r.step)}
          </span>
          <span class="n">
            {r.label}
            {r.attempt !== undefined ? <small> · {r.attempt}</small> : null}
          </span>
          <span class="m">{r.meta}</span>
        </button>
      ))}
    </div>
  );
}

type Canceling =
  | { step: "reason"; reason: string }
  | { step: "confirm"; reason: string; flow: number; task: string | null };

/** Cancelling the run, in the panel: the reason first, checked, then a second press ends the run. */
function CancelFlow(props: {
  project: string;
  runId: string;
  state: Canceling;
  set: (s: Canceling | undefined) => void;
  notify: Notify;
  onDone: () => void;
}) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const { state } = props;
  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    try {
      await what();
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="tf-cancel" id="tf-cancel">
      {state.step === "reason" ? (
        <>
          <textarea
            rows={2}
            value={state.reason}
            placeholder="Why? The reason is kept with the run."
            aria-label="Why the run is cancelled"
            {...PLAIN_TEXT}
            onInput={(e) =>
              props.set({ step: "reason", reason: (e.target as HTMLTextAreaElement).value })
            }
          />
          <div class="tf-pin-acts">
            <button type="button" class="ws-btn" onClick={() => props.set(undefined)}>
              Keep it
            </button>
            <button
              type="button"
              class="ws-btn danger"
              disabled={busy || state.reason.trim() === ""}
              onClick={() =>
                void act(async () => {
                  const reason = state.reason.trim();
                  const { flow, task } = await api.checkCancel(props.runId, reason, props.project);
                  props.set({ step: "confirm", reason, flow, task });
                })
              }
            >
              Cancel run
            </button>
          </div>
        </>
      ) : (
        <>
          <p class="tf-small">
            The run ends for good and its agents stop; the worktree and the branch stay.
            {state.task ? ` Task ${state.task} stays open.` : ""}
          </p>
          <div class="tf-pin-acts">
            <button type="button" class="ws-btn" onClick={() => props.set(undefined)}>
              Keep it
            </button>
            <button
              type="button"
              class="ws-btn danger"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const answer = await api.cancel(props.runId, state.flow, props.project);
                  props.notify(answer.noop ? "Already canceled" : "Run canceled", true);
                  props.set(undefined);
                  props.onDone();
                })
              }
            >
              Cancel it for good
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function StopAfterStep(props: {
  project: string;
  runId: string;
  allowed: boolean;
  marked: boolean;
  notify: Notify;
}) {
  const api = useClient();
  const [flow, setFlow] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  const press = async () => {
    setBusy(true);
    try {
      const r = await api.stopRun(props.runId, flow, props.project);
      if (r.step === "confirm") {
        setFlow(r.flow);
        return;
      }
      setFlow(undefined);
      const { result } = r;
      props.notify(
        result.status === "refused"
          ? result.reason
          : result.status === "marked"
            ? "The run stops after its current step"
            : "The run stopped after its step",
        result.status !== "refused",
      );
    } catch (e) {
      setFlow(undefined);
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      class="ws-btn"
      id="tf-stop-after"
      disabled={busy || !props.allowed || props.marked}
      onClick={() => void press()}
    >
      {props.marked
        ? "Stops after this step"
        : flow === undefined
          ? "Stop after this step"
          : "Press again to stop after this step"}
    </button>
  );
}

function runWord(run: RunView, gate: PendingGate | null, stopped: RunStep | null) {
  if (gate) return { word: "waiting for you", dot: "wait" };
  if (stopped) return { word: "agent stopped", dot: "fail" };
  if (idleAgentStep(run)) return { word: "waiting for you", dot: "wait" };
  switch (run.status) {
    case "running":
      return { word: "running", dot: "run" };
    case "completed":
      return { word: "completed", dot: "done" };
    case "failed":
      return { word: "failed", dot: "fail" };
    default:
      return { word: "canceled", dot: "off" };
  }
}

// What the feed and the run's window both read.

/**
 * The decision a gate's buttons check: the session's own when it is of the attempt the run's view shows waiting, else
 * one made from the run's view. The two are read apart, and a session's decision of another attempt is not the gate
 * the person looks at.
 */
export function gateRefOf(
  session: Session | undefined,
  gate: PendingGate,
  run: RunView | undefined,
): DecisionRef {
  const attempt = run?.steps.findLast(
    (s) => s.slug === gate.slug && s.status === "waiting",
  )?.attempt;
  return (
    session?.decisions?.find(
      (d) => d.kind === "gate" && d.node === gate.slug && d.attempt === attempt,
    ) ?? {
      kind: "gate",
      node: gate.slug,
      ...(attempt === undefined ? {} : { attempt }),
      prompt: gate.prompt,
      command: "",
    }
  );
}

export function useRunState(project: string, runId: string, data: NodeData & { me: Me }) {
  const feed = useRunFeed(runId, project);
  const { run } = feed;
  const live = isRunLive(run?.status);
  const stepsKey = run
    ? `${run.status}:${run.steps.map((s) => `${s.slug}${s.attempt}${s.status}`).join(",")}`
    : "";
  // The calls about the run's agent go to the open project: a run of another one has none here.
  const here = project === data.project;
  const agent = useAgent(project, runId, stepsKey, live, here);
  const session: Session | undefined = data.runs.get(project)?.sessions.find((s) => s.id === runId);
  const gate = run ? pendingGate(run) : null;
  const stopped = run ? stoppedAgentStep(run, agent) : null;
  return { ...feed, live, stepsKey, here, agent, session, gate, stopped };
}

// The run's window.

/**
 * The run's panel, a window of the workspace's right column: the rail of its attempts, the changes, what the steps
 * left, the time and tokens, and the actions. A rail click shows the attempt in the run's feed, which opens first
 * when the centre shows something else.
 */
export function RunPanel(props: {
  project: string;
  runId: string;
  /** Whether the centre shows this run's feed now. */
  feedOpen: boolean;
  data: NodeData & { me: Me };
}) {
  const api = useClient();
  const { project, runId, data } = props;
  const { me, now } = data;
  const { load, run, reload, live, stepsKey, here, agent, session, gate, stopped } = useRunState(
    project,
    runId,
    data,
  );
  const [tech] = useTech();
  const [canceling, setCanceling] = useState<Canceling | undefined>();
  const rail = useMemo(() => (run ? railOf(run, now) : []), [run, now]);
  const detail = useDetail(project, runId, stepsKey);
  const changes = useMemo(() => runChangesOf(detail), [detail]);
  const arts = useMemo(() => (run ? artifactsOf(run) : []), [run]);
  const time = useMemo(() => (run ? timeOf(run, now) : undefined), [run, now]);

  if (!run || !time) {
    return (
      <div class="tf-panel" id="tf-panel" data-run={runId}>
        <p class="ws-faint tf-small tf-pad">
          {load.status === "error" ? load.message : "Loading…"}
        </p>
      </div>
    );
  }

  const go = (step: RunStep) => {
    const detail: RunStepDetail = { runId, key: cardIdOf(run.runId, step) };
    if (props.feedOpen) {
      window.dispatchEvent(new CustomEvent<RunStepDetail>(RUN_STEP_EVENT, { detail }));
      return;
    }
    goAfterOpen = detail;
    location.hash = workHash(project, runId);
  };
  const state = runWord(run, gate, stopped);
  const notHere = here ? undefined : `Open the project ${project} to act on this run`;
  const holdable = here && me.canStopRun === true && session?.stopAfterStep === undefined && live;
  const cancelable = here && me.canCancel && live;

  return (
    <div class="tf-panel" id="tf-panel" data-run={runId} data-state={state.word}>
      <div class="tf-phead">
        <span class={`tf-dot ${state.dot}`} />
        <span class="tf-pstate" id="tf-run-state">
          {state.word}
        </span>
        <span class="ws-sp" />
        <span class="ws-faint">{spanText(time.totalMs)}</span>
      </div>
      <section class="tf-sec">
        <h3>Steps</h3>
        <Rail items={rail} onGo={go} />
      </section>
      <section class="tf-sec">
        <h3>Changes</h3>
        <ChangedFiles at={{ project, runId }} changes={changes} id="tf-files" />
      </section>
      {arts.length > 0 ? (
        <section class="tf-sec">
          <h3>Artifacts</h3>
          <ArtifactChips at={{ project, runId }} artifacts={arts} />
        </section>
      ) : null}
      <section class="tf-sec">
        <h3>Time and tokens</h3>
        {time.totalMs > 0 ? (
          <>
            <div class="tf-bar" role="img" aria-label="Where the time went">
              {time.parts.map((p, i) => (
                <i
                  key={p.key}
                  title={`${p.label}: ${spanText(p.ms)}`}
                  style={{
                    width: `${(p.ms / time.totalMs) * 100}%`,
                    background: p.wait ? "var(--ws-wait)" : PALETTE[i % PALETTE.length],
                  }}
                />
              ))}
            </div>
            <div class="tf-legend">
              {time.parts.map((p, i) => (
                <span
                  key={p.key}
                  style={{ "--c": p.wait ? "var(--ws-wait)" : PALETTE[i % PALETTE.length] }}
                >
                  {p.label} {spanText(p.ms)}
                </span>
              ))}
            </div>
          </>
        ) : null}
        <div class="tf-kv">
          <span>Tokens</span>
          <span>
            {[tokensText(time.tokens) || "—", costText(time.costUsd || undefined)]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {agent ? (
            <>
              <span>Agent</span>
              <span id="tf-agent-state">
                {[agent.engine, agentStateWord(agent.state, live)].filter(Boolean).join(" · ")}
              </span>
            </>
          ) : null}
          {run.startedAt ? (
            <>
              <span>Started</span>
              <span>{clockOf(run.startedAt)}</span>
            </>
          ) : null}
          {tech ? (
            <>
              <span>Run</span>
              <span class="tf-mono">{run.runId}</span>
              {agent ? (
                <>
                  <span>Agent session</span>
                  <span class="tf-mono">
                    {agent.name} · {agent.id}
                  </span>
                </>
              ) : null}
            </>
          ) : null}
        </div>
      </section>
      {live || !props.feedOpen ? (
        <section class="tf-sec" id="tf-actions">
          <h3>Actions</h3>
          <div class="tf-racts" title={notHere}>
            {live ? (
              <>
                <StopAfterStep
                  project={project}
                  runId={runId}
                  allowed={holdable}
                  marked={session?.stopAfterStep !== undefined}
                  notify={data.notify}
                />
                <button
                  type="button"
                  class="ws-btn danger"
                  id="tf-cancel-run"
                  disabled={!cancelable || canceling !== undefined}
                  onClick={() => setCanceling({ step: "reason", reason: "" })}
                >
                  Cancel run
                </button>
              </>
            ) : null}
            {props.feedOpen ? null : (
              <a class="ws-btn" id="tf-open-feed" href={workHash(project, runId)}>
                Open the feed
              </a>
            )}
          </div>
          {canceling ? (
            <CancelFlow
              project={project}
              runId={runId}
              state={canceling}
              set={setCanceling}
              notify={data.notify}
              onDone={() => {
                if (!api.canStream) reload();
              }}
            />
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

/** The words on the bar of a run's window, after "Run": the run's title, or its pipeline. */
export function runWindowTitle(session: Session | undefined, id: string): string {
  return session?.title ?? session?.pipeline ?? id;
}

// The screen.

/** The run's window as the task screen's Run button sees it, and the button's press. */
export interface RunWindowToggle {
  state: "closed" | "folded" | "open";
  flip: () => void;
}

/**
 * The task screen: the run's feed in the centre, one column of cards, the gate or the stopped agent pinned above the
 * composer. The run's panel is a window of the right column (`RunPanel`), which the header's Run button opens.
 */
export function TaskFeedScreen(props: {
  project: string;
  runId: string;
  data: NodeData & { me: Me };
  runWindow: RunWindowToggle;
}) {
  const api = useClient();
  const { project, runId, data } = props;
  const { me, now } = data;
  const { load, run, start, view, reload, live, stepsKey, agent, session, gate, stopped } =
    useRunState(project, runId, data);
  // The run stopped and waits for the person to go on (a step that failed too often, a stop asked for): Resume.
  const pause = session?.decisions?.find((d) => d.kind === "pause");
  // A step asks the person a question (TASK-F8Y4): answered here, and the step goes on from the answer.
  const question = questionOfRun(session);
  // What the agent records at the gate while it waits is read again as soon as its call is done, and so is the list
  // after the person took a recorded comment out.
  const [commentsTick, setCommentsTick] = useState(0);
  const detail = useDetail(project, runId, `${stepsKey}|${reportsKey(view)}|${commentsTick}`);
  const known = useMemo(() => (run ? artifactsOf(run) : []), [run]);

  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [tech, setTech] = useTech();
  const [text, setText] = useDraft(`run.${project}.${runId}`, "", (v) => v === "");
  const [sending, setSending] = useState(false);
  const [canceling, setCanceling] = useState<Canceling | undefined>();
  const feedBox = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const cards = useRef(new Map<string, HTMLElement>());

  const items = useMemo<FeedItem[]>(
    () => (run ? feedItems(run, start, view) : []),
    [run, start, view],
  );
  const changes = useMemo(() => runChangesOf(detail), [detail]);
  const gateStep = gate
    ? run?.steps.findLast((s) => s.slug === gate.slug && s.status === "waiting")
    : undefined;
  const gateCard = run && gateStep ? cardIdOf(run.runId, gateStep) : undefined;
  const windows = useChanges(runId, project, stepsKey);
  // The review of the gate that waits: the comments on the files, and the overall one the composer takes.
  const draftKey = gateStep
    ? reviewDraftKey(project, runId, gateStep.slug, gateStep.attempt)
    : undefined;
  const [draft, setDraft] = useGateDraft(draftKey);
  const recorded =
    gate && detail?.kind === "gate" && detail.node === gate.slug ? detail.comments : undefined;
  const gateComments = useMemo(
    () => (draftKey === undefined ? [] : gateCommentsOf(draft, recorded)),
    [draftKey, draft, recorded],
  );
  // While a gate waits the composer asks the run's agent a question about the step; the gate keeps waiting.
  const atGate = gate !== null && draftKey !== undefined;
  const look = useMemo<GateLook | undefined>(() => {
    if (!run || !gateStep) return undefined;
    const files = windows.read
      ? reviewFilesOf(
          windows.changes,
          { slug: gateStep.slug, attempt: gateStep.attempt },
          run,
          changes?.files,
        )
      : undefined;
    return {
      notes: gateReviewOf(run, view, gate, detail)?.notes ?? [],
      comments: gateComments,
      files,
      artifacts: known.flatMap((a) => (a.fileId === undefined ? [] : [{ ...a, fileId: a.fileId }])),
      artifactsSince: attachmentsSinceOf(files, gateStep, run.steps),
      ...previousOf(run.steps, gateStep),
      ...(detail?.kind === "gate" && detail.node === gateStep.slug && detail.head !== undefined
        ? { head: detail.head }
        : {}),
      ...(detail?.code === undefined ? {} : { code: detail.code }),
    };
  }, [run, view, gateCard, detail, windows, changes, gateComments, known]);
  const attemptFiles = useMemo(
    () => (run ? filesOfAttempts(run, view, changes) : new Map<string, string[]>()),
    [run, view, changes],
  );

  // The feed follows what comes, unless the person scrolled up to read: by its height, not its items, so the log of
  // the card that runs, the words being written and a card opened all keep it at the bottom. A jump, never an animated
  // scroll (see `scrollTo`). Scrolled up, the person is shown that something came below.
  const pinned = useRef(true);
  const column = useRef<HTMLDivElement>(null);
  const [behind, setBehind] = useState(false);
  const toEnd = () => {
    const box = feedBox.current;
    if (box) box.scrollTop = box.scrollHeight;
  };
  useEffect(() => {
    if (pinned.current) toEnd();
  }, [items.length, items.at(-1)?.kind === "card" ? items.at(-1) : undefined]);
  const hasColumn = run !== undefined;
  useEffect(() => {
    const col = column.current;
    if (!col || typeof ResizeObserver === "undefined") return;
    let height = col.offsetHeight;
    const watch = new ResizeObserver(() => {
      const grew = col.offsetHeight > height;
      height = col.offsetHeight;
      if (pinned.current) toEnd();
      else if (grew) setBehind(true);
    });
    watch.observe(col);
    return () => watch.disconnect();
  }, [hasColumn]);
  const follow = () => {
    pinned.current = true;
    setBehind(false);
    toEnd();
  };
  // A gate that comes shows its card from the top: what to decide, then the files.
  useEffect(() => {
    if (gateCard === undefined) return;
    requestAnimationFrame(() => {
      const el = cards.current.get(gateCard);
      if (!el) return;
      pinned.current = false;
      el.scrollIntoView({ block: "start" });
    });
  }, [gateCard]);

  const isOpen = (step: RunStep, id: string) =>
    toggled.get(id) ?? openByDefault(step, stopped, gate);

  const scrollTo = (id: string) => {
    const el = cards.current.get(id);
    if (!el) return;
    pinned.current = false;
    // A jump, not an animated scroll: macOS WebKit keeps the animation of a scroller removed while it runs (the feed closed
    // mid-scroll) as active for good, and from then on the app's main thread waits on WebKit's scrolling thread every
    // frame, so the window stops answering. The flash shows where the feed went.
    el.scrollIntoView({ block: "start" });
    el.classList.remove("tf-flash");
    void el.offsetWidth;
    el.classList.add("tf-flash");
  };
  const show = (key: string) => {
    setToggled((old) => new Map(old).set(key, true));
    requestAnimationFrame(() => requestAnimationFrame(() => scrollTo(key)));
  };
  // The rail of the run's window shows an attempt here.
  useEffect(() => {
    const onStep = (e: Event) => {
      const d = (e as CustomEvent<RunStepDetail>).detail;
      if (d?.runId === runId) show(d.key);
    };
    window.addEventListener(RUN_STEP_EVENT, onStep);
    return () => window.removeEventListener(RUN_STEP_EVENT, onStep);
  }, [runId]);
  // A rail click that opened this feed shows its attempt once the cards are there.
  const loaded = run !== undefined;
  useEffect(() => {
    if (!loaded || goAfterOpen?.runId !== runId) return;
    const { key } = goAfterOpen;
    goAfterOpen = undefined;
    show(key);
  }, [loaded, runId]);

  const ref: DecisionRef | undefined = gate ? gateRefOf(session, gate, run) : undefined;
  const lastCheck = run?.steps.filter((s) => s.check && s.metrics?.checks).at(-1)?.metrics?.checks;
  const tests = lastCheck
    ? `Tests: ${lastCheck.passed} of ${lastCheck.passed + lastCheck.failed} passed`
    : undefined;

  // A run that is over has no agent to reach, whatever state its holder is left in.
  const agentLive =
    live && agent !== undefined && (agent.state === "running" || agent.state === "starting");
  // The agent ended its turn at its step and nobody wakes it: the person writes to it here.
  const idle = run && !stopped && !gate ? idleAgentStep(run) : null;
  // At a gate the agent may have ended there: the node continues its session for the question.
  const canSend = (atGate || agentLive) && me.canChat && !sending && text.trim() !== "";
  const send = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      if (atGate) await api.agentQuestion(runId, text.trim(), project);
      else await api.agentSend(runId, text.trim(), project);
      setText("");
      pinned.current = true;
      if (!api.canStream) reload();
    } catch (e) {
      data.notify((e as Error).message, false);
    } finally {
      setSending(false);
    }
  };

  const title = session?.title ?? run?.pipelineName ?? runId;
  const taskKey = run?.taskKey ?? session?.taskKey;
  const sub = [run?.pipelineName ?? session?.pipeline, agent?.engine].filter(Boolean).join(" · ");
  // The run keeps the version it started with; the link opens the pipeline as it is now.
  const pipelineOf = session?.pipeline ?? run?.pipelineName;
  const head = (
    <header class="ws-head tf-head" data-tauri-drag-region>
      <h1 class="tf-title" title={title}>
        {title}
      </h1>
      {taskKey ? <span class="tf-key">{taskKey}</span> : null}
      <span class="ws-sp" />
      {sub ? (
        <span class="ws-faint tf-small tf-sub" title={sub}>
          {pipelineOf ? (
            <a
              class="tf-pipe"
              href={pipelineHash(props.project, pipelineOf)}
              title={`Open the pipeline ${pipelineOf}`}
            >
              {pipelineOf}
            </a>
          ) : null}
          {pipelineOf ? sub.slice(pipelineOf.length) : sub}
        </span>
      ) : null}
      <button
        type="button"
        class="ws-chip tf-hbtn"
        id="tf-tech"
        aria-pressed={tech}
        aria-label="Technical details"
        title={tech ? "Hide the technical details" : "Show the technical details"}
        onClick={() => setTech(!tech)}
      >
        <Icon name="code" size={15} />
      </button>
      <button
        type="button"
        class="ws-chip tf-hbtn"
        id="tf-run-toggle"
        aria-pressed={props.runWindow.state === "open"}
        title={
          props.runWindow.state === "open"
            ? "Fold the run's window"
            : "Show the run: its steps, changes, time and actions"
        }
        onClick={props.runWindow.flip}
      >
        <Icon name="pane" size={15} />
        Run
      </button>
    </header>
  );
  // Under the header: where the run works (RWSP), a press opens its Workspace window.
  const where = <WhereLine project={props.project} ws={runWorkspace(runId)} />;

  if (!run) {
    return (
      <div class="ws-view tf" id="ws-task-feed" data-run={runId}>
        {head}
        {where}
        <p class="ws-pad ws-faint tf-empty">
          {load.status === "error" ? load.message : "Loading…"}
        </p>
      </div>
    );
  }

  const state = runWord(run, gate, stopped);
  const cancelable = me.canCancel && live;

  return (
    <div
      class={`ws-view tf${tech ? " tech-on" : ""}`}
      id="ws-task-feed"
      data-run={runId}
      data-state={state.word}
    >
      {head}
      {where}
      <div
        class="tf-feed"
        id="tf-feed"
        ref={feedBox}
        onScroll={(e) => {
          const b = e.currentTarget as HTMLDivElement;
          pinned.current = b.scrollHeight - b.scrollTop - b.clientHeight < 40;
          if (pinned.current) setBehind(false);
        }}
      >
        <div class="tf-col" ref={column}>
          {items.length === 0 ? <p class="ws-faint">Nothing yet.</p> : null}
          {items.map((item) => {
            if (item.kind === "system") {
              return (
                <div key={item.line.id} class="tf-sys">
                  <span>
                    {item.line.text}
                    {clockOf(item.line.at) ? ` · ${clockOf(item.line.at)}` : ""}
                    {tech && item.line.id.startsWith("sys:start:") ? (
                      <span class="tf-tech">
                        {" "}
                        {[run.runId, agent?.name, agent ? "worker: sdk" : ""]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    ) : null}
                  </span>
                </div>
              );
            }
            if (item.kind === "ask") {
              return (
                <div key="ask" class="tf-msg you tf-ask" id="tf-ask">
                  {item.ask.key ? <span class="tf-key">{item.ask.key}</span> : null}
                  <b>{item.ask.title}</b>
                  {item.ask.body ? <Markdown text={item.ask.body} /> : null}
                </div>
              );
            }
            if (item.kind === "entry") {
              return <EntryLine key={item.entry.id} entry={item.entry} view={view} tech={tech} />;
            }
            const { card } = item;
            const id = card.entry.id;
            return (
              <CardView
                key={id}
                card={card}
                log={item.log}
                view={view}
                open={isOpen(card.step, id)}
                onToggle={() =>
                  setToggled((old) =>
                    new Map(old).set(id, !(old.get(id) ?? openByDefault(card.step, stopped, gate))),
                  )
                }
                now={now}
                tech={tech}
                stopped={stopped}
                agent={agent}
                project={project}
                look={id === gateCard ? look : undefined}
                tests={id === gateCard ? tests : undefined}
                files={attemptFiles.get(id)}
                known={known}
                asking={
                  question !== undefined &&
                  question.node === card.step.slug &&
                  question.attempt === card.step.attempt
                }
                refOf={(el) => {
                  if (el) cards.current.set(id, el);
                  else cards.current.delete(id);
                }}
              />
            );
          })}
          {view.queued.map((q) => (
            <div key={q.id} class="tf-msg you queued" title="Waits for the end of the turn">
              {q.text}
            </div>
          ))}
        </div>
      </div>
      {behind ? (
        <div class="tf-follow-at">
          <button type="button" class="tf-follow" id="tf-follow" onClick={follow}>
            ↓ Latest
          </button>
        </div>
      ) : null}
      <div class="ws-composer tf-dock">
        <div class="ws-comp">
          {session?.need === "hand_edit" ? (
            <HandEditPin
              project={project}
              runId={runId}
              prompt={session.prompt}
              canAck={me.canDecide && me.canAck === true}
              notify={data.notify}
              onAccepted={reload}
            />
          ) : question ? (
            <QuestionPin
              key={question.id}
              project={project}
              runId={runId}
              question={question}
              canDecide={me.canDecide}
              notify={data.notify}
              onAnswered={reload}
            />
          ) : pause ? (
            <PausePin
              project={project}
              runId={runId}
              pause={pause}
              canDecide={me.canDecide}
              notify={data.notify}
              onResumed={reload}
            />
          ) : gate && ref && draftKey ? (
            <GatePin
              key={draftKey}
              project={project}
              runId={runId}
              gate={gate}
              decision={ref}
              draftKey={draftKey}
              comments={gateComments}
              onOpen={(c) => openComment(project, runId, c, look?.files, look?.artifactsSince)}
              canDecide={me.canDecide}
              notify={data.notify}
              onDecided={reload}
              onCommentsChanged={() => setCommentsTick((t) => t + 1)}
              head={look?.head}
              shown={
                gateStep !== undefined &&
                detail?.kind === "gate" &&
                detail.node === gateStep.slug &&
                detail.attempt === gateStep.attempt
              }
            />
          ) : stopped && agent ? (
            <AgentPin
              step={stopped}
              agent={agent}
              canCancel={cancelable && canceling === undefined}
              onCancel={() => setCanceling({ step: "reason", reason: "" })}
            >
              {canceling ? (
                <CancelFlow
                  project={project}
                  runId={runId}
                  state={canceling}
                  set={setCanceling}
                  notify={data.notify}
                  onDone={() => {
                    if (!api.canStream) reload();
                  }}
                />
              ) : null}
            </AgentPin>
          ) : idle ? (
            <IdlePin
              step={idle}
              reason={run ? stopReasonOf(cardLog(run, view, idle), view.bodies) : undefined}
            />
          ) : null}
          <PromptBox
            id="tf-text"
            sendId="tf-send"
            field={field}
            boxClass={`tf-cbox${atGate ? " gate" : ""}`}
            rows={1}
            value={text}
            onInput={setText}
            onSend={() => void send()}
            canSend={canSend}
            disabled={!(atGate || agentLive) || !me.canChat}
            placeholder={
              !live
                ? "The run is over."
                : !me.canChat
                  ? "This device may not write to the agent."
                  : atGate
                    ? "Answer the agent or ask about this step"
                    : !agentLive
                      ? "No agent works this run now."
                      : idle
                        ? "Tell the agent what to do next…"
                        : "Message the agent…"
            }
            label={atGate ? "Question to the run's agent" : "Message to the run's agent"}
            sendLabel={atGate ? "Ask" : "Send"}
            hintId="tf-text-hint"
            hint={
              atGate
                ? "The agent answers here and records your answers as comments; the gate waits for your decision."
                : idle
                  ? "It wakes the agent: it goes on from what you write."
                  : agentLive
                    ? "It reaches the agent at the end of its turn."
                    : ""
            }
          />
        </div>
      </div>
    </div>
  );
}
