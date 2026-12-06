/**
 * The shell's view of the node's event stream, without a stream of its own. `App` opens the node's stream through
 * its client; the shell gives it a client whose `nodeEvents` also hands every event to the shell. One stream, not
 * two: each holds a connection to the node's socket and a share of the window's streams in the Rust shell (when the
 * webview read the node itself, WebKitGTK's two connections per host made a second stream block every call).
 */
import {
  type EventHandlers,
  type NodeClient,
  type Session,
  waitsForPerson,
} from "@kodel-ai/node-client";

export interface NodeWatch {
  /** How many runs of `project` wait for a person (`waitsForPerson`), on each `runs` event. */
  waiting(project: string, count: number): void;
  /** The runs of `project` as each `runs` event gives them (what is new is told to the person: `notes.ts`). */
  runs?(project: string, sessions: Session[]): void;
  /** The node's projects changed (`node`), or its stream failed: the shell checks the node again. */
  changed(): void;
}

const sessionsOf = (sessions: unknown): Session[] =>
  Array.isArray(sessions)
    ? (sessions as unknown[]).filter((s): s is Session => typeof s === "object" && s !== null)
    : [];

/** The events of the stream as `watch` takes them, then as the screens' own handlers do. */
export function teeHandlers(handlers: EventHandlers, watch: NodeWatch): EventHandlers {
  const events = { ...handlers.events };
  const runs = events.runs;
  events.runs = (raw) => {
    try {
      const data = JSON.parse(raw) as { project?: unknown; sessions?: unknown };
      if (typeof data.project === "string") {
        const sessions = sessionsOf(data.sessions);
        watch.waiting(data.project, sessions.filter(waitsForPerson).length);
        watch.runs?.(data.project, sessions);
      }
    } catch {
      // Not ours to judge: the screens' handler gets the event as it came.
    }
    runs?.(raw);
  };
  const node = events.node;
  events.node = (raw) => {
    watch.changed();
    node?.(raw);
  };
  return {
    ...handlers,
    events,
    error: () => {
      watch.changed();
      handlers.error?.();
    },
  };
}

/** `client`, with the node's stream also watched by the shell. */
export function watchedClient(client: NodeClient, watch: NodeWatch): NodeClient {
  return { ...client, nodeEvents: (handlers) => client.nodeEvents(teeHandlers(handlers, watch)) };
}
