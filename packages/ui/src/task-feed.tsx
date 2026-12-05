/** @jsxImportSource preact */
/**
 * The screen a person opens to follow the agent doing a task: one feed of the run, where every attempt of every step is
 * a card (the one that runs open, like a chat), the gate that waits or the agent that stopped pinned above the
 * composer, and the run's panel on the right (the rail of attempts, the changes, what the steps left, the time and the
 * actions). The model is `@kodel-ai/run-feed`, glued to the screen by `task-feed-model.ts`.
 */
import {
  type AgentView,
  ApiError,
  type DecisionRef,
  type EventStream,
  type GateDetail,
  type Me,
  type Session,
} from "@kodel-ai/node-client";
import {
  createFeedBatcher,
  createFeedViewCache,
  EMPTY_FEED,
  type FeedEntry,
  type FeedTurn,
  type FeedView,
  feedActionOf,
  feedActionsOfAnswer,
  feedReducer,
  isRunLive,
  type PendingGate,
  pendingGate,
  RUN_FEED_STREAM_EVENTS,
  type RunStartInfo,
  type RunStep,
  type RunView,
  sameTurns,
  showAttempt,
  stepLabel,
} from "@kodel-ai/run-feed";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { Markdown } from "./md";
import type { NodeData } from "./node-data";
import { PLAIN_TEXT, SEND_KEYS, sendOnEnter, useAutoGrow } from "./prompt";
import {
  artifactsOf,
  type ChangedFile,
  cardIdOf,
  cardMeta,
  changesOf,
  clockOf,
  costText,
  type FeedItem,
  feedItems,
  frameOf,
  holderLabel,
  openByDefault,
  type RailItem,
  railOf,
  type StepCard,
  spanText,
  statusMark,
  stoppedAgentStep,
  tail,
  timeOf,
  tokensText,
} from "./task-feed-model";
import { workHash } from "./workspace-model";

type Notify = (text: string, ok: boolean) => void;

type Load = { status: "loading" } | { status: "ready" } | { status: "error"; message: string };

/** How often a client that cannot hold a stream reads a run that goes on again. */
const POLL_MS = 5_000;
/** How often the run's agent is looked at again while the run goes on: an agent that exits says nothing. */
const AGENT_POLL_MS = 15_000;

