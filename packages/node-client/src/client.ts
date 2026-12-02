/**
 * The calls of a screen to one node: JSON in and out, and the node's event streams. A client is made with the
 * node's address and the way in: the cookie of a paired device that the page's own origin carries (the web UI a
 * node serves), or a device token sent as `Authorization: Bearer` (a client the node does not serve, such as the
 * desktop app). The client keeps no state of its own besides the open streams it was asked for and the
 * project the screen has open (`setProject`): a node serves every registered project (TASK-JEGN), and every call
 * but the node's own is about that one.
 */

import type {
  ActionAnswer,
  AgentView,
  AskRef,
  AskThread,
  CancelAnswer,
  CardSlot,
  CheckResult,
  Comment,
  DecisionOutcome,
  DecisionRef,
  GateDetail,
  InboxView,
  Me,
  NewTaskInput,
  ProjectView,
  Session,
  StartResultView,
  StartWorkerAnswer,
  StartWorkerBody,
  StopResultView,
  TasksLoad,
  WebDiff,
  WorkerEngine,
  WorkerView,
} from "./contract";
import { type EventHandlers, type EventStream, fetchEvents } from "./events";

/** How a client proves the device to the node. */
export type NodeAuth =
  /** The browser sends the device's cookie itself: only for a page served by the node, on its own origin. */
  | { kind: "cookie" }
  /** A device token (`kodel web token add`), sent with every call and every stream. */
  | { kind: "bearer"; token: string };

/** The browser's `EventSource`, or a stand-in with the same surface (tests). */
export type EventSourceLike = new (
  url: string,
) => {
  addEventListener(type: string, listener: (e: Event) => void): void;
  close(): void;
};

/** The part of `fetch` the client uses: a stand-in only needs this much. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface NodeClientOptions {
  /** The node's origin, e.g. `http://127.0.0.1:4317`; a trailing slash is dropped. */
  baseUrl: string;
  auth: NodeAuth;
  /** Defaults to the global `fetch`. */
  fetch?: Fetch;
  /** Defaults to the global `EventSource`; used only with the cookie. */
  EventSource?: EventSourceLike;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type { EventHandlers, EventStream };

/** The address without its trailing slashes; a loop, not a regular expression, so a long run of them is cheap. */
function trimSlashes(address: string): string {
  let end = address.length;
  while (end > 0 && address[end - 1] === "/") end--;
  return address.slice(0, end);
}

