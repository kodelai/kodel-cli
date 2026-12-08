/** @jsxImportSource preact */
/**
 * The run card (`ui://kodel/run`) and the task card (`ui://kodel/task`): what the agent showed, as the snapshot has
 * it, followed live from the node. Each can also open in a list's row, without the header the row already has, and
 * then with no snapshot of its own: what the row does not say is read from the node.
 */

import type { TaskCardData } from "@kodel-ai/node-client";
import type { CardSnapshot } from "@kodel-ai/pipeline-core/cards";
import { useEffect, useId, useState } from "preact/hooks";
import {
  CardConfirm,
  cannotDecideOf,
  GateButtons,
  RunNowLine,
  useCardGate,
  useProjectMe,
  useRunFeed,
} from "./card-gate";
import { type DecidedHere, durationText, runNowOf } from "./cards-model";
import { useClient } from "./context";
import { TitleText } from "./md";
import type { NodeData } from "./node-data";
import { StartButton } from "./start";
import { pipelineHash, taskHash, workHash } from "./workspace-model";

/** The words of a run's state, from the node's list of runs when it has the run, else from the run itself. */
function runStateText(
  status: string | undefined,
  step: string | undefined,
): { cls: string; text: string } {
  switch (status) {
    case "waiting":
      return { cls: "waiting", text: step ? `waiting at ${step}` : "waiting" };
    case "running":
      return { cls: "running", text: "running" };
    case "failed":
      return { cls: "failed", text: "failed" };
    case "done":
    case "completed":
      return { cls: "passed", text: "completed" };
    case "canceled":
      return { cls: "", text: "canceled" };
    default:
      return { cls: "", text: status ?? "…" };
  }
}

const RUN_MARKS: Record<string, string> = { waiting: "!", running: "●", failed: "✕", passed: "✓" };

/** The steps of a run the snapshot names, at most this many; the rest are counted. */
const STEP_CHIPS = 8;

/**
 * One run: its state, where it stands, its task and its time; Open run and Pipeline, and the gate's Approve and Send
 * back while it waits at one.
 */
