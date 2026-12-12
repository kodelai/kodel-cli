/**
 * What the chat panel of a run shows of its agent of `worker: sdk`, without the page: which controls it offers
 * (only what the engine declared, AC-7) and the lines the stream of events makes.
 */

import type { AgentView } from "@kodel-ai/node-client";
import type { Effort, ModelChoice, SdkCapabilities, SessionEvent } from "@kodel-ai/pipeline-core";

export interface ChatControls {
  /** The "Interrupt" button: the engine can end a turn, and the page may write. */
  interrupt: boolean;
  /** The box to send a message in: the page may write, and the session runs. */
  send: boolean;
  /** A message sent during a turn waits for its end (the engine cannot take it into the turn that runs). */
  queued: boolean;
  /** The engine reports how much of its usage windows is used. */
  limits: boolean;
}

/** Only what the engine declared `true`: a capability it lacks has no button at all. */
export function chatControls(
  agent: Pick<AgentView, "state" | "capabilities">,
  canChat: boolean,
): ChatControls {
  const live = canChat && agent.state === "running";
  const c = agent.capabilities;
  return {
    interrupt: live && c.interrupt === true,
    send: live,
    queued: c.steer !== true,
    limits: c.usageLimits === true,
  };
}

export interface TextLine {
  /** The event it came from; a streamed message keeps the key of its turn. */
  key: string;
  kind: "message" | "person" | "tool" | "turn" | "denied" | "error" | "note";
  text: string;
  ok?: boolean;
  /** A tool line: the turn and the tool's name, so the card a `show_*` call drew takes its place. */
  call?: { turn: number; name: string };
}

/**
 * A card a manager showed (`ui.show`, `docs/plans/agent_cards.md`), as the holder kept it. Not checked here: the window
 * checks it again before it draws anything (`cards.tsx`).
 */
export interface CardLine {
  key: string;
  /** The id of the `ui.show` event: a decision made from the card names it (`via`), so its manager is told. */
  id: string;
  kind: "card";
  tool: string;
  uri: string;
  args: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  /** When the server took the snapshot (milliseconds). */
  at: number;
  /** What a screen that draws no cards says of it. */
  text: string;
  ok?: never;
}

export type ChatLine = TextLine | CardLine;

export interface ChatState {
  lines: ChatLine[];
  /** The text the agent writes now, as the holder released it; replaced by the message when it is complete. */
  live?: { turn: number; text: string };
  working: boolean;
  limits?: { name: string; used: number; resets_at?: number }[];
  /** How full the context of the session is after its last turn, as the engine said it. */
  context?: { used: number; window?: number };
  /** The models the engine offers to switch to, as its latest session said them. */
  models?: ModelChoice[];
  /** The model of the next turns: a person's choice, else the one the session started with. */
  model?: string;
  /** The effort of the next turns, as the model. */
  effort?: Effort;
  /**
   * What the latest session can do, as it said when it started: the view the start answered with was read before the
   * engine was up and says nothing yet.
   */
  capabilities?: SdkCapabilities;
}

export const EMPTY_CHAT: ChatState = { lines: [], working: false };

/** The most lines a panel keeps; older ones scroll away. */
const MAX_LINES = 500;

const short = (text: string, max = 300) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** Whether a tool's name, as the engine gives it (`mcp__kodel__show_gate`), is the card tool `tool`. */
const isCallOf = (name: string, tool: string): boolean =>
  name === tool || name.endsWith(`__${tool}`) || name.endsWith(`.${tool}`);

