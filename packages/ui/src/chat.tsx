/** @jsxImportSource preact */
/**
 * The chat with a run's agent of `worker: sdk`, beside the run and its gate: what the agent does as it does it,
 * "Interrupt", and a message to it (D-9: from any paired device, no flag, no confirmation). A message is text for
 * the agent; it decides nothing about the run: a gate is decided only with the buttons of the gate.
 */
import { type AgentView, ApiError } from "@kodel-ai/node-client";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { type ChatState, chatControls, chatReduce, EMPTY_CHAT } from "./chat-model";
import { useClient } from "./context";
import { useDraft } from "./draft";
import { Markdown } from "./md";
import { PLAIN_TEXT } from "./prompt";

const MAX_TEXT = 16_000;

export function ChatPanel(props: {
  runId: string;
  /** The project of the run; the client's open project when absent. */
  project?: string | undefined;
  canChat: boolean;
  /** Changes when the run's row changes: the agent is looked up again (a new session after a decision). */
  runKey: string;
  notify: (text: string, ok: boolean) => void;
}) {
  const api = useClient();
  const [agent, setAgent] = useState<AgentView | undefined>();
  const [chat, setChat] = useState<ChatState>(EMPTY_CHAT);
  const [text, setText] = useDraft(`chat.${props.runId}`, "", (v) => v === "");
  const [busy, setBusy] = useState(false);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    api
      .agentSession(props.runId, props.project)
      .then((a) => live && setAgent(a))
      .catch((e: unknown) => {
        if (!live) return;
        setAgent(undefined);
        // A run whose agent is not driven over a protocol has no chat: nothing is shown, and nothing is said.
        if (!(e instanceof ApiError && e.code === "no_agent"))
          props.notify((e as Error).message, false);
      });
    return () => {
      live = false;
    };
  }, [props.runId, props.runKey, props.project]);

  useEffect(() => {
    if (agent === undefined || !api.canStream) return;
    setChat(EMPTY_CHAT);
    const stream = api.agentEvents(
      props.runId,
      {
        events: {
          agent: (data) => {
            try {
              setAgent(JSON.parse(data) as AgentView);
            } catch {
              // a line that is not JSON changes nothing
            }
          },
          message: (data) => {
            try {
              const event = JSON.parse(data) as SessionEvent;
              setChat((c) => chatReduce(c, event));
            } catch {
              // a line that is not JSON changes nothing
            }
          },
          // A session that is over sends what it kept and ends: the page does not ask again.
          end: () => stream.close(),
        },
      },
      false,
      props.project,
    );
    return () => stream.close();
  }, [agent?.id, props.runId, props.project]);

  useEffect(() => {
    const b = body.current;
    if (b) b.scrollTop = b.scrollHeight;
  }, [chat.lines.length, chat.live?.text.length]);

  if (agent === undefined) return null;
  const controls = chatControls(agent, props.canChat);

  const send = async () => {
    const message = text.trim();
    if (message === "" || busy) return;
    setBusy(true);
    try {
      await api.agentSend(props.runId, text, props.project);
      setText("");
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  const interrupt = async () => {
    setBusy(true);
    try {
      await api.agentInterrupt(props.runId, props.project);
    } catch (e) {
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="chat" aria-label="Agent session">
      <div class="chat-head">
        <span class="chat-title">
          {agent.engine ?? "agent"} · {chat.working ? "working" : agent.state}
        </span>
        {controls.limits && chat.limits && chat.limits.length > 0 ? (
          <span class="muted small">
            {chat.limits.map((w) => `${w.name} ${Math.round(w.used * 100)}%`).join(" · ")}
          </span>
        ) : null}
        {controls.interrupt && chat.working ? (
          <button type="button" class="text-btn" disabled={busy} onClick={interrupt}>
            Interrupt
          </button>
        ) : null}
      </div>
      <div class="chat-body" ref={body}>
        {chat.lines.length === 0 && chat.live === undefined ? (
          <p class="muted small">Nothing yet.</p>
        ) : null}
        {chat.lines.map((l) =>
          l.kind === "message" ? (
            <div key={l.key} class="chat-msg">
              <Markdown text={l.text} />
            </div>
          ) : l.kind === "person" ? (
            <div key={l.key} class="chat-msg chat-person">
              <span class="chat-from">You</span>
              {l.text}
            </div>
          ) : (
            <div key={l.key} class={`chat-line chat-${l.kind}${l.ok === false ? " t-bad" : ""}`}>
              {l.text}
            </div>
          ),
        )}
        {chat.live ? <div class="chat-msg chat-live">{chat.live.text}</div> : null}
      </div>
      {controls.send ? (
        <div class="ask-box">
          <textarea
            {...PLAIN_TEXT}
            rows={2}
            maxLength={MAX_TEXT}
            value={text}
            placeholder={
              chat.working && controls.queued
                ? "A message waits for the end of the turn"
                : "Message the agent"
            }
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
          <button
            type="button"
            class="btn primary"
            disabled={busy || text.trim() === ""}
            onClick={send}
          >
            Send
          </button>
        </div>
      ) : null}
    </section>
  );
}
