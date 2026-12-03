/** @jsxImportSource preact */
/**
 * A conversation with an agent in the centre of the workspace: a manager session of the node (TASK-W6WY) or a session
 * a person started by hand on a project (the Worker mode). The conversation is what the session's events make of it
 * (`chat-model.ts`, the same as a run's agent chat), and the input below. Nothing here decides for the agent.
 */
import {
  type AgentView,
  ApiError,
  type EventHandlers,
  type EventStream,
} from "@kodel-ai/node-client";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { type ChatState, chatControls, chatReduce, EMPTY_CHAT } from "./chat-model";
import { useClient } from "./context";
import { Markdown } from "./md";
import type { NodeData } from "./node-data";

const MAX_TEXT = 16_000;

/** What a conversation shows of its session: the agent's view and what the history names it by. */
export interface ConversationView
  extends Pick<AgentView, "id" | "engine" | "state" | "capabilities"> {
  title: string;
}

/** The calls of one session, whichever kind it is. */
export interface ConversationOps<V extends ConversationView> {
  events(handlers: EventHandlers): EventStream;
  get(): Promise<V>;
  send(text: string): Promise<unknown>;
  interrupt(): Promise<unknown>;
  stop(): Promise<unknown>;
}

export function Conversation<V extends ConversationView>(props: {
  /** `manager` or `worker`: the ids of the screen's parts (`ws-<kind>-…`) and its look. */
  kind: "manager" | "worker";
  /** The session's key: a new one starts the stream again. */
  id: string;
  listed: V | undefined;
  ops: ConversationOps<V>;
  data: NodeData;
  /** The title before the node has said one. */
  fallback: string;
  /** What the input says to whom: "the manager", "the agent". */
  whom: string;
  /** More of the header, after the state. */
  extra?: (view: V | undefined) => ComponentChildren;
}) {
  const { kind, id, ops, data, listed } = props;
  const [view, setView] = useState<V | undefined>(listed);
  const [missing, setMissing] = useState<string | undefined>();
  const [chat, setChat] = useState<ChatState>(EMPTY_CHAT);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const pre = `ws-${kind}`;

  const canStream = useClient().canStream;

  useEffect(() => {
    if (!canStream) return;
    setChat(EMPTY_CHAT);
    setMissing(undefined);
    const stream = ops.events({
      error: () => {
        // A session the node does not know: say so instead of a stream that keeps failing.
        ops
          .get()
          .then(setView)
          .catch((e: unknown) => {
            setMissing(e instanceof ApiError ? e.message : String(e));
            stream.close();
          });
      },
      events: {
        agent: (raw) => {
          try {
            setView(JSON.parse(raw) as V);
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
    void act(() => ops.send(text.trim()), true);
  };
  return (
    <div class={`ws-view ws-home ws-mgr ws-conv-${kind}`} id={pre} data-session={id}>
      <header class="ws-head" data-tauri-drag-region>
        <span class={`ws-dot ${kind === "manager" ? "d-mgr" : "d-run"}`} />
        <h1>{current?.title ?? props.fallback}</h1>
        <span class="ws-faint" id={`${pre}-state`}>
          {current
            ? `${current.engine ?? "agent"} · ${chat.working ? "working" : current.state}`
            : ""}
        </span>
        {props.extra?.(current)}
        <span class="ws-sp" />
        {controls?.interrupt && chat.working ? (
          <button
            type="button"
            class="ws-chip"
            disabled={busy}
            onClick={() => void act(() => ops.interrupt())}
          >
            Interrupt
          </button>
        ) : null}
        {current?.state === "running" ? (
          <button
            type="button"
            class="ws-chip"
            id={`${pre}-stop`}
            disabled={busy}
            onClick={() => void act(() => ops.stop())}
          >
            End session
          </button>
        ) : null}
      </header>
      <div class="ws-homebody ws-feed" ref={body} id={`${pre}-feed`}>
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
            <div class={`ws-cbox m-${kind}`}>
              <textarea
                id={`${pre}-text`}
                rows={2}
                maxLength={MAX_TEXT}
                value={text}
                placeholder={
                  chat.working && controls.queued
                    ? `It waits for the end of ${props.whom}'s turn`
                    : `Write to ${props.whom}`
                }
                aria-label={`Message to ${props.whom}`}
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
                  id={`${pre}-send`}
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
        <p class="ws-faint ws-ended" id={`${pre}-ended`}>
          This session is over.
        </p>
      ) : null}
    </div>
  );
}
