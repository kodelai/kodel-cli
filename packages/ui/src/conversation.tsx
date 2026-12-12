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
import type { Effort, ModelChoice, SessionEvent } from "@kodel-ai/pipeline-core";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ChatCard } from "./cards";
import { type ChatState, chatControls, chatReduce, EMPTY_CHAT } from "./chat-model";
import { useClient } from "./context";
import { useDraft } from "./draft";
import { useIdLinker } from "./id-links";
import { modelOf } from "./manager-choice";
import { ManagerOptions } from "./manager-options";
import { Markdown } from "./md";
import type { NodeData } from "./node-data";
import { PromptBox } from "./prompt-box";
import { UsageRing } from "./usage-ring";

const MAX_TEXT = 16_000;
/** The longest title the header shows; the rest is cut with "…". */
const TITLE_CHARS = 80;

/**
 * What the header names the session by: its title, or, while the node has none yet ("…" until the first message
 * is in its history), the first thing the person wrote.
 */
/**
 * The last line of the feed while the agent's turn goes on: that it works, for how long, and the tool it runs now. A
 * turn that only thinks shows nothing else, so without this the person sees no sign of life.
 */
export function Working(props: { chat: ChatState; pre: string; doing?: string }) {
  const [since] = useState(() => Date.now());
  const [now, setNow] = useState(since);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const secs = Math.max(0, Math.floor((now - since) / 1000));
  const time = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  const last = props.chat.lines.at(-1);
  const tool = last?.kind === "tool" && last.ok === undefined ? last.text : undefined;
  const doing = props.doing ?? (props.chat.live ? "Writing" : tool ? "Running" : "Working");
  return (
    <div class="ws-working" id={`${props.pre}-working`} role="status" aria-live="polite">
      <span class="ws-working-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span>{doing}</span>
      {tool ? <span class="ws-working-tool">{tool}</span> : null}
      <span class="ws-working-time">{time}</span>
    </div>
  );
}

function titleOf(
  view: ConversationView | undefined,
  chat: ChatState,
  fallback: string,
  seed?: string,
): string {
  const title = view?.title.trim() ?? "";
  if (title !== "" && title !== "…") return title;
  const first = (chat.lines.find((l) => l.kind === "person")?.text ?? seed)
    ?.replace(/\s+/g, " ")
    .trim();
  if (first === undefined || first === "") return fallback;
  return first.length > TITLE_CHARS ? `${first.slice(0, TITLE_CHARS - 1)}…` : first;
}

/** What a conversation shows of its session: the agent's view and what the history names it by. */
export interface ConversationView
  extends Pick<AgentView, "id" | "engine" | "state" | "capabilities"> {
  title: string;
  /** The model and the effort of the next turns, as the node knows them. */
  model?: string;
  effort?: Effort;
}

/** The calls of one session, whichever kind it is. */
export interface ConversationOps<V extends ConversationView> {
  events(handlers: EventHandlers): EventStream;
  get(): Promise<V>;
  /** To a session that is over (asleep after a while without a turn), the node continues it in a new one. */
  send(text: string): Promise<unknown>;
  /** The model from the next turn on; a session that sleeps takes it when it is continued. */
  setModel(model: string): Promise<unknown>;
  /** As the model, for the effort; absent where the session's kind has none to set. */
  setEffort?(effort: Effort): Promise<unknown>;
  interrupt(): Promise<unknown>;
}

