/** @jsxImportSource preact */
/**
 * Ties a run or a session that was started without a task to one afterwards (TS5): to a task that exists, by its key,
 * or to a new one made from a draft of its history (the goal, the files it changed, how it ended) that the person edits
 * first. Nothing is made or linked until they confirm; a run belongs to one task, so the link is not undone.
 */
import type { RunLinkView, TaskDraftView, TaskLinkInput } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useDraft } from "./draft";
import { PLAIN_TEXT } from "./prompt";
import { Modal } from "./ui";

export interface TaskLinkOps {
  draft(): Promise<TaskDraftView>;
  link(input: TaskLinkInput): Promise<{ result: RunLinkView; created?: string }>;
}

/** The line a link leaves for the person, and whether it went well. */
export function linkNotice(
  answer: { result: RunLinkView; created?: string },
  what: string,
): { text: string; ok: boolean } {
  const { result, created } = answer;
  if (result.status === "refused") {
    return {
      text:
        created === undefined
          ? result.reason
          : `Task ${created} was made, but ${what} was not linked to it: ${result.reason}`,
      ok: false,
    };
  }
  const head =
    result.status === "already"
      ? `${what} was already tied to ${result.key}`
      : created === undefined
        ? `Linked ${what} to ${result.key}`
        : `Made task ${result.key} and linked ${what} to it`;
  return result.warning === undefined
    ? { text: head, ok: true }
    : { text: `${head}; ${result.warning}`, ok: true };
}

export function TaskLinkDialog(props: {
  /** What is linked, as the person reads it: `run r_…`, `session kx-…`. */
  what: string;
  /** Opened to make a task from the draft, or to give a key. */
  mode: "link" | "create";
  ops: TaskLinkOps;
  onClose: () => void;
  onDone: (notice: { text: string; ok: boolean }) => void;
}) {
  const { what, ops, mode } = props;
  const [key, setKey] = useState("");
  const [title, setTitle] = useDraft(`task-link.title.${what}`, "", (v) => v === "");
  const [body, setBody] = useDraft(`task-link.body.${what}`, "", (v) => v === "");
  const [loading, setLoading] = useState(mode === "create");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (mode !== "create") return;
    let live = true;
    ops
      .draft()
      .then((d) => {
        if (!live) return;
        // What the person typed before (kept as a draft) wins over the agent's draft.
        if (title === "") setTitle(d.title);
        if (body === "") setBody(d.body);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [mode, ops]);

  const ready = mode === "link" ? key.trim() !== "" : title.trim() !== "" && !loading;
  const confirm = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const answer = await ops.link(
        mode === "link"
          ? { key: key.trim() }
          : { create: { title: title.trim(), ...(body.trim() === "" ? {} : { body }) } },
      );
      if (answer.result.status === "refused" && answer.created === undefined) {
        setError(answer.result.reason);
        return;
      }
      setTitle("");
      setBody("");
      props.onDone(linkNotice(answer, what));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={mode === "link" ? "Link to a task" : "Create a task from this"}
      onClose={props.onClose}
      actions={
        <>
          <button type="button" class="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button
            type="button"
            class="btn primary"
            id="task-link-confirm"
            disabled={!ready || busy}
            onClick={confirm}
          >
            {mode === "link" ? "Link" : "Create and link"}
          </button>
        </>
      }
    >
      {mode === "link" ? (
        <label class="ws-ap-field">
          <span class="ws-ap-lbl">Task key</span>
          <input
            {...PLAIN_TEXT}
            id="task-link-key"
            class="ws-ap-input ws-mono"
            type="text"
            spellcheck={false}
            autocomplete="off"
            placeholder="KDL-7K3Q"
            value={key}
            disabled={busy}
            onInput={(e) => setKey((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void confirm();
            }}
          />
        </label>
      ) : loading ? (
        <p class="muted small">Reading the history…</p>
      ) : (
        <>
          <label class="ws-ap-field">
            <span class="ws-ap-lbl">Title</span>
            <input
              {...PLAIN_TEXT}
              id="task-link-title"
              class="ws-ap-input"
              type="text"
              value={title}
              disabled={busy}
              onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
            />
          </label>
          <label class="ws-ap-field">
            <span class="ws-ap-lbl">What was done</span>
            <textarea
              {...PLAIN_TEXT}
              id="task-link-body"
              class="ws-ap-input ws-tn-body"
              rows={10}
              value={body}
              disabled={busy}
              onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)}
            />
          </label>
        </>
      )}
      <p class="muted small">
        From then on the history and the reports of {what} go by the task, and the task lists it. It
        belongs to one task: this is not undone.
      </p>
      {error === undefined ? null : (
        <p class="t-bad small" id="task-link-error">
          {error}
        </p>
      )}
    </Modal>
  );
}
