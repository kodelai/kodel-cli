import type { FeedAction, FeedTurn } from "./feed";

/**
 * How long the live stream is gathered before it is applied. A stream sends an event per tool call and a delta per
 * piece of an answer, dozens a second, and each dispatch rebuilt and redrew the whole feed: gathered for a short
 * window they arrive as one batch, one pass of the reducer and one render per frame.
 */
export const FEED_BATCH_MS = 40;

/** Joins neighbouring actions of one kind: events into one list, deltas of one answer into one text. */
export function coalesceFeedActions(actions: FeedAction[]): FeedAction[] {
  const out: FeedAction[] = [];
  for (const a of actions) {
    const last = out[out.length - 1];
    if (a.type === "events" && last?.type === "events") {
      out[out.length - 1] = { type: "events", events: [...last.events, ...a.events] };
    } else if (a.type === "delta" && last?.type === "delta" && last.messageId === a.messageId) {
      out[out.length - 1] = { ...last, text: last.text + a.text };
    } else out.push(a);
  }
  return out;
}

export interface FeedBatcher {
  push: (a: FeedAction) => void;
  /** Delivers what was gathered now, in order. */
  flush: () => void;
  /** Drops the timer and what was not delivered: the screen left the session. */
  dispose: () => void;
}

export function createFeedBatcher(
  dispatch: (a: FeedAction) => void,
  delayMs: number = FEED_BATCH_MS,
): FeedBatcher {
  let queue: FeedAction[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (queue.length === 0) return;
    const batch = coalesceFeedActions(queue);
    queue = [];
    for (const a of batch) dispatch(a);
  };
  return {
    push(a) {
      queue.push(a);
      if (!timer) timer = setTimeout(flush, delayMs);
    },
    flush,
    dispose() {
      if (timer) clearTimeout(timer);
      timer = null;
      queue = [];
    },
  };
}

/** The same turns? A poll that answers a new list of the same turns must not break the view's cache. */
export function sameTurns(a: readonly FeedTurn[], b: readonly FeedTurn[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    return (
      !!y &&
      x.id === y.id &&
      x.status === y.status &&
      x.turn_index === y.turn_index &&
      x.prompt === y.prompt &&
      x.started_at === y.started_at &&
      x.sent_at === y.sent_at &&
      x.error_message === y.error_message
    );
  });
}
