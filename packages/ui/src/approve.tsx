/** @jsxImportSource preact */
/**
 * "Approve" of a task an agent made or changed: the person's approval, as `kodel task approve` gives it, made through
 * a paired device (`POST .../tasks/{key}/approve`). It is shown on the card the person reads, and sends back the
 * version of the task that card shows (`updatedAt`): a task changed since is refused, and the card is read again.
 * No agent tool reaches it.
 */
import { useState } from "preact/hooks";
import { useClient } from "./context";

/** Said on `window` when the person changed a task here: the screens that list tasks read them again. */
export const TASKS_CHANGED_EVENT = "kodel:tasks-changed";

export function ApproveButton(props: {
  taskKey: string;
  /** The task's project; absent: the open one. */
  project: string | undefined;
  /** The `updated_at` of the task as the card shows it. */
  seen: string;
  notify: (text: string, ok: boolean) => void;
  onDone: () => void;
  class?: string;
}) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const approve = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.approveTask(props.taskKey, props.seen, props.project);
      props.notify(`${props.taskKey} is approved: the node may start it on its own.`, true);
      window.dispatchEvent(new CustomEvent(TASKS_CHANGED_EVENT, { detail: props.taskKey }));
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
      props.onDone();
    }
  };
  return (
    <button
      type="button"
      class={props.class ?? "ws-btn primary"}
      data-approve={props.taskKey}
      disabled={busy}
      title="Approve the task as shown here, so that the node may start it on its own (kodel task approve)"
      onClick={approve}
    >
      Approve
    </button>
  );
}