export function RunBody(props: {
  project: string;
  runId: string;
  snap?: CardSnapshot<"show_run">;
  data: NodeData;
  uri?: string;
  embedded?: boolean;
}) {
  const { data, project, runId, snap } = props;
  const ids = useId();
  const [here, setHere] = useState<DecidedHere | undefined>();
  const { run, windows, session } = useRunFeed(data, project, runId, here);
  const live = run ?? undefined;
  // The gate it waits at: the run as read, else what the snapshot said waited.
  const atGate = live
    ? live.status === "running"
      ? live.steps.findLast((s) => s.status === "waiting" && s.holder?.kind === "human")
      : undefined
    : undefined;
  const snapGate = snap?.waiting.find((w) => w.kind === "gate" && w.node_slug !== undefined);
  const slug = live ? atGate?.slug : snapGate?.node_slug;
  const attempt = (live ? atGate?.attempt : snapGate?.attempt) ?? 1;
  const gate = useCardGate({
    data,
    project,
    runId,
    slug: here === undefined ? slug : undefined,
    attempt,
    waiting: slug !== undefined && here === undefined,
    run: live,
    windows,
    onDecided: setHere,
  });
  const cannot = cannotDecideOf(useProjectMe(project, data));
  const confirming = gate.flow.opening !== undefined || gate.flow.confirm !== undefined;
  const waitsAtGate = slug !== undefined && here === undefined;

  const pipeline = snap?.pipeline ?? live?.pipelineName ?? session?.pipeline;
  const taskKey = snap?.task_key ?? live?.taskKey ?? session?.taskKey;
  // The report says `running` of a run that waits for a person: what waited says how it stood.
  const snapWait = snap?.status === "running" ? snap.waiting[0] : undefined;
  const shownState = snap
    ? snapWait
      ? runStateText("waiting", snapWait.node_slug)
      : runStateText(snap.status, undefined)
    : undefined;
  const state = session
    ? runStateText(session.status, session.step)
    : live
      ? runStateText(atGate ? "waiting" : live.status, atGate?.name)
      : (shownState ?? runStateText(undefined, undefined));
  const moved = shownState !== undefined && (session || live) && shownState.text !== state.text;
  const now = live ? runNowOf(live) : undefined;
  const title = session?.title ?? (taskKey === undefined ? `Run ${runId}` : "");
  const steps = snap?.steps ?? [];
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
            <span class={`tf-st ${state.cls}`}>{RUN_MARKS[state.cls] ?? "·"}</span>
            <span>
              Run{pipeline === undefined ? null : " "}
              {pipeline === undefined ? null : <b>{pipeline}</b>}
            </span>
            <span>· {state.text}</span>
            {moved ? <span class="uc-done">(shown {shownState?.text})</span> : null}
            {runRef}
          </div>
          <div class="uc-gtitle">
            <span>{title}</span>
            {taskKey === undefined ? null : (
              <a class="uc-ref" href={taskHash(taskKey, project)} title="Open the task">
                {taskKey}
              </a>
            )}
          </div>
        </>
      )}
      <div class="uc-meta">
        {props.embedded ? null : <span>{project}</span>}
        {props.embedded && pipeline !== undefined ? (
          <span>
            pipeline <b>{pipeline}</b>
          </span>
        ) : null}
        {props.embedded ? <span>{state.text}</span> : null}
        {snap ? (
          <span>
            <b>{durationText(snap.total_s)}</b> in all · working {durationText(snap.work_s)} ·
            waiting {durationText(snap.waiting_s)}
          </span>
        ) : null}
        {props.embedded ? runRef : null}
      </div>
      {steps.length > 0 ? (
        <div class="uc-look uc-steps">
          {steps.slice(0, STEP_CHIPS).map((s) => (
            <span key={s.node} class={`uc-item${s.node === slug ? " at" : ""}`}>
              <span class="m">{s.node}</span>
              {s.attempts > 1 ? <span class="n">×{s.attempts}</span> : null}
              <span class="n">{durationText(s.seconds)}</span>
            </span>
          ))}
          {steps.length + (snap?.steps_omitted ?? 0) > STEP_CHIPS ? (
            <span class="uc-item">
              <span class="n">{steps.length + (snap?.steps_omitted ?? 0) - STEP_CHIPS} more</span>
            </span>
          ) : null}
        </div>
      ) : null}
      {session?.status === "failed" && session.reason ? (
        <div class="uc-why">{session.reason}</div>
      ) : null}
      <div class="uc-acts">
        <a class="ws-btn" href={workHash(project, runId)}>
          Open run
        </a>
        {pipeline === undefined ? null : (
          <a class="ws-btn" href={pipelineHash(project, pipeline)}>
            Pipeline
          </a>
        )}
        {waitsAtGate && !confirming ? <GateButtons gate={gate} cannot={cannot} /> : null}
      </div>
    </div>
  );
  const rest = (
    <>
      {waitsAtGate && confirming ? (
        <CardConfirm gate={gate} project={project} runId={runId} idSuffix={ids} />
      ) : null}
      {now && !waitsAtGate ? <RunNowLine now={now} at={data.now} /> : null}
    </>
  );
  if (props.embedded) {
    return (
      <div class="uc-body" data-run={runId}>
        {body}
        {rest}
      </div>
    );
  }
  return (
    <section
      class={`uc uc-runcard${waitsAtGate ? " waiting" : ""}`}
      data-ui={props.uri}
      data-run={runId}
      data-state={state.cls}
    >
      {body}
      {rest}
    </section>
  );
}

/** The runs of a task a card names one by one; the rest are counted. */
const RUN_REFS = 5;

const taskMark = (state: string | undefined): { cls: string; sign: string } =>
  state === "done"
    ? { cls: "passed", sign: "✓" }
    : state === "progress"
      ? { cls: "running", sign: "●" }
      : { cls: "", sign: "○" };

/**
 * One task: its key, title, status, priority, source, parent and runs; Open task, and Start where this device may
 * start it here. A task that waits for the person's approval says how they give it.
 */
