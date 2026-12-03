/**
 * Whether the window's node is there and speaks the API of these screens, before the screens are shown. The calls
 * go through the shell to the node's unix socket (`ipc-fetch.ts`); there is no device and no token to check: the
 * socket is the way in (TASK-E63M).
 *
 * Every answer of a `/v1` node carries `Kodel-Api: <version>`; something that answers without it is not such a node.
 */
import type { Fetch } from "@kodel-ai/node-client";
import { NODE_ORIGIN } from "./ipc-fetch.ts";

/** The version of the node's API these screens speak. */
export const API_VERSION = "1";
export const API_HEADER = "kodel-api";
/** How long a check of the node waits before it calls the node not running. */
export const PROBE_TIMEOUT_MS = 3_000;

/** Where the window stands with its node; every state but `ready` is a screen of its own. `socket` is where it looked. */
export type NodeState =
  | { kind: "connecting"; socket: string }
  /** Nothing listens on the socket, or the node does not answer in time. */
  | { kind: "unreachable"; socket: string; detail: string }
  /** Something answers, but not in this API version: `got` is its `Kodel-Api`, `null` when it sends none. */
  | { kind: "api_mismatch"; socket: string; got: string | null }
  /** The node answered with an error these screens do not expect, or the shell could not ask it. */
  | { kind: "error"; socket: string; code: string; message: string }
  | { kind: "ready"; socket: string };

/** A fetch that gives up after `ms`: a node that hangs is as good as one that is not running. */
async function fetchWithin(doFetch: Fetch, url: string, ms: number): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  try {
    return await doFetch(url, { method: "GET", signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** The shell's codes that mean nothing answers on the socket, as against a fault of the window or the shell. */
const NOT_THERE = new Set(["NODE_UNREACHABLE", "NODE_TIMEOUT", "NODE_BAD_ANSWER"]);

type Answer =
  | { kind: "answer"; res: Response; body: Record<string, unknown> | undefined }
  | Extract<NodeState, { kind: "unreachable" | "api_mismatch" | "error" }>;

/** One GET of the node, checked for the API version before anything else is read from it. */
async function get(socket: string, path: string, doFetch: Fetch, ms: number): Promise<Answer> {
  let res: Response;
  try {
    res = await fetchWithin(doFetch, `${NODE_ORIGIN}${path}`, ms);
  } catch (e) {
    const code = (e as { code?: unknown } | undefined)?.code;
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof Error && e.name === "AbortError") {
      return { kind: "unreachable", socket, detail: `no answer within ${ms / 1000} s` };
    }
    if (typeof code === "string" && !NOT_THERE.has(code)) {
      return { kind: "error", socket, code, message };
    }
    return { kind: "unreachable", socket, detail: message };
  }
  let body: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = await res.json();
    body = typeof parsed === "object" && parsed !== null ? (parsed as typeof body) : undefined;
  } catch {
    body = undefined;
  }
  const got = res.headers.get(API_HEADER);
  if (got !== API_VERSION || body?.code === "unknown_api_version") {
    return { kind: "api_mismatch", socket, got };
  }
  return { kind: "answer", res, body };
}

const failure = (
  socket: string,
  path: string,
  res: Response,
  body: Record<string, unknown> | undefined,
): Extract<NodeState, { kind: "error" }> => ({
  kind: "error",
  socket,
  code: typeof body?.code === "string" ? body.code : "bad_answer",
  message: typeof body?.message === "string" ? body.message : `${path} answered ${res.status}`,
});

/**
 * Checks the node: `GET /healthz` says it is there and speaks this API, then `GET /v1/projects` that it lets the
 * window in. A 401 there is a node that does not take the socket as the way in (older than TASK-E63M).
 */
export async function probeNode(
  socket: string,
  doFetch: Fetch,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<Exclude<NodeState, { kind: "connecting" }>> {
  const health = await get(socket, "/healthz", doFetch, timeoutMs);
  if (health.kind !== "answer") return health;
  if (!health.res.ok) return failure(socket, "/healthz", health.res, health.body);
  const listed = await get(socket, "/v1/projects", doFetch, timeoutMs);
  if (listed.kind !== "answer") return listed;
  const { res, body } = listed;
  if (res.status === 401) {
    return {
      kind: "error",
      socket,
      code: "not_let_in",
      message:
        "The node did not let this app in over its socket: it may be a kodel older than the local sign-in. Update kodel.",
    };
  }
  if (!res.ok || body?.ok !== true) return failure(socket, "/v1/projects", res, body);
  return { kind: "ready", socket };
}