/** The state after one event of the stream; an event the page does not know changes nothing. */
export function chatReduce(state: ChatState, e: SessionEvent): ChatState {
  const add = (line: ChatLine, rest: Partial<ChatState> = {}): ChatState => ({
    ...state,
    ...rest,
    lines: [...state.lines, line].slice(-MAX_LINES),
  });
  const key = String(e.seq);
  switch (e.type) {
    case "session.started":
      return {
        ...state,
        ...(e.models === undefined ? {} : { models: e.models }),
        ...(e.model === undefined ? {} : { model: e.model }),
        ...(e.effort === undefined ? {} : { effort: e.effort }),
        capabilities: e.capabilities,
      };
    case "session.model":
      return { ...state, model: e.model };
    case "session.effort":
      return { ...state, effort: e.effort };
    case "session.status":
      return { ...state, working: e.status === "working" };
    case "turn.started":
      return add(
        {
          key,
          kind: "turn",
          text:
            e.origin === "person"
              ? "A message from a person"
              : e.origin === "wake"
                ? "Told of a decision"
                : e.origin === "engine"
                  ? "Went on after its background work"
                  : "Started",
        },
        { working: true },
      );
    case "message.person":
      // What the person sent, as the holder redacted it: plain text, never read as markdown.
      return add({
        key,
        kind: "person",
        text: `${e.text}${e.truncated ? "\n\n[the message was cut]" : ""}`,
      });
    case "message.kodel":
      // Kodel's words to the agent (what the person did through a card): a quiet line of kodel's, never the person's.
      return add({
        key,
        kind: "note",
        text: `${e.text}${e.truncated ? "\n\n[the message was cut]" : ""}`,
      });
    case "message.delta": {
      const live = state.live?.turn === e.turn ? state.live.text : "";
      return { ...state, live: { turn: e.turn, text: live + e.text } };
    }
    case "message.completed": {
      const { live: _gone, ...rest } = state;
      return {
        ...rest,
        lines: [
          ...state.lines,
          {
            key,
            kind: "message" as const,
            text: `${e.text}${e.truncated ? "\n\n[the message was cut]" : ""}`,
          },
        ].slice(-MAX_LINES),
      };
    }
    case "tool.started":
      return add({
        key: `tool:${e.tool}`,
        kind: "tool",
        text: `${e.name}${e.summary ? `: ${short(e.summary)}` : ""}`,
        call: { turn: e.turn, name: e.name },
      });
    case "tool.completed":
      return {
        ...state,
        lines: state.lines.map((l) =>
          l.kind !== "card" && l.key === `tool:${e.tool}` ? { ...l, ok: e.ok } : l,
        ),
      };
    case "ui.show": {
      // The event names the card's tool, not the call: the call is the latest one of that tool in the turn.
      const callAt = state.lines.findLastIndex(
        (l) => l.kind === "tool" && l.call?.turn === e.turn && isCallOf(l.call.name, e.tool),
      );
      const card: CardLine = {
        key,
        id: e.id,
        kind: "card",
        tool: e.tool,
        uri: e.uri,
        args: e.args,
        snapshot: e.snapshot,
        at: e.at,
        text: `A card: ${e.uri}`,
      };
      if (callAt < 0) return add(card);
      const lines = [...state.lines];
      lines[callAt] = card;
      return { ...state, lines };
    }
    case "task.started":
      return add({
        key: `task:${e.task}`,
        kind: "note",
        text: `In the background: ${e.description ? short(e.description) : e.kind}`,
      });
    case "task.completed":
      return {
        ...state,
        lines: state.lines.map((l) =>
          l.kind !== "card" && l.key === `task:${e.task}`
            ? { ...l, ok: e.status === "completed" }
            : l,
        ),
      };
    case "permission.denied":
      return add({
        key,
        kind: "denied",
        text: `${e.name} refused by the ${e.by}${e.detail ? `: ${short(e.detail)}` : ""}`,
      });
    case "turn.completed": {
      const { live: _gone, ...rest } = state;
      const cost = e.cost ? ` · $${e.cost.usd.toFixed(2)}` : "";
      return {
        ...rest,
        working: false,
        ...(e.context === undefined ? {} : { context: e.context }),
        lines: [
          ...state.lines,
          { key, kind: "turn" as const, text: `Turn ${e.status}${cost}`, ok: e.status === "ok" },
        ].slice(-MAX_LINES),
      };
    }
    case "usage.limits":
      return {
        ...state,
        limits: e.windows.map((w) => ({
          name: w.name,
          used: w.used,
          ...(w.resets_at === undefined ? {} : { resets_at: w.resets_at }),
        })),
      };
    case "error":
      return add({ key, kind: "error", text: short(e.message, 1000) });
    case "log.truncated":
      return add({ key, kind: "note", text: `${e.dropped} earlier events were dropped` });
    default:
      return state;
  }
}
