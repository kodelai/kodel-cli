/**
 * The web UI's chat with the agent of a run (TASK-FHXB, D-9): the stream of its latest session of `worker: sdk`, an
 * interrupt and a message. It acts on the session's holder through the session adapter, as `kodel agent` does, and
 * decides nothing: a message is text for the agent, never a decision about the run (principle 6).
 *
 * What leaves here was released by the holder (completed text redacted whole, streamed text cut only where no secret
 * can be split, native events only of the kinds the engine's adapter calls whole); every string is redacted once more
 * with the project's rules before it goes to the page.
 */
import {
  type SdkCapabilities,
  type SessionAdapter,
  SessionError,
  type SessionEvent,
  sdkCapabilities,
} from "@kodel-ai/pipeline-core";
import type { WorkerStatus } from "../worker-launcher";

/** The longest message a page may send the agent, in characters. */
export const AGENT_TEXT_LIMIT = 16_000;

/** The agent of a run as the page sees it: its latest session, driven over the engine's own protocol. */
export interface AgentView {
  /** The session record (`kw-<run>` or `kw-<run>-d<seq>`): the first half of the stream's cursor. */
  id: string;
  name: string;
  mode: "sdk";
  engine?: string;
  /** `running` while its holder lives; any other state shows the feed it kept. */
  state: WorkerStatus["state"];
  capabilities: SdkCapabilities;
}

/** Where a page's stream left off: `<session>:<seq>`. */
export interface AgentCursor {
  session: string;
  seq: number;
}

/** One stream of the agent's events; it ends when the holder closes it, or at once for a session that is over. */
export interface AgentStream {
  agent: AgentView;
  onEvent(listener: (event: SessionEvent) => void): void;
  onEnd(listener: () => void): void;
  close(): void;
}

export type AgentAct = { ok: true } | { ok: false; reason: string };

export interface AgentLink {
  /** The launcher's reading of the records (`WorkerLauncher.statuses`): the latest record of a run. */
  statuses(runIds: readonly string[]): Promise<Map<string, WorkerStatus>>;
  adapter: Pick<SessionAdapter, "subscribe" | "interrupt" | "send" | "feed">;
  /** The project's redaction (its own rules included). */
  redact: (text: string) => string;
}

/** `<session>:<seq>`, as the stream's `id:` lines carry it; anything else is no cursor. */
export function parseCursor(text: string | null | undefined): AgentCursor | undefined {
  if (text === null || text === undefined) return undefined;
  const at = text.lastIndexOf(":");
  if (at <= 0) return undefined;
  const session = text.slice(0, at);
  const seq = Number(text.slice(at + 1));
  if (!Number.isSafeInteger(seq) || seq < 0 || session.length > 200) return undefined;
  return { session, seq };
}

/** Every string of a value, redacted; keys and other values as they are. */
function redactDeep(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactDeep(v, redact)] as const),
    );
  }
  return value;
}

const capabilitiesOf = (events: readonly SessionEvent[]): SdkCapabilities | undefined => {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === "session.started") return e.capabilities;
  }
  return undefined;
};

/** Whether an error of the adapter means only that the session does not run (any more). */
const notRunning = (error: unknown): boolean =>
  error instanceof SessionError &&
  (error.code === "NOT_RUNNING" || error.code === "NOT_FOUND" || error.code === "NOT_ATTACHABLE");

export interface WebAgent {
  agentSession(runId: string): Promise<AgentView | undefined>;
  agentEvents(
    runId: string,
    opts: { from?: AgentCursor; native: boolean },
  ): Promise<AgentStream | undefined>;
  agentInterrupt(runId: string): Promise<AgentAct>;
  agentSend(runId: string, text: string): Promise<AgentAct>;
}

export function webAgent(link: AgentLink): WebAgent {
  const latest = async (runId: string): Promise<WorkerStatus | undefined> => {
    const found = (await link.statuses([runId])).get(runId);
    return found?.mode === "sdk" ? found : undefined;
  };

  /** What the feed kept; nothing for a feed that cannot be read (the page shows an empty chat). */
  const feedOf = async (id: string, from = 0): Promise<SessionEvent[]> => {
    if (link.adapter.feed === undefined) return [];
    try {
      return await link.adapter.feed(id, from);
    } catch {
      return [];
    }
  };

  const viewOf = (s: WorkerStatus, capabilities: SdkCapabilities | undefined): AgentView => ({
    id: s.id,
    name: s.name,
    mode: "sdk",
    ...(s.engine === undefined ? {} : { engine: s.engine }),
    state: s.state,
    // A session that names none shows no control: what is not declared is off.
    capabilities: capabilities ?? sdkCapabilities(),
  });

  const clean = (event: SessionEvent): SessionEvent =>
    redactDeep(event, link.redact) as SessionEvent;

  const act = async (runId: string, what: (id: string) => Promise<unknown>): Promise<AgentAct> => {
    const s = await latest(runId);
    if (s === undefined) {
      return { ok: false, reason: `run ${runId} has no agent driven over its engine's protocol` };
    }
    if (s.state !== "running") return { ok: false, reason: `${s.name} is ${s.label}` };
    try {
      await what(s.id);
      return { ok: true };
    } catch (error) {
      if (notRunning(error)) return { ok: false, reason: `${s.name} is not running` };
      throw error;
    }
  };

  return {
    async agentSession(runId) {
      const s = await latest(runId);
      if (s === undefined) return undefined;
      return viewOf(s, capabilitiesOf(await feedOf(s.id)));
    },

    async agentEvents(runId, opts) {
      const s = await latest(runId);
      if (s === undefined) return undefined;
      // A cursor of another session (an older record, another run) starts the feed from its beginning.
      const from = opts.from?.session === s.id ? opts.from.seq : 0;
      const keep = (e: SessionEvent) => opts.native || e.type !== "native";
      if (s.state === "running" && link.adapter.subscribe !== undefined) {
        try {
          const sub = await link.adapter.subscribe(s.id, {
            from,
            ...(opts.native ? { native: true } : {}),
          });
          return {
            agent: viewOf(s, sub.welcome.capabilities),
            onEvent: (listener) => sub.onEvent((e) => keep(e) && listener(clean(e))),
            onEnd: (listener) => sub.onEnd(() => listener()),
            close: () => sub.close(),
          };
        } catch (error) {
          if (!notRunning(error)) throw error;
          // The holder is gone since the records were read: what its feed kept, as for a session that is over.
        }
      }
      const all = await feedOf(s.id);
      const events = all.filter((e) => e.seq > from);
      let closed = false;
      const listeners: ((event: SessionEvent) => void)[] = [];
      const enders: (() => void)[] = [];
      // Once the caller has taken its listeners: every kept event, then the end.
      setTimeout(() => {
        if (closed) return;
        for (const e of events) if (keep(e)) for (const l of listeners) l(clean(e));
        for (const end of enders) end();
      }, 0);
      return {
        agent: viewOf(s, capabilitiesOf(all)),
        onEvent: (listener) => void listeners.push(listener),
        onEnd: (listener) => void enders.push(listener),
        close() {
          closed = true;
        },
      };
    },

    agentInterrupt: (runId) =>
      act(runId, async (id) => {
        if (link.adapter.interrupt === undefined) {
          throw new SessionError("NOT_RUNNING", "this build cannot interrupt the agent");
        }
        await link.adapter.interrupt(id);
      }),

    agentSend: (runId, text) =>
      act(runId, async (id) => {
        if (link.adapter.send === undefined) {
          throw new SessionError("NOT_RUNNING", "this build cannot send to the agent");
        }
        await link.adapter.send(id, text);
      }),
  };
}