export function TaskBody(props: {
  project: string;
  taskKey: string;
  snap?: CardSnapshot<"show_task">;
  data: NodeData;
  uri?: string;
  embedded?: boolean;
}) {
  const api = useClient();
  const { data, project, taskKey, snap } = props;
  const sessions = data.runs.get(project)?.sessions;
  const changed = (sessions ?? [])
    .filter((s) => s.taskKey === taskKey)
    .map((s) => `${s.id}:${s.status}:${s.step}`)
    .join(",");
  const [card, setCard] = useState<TaskCardData | null | undefined>();
  useEffect(() => {
    let on = true;
    api
      .task(taskKey, project)
      .then((slot) => {
        if (!on) return;
        if (slot.status === "ready") setCard(slot.card);
        else if (slot.status === "failed") setCard(null);
      })
      .catch(() => on && setCard((old) => old ?? null));
    return () => {
      on = false;
    };
  }, [taskKey, project, changed]);
  const me = useProjectMe(project, data);
  const live = card ?? undefined;
  const title = live?.title ?? snap?.title ?? "";
  const status = live?.status ?? snap?.status;
  const state = live?.state ?? snap?.state;
  const priority = live?.priority ?? snap?.priority;
  const parent = live?.parent ?? snap?.parent;
  const waits = live ? live.waitsForApproval === true : snap?.needs_approval === true;
  const moved = snap !== undefined && live !== undefined && live.status !== snap.status;
  const runs = live?.runs;
  const going = (sessions ?? []).some(
    (s) => s.taskKey === taskKey && (s.status === "running" || s.status === "waiting"),
  );
  const canStart = me?.canStartTask === true && state !== "done" && !going;
  const mark = taskMark(state);
  const keyRef = (
    <a class="uc-ref" href={taskHash(taskKey, project)} title="Open the task">
      {taskKey}
    </a>
  );

  const body = (
    <div class="uc-gate">
      {props.embedded ? null : (
        <>
          <div class="uc-gtop">
            <span class={`tf-st ${mark.cls}`}>{mark.sign}</span>
            <span>Task</span>
            {status === undefined ? null : (
              <span class={`ws-pill p-task-${state ?? "todo"}`}>{status}</span>
            )}
            {moved ? <span class="uc-done">(shown {snap?.status})</span> : null}
            {keyRef}
          </div>
          <div class="uc-gtitle">
            <span>
              <TitleText text={title} />
            </span>
          </div>
        </>
      )}
      <div class="uc-meta">
        {props.embedded ? null : <span>{project}</span>}
        {props.embedded && status !== undefined ? (
          <span>
            status <b>{status}</b>
          </span>
        ) : null}
        {priority === undefined ? null : (
          <span>
            priority <b>{priority}</b>
          </span>
        )}
        {snap?.type === undefined ? null : (
          <span>
            type <b>{snap.type}</b>
          </span>
        )}
        {snap?.source === undefined ? null : (
          <span>
            source <b>{snap.source}</b>
          </span>
        )}
        {parent === undefined ? null : (
          <span>
            under{" "}
            <a class="uc-ref" href={taskHash(parent, project)} title="Open the parent task">
              {parent}
            </a>
          </span>
        )}
        {snap?.subtasks === undefined ? null : (
          <span>
            subtasks {snap.subtasks.done} of {snap.subtasks.total} done
          </span>
        )}
      </div>
      <div class="uc-look uc-runs">
        {runs === undefined ? (
          (snap?.runs ?? 0) > 0 ? (
            <span class="uc-item">
              <span class="n">
                {snap?.runs} {snap?.runs === 1 ? "run" : "runs"}
              </span>
            </span>
          ) : null
        ) : (
          [...runs]
            .reverse()
            .slice(0, RUN_REFS)
            .map((id) => {
              const s = sessions?.find((x) => x.id === id);
              const st = s ? runStateText(s.status, s.step) : undefined;
              return (
                <a key={id} class="uc-item" href={workHash(project, id)} title="Open the run">
                  <span class="m">{id}</span>
                  {st ? <span class={`ws-pill p-${pillOf(st.cls)}`}>{st.text}</span> : null}
                </a>
              );
            })
        )}
        {runs !== undefined && runs.length > RUN_REFS ? (
          <span class="uc-item">
            <span class="n">{runs.length - RUN_REFS} more</span>
          </span>
        ) : null}
        {runs !== undefined && runs.length === 0 ? (
          <span class="uc-item">
            <span class="n">no run yet</span>
          </span>
        ) : null}
      </div>
      {waits ? (
        <div class="uc-note">
          Waits for your approval before the node starts it on its own:{" "}
          <code>kodel task approve {taskKey}</code>
        </div>
      ) : null}
      <div class="uc-acts">
        <a class="ws-btn" href={taskHash(taskKey, project)}>
          Open task
        </a>
        {canStart ? (
          <>
            <span class="ws-sp" />
            <StartButton
              taskKey={taskKey}
              project={project}
              notify={data.notify}
              class="ws-btn primary uc-start"
            />
          </>
        ) : null}
      </div>
    </div>
  );
  if (props.embedded) {
    return (
      <div class="uc-body" data-task={taskKey}>
        {body}
      </div>
    );
  }
  return (
    <section class="uc uc-taskcard" data-ui={props.uri} data-task={taskKey} data-state={state}>
      {body}
    </section>
  );
}

const pillOf = (cls: string): string => (cls === "passed" ? "done" : cls === "" ? "canceled" : cls);