export function createNodeClient(options: NodeClientOptions) {
  const base = trimSlashes(options.baseUrl);
  const { auth } = options;
  const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const url = (path: string) => `${base}${path}`;
  /** The project the screen has open; set before the first call about one. */
  let current = "";
  /** The API of the open project, of one of its runs and of its tasks: URLs, not places on disk. */
  const projectApi = () => `/v1/projects/${encodeURIComponent(current)}`;
  const run = (id: string) => `${projectApi()}/runs/${encodeURIComponent(id)}`;
  const workersApi = () => `${projectApi()}/workers`;
  const worker = (wid: string) => `${workersApi()}/${encodeURIComponent(wid)}`;
  const tasksApi = () => `${projectApi()}/tasks`;
  const task = (key: string) => `${tasksApi()}/${encodeURIComponent(key)}`;
  const authHeaders = (): Record<string, string> =>
    auth.kind === "bearer" ? { authorization: `Bearer ${auth.token}` } : {};

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await doFetch(url(path), {
      method,
      // The cookie goes along only to the page's own origin; a token needs no cookie at all.
      credentials: auth.kind === "cookie" ? "same-origin" : "omit",
      headers: {
        ...authHeaders(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let data: { ok?: boolean; code?: string; message?: string } & Record<string, unknown>;
    try {
      data = (await res.json()) as typeof data;
    } catch {
      throw new ApiError(res.status, "bad_answer", `The server answered ${res.status}.`);
    }
    if (!res.ok || data.ok === false) {
      throw new ApiError(res.status, data.code ?? "failed", data.message ?? `Error ${res.status}`);
    }
    return data as T;
  }

  /**
   * A stream of server-sent events. With the cookie it is the browser's own `EventSource`, which cannot send a
   * header; with a token it is read over `fetch`, and reconnects the way an `EventSource` does.
   */
  function events(path: string, handlers: EventHandlers): EventStream {
    if (auth.kind === "bearer") {
      return fetchEvents(doFetch, url(path), authHeaders(), handlers);
    }
    const Source = options.EventSource ?? globalThis.EventSource;
    const source = new Source(url(path));
    if (handlers.open) source.addEventListener("open", handlers.open);
    const onError = handlers.error;
    if (onError) source.addEventListener("error", () => onError());
    for (const [name, listener] of Object.entries(handlers.events)) {
      source.addEventListener(name, (e) => listener((e as MessageEvent<string>).data));
    }
    return { close: () => source.close() };
  }

  return {
    baseUrl: base,
    auth: auth.kind,
    /** Whether this client can open a stream here at all (a cookie client needs the browser's `EventSource`). */
    canStream:
      auth.kind === "bearer" || (options.EventSource ?? globalThis.EventSource) !== undefined,
    events,
    /** Opens a project: the calls below but the node's own are about it from now on. */
    setProject: (id: string) => {
      current = id;
    },
    project: () => current,
    /** The node's registered projects, with what each is doing. */
    projects: () =>
      call<{ projects: ProjectView[] }>("GET", "/v1/projects").then((r) => r.projects),
    /** What waits for the person across every project. */
    inbox: () => call<{ entries: InboxView[] }>("GET", "/v1/inbox").then((r) => r.entries),
    /** The node's event stream: `runs` of every project, and `node` when the projects change. */
    nodeEvents: (handlers: EventHandlers) => events("/v1/events", handlers),
    me: () => call<Me & { ok: true }>("GET", `${projectApi()}/me`),
    pair: (code: string, name: string) => call<{ ok: true }>("POST", "/v1/pair", { code, name }),
    sessions: () => call<{ sessions: Session[]; proposals: number }>("GET", `${projectApi()}/runs`),
    detail: (id: string, pick?: DecisionRef) => {
      const q = pick ? `?kind=${pick.kind}&node=${encodeURIComponent(pick.node)}` : "";
      return call<{ detail: GateDetail }>("GET", `${run(id)}${q}`).then((r) => r.detail);
    },
    diff: (id: string, path: string) =>
      call<{ diff: WebDiff }>("GET", `${run(id)}/diff?path=${encodeURIComponent(path)}`).then(
        (r) => r.diff,
      ),
    addComment: (id: string, node: string, attempt: number, c: Comment) =>
      call<{ ok: true }>("POST", `${run(id)}/comments`, { node, attempt, ...c }),
    deleteComment: (id: string, node: string, attempt: number, index: number) =>
      call<{ ok: true }>("DELETE", `${run(id)}/comments`, { node, attempt, index }),
    check: (
      id: string,
      ref: DecisionRef,
      decision: "approve" | "reject" | "resume",
      reason?: string,
    ) =>
      call<{ flow: number; result: CheckResult }>("POST", `${run(id)}/decisions/check`, {
        ref,
        decision,
        ...(reason === undefined ? {} : { reason }),
      }),
    tasks: () => call<{ tasks: TasksLoad }>("GET", tasksApi()).then((r) => r.tasks),
    task: (key: string) => call<{ task: CardSlot }>("GET", task(key)).then((r) => r.task),
    commentTask: (key: string, text: string) =>
      call<{ ok: true }>("POST", `${task(key)}/comments`, { text }),
    createTask: (input: NewTaskInput) =>
      call<{ key: string }>("POST", tasksApi(), input).then((r) => r.key),
    askThread: (id: string) =>
      call<{ thread: AskThread }>("GET", `${run(id)}/ask`).then((r) => r.thread),
    ask: (id: string, question: string, refs: AskRef[] = []) =>
      call<{ thread: AskThread }>("POST", `${run(id)}/ask`, { question, refs }).then(
        (r) => r.thread,
      ),
    checkCancel: (id: string, reason: string) =>
      call<{ flow: number; task: string | null }>("POST", `${run(id)}/cancel/check`, { reason }),
    cancel: (id: string, flow: number) =>
      call<{ answer: CancelAnswer }>("POST", `${run(id)}/cancel/decide`, { flow }).then(
        (r) => r.answer,
      ),
    startTask: (key: string, body: { pipeline?: string; engine?: string; flow?: number }) =>
      call<ActionAnswer<StartResultView>>("POST", `${task(key)}/start`, body),
    stopAgent: (id: string, flow?: number) =>
      call<ActionAnswer<StopResultView>>(
        "POST",
        `${run(id)}/agent/stop`,
        flow === undefined ? {} : { flow },
      ),
    /** The run's agent of `worker: sdk`; `no_agent` (404) when it has none. */
    agentSession: (id: string) =>
      call<{ agentSession: AgentView }>("GET", `${run(id)}/agent`).then((r) => r.agentSession),
    /**
     * The agent's events: `agent` (the view, as it changes), unnamed messages (one `SessionEvent` each) and `end`
     * when a session that is over has sent what it kept.
     */
    agentEvents: (id: string, handlers: EventHandlers, native = false) =>
      events(`${run(id)}/agent/events${native ? "?native=1" : ""}`, handlers),
    agentInterrupt: (id: string) => call<{ ok: true }>("POST", `${run(id)}/agent/interrupt`, {}),
    agentSend: (id: string, text: string) =>
      call<{ ok: true }>("POST", `${run(id)}/agent/send`, { text }),
    /** The sessions started by hand: the live ones and the last twenty that ended. */
    workers: () => call<{ workers: WorkerView[] }>("GET", workersApi()).then((r) => r.workers),
    worker: (wid: string) => call<{ worker: WorkerView }>("GET", worker(wid)).then((r) => r.worker),
    /** The engines a session can be started with (`worker: sdk` in the working copy), and which of them ask first. */
    workerEngines: () =>
      call<{ engines: WorkerEngine[] }>("GET", `${projectApi()}/engines`).then((r) => r.engines),
    /**
     * Starts a session. The answer is the session, or `step: "confirm"` with the settings to be confirmed: ask again
     * with the same body and the `flow` it gave.
     */
    startWorker: (body: StartWorkerBody) =>
      call<{ ok: true } & StartWorkerAnswer>("POST", workersApi(), body),
    /** The session's events: `agent` (its view), unnamed messages (one `SessionEvent` each) and `end`. */
    workerEvents: (wid: string, handlers: EventHandlers, native = false) =>
      events(`${worker(wid)}/events${native ? "?native=1" : ""}`, handlers),
    workerSend: (wid: string, text: string) =>
      call<{ ok: true }>("POST", `${worker(wid)}/send`, { text }),
    workerInterrupt: (wid: string) => call<{ ok: true }>("POST", `${worker(wid)}/interrupt`, {}),
    workerStop: (wid: string) => call<{ ok: true }>("POST", `${worker(wid)}/stop`, {}),
    decide: (id: string, flow: number) =>
      call<{ outcome: DecisionOutcome }>("POST", `${run(id)}/decisions`, { flow }).then(
        (r) => r.outcome,
      ),
  };
}

export type NodeClient = ReturnType<typeof createNodeClient>;
