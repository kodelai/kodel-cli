/** @jsxImportSource preact */
/**
 * A manager session of the node (TASK-W6WY) in the centre of the workspace: the conversation as the session's events
 * make it (`chat-model.ts`, the same as a run's agent chat), and the input below. The manager acts through its own
 * tools and the rules of `decisions.agent`; nothing here decides for it.
 */
import { ApiError, type ManagerView } from "@kodel-ai/node-client";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { type ChatState, chatControls, chatReduce, EMPTY_CHAT } from "./chat-model";
import { useClient } from "./context";
import { Markdown } from "./md";
import type { NodeData } from "./node-data";

const MAX_TEXT = 16_000;

export function ManagerScreen(props: { id: string; data: NodeData }) {
  const api = useClient();
  const { id, data } = props;
  const listed = data.managers?.find((m) => m.id === id);
  const [view, setView] = useState<ManagerView | undefined>(listed);
  const [missing, setMissing] = useState<string | undefined>();
  const [chat, setChat] = useState<ChatState>(EMPTY_CHAT);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!api.canStream) return;
    setChat(EMPTY_CHAT);
    const stream = api.managerEvents(id, {
      error: () => {
        // A session the node does not know: say so instead of a stream that keeps failing.
        api
          .manager(id)
          .then(setView)
          .catch((e: unknown) => {
            setMissing(e instanceof ApiError ? e.message : String(e));
            stream.close();
          });
      },
      events: {
        agent: (raw) => {
          try {
            setView(JSON.parse(raw) as ManagerView);
          } catch {
            // a line that is not JSON changes nothing
          }
        },
        message: (raw) => {
          try {
            const event = JSON.parse(raw) as SessionEvent;
            setChat((c) => chatReduce(c, event));
          } catch {
            // a line that is not JSON changes nothing
          }
        },
        end: () => stream.close(),
      },
    });
    return () => stream.close();
  }, [id]);

  useEffect(() => {
    const b = body.current;
    if (b) b.scrollTop = b.scrollHeight;
  }, [chat.lines.length, chat.live?.text.length]);

  const current = view ?? listed;
  const controls = current ? chatControls(current, true) : undefined;

  const act = async (what: () => Promise<unknown>, clear = false) => {
    setBusy(true);
    try {
      await what();
      if (clear) setText("");
    } catch (e) {
      data.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const send = () => {
    if (text.trim() === "" || busy) return;
    void act(() => api.managerSend(id, text.trim()), true);
  };

  return (
    <div class="ws-view ws-home ws-mgr" id="ws-manager" data-manager={id}>
      <header class="ws-head" data-tauri-drag-region>
        <span class="ws-dot d-mgr" />
        <h1>{current?.title ?? "Manager"}</h1>
        <span class="ws-faint" id="ws-manager-state">
          {current
            ? `${current.engine ?? "agent"} · ${chat.working ? "working" : current.state}`
            : ""}
        </span>
        <span class="ws-sp" />
        {controls?.interrupt && chat.working ? (
          <button
            type="button"
            class="ws-chip"
            disabled={busy}
            onClick={() => void act(() => api.managerInterrupt(id))}
          >
            Interrupt
          </button>
        ) : null}
        {current?.state === "running" ? (
          <button
            type="button"
            class="ws-chip"
            id="ws-manager-stop"
            disabled={busy}
            onClick={() => void act(() => api.managerStop(id))}
          >
            End session
          </button>
        ) : null}
      </header>
      <div class="ws-homebody ws-feed" ref={body} id="ws-manager-feed">
        {missing ? <p class="ws-bad">{missing}</p> : null}
        {!missing && chat.lines.length === 0 && chat.live === undefined ? (
          <p class="ws-faint">Nothing yet.</p>
        ) : null}
        {chat.lines.map((l) =>
          l.kind === "message" ? (
            <div key={l.key} class="ws-msg ws-msg-agent">
              <Markdown text={l.text} />
            </div>
          ) : l.kind === "person" ? (
            <div key={l.key} class="ws-msg ws-msg-person">
              {l.text}
            </div>
          ) : l.kind === "turn" && l.ok !== false ? null : (
            <div key={l.key} class={`ws-feedline${l.ok === false ? " ws-bad" : ""}`}>
              {l.text}
            </div>
          ),
        )}
        {chat.live ? <div class="ws-msg ws-msg-agent ws-msg-live">{chat.live.text}</div> : null}
      </div>
      {controls?.send ? (
        <div class="ws-composer">
          <div class="ws-comp">
            <div class="ws-cbox m-manager">
              <textarea
                id="ws-manager-text"
                rows={2}
                maxLength={MAX_TEXT}
                value={text}
                placeholder={
                  chat.working && controls.queued
                    ? "It waits for the end of the manager's turn"
                    : "Write to the manager"
                }
                aria-label="Message to the manager"
                onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    send();
                  }
                }}
              />
              <div class="ws-cbar">
                <span class="ws-hint">⌘↩ sends</span>
                <button
                  type="button"
                  id="ws-manager-send"
                  class="ws-send"
                  aria-label="Send"
                  disabled={busy || text.trim() === ""}
                  onClick={send}
                >
                  ↑
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : current && current.state !== "running" ? (
        <p class="ws-faint ws-ended" id="ws-manager-ended">
          This session is over.
        </p>
      ) : null}
    </div>
  );
}