export function Conversation<V extends ConversationView>(props: {
  /** `manager`, `worker` or `plugin` (developing one): the ids of the screen's parts (`ws-<kind>-…`) and its look. */
  kind: "manager" | "worker" | "plugin";
  /** The session's key: a new one starts the stream again. */
  id: string;
  listed: V | undefined;
  ops: ConversationOps<V>;
  /** The models of its engine as the node lists them, where the session's own feed names none (codex, opencode). */
  models?: readonly ModelChoice[];
  data: NodeData;
  /** The title before the node has said one. */
  fallback: string;
  /** What the input says to whom: "the manager", "the agent". */
  whom: string;
  /** More of the header, after the state. */
  /** What stands under the header: where a session works (RWSP). */
  under?: ComponentChildren;
  /** What stands between the feed and the message field, moving the feed up: the voice's talk. */
  aboveComposer?: ComponentChildren;
  /** More buttons of the message field, before Send: the voice's microphone. */
  composerTools?: ComponentChildren;
  /** A word over a message of the person, when it came another way than the field (`from voice`). */
  personNote?: (text: string) => string | undefined;
  extra?: (view: V | undefined) => ComponentChildren;
  /** The project of a session started on one: a task key several projects have links to its task there. */
  project?: string;
  /** Called each time a turn of the agent ends: what it changed may be read again. */
  onTurnEnd?: () => void;
  /**
   * The first words of a session started from this screen: shown at once, before the session exists and until its
   * feed has them, so a send never leaves the screen empty.
   */
  seed?: string;
  /** The session is being started: there is no stream to read and nothing to send to yet. */
  starting?: boolean;
}) {
  const { kind, id, ops, data, listed } = props;
  const [view, setView] = useState<V | undefined>(listed);
  const [missing, setMissing] = useState<string | undefined>();
  const [chat, setChat] = useState<ChatState>(EMPTY_CHAT);
  // The first words stay on screen until the feed has the person's own line.
  const seeding =
    props.seed !== undefined && props.seed !== "" && !chat.lines.some((l) => l.kind === "person");
  const [text, setText] = useDraft(`conversation.${kind}.${id}`, "", (v) => v === "");
  const field = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  /** Counts the continuations: the stream of a session that was over ended, and a new one is opened. */
  const [round, setRound] = useState(0);
  /** The model and the effort the person picked here, shown until the feed says the session took them. */
  const [picked, setPicked] = useState<string | undefined>();
  const [pickedEffort, setPickedEffort] = useState<Effort | undefined>();
  const body = useRef<HTMLDivElement>(null);
  const pre = `ws-${kind}`;

  const canStream = useClient().canStream;

  useEffect(() => {
    if (!canStream || props.starting) return;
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
  }, [id, round, props.starting]);

  const wasWorking = useRef(false);
  useEffect(() => {
    if (wasWorking.current && !chat.working) props.onTurnEnd?.();
    wasWorking.current = chat.working;
  }, [chat.working]);

  // The feed said a model: it is the one shown from now on.
  useEffect(() => setPicked(undefined), [chat.model]);
  useEffect(() => setPickedEffort(undefined), [chat.effort]);

  useEffect(() => {
    const b = body.current;
    if (b) b.scrollTop = b.scrollHeight;
  }, [chat.lines.length, chat.live?.text.length]);

  // Ids in the agent's words link to what the node knows, read again after each turn (a task it has just made).
  const linker = useIdLinker(data, !chat.working, props.project);

  const current = view ?? listed;
  const models = chat.models ?? props.models ?? [];
  const model = picked ?? chat.model ?? current?.model;
  const effort = pickedEffort ?? chat.effort ?? current?.effort;
  const controls = current ? chatControls(current, true) : undefined;
  // Over: asleep (its holder ended it after a while without a turn) or stopped. A message continues it.
  const asleep =
    current !== undefined && current.state !== "running" && current.state !== "starting";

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
  const state = current
    ? `${current.engine ?? "agent"} · ${chat.working ? "working" : asleep ? "asleep: a message continues it" : current.state}`
    : "";
  const send = () => {
    if (text.trim() === "" || busy) return;
    const waking = asleep;
    void act(async () => {
      await ops.send(text.trim());
      // The new session's stream: the whole conversation again, from its first session.
      if (waking) setRound((r) => r + 1);
    }, true);
  };
  return (
    <div class={`ws-view ws-home ws-mgr ws-conv-${kind}`} id={pre} data-session={id}>
      <header class="ws-head" data-tauri-drag-region>
        <span
          class={`ws-dot ${kind === "manager" ? "d-mgr" : "d-run"}${
            current !== undefined && current.state !== "running" ? " d-off" : ""
          }${chat.working ? " d-busy" : ""}`}
          id={`${pre}-state`}
          data-state={state}
          title={state}
          role="img"
          aria-label={state}
        />
        <h1>{titleOf(current, chat, props.fallback, props.seed)}</h1>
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
      </header>
      {props.under}
      <div class="ws-homebody ws-feed" ref={body} id={`${pre}-feed`}>
        {missing ? <p class="ws-bad">{missing}</p> : null}
        {!missing && chat.lines.length === 0 && chat.live === undefined && !seeding ? (
          <p class="ws-faint">Nothing yet.</p>
        ) : null}
        {seeding ? (
          <div class="ws-msg ws-msg-person" id={`${pre}-seed`}>
            {props.seed}
          </div>
        ) : null}
        {chat.lines.map((l) =>
          l.kind === "card" ? (
            <ChatCard key={l.key} line={l} data={data} />
          ) : l.kind === "message" ? (
            <div key={l.key} class="ws-msg ws-msg-agent">
              <Markdown text={l.text} linker={linker} />
            </div>
          ) : l.kind === "person" ? (
            <div key={l.key} class="ws-msg ws-msg-person">
              {props.personNote?.(l.text) ? (
                <span class="ws-msg-from">{props.personNote(l.text)}</span>
              ) : null}
              {l.text}
            </div>
          ) : l.kind === "turn" && l.ok !== false ? null : (
            <div key={l.key} class={`ws-feedline${l.ok === false ? " ws-bad" : ""}`}>
              {l.text}
            </div>
          ),
        )}
        {chat.live ? <div class="ws-msg ws-msg-agent ws-msg-live">{chat.live.text}</div> : null}
        {chat.working ? (
          <Working chat={chat} pre={pre} />
        ) : seeding ? (
          <Working chat={chat} pre={pre} doing="Starting" />
        ) : null}
      </div>
      {props.aboveComposer}
      {controls?.send || asleep || props.starting ? (
        <div class="ws-composer">
          <div class="ws-comp">
            <PromptBox
              id={`${pre}-text`}
              sendId={`${pre}-send`}
              field={field}
              boxClass={`m-${kind}`}
              maxLength={MAX_TEXT}
              value={text}
              onInput={setText}
              onSend={send}
              canSend={!busy && !props.starting && text.trim() !== ""}
              placeholder={
                asleep
                  ? `Write to continue with ${props.whom}`
                  : chat.working && controls?.queued
                    ? `It waits for the end of ${props.whom}'s turn`
                    : `Write to ${props.whom}`
              }
              label={`Message to ${props.whom}`}
              tools={
                <>
                  <UsageRing
                    id={`${pre}-usage`}
                    {...(chat.context === undefined ? {} : { context: chat.context })}
                    {...(chat.limits === undefined ? {} : { limits: chat.limits })}
                    {...(current?.engine === undefined ? {} : { engine: current.engine })}
                  />
                  {props.composerTools}
                </>
              }
              {...(current === undefined
                ? {}
                : {
                    options: (
                      <ManagerOptions
                        pre={pre}
                        engine={{ shown: current.engine ?? "agent" }}
                        models={(chat.capabilities ?? current.capabilities).setModel ? models : []}
                        {...(model === undefined ? {} : { model })}
                        onModel={(model) => {
                          setPicked(model);
                          void act(() =>
                            ops.setModel(model).catch((error: unknown) => {
                              setPicked(undefined);
                              throw error;
                            }),
                          );
                        }}
                        efforts={
                          ops.setEffort !== undefined &&
                          (chat.capabilities ?? current.capabilities).setEffort === true
                            ? (modelOf({ models }, model)?.efforts ?? [])
                            : []
                        }
                        {...(effort === undefined ? {} : { effort })}
                        onEffort={(effort) => {
                          if (ops.setEffort === undefined) return;
                          setPickedEffort(effort);
                          void act(() =>
                            (ops.setEffort?.(effort) ?? Promise.resolve()).catch(
                              (error: unknown) => {
                                setPickedEffort(undefined);
                                throw error;
                              },
                            ),
                          );
                        }}
                        disabled={busy}
                        when="from the next turn"
                      />
                    ),
                  })}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
