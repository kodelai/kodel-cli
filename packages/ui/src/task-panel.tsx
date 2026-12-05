/** @jsxImportSource preact */
/**
 * The card of a task in a window of the workspace's right column: what it is, where it stands, what it waits for,
 * its runs, its subtasks and its comments. It reads the task from its own project, whichever project is open, and
 * reads it again when the project's runs change. From here a person runs its pipeline, opens a session on it, or
 * comments on it.
 */
import { type CardSlot, formatAge, type Session, type WorkerView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { Markdown } from "./md";
import { PLAIN_TEXT } from "./prompt";
import { PublishButton } from "./publish";
import { nameOf } from "./run";
import { SessionButton, StartButton, sessionText } from "./start";
import { dotOf, taskHash, workerHash } from "./workspace-model";

function LinkList(props: {
  title: string;
  keys: string[] | undefined;
  project: string | undefined;
}) {
  if (!props.keys || props.keys.length === 0) return null;
  return (
    <div class="ws-tp-line">
      <span class="ws-tp-k">{props.title}</span>
      <span class="ws-tp-v">
        {props.keys.map((k, i) => (
          <span key={k}>
            {i > 0 ? ", " : ""}
            <a class="ws-mono ws-link" href={taskHash(k, props.project)}>
              {k}
            </a>
          </span>
        ))}
      </span>
    </div>
  );
}

const sessionsOf = (workers: readonly WorkerView[] | undefined, key: string): WorkerView[] =>
  (workers ?? []).filter((w) => w.task === key);

export function TaskPanel(props: {
  taskKey: string;
  /** The task's project; absent: the open one. */
  project: string | undefined;
  /** The runs of that project, as the node's stream keeps them: what makes the card read again. */
  sessions: Session[] | undefined;
  /** The sessions started by hand in that project: the ones on this task are listed. */
  workers?: readonly WorkerView[] | undefined;
  /** A session the person opened on the task from here. */
  onOpened?: (worker: WorkerView) => void;
  now: number;
  notify: (text: string, ok: boolean) => void;
}) {
  const api = useClient();
  const { taskKey, project } = props;
  const [slot, setSlot] = useState<CardSlot>({ status: "loading" });
  const [asked, setAsked] = useState(0);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api
      .task(taskKey, project)
      .then((s) => live && setSlot(s))
      .catch((e: Error) => live && setSlot({ status: "failed", message: e.message }));
    return () => {
      live = false;
    };
  }, [taskKey, project, props.sessions, asked]);

  if (slot.status === "loading") return <p class="ws-faint">Loading…</p>;
  if (slot.status === "failed") return <p class="ws-bad">{slot.message}</p>;
  const card = slot.card;
  // A run of the task that is going (not finished) is where the task is worked: no second start from here.
  const working = card.runs.some((id) => {
    const s = props.sessions?.find((x) => x.id === id);
    return s !== undefined && (s.status === "running" || s.status === "waiting");
  });
  const save = async () => {
    if (comment.trim() === "" || busy) return;
    setBusy(true);
    try {
      await api.commentTask(taskKey, comment.trim(), project);
      setComment("");
      setAsked((n) => n + 1);
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const waits: string[] = [];
  if (card.waitsForApproval) waits.push("An agent made or changed it: it waits for your approval.");
  if ((card.blockedBy?.length ?? 0) > 0) waits.push(`Held back by ${card.blockedBy?.join(", ")}.`);
  return (
    <div class="ws-tp" data-task={card.key}>
      <div class="ws-tp-title">{card.title}</div>
      <div class="ws-tp-meta">
        <span class={`ws-pill p-task-${card.state}`}>{card.status}</span>
        {card.priority ? <span>{card.priority}</span> : null}
        {project ? <span class="ws-faint">{project}</span> : null}
        <span class="ws-sp" />
        {card.state !== "done" ? (
          <SessionButton
            taskKey={card.key}
            project={project}
            text={sessionText(card.key, card.title, card.body)}
            notify={props.notify}
            onOpened={(w) => props.onOpened?.(w)}
          />
        ) : null}
        {card.state !== "done" && !working ? (
          <StartButton
            taskKey={card.key}
            project={project}
            notify={props.notify}
            label="Run pipeline"
            class="ws-btn primary"
            onDone={() => setAsked((n) => n + 1)}
          />
        ) : null}
        {card.publishTo !== undefined ? (
          <PublishButton
            taskKey={card.key}
            project={project}
            targets={card.publishTo}
            notify={props.notify}
            onDone={(p) => {
              location.hash = taskHash(p.key, project);
            }}
          />
        ) : null}
      </div>
      {card.movedTo !== undefined ? (
        <p class="ws-tp-wait">
          Published to{" "}
          <a class="ws-mono ws-link" href={taskHash(card.movedTo, project)}>
            {card.movedTo}
          </a>
          : it goes on there.
        </p>
      ) : null}
      {waits.map((w) => (
        <p key={w} class="ws-tp-wait">
          {w}
        </p>
      ))}
      <div class="ws-tp-body">
        {card.body ? <Markdown text={card.body} /> : <p class="ws-faint">No description.</p>}
      </div>
      {card.parent ||
      card.dependsOn?.length ||
      card.blocks?.length ||
      card.conflictsWith?.length ? (
        <div class="ws-tp-sec">
          <LinkList
            title="Part of"
            keys={card.parent ? [card.parent] : undefined}
            project={project}
          />
          <LinkList title="Waits for" keys={card.dependsOn} project={project} />
          <LinkList title="Blocks" keys={card.blocks} project={project} />
          <LinkList title="Conflicts with" keys={card.conflictsWith} project={project} />
        </div>
      ) : null}
      {card.runs.length > 0 ? (
        <div class="ws-tp-sec">
          <div class="ws-tp-h">
            Runs <span class="ws-faint">{card.runs.length}</span>
          </div>
          {card.runs.map((id) => {
            const s = props.sessions?.find((x) => x.id === id);
            return (
              <a key={id} class="ws-tp-run" href={`#/run/${encodeURIComponent(id)}`} data-run={id}>
                <span class={`ws-dot d-${s ? dotOf(s) : "done"}`} />
                <span class="ws-t">{nameOf(s) ?? s?.title ?? id}</span>
                <span class="ws-a">{s ? s.step : ""}</span>
              </a>
            );
          })}
        </div>
      ) : null}
      {sessionsOf(props.workers, card.key).length > 0 && project !== undefined ? (
        <div class="ws-tp-sec">
          <div class="ws-tp-h">
            Sessions <span class="ws-faint">{sessionsOf(props.workers, card.key).length}</span>
          </div>
          {sessionsOf(props.workers, card.key).map((w) => (
            <a key={w.wid} class="ws-tp-run" href={workerHash(project, w.wid)} data-worker={w.wid}>
              <span class={`ws-dot d-run${w.state === "running" ? "" : " d-off"}`} />
              <span class="ws-t">{w.title}</span>
              <span class="ws-a">{w.engine ?? ""}</span>
            </a>
          ))}
        </div>
      ) : null}
      {card.subtasks.length > 0 ? (
        <div class="ws-tp-sec">
          <div class="ws-tp-h">
            Subtasks <span class="ws-faint">{card.subtasks.length}</span>
          </div>
          {card.subtasks.map((k) => (
            <a key={k.key} class="ws-tp-run" href={taskHash(k.key, project)}>
              <span class="ws-mono ws-faint">{k.key}</span>
              <span class="ws-t">{k.title}</span>
            </a>
          ))}
        </div>
      ) : null}
      {card.comments.length > 0 ? (
        <div class="ws-tp-sec">
          <div class="ws-tp-h">
            Comments <span class="ws-faint">{card.comments.length}</span>
          </div>
          {card.comments.map((c, i) => (
            <div key={`${i}:${c.at}`} class="ws-tp-comment">
              <div class="ws-faint">
                {c.by ?? "someone"} · {formatAge(Math.max(0, props.now - Date.parse(c.at)))} ago
              </div>
              <Markdown text={c.text} />
            </div>
          ))}
        </div>
      ) : null}
      <div class="ws-tp-sec ws-tp-say">
        <textarea
          {...PLAIN_TEXT}
          rows={2}
          value={comment}
          placeholder="Add a comment"
          aria-label="Comment on the task"
          onInput={(e) => setComment((e.target as HTMLTextAreaElement).value)}
        />
        <button
          type="button"
          class="ws-btn"
          data-comment={card.key}
          disabled={busy || comment.trim() === ""}
          onClick={() => void save()}
        >
          Comment
        </button>
      </div>
    </div>
  );
}
