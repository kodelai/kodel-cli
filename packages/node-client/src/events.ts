/**
 * Server-sent events read over `fetch`, for a client that has to send a header the browser's `EventSource`
 * cannot (a device token). It keeps to what an `EventSource` does where the screens rely on it: named events and
 * unnamed ones (`message`), `open` and `error`, a reconnect after the stream ends with the last event id, and no
 * reconnect after an answer that is not a stream (a revoked token is not asked again and again), save a proxy's
 * 502-504 while the node restarts.
 */

export interface EventHandlers {
  open?(): void;
  /** The stream failed or ended; it is tried again unless the node answered with something else than a stream. */
  error?(): void;
  /** Listeners by event name; `message` is the event without a name. */
  events: Record<string, (data: string) => void>;
}

export interface EventStream {
  close(): void;
}

/** What an `EventSource` waits before it reconnects, unless the stream says otherwise (`retry:`). */
export const DEFAULT_RETRY_MS = 3_000;
/** The shortest wait before a reconnect, whatever `retry:` says: a stream that ends at once is not asked again in a loop. */
export const MIN_RETRY_MS = 500;
/** The longest wait before a stream is asked again after the node's proxy said it is not there. */
export const MAX_RETRY_MS = 30_000;

export interface ParsedEvent {
  event: string;
  data: string;
  id?: string;
}

/**
 * Splits the text of a stream into events, by the rules of the `text/event-stream` format. Feed it chunks as they
 * come; it answers the events that are complete and keeps the rest.
 */
export class EventParser {
  private buffer = "";
  private started = false;
  private data: string[] = [];
  private event = "";
  private id: string | undefined;
  /** The `retry:` the stream asked for, if it did. */
  retry: number | undefined;
  /** The id of the last event, for `Last-Event-ID` on a reconnect. */
  lastId: string | undefined;

  push(chunk: string): ParsedEvent[] {
    this.buffer += chunk;
    // One byte-order mark at the very start of a stream is not part of it.
    if (!this.started && this.buffer.length > 0) {
      this.started = true;
      if (this.buffer.startsWith("\uFEFF")) this.buffer = this.buffer.slice(1);
    }
    const out: ParsedEvent[] = [];
    for (;;) {
      const nl = this.buffer.search(/\r\n|\r|\n/);
      if (nl === -1) break;
      // A lone `\r` at the end of a chunk may be the first half of `\r\n`: wait for the next chunk.
      if (this.buffer[nl] === "\r" && nl === this.buffer.length - 1) break;
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + (this.buffer.startsWith("\r\n", nl) ? 2 : 1));
      const done = this.line(line);
      if (done) out.push(done);
    }
    return out;
  }

  private line(line: string): ParsedEvent | undefined {
    if (line === "") {
      const id = this.id;
      if (id !== undefined) this.lastId = id;
      if (this.data.length === 0) {
        this.event = "";
        return undefined;
      }
      const done: ParsedEvent = {
        event: this.event === "" ? "message" : this.event,
        data: this.data.join("\n"),
        ...(id === undefined ? {} : { id }),
      };
      this.data = [];
      this.event = "";
      return done;
    }
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.data.push(value);
    else if (field === "event") this.event = value;
    else if (field === "id" && !value.includes("\0")) this.id = value;
    else if (field === "retry" && /^\d+$/.test(value)) this.retry = Number(value);
    return undefined;
  }
}

export function fetchEvents(
  doFetch: (input: string, init?: RequestInit) => Promise<Response>,
  url: string,
  headers: Record<string, string>,
  handlers: EventHandlers,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): EventStream {
  let closed = false;
  let abort: AbortController | undefined;
  let lastId: string | undefined;
  let retry = DEFAULT_RETRY_MS;
  /** The wait after a proxy's 502-504, doubled each time, until a stream opens again. */
  let backoff: number | undefined;

  // A listener's fault is the listener's: as with an `EventSource`, it does not end the stream. Only a name the
  // caller gave is looked up, never one of the object's inherited members.
  const dispatch = (e: ParsedEvent) => {
    const listener = Object.hasOwn(handlers.events, e.event) ? handlers.events[e.event] : undefined;
    try {
      listener?.(e.data);
    } catch (error) {
      console.error(error);
    }
  };

  const once = async (): Promise<"again" | "stop"> => {
    abort = new AbortController();
    const res = await doFetch(url, {
      method: "GET",
      credentials: "omit",
      headers: {
        ...headers,
        accept: "text/event-stream",
        ...(lastId === undefined ? {} : { "last-event-id": lastId }),
      },
      signal: abort.signal,
    });
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok || !type.startsWith("text/event-stream") || res.body === null) {
      await res.body?.cancel().catch(() => undefined);
      // A proxy in front of the node answers 502-504 while the node restarts: that is asked again, slower each time.
      if (res.status >= 502 && res.status <= 504) {
        backoff = Math.min((backoff ?? retry) * 2, MAX_RETRY_MS);
        return "again";
      }
      return "stop";
    }
    backoff = undefined;
    handlers.open?.();
    const parser = new EventParser();
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      for (const e of parser.push(text)) {
        if (closed) return "stop";
        dispatch(e);
      }
      if (parser.lastId !== undefined) lastId = parser.lastId;
      if (parser.retry !== undefined) retry = Math.max(parser.retry, MIN_RETRY_MS);
      if (done) return "again";
    }
  };

  void (async () => {
    while (!closed) {
      let next: "again" | "stop";
      try {
        next = await once();
      } catch {
        next = "again";
      }
      if (closed) return;
      handlers.error?.();
      if (next === "stop") return;
      await wait(backoff ?? retry);
    }
  })();

  return {
    close() {
      closed = true;
      abort?.abort();
    },
  };
}