/** The run, its feed and its stream: the answer first, then every frame, gathered by the batcher. */
function useRunFeed(runId: string, project: string) {
  const api = useClient();
  const [feed, dispatch] = useReducer(feedReducer, EMPTY_FEED);
  const [run, setRun] = useState<RunView | undefined>();
  const [start, setStart] = useState<RunStartInfo | null>(null);
  const [turns, setTurns] = useState<FeedTurn[]>([]);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [round, setRound] = useState(0);
  const viewOf = useMemo(() => createFeedViewCache(), [runId, project]);

  useEffect(() => {
    let live = true;
    let stream: EventStream | undefined;
    let poll: ReturnType<typeof setTimeout> | undefined;
    const batcher = createFeedBatcher(dispatch);
    api
      .runFeed(runId, project)
      .then((answer) => {
        if (!live) return;
        for (const a of feedActionsOfAnswer(answer)) dispatch(a);
        setRun(answer.run);
        setStart(answer.start);
        setTurns((old) => (sameTurns(old, answer.turns) ? old : answer.turns));
        setLoad({ status: "ready" });
        if (!isRunLive(answer.run.status)) return;
        if (!api.canStream) {
          poll = setTimeout(() => live && setRound((r) => r + 1), POLL_MS);
          return;
        }
        const handlers = Object.fromEntries(
          RUN_FEED_STREAM_EVENTS.map((name) => [
            name,
            (data: string) => {
              const frame = frameOf(name, data);
              if (!frame || !live) return;
              switch (frame.event) {
                case "run":
                  setRun(frame.data);
                  return;
                case "turns":
                  setTurns((old) => (sameTurns(old, frame.data.turns) ? old : frame.data.turns));
                  return;
                case "reset":
                  // The cursor is not known any more: the answer is read again.
                  stream?.close();
                  setRound((r) => r + 1);
                  return;
                case "end":
                  batcher.flush();
                  setRun((r) => (r ? { ...r, status: frame.data.status } : r));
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
        if (live) setLoad({ status: "error", message: (e as Error).message });
      });
    return () => {
      live = false;
      stream?.close();
      if (poll) clearTimeout(poll);
      batcher.dispose();
    };
  }, [runId, project, round]);

  const view = useMemo(() => viewOf(feed, turns), [feed, turns, viewOf]);
  return { load, run, start, view, reload: () => setRound((r) => r + 1) };
}

/** The run's agent of `worker: sdk`, looked at again while the run goes on; none when it has none. */
function useAgent(runId: string, key: string, live: boolean): AgentView | undefined {
  const api = useClient();
  const [agent, setAgent] = useState<AgentView | undefined>();
  useEffect(() => {
    let on = true;
    const look = () =>
      api
        .agentSession(runId)
        .then((a) => on && setAgent(a))
        .catch(() => on && setAgent(undefined));
    void look();
    const t = live ? setInterval(() => void look(), AGENT_POLL_MS) : undefined;
    return () => {
      on = false;
      if (t) clearInterval(t);
    };
  }, [runId, key, live]);
  return agent;
}

/** The run's detail, for the step screen an attempt leads to; nothing where the node cannot give it. */
function useDetail(runId: string, key: string): GateDetail | undefined {
  const api = useClient();
  const [detail, setDetail] = useState<GateDetail | undefined>();
  useEffect(() => {
    let on = true;
    api
      .detail(runId)
      .then((d) => on && setDetail(d))
      .catch(() => on && setDetail(undefined));
    return () => {
      on = false;
    };
  }, [runId, key]);
  return detail;
}

// The lines of the feed.

const toolName = (t: string) => (t ? t[0]?.toUpperCase() + t.slice(1) : "tool");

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

function EntryLine(props: { entry: FeedEntry; view: FeedView }) {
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
        <div class={`tf-msg${e.streaming ? " live" : ""}`} data-entry={e.id}>
          <Markdown text={e.text ?? ""} />
        </div>
      );
    case "tool_call": {
      const out = view.bodies[e.id]?.output;
      const lines =
        e.lines_added !== undefined || e.lines_removed !== undefined
          ? `+${e.lines_added ?? 0}${e.lines_removed ? ` −${e.lines_removed}` : ""}`
          : "";
      return (
        <div class={`tf-tool${e.status === "error" ? " bad" : ""}`} data-entry={e.id}>
          <span class="t">{toolName(e.tool_name)}</span>
          <span class="o">{e.file_path ?? e.preview ?? ""}</span>
          {e.pending ? (
            <Typing />
          ) : e.status === "error" ? (
            <span class="x">failed</span>
          ) : lines ? (
            <span class="x">{lines}</span>
          ) : out && !e.file_path ? (
            <span class="x">{lastLine(out)}</span>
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

const statusClass = (step: RunStep, stopped: boolean) =>
  stopped ? "failed" : step.status === "rejected" ? "failed" : step.status;

function Chips(props: { names: string[] }) {
  if (props.names.length === 0) return null;
  return (
    <div class="tf-arts">
      {props.names.map((n) => (
        <span key={n} class="tf-art">
          {n}
        </span>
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
  visit: number;
  tech: boolean;
  stopped: RunStep | null;
  agent: AgentView | undefined;
  refOf: (el: HTMLElement | null) => void;
}) {
  const { card, log, view, now } = props;
  const { step, runId } = card;
  const stopped = props.stopped === step;
  const label = holderLabel(step);
  const meta = stopped
    ? [{ text: "agent stopped" }, ...cardMeta(step, now).slice(1)]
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
  const deep = (
    <div class="tf-deep">
      {label === "agent" ? (
        <a href={`#/run/${encodeURIComponent(runId)}`}>raw agent session</a>
      ) : null}
      {props.visit >= 0 ? (
        <a href={`#/run/${encodeURIComponent(runId)}/step/${props.visit}`}>step details</a>
      ) : null}
      {props.tech ? (
        <span class="tf-tech">
          {[
            `${step.slug}:${step.attempt}`,
            session ? `conversation ${session}` : "",
            ...(step.params ?? []).map((p) => `${p.key} ${p.value}`),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      ) : null}
    </div>
  );

  let body: ComponentChildren = null;
  if (label === "you") {
    const comment = step.summary ?? step.note;
    body = (
      <>
        {step.status === "waiting" ? (
          <div class="tf-sum">{step.prompt || "Waiting for your decision."}</div>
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
        <Chips names={(step.artifacts ?? []).map((a) => a.name)} />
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
        <Chips names={(step.artifacts ?? []).map((a) => a.name)} />
        {deep}
      </>
    );
  } else if (running) {
    // The step that runs reads as a chat: the agent's words and calls as they come.
    body = (
      <>
        {log.length === 0 ? <div class="tf-tool faint">Starting…</div> : null}
        {log.map((e) => (
          <EntryLine key={e.id} entry={e} view={view} />
        ))}
        {log.at(-1)?.streaming ? null : (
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
        {step.summary ? (
          <div class="tf-sum">
            <Markdown text={step.summary} />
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
        <Chips names={(step.artifacts ?? []).map((a) => a.name)} />
        {log.length > 0 ? (
          <>
            <div class="tf-logh">
              <span>Agent log</span>
              <span>
                {log.length} {log.length === 1 ? "entry" : "entries"}
              </span>
            </div>
            <div class="tf-log">
              {log.map((e) => (
                <EntryLine key={e.id} entry={e} view={view} />
              ))}
            </div>
          </>
        ) : null}
        {deep}
      </>
    );
  }

  return (
    <section
      ref={props.refOf}
      class={`tf-card ${statusClass(step, stopped)}${props.open ? " open" : ""}`}
      id={`tf-${id}`}
      data-card={`${step.slug}:${step.attempt}`}
      data-status={stopped ? "stopped" : step.status}
    >
      <button type="button" class="tf-ch" aria-expanded={props.open} onClick={props.onToggle}>
        <span class="tf-chev">▶</span>
        <span class={`tf-st ${statusClass(step, stopped)}`}>
          {stopped ? "✕" : statusMark(step)}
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

// The pinned card above the composer.

function GatePin(props: {
  runId: string;
  gate: PendingGate;
  decision: DecisionRef;
  canDecide: boolean;
  why: string;
  notify: Notify;
  onDecided: () => void;
}) {
  const api = useClient();
  const [commenting, setCommenting] = useState(false);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<
    { decision: "approve" | "reject"; flow: number; questions: string[] } | undefined
  >();
  const decide = async (flow: number) => {
    const outcome = await api.decide(props.runId, flow);
    props.notify(outcome.message, outcome.ok);
    setConfirm(undefined);
    setCommenting(false);
    setComment("");
    props.onDecided();
  };
  const ask = async (decision: "approve" | "reject") => {
    setBusy(true);
    try {
      const reason = decision === "reject" ? comment.trim() : undefined;
      const { flow, result } = await api.check(props.runId, props.decision, decision, reason);
      if (!result.ok) {
        if (result.needsReason) setCommenting(true);
        props.notify(result.message, false);
        return;
      }
      if (result.questions.length > 0) setConfirm({ decision, flow, questions: result.questions });
      else await decide(flow);
    } catch (e) {
      props.notify(e instanceof ApiError ? e.message : String(e), false);
    } finally {
      setBusy(false);
    }
  };
  const run = (what: () => Promise<void>) => {
    setBusy(true);
    what()
      .catch((e: unknown) => props.notify((e as Error).message, false))
      .finally(() => setBusy(false));
  };
  const cannot = props.canDecide ? undefined : "This device may not decide gates";
  return (
    <div class="tf-pin" id="tf-pin-gate" data-gate={props.gate.slug}>
      <div class="tf-pin-top">
        <span class="tf-st waiting">!</span>
        <b>Waiting for you: {props.gate.name}</b>
      </div>
      {props.gate.prompt ? <div class="tf-pin-why">{props.gate.prompt}</div> : null}
      {props.why ? <div class="tf-pin-why">{props.why}</div> : null}
      {confirm ? (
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
              onClick={() => setConfirm(undefined)}
            >
              Back
            </button>
            <button
              type="button"
              class="ws-btn primary"
              id="tf-gate-confirm"
              disabled={busy}
              onClick={() => run(() => decide(confirm.flow))}
            >
              {confirm.decision === "approve" ? "Approve anyway" : "Send back anyway"}
            </button>
          </div>
        </>
      ) : commenting ? (
        <>
          <textarea
            class="tf-pin-text"
            id="tf-gate-comment"
            rows={2}
            value={comment}
            placeholder="What should change?"
            aria-label="Why it goes back"
            {...PLAIN_TEXT}
            onInput={(e) => setComment((e.target as HTMLTextAreaElement).value)}
          />
          <div class="tf-pin-acts">
            <button
              type="button"
              class="ws-btn"
              disabled={busy}
              onClick={() => setCommenting(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              class="ws-btn primary"
              id="tf-gate-send-back"
              disabled={busy || comment.trim() === ""}
              onClick={() => void ask("reject")}
            >
              Send back
            </button>
          </div>
        </>
      ) : (
        <div class="tf-pin-acts">
          <button
            type="button"
            class="ws-btn"
            id="tf-gate-reject"
            disabled={busy || cannot !== undefined}
            title={cannot}
            onClick={() => setCommenting(true)}
          >
            Send back with a comment
          </button>
          <button
            type="button"
            class="ws-btn primary"
            id="tf-gate-approve"
            disabled={busy || cannot !== undefined}
            title={cannot}
            onClick={() => void ask("approve")}
          >
            Approve
          </button>
        </div>
      )}
    </div>
  );
}

function AgentPin(props: {
  step: RunStep;
  agent: AgentView;
  canCancel: boolean;
  onCancel: () => void;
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

function Files(props: { files: ChangedFile[] }) {
  if (props.files.length === 0) return <p class="ws-faint tf-small">No changes yet.</p>;
  return (
    <div class="tf-files" id="tf-files">
      {props.files.map((f) => (
        <div key={f.path} data-path={f.path}>
          <span class="p">{f.path}</span>
          {f.deleted ? <span class="d">deleted</span> : null}
          {f.added > 0 ? <span class="a">+{f.added}</span> : null}
          {f.removed > 0 ? <span class="d">−{f.removed}</span> : null}
        </div>
      ))}
    </div>
  );
}

type Canceling =
  | { step: "reason"; reason: string }
  | { step: "confirm"; reason: string; flow: number; task: string | null };

/** Cancelling the run, in the panel: the reason first, checked, then a second press ends the run. */
function CancelFlow(props: {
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
                  const { flow, task } = await api.checkCancel(props.runId, reason);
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
                  const answer = await api.cancel(props.runId, state.flow);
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
      const r = await api.stopRun(props.runId, flow);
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

// The screen.

export function TaskFeedScreen(props: {
  project: string;
  runId: string;
  /** The run's panel alone, without the feed. */
  only: boolean;
  data: NodeData & { me: Me };
}) {
  const api = useClient();
  const { project, runId, data } = props;
  const { me, now } = data;
  const { load, run, start, view, reload } = useRunFeed(runId, project);
  const live = isRunLive(run?.status);
  const stepsKey = run
    ? `${run.status}:${run.steps.map((s) => `${s.slug}${s.attempt}${s.status}`).join(",")}`
    : "";
  const agent = useAgent(runId, stepsKey, live);
  const detail = useDetail(runId, stepsKey);
  const session: Session | undefined = data.runs.get(project)?.sessions.find((s) => s.id === runId);

  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [tech, setTech] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [canceling, setCanceling] = useState<Canceling | undefined>();
  const feedBox = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const cards = useRef(new Map<string, HTMLElement>());
  const panel = useRef<HTMLElement>(null);
  /** A card to scroll to once the feed is shown (a rail click in the panel alone). */
  const goAfter = useRef<string | undefined>();
  useAutoGrow(field, text);

  const items = useMemo<FeedItem[]>(
    () => (run ? feedItems(run, start, view) : []),
    [run, start, view],
  );
  const gate = run ? pendingGate(run) : null;
  const stopped = run ? stoppedAgentStep(run, agent) : null;
  const rail = useMemo(() => (run ? railOf(run, now) : []), [run, now]);
  const files = useMemo(() => changesOf(view), [view]);
  const arts = useMemo(() => (run ? artifactsOf(run) : []), [run]);
  const time = useMemo(() => (run ? timeOf(run, now) : undefined), [run, now]);

  // The feed follows what comes, unless the person scrolled up to read.
  const pinned = useRef(true);
  useEffect(() => {
    const box = feedBox.current;
    if (box && pinned.current) box.scrollTop = box.scrollHeight;
  }, [items.length, items.at(-1)?.kind === "card" ? items.at(-1) : undefined, gate?.slug]);

  const isOpen = (step: RunStep, id: string) => toggled.get(id) ?? openByDefault(step, stopped);

  const scrollTo = (id: string) => {
    const el = cards.current.get(id);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    el.classList.remove("tf-flash");
    void el.offsetWidth;
    el.classList.add("tf-flash");
  };
  const go = (step: RunStep) => {
    if (!run) return;
    const id = cardIdOf(run.runId, step);
    setToggled((old) => new Map(old).set(id, true));
    if (props.only) {
      goAfter.current = id;
      location.hash = workHash(project, runId);
      return;
    }
    requestAnimationFrame(() => scrollTo(id));
  };
  useEffect(() => {
    const id = goAfter.current;
    if (props.only || id === undefined) return;
    goAfter.current = undefined;
    requestAnimationFrame(() => scrollTo(id));
  }, [props.only]);

  const ref: DecisionRef | undefined = gate
    ? (session?.decisions?.find((d) => d.kind === "gate" && d.node === gate.slug) ?? {
        kind: "gate",
        node: gate.slug,
        attempt: run?.steps.find((s) => s.slug === gate.slug && s.status === "waiting")?.attempt,
        prompt: gate.prompt,
        command: "",
      })
    : undefined;
  const lastCheck = run?.steps.filter((s) => s.check && s.metrics?.checks).at(-1)?.metrics?.checks;
  const why = [
    files.length > 0 ? `${files.length} ${files.length === 1 ? "file" : "files"} changed` : "",
    lastCheck ? `tests ${lastCheck.passed} of ${lastCheck.passed + lastCheck.failed}` : "",
    files.length > 0 ? "the changes are on the right" : "",
  ]
    .filter(Boolean)
    .join(", ");

  const agentLive =
    agent !== undefined && (agent.state === "running" || agent.state === "starting");
  const canSend = agentLive && me.canChat && !sending && text.trim() !== "";
  const send = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      await api.agentSend(runId, text.trim());
      setText("");
      pinned.current = true;
      if (!api.canStream) reload();
    } catch (e) {
      data.notify((e as Error).message, false);
    } finally {
      setSending(false);
    }
  };
  const startCancel = () => {
    setCanceling({ step: "reason", reason: "" });
    requestAnimationFrame(() =>
      panel.current?.querySelector("#tf-actions")?.scrollIntoView({ block: "nearest" }),
    );
  };

  const head = (
    <header class="ws-head tf-head" data-tauri-drag-region>
      <h1>{session?.title ?? run?.pipelineName ?? runId}</h1>
      {(run?.taskKey ?? session?.taskKey) ? (
        <span class="tf-key">{run?.taskKey ?? session?.taskKey}</span>
      ) : null}
      <span class="ws-sp" />
      <span class="ws-faint tf-small">
        {[run?.pipelineName ?? session?.pipeline, agent?.engine].filter(Boolean).join(" · ")}
      </span>
      <button
        type="button"
        class="ws-chip"
        id="tf-only"
        aria-pressed={props.only}
        title={props.only ? "Show the agent's feed" : "Show the run's panel alone"}
        onClick={() => {
          location.hash = workHash(project, runId, !props.only);
        }}
      >
        Run panel only
      </button>
      <button
        type="button"
        class="ws-chip"
        id="tf-tech"
        aria-pressed={tech}
        onClick={() => setTech(!tech)}
      >
        Technical details
      </button>
    </header>
  );

  if (load.status === "error" && !run) {
    return (
      <div class="ws-view tf" id="ws-task-feed" data-run={runId}>
        {head}
        <p class="ws-pad ws-faint tf-empty">{load.message}</p>
      </div>
    );
  }
  if (!run || !time) {
    return (
      <div class="ws-view tf" id="ws-task-feed" data-run={runId}>
        {head}
        <p class="ws-pad ws-faint tf-empty">Loading…</p>
      </div>
    );
  }

  const state = runWord(run, gate, stopped);
  const holdable = me.canStopRun === true && session?.stopAfterStep === undefined && live;
  const cancelable = me.canCancel && live;

  return (
    <div
      class={`ws-view tf${props.only ? " only" : ""}${tech ? " tech-on" : ""}`}
      id="ws-task-feed"
      data-run={runId}
      data-state={state.word}
    >
      {head}
      <div class="tf-body">
        {props.only ? null : (
          <main class="tf-center">
            <div
              class="tf-feed"
              id="tf-feed"
              ref={feedBox}
              onScroll={(e) => {
                const b = e.currentTarget as HTMLDivElement;
                pinned.current = b.scrollHeight - b.scrollTop - b.clientHeight < 40;
              }}
            >
              <div class="tf-col">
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
                  if (item.kind === "entry") {
                    return <EntryLine key={item.entry.id} entry={item.entry} view={view} />;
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
                          new Map(old).set(id, !(old.get(id) ?? openByDefault(card.step, stopped))),
                        )
                      }
                      now={now}
                      visit={
                        detail?.visits.findIndex(
                          (v) => v.slug === card.step.slug && v.attempt.n === card.step.attempt,
                        ) ?? -1
                      }
                      tech={tech}
                      stopped={stopped}
                      agent={agent}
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
            <div class="ws-composer tf-dock">
              <div class="ws-comp">
                {gate && ref ? (
                  <GatePin
                    key={`${gate.slug}`}
                    runId={runId}
                    gate={gate}
                    decision={ref}
                    canDecide={me.canDecide}
                    why={why}
                    notify={data.notify}
                    onDecided={reload}
                  />
                ) : stopped && agent ? (
                  <AgentPin
                    step={stopped}
                    agent={agent}
                    canCancel={cancelable}
                    onCancel={startCancel}
                  />
                ) : null}
                <div class="ws-cbox tf-cbox">
                  <textarea
                    ref={field}
                    id="tf-text"
                    rows={1}
                    value={text}
                    disabled={!agentLive || !me.canChat}
                    placeholder={
                      !live
                        ? "The run is over."
                        : !agentLive
                          ? "No agent works this run now."
                          : !me.canChat
                            ? "This device may not write to the agent."
                            : "Message the agent…"
                    }
                    aria-label="Message to the run's agent"
                    {...PLAIN_TEXT}
                    onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
                    onKeyDown={sendOnEnter(() => void send())}
                  />
                  <div class="ws-cbar">
                    <span class="ws-hint">
                      {agentLive ? "It reaches the agent at the end of its turn." : ""}
                    </span>
                    <button
                      type="button"
                      id="tf-send"
                      class="ws-send"
                      aria-label="Send"
                      title={SEND_KEYS}
                      disabled={!canSend}
                      onClick={() => void send()}
                    >
                      ↑
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </main>
        )}
        <aside class="tf-panel" id="tf-panel" ref={panel} aria-label="The run">
          <div class="tf-phead">
            <b>Run</b>
            <span class="ws-faint">
              {run.pipelineName} · {spanText(time.totalMs)}
            </span>
            <span class="ws-sp" />
            <span class={`tf-dot ${state.dot}`} />
            <span class="tf-pstate" id="tf-run-state">
              {state.word}
            </span>
          </div>
          <div class="tf-pbody">
            <section class="tf-sec">
              <h3>Steps</h3>
              <Rail items={rail} onGo={go} />
            </section>
            <section class="tf-sec">
              <h3>Changes</h3>
              <Files files={files} />
            </section>
            {arts.length > 0 ? (
              <section class="tf-sec">
                <h3>Artifacts</h3>
                <Chips names={arts} />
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
                    <span>{[agent.engine, agent.state].filter(Boolean).join(" · ")}</span>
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
            <section class="tf-sec" id="tf-actions">
              <h3>Actions</h3>
              <div class="tf-racts">
                <StopAfterStep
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
                  onClick={startCancel}
                >
                  Cancel run
                </button>
                {props.only ? (
                  <a class="ws-btn" id="tf-open-feed" href={workHash(project, runId)}>
                    Open the agent's feed
                  </a>
                ) : null}
              </div>
              {canceling ? (
                <CancelFlow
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
          </div>
        </aside>
      </div>
    </div>
  );
}
