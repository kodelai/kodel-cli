/**
 * The window's `fetch` to a node: every call goes through the Rust shell, which sends it over this machine's unix
 * socket, or to a remote node with the app's credential there (`src-tauri/src/node/`). The webview never opens a
 * connection itself (its CSP allows only IPC), and nothing of a device goes along from here: the socket is the way
 * in (TASK-E63M), and a remote node's credential is added by Rust, which never hands it to the window.
 *
 * `@kodel-ai/node-client` is given this `fetch` with `NODE_ORIGIN` as its address. A call asking for
 * `text/event-stream` is opened as a stream (`node_stream_open`) and its body is fed from the channel as it comes;
 * `fetchEvents` reads it like any `fetch` body and keeps `Last-Event-ID` and the reconnect, so this file holds no
 * event logic of its own. Any other call is read whole (`node_fetch`).
 */
import { type Fetch, WAIT_HEADER } from "@kodel-ai/node-client";
import { Channel } from "@tauri-apps/api/core";
import {
  type CommandError,
  type HeaderPair,
  isCommandError,
  LOCAL_NODE,
  type NodeStreamMessage,
  nodeFetch,
  nodeStreamClose,
  nodeStreamOpen,
} from "../bridge.ts";

/** The address the client is given: a name, never connected to; only the path and query of a call are used. */
export const NODE_ORIGIN = "http://kodel.node";

/** A call that did not reach the node, with the shell's code (`NODE_UNREACHABLE`, `NODE_TIMEOUT`, ...). */
export class NodeTransportError extends TypeError {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "NodeTransportError";
  }
}

const asTransportError = (e: unknown): NodeTransportError => {
  const error: CommandError = isCommandError(e) ? e : { code: "BRIDGE_ERROR", message: String(e) };
  return new NodeTransportError(error.code, error.message);
};

const abortError = () => new DOMException("The call was aborted.", "AbortError");

/** `promise`, or an `AbortError` as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Statuses whose answer has no body, which `new Response` refuses one for. */
const NO_BODY = new Set([101, 103, 204, 205, 304]);

export interface Bridge {
  nodeFetch: typeof nodeFetch;
  nodeStreamOpen: typeof nodeStreamOpen;
  nodeStreamClose: typeof nodeStreamClose;
}

const BRIDGE: Bridge = { nodeFetch, nodeStreamOpen, nodeStreamClose };

/** A `fetch` to the node `node` (`local`, or absent, for this machine's; else a remote node's id). */
export function ipcFetch(bridge: Bridge = BRIDGE, node?: string): Fetch {
  const target = node === undefined || node === LOCAL_NODE ? undefined : node;
  return async (input, init = {}) => {
    const url = new URL(input);
    if (url.origin !== NODE_ORIGIN) {
      throw new NodeTransportError(
        "NODE_PATH_REFUSED",
        `not an address of the node: ${url.origin}`,
      );
    }
    const path = `${url.pathname}${url.search}`;
    const method = (init.method ?? "GET").toUpperCase();
    const given = new Headers(init.headers);
    const wait = Number(given.get(WAIT_HEADER) ?? "");
    given.delete(WAIT_HEADER);
    const headers: HeaderPair[] = [...given.entries()];
    if (init.signal?.aborted) throw abortError();
    if ((given.get("accept") ?? "").includes("text/event-stream")) {
      return openStream(bridge, path, headers, init.signal, target);
    }
    let body: string | undefined;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body !== "string") {
        throw new NodeTransportError("NODE_REQUEST_INVALID", "only a text body goes to the node");
      }
      body = init.body;
    }
    const answer = await untilAborted(
      bridge
        .nodeFetch({
          ...(target === undefined ? {} : { node: target }),
          method,
          path,
          headers,
          ...(body === undefined ? {} : { body }),
          ...(Number.isInteger(wait) && wait > 0 ? { timeoutMs: wait } : {}),
        })
        .catch((e: unknown) => {
          throw asTransportError(e);
        }),
      init.signal,
    );
    return new Response(NO_BODY.has(answer.status) ? null : answer.body, {
      status: answer.status,
      headers: answer.headers,
    });
  };
}

async function openStream(
  bridge: Bridge,
  path: string,
  headers: HeaderPair[],
  signal: AbortSignal | null | undefined,
  node: string | undefined,
): Promise<Response> {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  /** No more of the body is taken: it ended, broke off, or the reader is gone. */
  let finished = false;
  /** The reader gave up on it: the shell is told to close it once its id is known. */
  let dropped = false;
  let id: number | undefined;
  const pending: NodeStreamMessage[] = [];

  const close = () => {
    if (id !== undefined) void bridge.nodeStreamClose(id).catch(() => undefined);
  };
  const deliver = (message: NodeStreamMessage) => {
    if (finished || !controller) return;
    if (message.kind === "chunk") {
      controller.enqueue(encoder.encode(message.text));
    } else if (message.kind === "end") {
      finished = true;
      controller.close();
    } else {
      finished = true;
      controller.error(new NodeTransportError(message.code, message.message));
    }
  };
  const drop = (reason: unknown) => {
    dropped = true;
    close();
    if (!finished) {
      finished = true;
      controller?.error(reason);
    }
  };

  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      for (const message of pending.splice(0)) deliver(message);
    },
    cancel() {
      finished = true;
      dropped = true;
      close();
    },
  });
  // Messages may come before the answer of `open`; they wait in the stream's queue for the reader.
  const channel = new Channel<NodeStreamMessage>((message) => {
    if (controller) deliver(message);
    else pending.push(message);
  });

  const opening = (
    node === undefined
      ? bridge.nodeStreamOpen(path, headers, channel)
      : bridge.nodeStreamOpen(path, headers, channel, node)
  ).then(
    (answer) => {
      id = answer.id;
      if (dropped) close();
      return answer;
    },
    (e: unknown) => {
      throw asTransportError(e);
    },
  );
  const onAbort = () => drop(abortError());
  signal?.addEventListener("abort", onAbort, { once: true });
  let answer: Awaited<typeof opening>;
  try {
    answer = await untilAborted(opening, signal);
  } catch (e) {
    signal?.removeEventListener("abort", onAbort);
    dropped = true;
    throw e;
  }
  return new Response(NO_BODY.has(answer.status) ? null : body, {
    status: answer.status,
    headers: answer.headers,
  });
}
