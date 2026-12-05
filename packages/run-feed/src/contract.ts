/**
 * What a source (a Kodel node, Kodel Server) serves for one run, so a client follows it with the model of this
 * package. A shape here is the contract: a change of it is a change of the API. The routes are in the README.
 */
import type { FeedAction, FeedEvent, FeedTurn } from "./feed";
import type { RunStartInfo } from "./run-detail";
import type { RunView } from "./run-view";

/**
 * An opaque position in a run's feed: the `id` of the last event a client has. A client keeps it and sends it back
 * (`?from=`, `Last-Event-ID`); it never reads it.
 */
export type RunFeedCursor = string;

/**
 * `GET /v1/projects/{project}/runs/{run}/feed`: the run as the rail shows it and its feed so far.
 *
 * `events` are ascending by `seq`, and `seq` is unique within the run's feed (across every session of the run), so
 * the reducer can drop repeats. `turns` are the messages of the run's sessions (a person's, and a step's instruction,
 * which `turn.start` of a step's turn points at). `truncated`: older events were dropped; `events` starts after them.
 */
export interface RunFeedAnswer {
  ok: true;
  run: RunView;
  /** What the "pipeline started" block shows; null before the run started. */
  start: RunStartInfo | null;
  events: FeedEvent[];
  turns: FeedTurn[];
  /** Where the stream goes on from; for an empty feed, its start. */
  cursor: RunFeedCursor;
  truncated?: boolean;
}

/**
 * The frames of `GET /v1/projects/{project}/runs/{run}/feed/events[?from=<cursor>]` (`text/event-stream`). The SSE
 * event name is `event`, its data is the JSON of `data`. Only `events` frames carry an `id:` (the new cursor):
 * deltas are not kept, and a client that reconnects reads the committed text instead.
 */
export type RunFeedStreamEvent =
  /** The run changed (a step started or closed, a gate waits or was decided). The whole view, not a patch. */
  | { event: "run"; data: RunView }
  /** New events of the feed, ascending by `seq`. */
  | { event: "events"; id: RunFeedCursor; data: { events: FeedEvent[] } }
  /** The turns changed (a message was sent, queued, started or closed). The whole list. */
  | { event: "turns"; data: { turns: FeedTurn[] } }
  /** A piece of an answer being written, by message id. */
  | { event: "delta"; data: { messageId: string; text: string } }
  /** The cursor is no longer known (the feed was cut, or it is of another feed): read the answer again. */
  | { event: "reset"; data: Record<string, never> }
  /** The run ended and its sessions stopped: nothing more will come. */
  | { event: "end"; data: { status: RunView["status"] } };

export type RunFeedStreamEventName = RunFeedStreamEvent["event"];

export const RUN_FEED_STREAM_EVENTS: readonly RunFeedStreamEventName[] = [
  "run",
  "events",
  "turns",
  "delta",
  "reset",
  "end",
];

/** The reducer's actions that start a feed from an answer: whatever was kept before is dropped. */
export function feedActionsOfAnswer(answer: Pick<RunFeedAnswer, "events">): FeedAction[] {
  return [{ type: "reset" }, { type: "events", events: answer.events }];
}

/**
 * The reducer's action for one stream frame, or null for a frame that is not about the events (`run`, `turns`,
 * `end`: the client keeps those beside the feed; `reset`: it reads the answer again).
 */
export function feedActionOf(frame: RunFeedStreamEvent): FeedAction | null {
  switch (frame.event) {
    case "events":
      return { type: "events", events: frame.data.events };
    case "delta":
      return { type: "delta", messageId: frame.data.messageId, text: frame.data.text };
    default:
      return null;
  }
}
