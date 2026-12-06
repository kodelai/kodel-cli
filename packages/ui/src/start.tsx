/** @jsxImportSource preact */
/**
 * Acting on a task from the workspace (a card on the board, a task's window), two ways:
 * - **Run pipeline**: the node's check first, and the sheet that confirms it (`StartSheet`) when the node asks
 *   (warnings, a pipeline or an engine to pick); then the run is the node's, and the board shows it under Running.
 * - **Open session**: a session of the Worker mode on the task, with no pipeline: the agent gets the task as its
 *   first message, and the session opens in the centre. The node asks first only when the engine's settings are not
 *   the committed ones.
 *
 * And on a run whose agent ended outside a wait: **Restart agent** (`useRestart`), the agent of the run started
 * again where the run stands, after the node's question.
 */
import type {
  EngineDiff,
  RestartResultView,
  StartResultView,
  WorkerView,
} from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { useClient } from "./context";
import { type StartAsk, StartSheet } from "./tasks";
import { Modal } from "./ui";

type Notify = (text: string, ok: boolean) => void;

/** What a start answered, in a few words. */
export function startText(taskKey: string, r: StartResultView): { text: string; ok: boolean } {
  if (r.status === "started") return { text: `Started ${taskKey}: run ${r.run_id}`, ok: true };
  return { text: r.hint === undefined ? r.reason : `${r.reason}. ${r.hint}`, ok: false };
}

/**
 * A start of `taskKey` in `project`: `start()` asks the node, `sheet` is the confirmation to show while one is open,
 * `busy` while a call is out. `onDone` hears every answer that ended it.
 */
export function useStart(
  taskKey: string,
  project: string | undefined,
  notify: Notify,
  onDone?: (r: StartResultView) => void,
): { start: () => void; busy: boolean; sheet: ComponentChildren } {
  const api = useClient();
  const [ask, setAsk] = useState<StartAsk | undefined>();
  const [busy, setBusy] = useState(false);
  const answered = (r: StartResultView) => {
    setAsk(undefined);
    const said = startText(taskKey, r);
    notify(said.text, said.ok);
    onDone?.(r);
  };
  const start = () => {
    if (busy) return;
    setBusy(true);
    api
      .startTask(taskKey, {}, project)
      .then((r) => (r.step === "confirm" ? setAsk(r) : answered(r.result)))
      .catch((e: Error) => notify(e.message, false))
      .finally(() => setBusy(false));
  };
  const sheet = ask ? (
    <StartSheet
      taskKey={taskKey}
      {...(project === undefined ? {} : { project })}
      ask={ask}
      onClose={() => setAsk(undefined)}
      onAnswer={answered}
      notify={notify}
    />
  ) : null;
  return { start, busy, sheet };
}

/** The Start button of a task (on a card of the board, in a task's window). */
export function StartButton(props: {
  taskKey: string;
  project: string | undefined;
  notify: Notify;
  /** "Force" where the node's serve would not start it now (a queued card): the sheet then says why. */
  label?: string;
  class?: string;
  onDone?: (r: StartResultView) => void;
}) {
  const { start, busy, sheet } = useStart(props.taskKey, props.project, props.notify, props.onDone);
  return (
    <>
      <button
        type="button"
        class={props.class ?? "ws-btn"}
        data-start={props.taskKey}
        disabled={busy}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          start();
        }}
      >
        {props.label ?? "Start"}
      </button>
      {sheet}
    </>
  );
}

/** The first message of a session opened on a task: the task as the agent should read it. */
export function sessionText(taskKey: string, title: string, body?: string): string {
  const head = `Work on task ${taskKey}: ${title}`;
  return body === undefined || body.trim() === "" ? head : `${head}\n\n${body.trim()}`;
}

let requests = 0;
const requestId = () => `ui-${Date.now().toString(36)}-${(requests++).toString(36)}`;

/**
 * Opens a session in `project`, on `taskKey` when there is one: `open()` asks the node, `sheet` is the confirmation
 * while the node asks for one, `busy` while a call is out. `onOpened` hears the session the node started.
 */
