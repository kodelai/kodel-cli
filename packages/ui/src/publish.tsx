/** @jsxImportSource preact */
/**
 * "Publish to…" on a task card: a person promotes a task of their local tracker to another task source (the team's
 * tracker), as `kodel task publish` does. The node makes the task there, moves the runs and closes this one; the card
 * names the sources it may go to (`publishTo`), so the button is there only where a publish can be asked for.
 */
import type { PublishedTask } from "@kodel-ai/node-client";
import { useState } from "preact/hooks";
import { useClient } from "./context";

export function PublishButton(props: {
  taskKey: string;
  /** The task's project; absent: the open one. */
  project: string | undefined;
  targets: string[];
  notify: (text: string, ok: boolean) => void;
  onDone: (published: PublishedTask) => void;
  /** The class of the buttons: the workspace's (`ws-btn`) or the page's (`btn`). */
  button?: string;
}) {
  const api = useClient();
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState(props.targets[0] ?? "");
  const [busy, setBusy] = useState(false);
  const button = props.button ?? "ws-btn";
  if (props.targets.length === 0) return null;
  if (!open) {
    return (
      <button
        type="button"
        class={button}
        data-publish={props.taskKey}
        onClick={() => setOpen(true)}
      >
        Publish to…
      </button>
    );
  }
  const publish = async () => {
    if (busy || to === "") return;
    setBusy(true);
    try {
      const published = await api.publishTask(props.taskKey, to, props.project);
      const notes = [...published.left.map((l) => `not carried: ${l}`), ...published.problems];
      props.notify(
        `Published ${props.taskKey} as ${published.key}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`,
        published.problems.length === 0,
      );
      setOpen(false);
      props.onDone(published);
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span class="publish" data-publish-form={props.taskKey}>
      <select
        value={to}
        disabled={busy}
        aria-label="Task source"
        onChange={(e) => setTo((e.target as HTMLSelectElement).value)}
      >
        {props.targets.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
      <button type="button" class={`${button} primary`} disabled={busy} onClick={publish}>
        Publish
      </button>
      <button type="button" class={button} disabled={busy} onClick={() => setOpen(false)}>
        Cancel
      </button>
    </span>
  );
}
