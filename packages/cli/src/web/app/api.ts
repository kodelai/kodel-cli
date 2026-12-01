/** The page's calls to its server: JSON in and out, the device's cookie goes along by itself. */

import type {
  CheckResult,
  Comment,
  DecisionOutcome,
  DecisionRef,
  GateDetail,
  Session,
} from "../../tui/session";
import type { CardSlot, NewTaskInput, TasksLoad } from "../../tui/tasks-load";
import type { AgentView } from "../agent";
import type { AskRef, AskThread } from "../ask";
import type { WebCancelOutcome, WebDiff } from "../handler";
import type { InboxView, ProjectView } from "./projects";

export interface Me {
  device: { id: string; name: string };
  project: string;
  source: "demo" | "project";
  canDecide: boolean;
  canComment: boolean;
  canAsk: boolean;
  canTasks: boolean;
  canCommentTask: boolean;
  canCreateTask: boolean;
  canCancel: boolean;
  canStartTask: boolean;
  canStopAgent: boolean;
  /** Messages to and interrupts of an agent of `worker: sdk`: off in the demo and where the server writes nothing. */
  canChat: boolean;
}

export type CancelAnswer = Extract<WebCancelOutcome, { ok: true }>;

/** What the server says about a start or a stop that was asked for; the words are the engine's. */
export interface WarningView {
  why: "full" | "blocked" | "conflict";
  reason: string;
}
export type ActionAnswer<R> =
  | {
      step: "confirm";
      flow: number;
      pipelines?: string[];
      /** The engines the person may choose the agent among, the default first; absent when there is one. */
      engines?: string[];
      warnings?: WarningView[];
      note?: string;
    }
  | { step: "done"; result: R };
export type StartResultView =
  | { status: "started"; run_id: string; agent: string; pipeline: string; forced?: string[] }
  | { status: "refused"; why: string; reason: string; hint?: string; retry?: true };
export type StopResultView =
  | { status: "stopped"; agent: string; run_id: string; note: string }
  | { status: "refused"; why: string; reason: string; retry?: true };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let data: { ok?: boolean; code?: string; message?: string } & Record<string, unknown>;
  try {
    data = await res.json();
  } catch {
    throw new ApiError(res.status, "bad_answer", `The server answered ${res.status}.`);
  }
  if (!res.ok || data.ok === false) {
    throw new ApiError(res.status, data.code ?? "failed", data.message ?? `Error ${res.status}`);
  }
  return data as T;
}

/** The project the page has open: every call below but the node's own is about it. */
let current = "";
export const setProject = (id: string) => {
  current = id;
};
export const currentProject = () => current;

/** The API of the open project, and of one of its runs; URLs, not places on disk. */
const PROJECT_API = () => `/v1/projects/${encodeURIComponent(current)}`;
const TASKS_API = () => `${PROJECT_API()}/tasks`;
const run = (id: string) => `${PROJECT_API()}/runs/${encodeURIComponent(id)}`;

/** The node's event stream: `runs` of every project, and `node` when the projects change. */
export const EVENTS_URL = "/v1/events";

export const api = {
  projects: () => call<{ projects: ProjectView[] }>("GET", "/v1/projects").then((r) => r.projects),
  inbox: () => call<{ entries: InboxView[] }>("GET", "/v1/inbox").then((r) => r.entries),
  me: () => call<Me & { ok: true }>("GET", `${PROJECT_API()}/me`),
  pair: (code: string, name: string) => call<{ ok: true }>("POST", "/v1/pair", { code, name }),
  sessions: () => call<{ sessions: Session[]; proposals: number }>("GET", `${PROJECT_API()}/runs`),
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
  tasks: () => call<{ tasks: TasksLoad }>("GET", TASKS_API()).then((r) => r.tasks),
  task: (key: string) =>
    call<{ task: CardSlot }>("GET", `${TASKS_API()}/${encodeURIComponent(key)}`).then(
      (r) => r.task,
    ),
  commentTask: (key: string, text: string) =>
    call<{ ok: true }>("POST", `${TASKS_API()}/${encodeURIComponent(key)}/comments`, { text }),
  createTask: (input: NewTaskInput) =>
    call<{ key: string }>("POST", TASKS_API(), input).then((r) => r.key),
  askThread: (id: string) =>
    call<{ thread: AskThread }>("GET", `${run(id)}/ask`).then((r) => r.thread),
  ask: (id: string, question: string, refs: AskRef[] = []) =>
    call<{ thread: AskThread }>("POST", `${run(id)}/ask`, { question, refs }).then((r) => r.thread),
  checkCancel: (id: string, reason: string) =>
    call<{ flow: number; task: string | null }>("POST", `${run(id)}/cancel/check`, { reason }),
  cancel: (id: string, flow: number) =>
    call<{ answer: CancelAnswer }>("POST", `${run(id)}/cancel/decide`, { flow }).then(
      (r) => r.answer,
    ),
  startTask: (key: string, body: { pipeline?: string; engine?: string; flow?: number }) =>
    call<ActionAnswer<StartResultView>>(
      "POST",
      `${TASKS_API()}/${encodeURIComponent(key)}/start`,
      body,
    ),
  stopAgent: (id: string, flow?: number) =>
    call<ActionAnswer<StopResultView>>(
      "POST",
      `${run(id)}/agent/stop`,
      flow === undefined ? {} : { flow },
    ),
  /** The run's agent of `worker: sdk`; `no_agent` (404) when it has none. */
  agentSession: (id: string) =>
    call<{ agentSession: AgentView }>("GET", `${run(id)}/agent`).then((r) => r.agentSession),
  agentEventsUrl: (id: string, native = false) =>
    `${run(id)}/agent/events${native ? "?native=1" : ""}`,
  agentInterrupt: (id: string) => call<{ ok: true }>("POST", `${run(id)}/agent/interrupt`, {}),
  agentSend: (id: string, text: string) =>
    call<{ ok: true }>("POST", `${run(id)}/agent/send`, { text }),
  decide: (id: string, flow: number) =>
    call<{ outcome: DecisionOutcome }>("POST", `${run(id)}/decisions`, { flow }).then(
      (r) => r.outcome,
    ),
};
