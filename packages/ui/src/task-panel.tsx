/** @jsxImportSource preact */
/**
 * The card of a task in a window of the workspace's right column: what it is, where it stands, what it waits for,
 * its subtasks and its comments, and one way on: Open, the feed of its latest run (with that run's window), or Start
 * when it has none. Its earlier runs are folded into one quiet line. It reads the task from its own project, whichever
 * project is open, and reads it again when the project's runs change.
 */
import { type CardSlot, formatAge, type Session } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { ApproveButton } from "./approve";
import { useClient } from "./context";
import { Markdown, TitleText } from "./md";
import { PLAIN_TEXT } from "./prompt";
import { PublishButton } from "./publish";
import { nameOf } from "./run";
import { StartButton } from "./start";
import { clockOf } from "./task-feed-model";
import { dotOf, runStateText, systemCommentOf, taskHash, taskRunsOf } from "./workspace-model";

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

export function TaskPanel(props: {
  taskKey: string;
  /** The task's project; absent: the open one. */
  project: string | undefined;
  /** The runs of that project, as the node's stream keeps them: what makes the card read again. */
  sessions: Session[] | undefined;
  /** Opens the feed of one of the task's runs, and that run's window. */
  onOpenRun?: (run: string) => void;
  now: number;
  notify: (text: string, ok: boolean) => void;
  /** This device may approve a task of the project (`canApproveTask`). */
  canApprove?: boolean;
}) {
  const api = useClient();
  const { taskKey, project } = props;
  const [slot, setSlot] = useState<CardSlot>({ status: "loading" });
  const [asked, setAsked] = useState(0);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [earlierOpen, setEarlierOpen] = useState(false);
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
  const { latest, earlier, ended } = taskRunsOf(card.runs, props.sessions);
  const latestSession = props.sessions?.find((s) => s.id === latest);
  const open = (run: string) => props.onOpenRun?.(run);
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
      <div class="ws-tp-title">
        <TitleText text={card.title} />
      </div>
      <div class="ws-tp-meta">
        <span class={`ws-pill p-task-${card.state}`}>{card.status}</span>
        {card.priority ? <span>{card.priority}</span> : null}
        {project ? <span class="ws-faint">{project}</span> : null}
        <span class="ws-sp" />
        {latest !== undefined ? (
          <button
            type="button"
            class="ws-btn primary"
            id="ws-tp-open"
            data-open-run={latest}
            title="The feed of the task's latest run, and its window"
            onClick={() => open(latest)}
          >
            Open
          </button>
        ) : card.state !== "done" ? (
          <StartButton
            taskKey={card.key}
            project={project}
            notify={props.notify}
            label="Start"
            class="ws-btn primary"
            onDone={(r) => {
              setAsked((n) => n + 1);
              if (r.status === "started") open(r.run_id);
            }}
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
      {latest !== undefined ? (
        <div class="ws-tp-latest ws-faint" data-run={latest}>
          <span class={`ws-dot d-${latestSession ? dotOf(latestSession) : "done"}`} />
          <span class="ws-t">{latestSession ? runStateText(latestSession) : latest}</span>
        </div>
      ) : null}
      {earlier.length > 0 ? (
        <div class="ws-tp-earlier">
          <button
            type="button"
            class="ws-tp-fold"
            id="ws-tp-earlier"
            aria-expanded={earlierOpen}
            onClick={() => setEarlierOpen(!earlierOpen)}
          >
            <span class="ws-fold">{earlierOpen ? "▾" : "▸"}</span>
            {earlier.length} earlier {earlier.length === 1 ? "run" : "runs"}
            {ended ? ` · ${ended}` : ""}
          </button>
          {earlierOpen
            ? earlier.map((id) => {
                const s = props.sessions?.find((x) => x.id === id);
                return (
                  <button
                    type="button"
                    key={id}
                    class="ws-tp-run"
                    data-run={id}
                    onClick={() => open(id)}
                  >
                    <span class={`ws-dot d-${s ? dotOf(s) : "done"}`} />
                    <span class="ws-t">{nameOf(s) ?? s?.title ?? id}</span>
                    <span class="ws-a">
                      {s?.status === "done" ? "completed" : (s?.status ?? "")}
                    </span>
                  </button>
                );
              })
            : null}
        </div>
      ) : null}
      {waits.map((w) => (
        <p key={w} class="ws-tp-wait">
          {w}
        </p>
      ))}
      {card.waitsForApproval && card.updatedAt !== undefined && props.canApprove === true ? (
        <div class="ws-tp-approve" id="ws-tp-approve">
          <ApproveButton
            taskKey={card.key}
            project={project}
            seen={card.updatedAt}
            notify={props.notify}
            onDone={() => setAsked((n) => n + 1)}
          />
          <span class="ws-faint">As shown here: the node may then start it on its own.</span>
        </div>
      ) : null}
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
            Comments{" "}
            <span class="ws-faint">
              {card.comments.filter((c) => systemCommentOf(c) === undefined).length || ""}
            </span>
          </div>
          {card.comments.map((c, i) => {
            const system = systemCommentOf(c);
            if (system !== undefined) {
              const clock = clockOf(c.at);
              return (
                <div key={`${i}:${c.at}`} class="ws-tp-sys" data-system-comment="">
                  {system}
                  {clock ? ` · ${clock}` : ""}
                </div>
              );
            }
            return (
              <div key={`${i}:${c.at}`} class="ws-tp-comment">
                <div class="ws-faint">
                  {c.by ?? "someone"} · {formatAge(Math.max(0, props.now - Date.parse(c.at)))} ago
                </div>
                <Markdown text={c.text} />
              </div>
            );
          })}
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
