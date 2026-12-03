/** @jsxImportSource preact */
/**
 * Starting a task from the workspace (a card on the board, a task's window): the node's check first, and the sheet
 * that confirms it (`StartSheet`) when the node asks (warnings, a pipeline or an engine to pick); then the run is
 * the node's, and the board shows it under Running.
 */
import type { StartResultView } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { useClient } from "./context";
import { type StartAsk, StartSheet } from "./tasks";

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