export function useOpenSession(
  taskKey: string | undefined,
  project: string | undefined,
  text: string,
  notify: Notify,
  onOpened: (worker: WorkerView) => void,
  /** The engine the person picked; the node's default when absent. */
  engine?: string,
): { open: () => void; busy: boolean; sheet: ComponentChildren } {
  const api = useClient();
  const [ask, setAsk] = useState<{ flow: number; diffs: EngineDiff[]; id: string } | undefined>();
  const [busy, setBusy] = useState(false);
  const call = (flow?: { flow: number; id: string }) => {
    if (busy) return;
    setBusy(true);
    const id = flow?.id ?? requestId();
    api
      .startWorker(
        {
          text,
          ...(taskKey === undefined ? {} : { task: taskKey }),
          ...(engine === undefined ? {} : { engine }),
          request_id: id,
          ...(flow ? { flow: flow.flow } : {}),
        },
        project,
      )
      // Not busy before the sheet shows: its button is not drawn disabled for a moment a click could fall in.
      .then((r) => {
        setBusy(false);
        if ("worker" in r) {
          setAsk(undefined);
          onOpened(r.worker);
        } else {
          setAsk({ flow: r.flow, diffs: r.diffs, id });
        }
      })
      .catch((e: Error) => {
        setBusy(false);
        setAsk(undefined);
        notify(e.message, false);
      });
  };
  const sheet = ask ? (
    <Modal
      title={taskKey === undefined ? "Open a session?" : `Open a session on ${taskKey}?`}
      onClose={() => setAsk(undefined)}
      actions={
        <>
          <button type="button" class="btn" onClick={() => setAsk(undefined)}>
            Cancel
          </button>
          <button
            type="button"
            class="btn primary"
            disabled={busy}
            onClick={() => call({ flow: ask.flow, id: ask.id })}
          >
            Open anyway
          </button>
        </>
      }
    >
      <p class="muted small">The engine's settings are not the committed ones:</p>
      {ask.diffs.map((d) => (
        <div key={d.engine} class="warn-line">
          <b>{d.engine}</b>: {d.reason ?? d.state}
          {d.keys.map((k) => (
            <div key={k.key} class="small">
              {k.key}: {k.committed ?? "absent"} → {k.working}
            </div>
          ))}
        </div>
      ))}
    </Modal>
  ) : null;
  return { open: () => call(), busy, sheet };
}

/** The Open session button of a task (on a card of the board, in a task's window). */
export function SessionButton(props: {
  taskKey: string;
  project: string | undefined;
  /** The first message: `sessionText` of the task. */
  text: string;
  notify: Notify;
  onOpened: (worker: WorkerView) => void;
  label?: string;
  class?: string;
}) {
  const { open, busy, sheet } = useOpenSession(
    props.taskKey,
    props.project,
    props.text,
    props.notify,
    props.onOpened,
  );
  return (
    <>
      <button
        type="button"
        class={props.class ?? "ws-btn"}
        data-session-start={props.taskKey}
        disabled={busy}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          open();
        }}
      >
        {props.label ?? "Open session"}
      </button>
      {sheet}
    </>
  );
}

/** What a restart of a run's agent answered, in a few words. */
export function restartText(r: RestartResultView): { text: string; ok: boolean } {
  return r.status === "restarted"
    ? { text: `Started the agent of ${r.run_id} again as ${r.agent}`, ok: true }
    : { text: r.reason, ok: false };
}

/**
 * The restart of the agent of a run whose agent ended outside a wait: `restart()` asks the node, `sheet` is the
 * confirmation the node asks for, and the answer (a refusal in the node's words: an engine too old, not signed in)
 * is told through `notify`.
 */
export function useRestart(
  runId: string,
  project: string | undefined,
  notify: Notify,
): { restart: () => void; busy: boolean; sheet: ComponentChildren } {
  const api = useClient();
  const [flow, setFlow] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  const call = (asked?: number) => {
    if (busy) return;
    setBusy(true);
    api
      .restartAgent(runId, asked, project)
      .then((r) => {
        if (r.step === "confirm") {
          setFlow(r.flow);
          return;
        }
        setFlow(undefined);
        const said = restartText(r.result);
        notify(said.text, said.ok);
      })
      .catch((e: Error) => {
        setFlow(undefined);
        notify(e.message, false);
      })
      .finally(() => setBusy(false));
  };
  const sheet =
    flow === undefined ? null : (
      <Modal
        title="Restart the agent?"
        onClose={() => setFlow(undefined)}
        actions={
          <>
            <button type="button" class="btn" onClick={() => setFlow(undefined)}>
              Cancel
            </button>
            <button type="button" class="btn primary" disabled={busy} onClick={() => call(flow)}>
              Restart agent
            </button>
          </>
        }
      >
        <p class="muted small">
          The agent starts again with the same engine, in a new conversation, and goes on with the
          run from the step where it stands. The run and its task are kept.
        </p>
      </Modal>
    );
  return { restart: () => call(), busy, sheet };
}

/** The Restart agent button of a run whose agent ended outside a wait (a card of the board, the run's screen). */
export function RestartButton(props: {
  runId: string;
  project: string | undefined;
  notify: Notify;
  class?: string;
}) {
  const { restart, busy, sheet } = useRestart(props.runId, props.project, props.notify);
  return (
    <>
      <button
        type="button"
        class={props.class ?? "ws-btn"}
        data-restart={props.runId}
        disabled={busy}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          restart();
        }}
      >
        Restart agent
      </button>
      {sheet}
    </>
  );
}
